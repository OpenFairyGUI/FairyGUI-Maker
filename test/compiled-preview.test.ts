import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { Document, ProjectType } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import { BinaryReader } from "@openfairygui/core/project-io"
import sharp from "sharp"

import { decodeCompiledPreviewEnvelope, encodeCompiledPreviewEnvelope } from "../src/compiled-preview-wire"
import { MemoryFileSystem } from "../src/design-import/memory-fs"
import { startMakerHost } from "../src/server/index"
import type { ViewerCompiledPreviewSource } from "../src/viewer-protocol"

const FGUI_MAGIC = 0x46475549

async function parseFuiPackage(fuiData: ArrayBuffer, fileName: string) {
  const fs = new MemoryFileSystem()
  await fs.writeFileRaw(fileName, new Uint8Array(fuiData))
  return await new BinaryReader(fs).read(fileName)
}

test("compiled-preview binary wire envelope round-trips packages/files and rejects tampered buffers", () => {
  const sample: ViewerCompiledPreviewSource = {
    schemaVersion: 1,
    sourceRevision: "a".repeat(64),
    projectId: "proj-wire",
    target: {
      packageId: "MAIN0001",
      packageName: "Main",
      componentId: "COMP0001",
      componentName: "MainPanel",
    },
    packages: [
      {
        packageId: "MAIN0001",
        packageName: "Main",
        publishName: "Main",
        fileName: "Main.fui",
        fuiData: new Uint8Array([0x46, 0x47, 0x55, 0x49, 1, 2, 3, 4]).buffer,
        dependencyPackageIds: [],
      },
    ],
    files: [
      {
        path: "Main_atlas_img01.png",
        mimeType: "image/png",
        size: 4,
        data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer,
      },
    ],
    diagnostics: [{ level: "warning", code: "test_warn", path: "component:MAIN0001/COMP0001", message: "hello" }],
    branches: ["en"],
  }

  const encoded = encodeCompiledPreviewEnvelope(sample)
  const decoded = decodeCompiledPreviewEnvelope(encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength))

  assert.equal(decoded.projectId, sample.projectId)
  assert.equal(decoded.sourceRevision, sample.sourceRevision)
  assert.deepEqual(decoded.target, sample.target)
  assert.deepEqual(decoded.branches, ["en"])
  assert.deepEqual(decoded.diagnostics, sample.diagnostics)
  assert.equal(decoded.packages.length, 1)
  assert.deepEqual([...new Uint8Array(decoded.packages[0]!.fuiData)], [0x46, 0x47, 0x55, 0x49, 1, 2, 3, 4])
  assert.equal(decoded.files.length, 1)
  assert.deepEqual([...new Uint8Array(decoded.files[0]!.data)], [0x89, 0x50, 0x4e, 0x47])

  // Corrupted magic must be rejected.
  const badMagic = Uint8Array.from(encoded)
  badMagic[0] = 0x00
  assert.throws(() => decodeCompiledPreviewEnvelope(badMagic.buffer), /bad magic/)

  // Truncated buffer must be rejected.
  assert.throws(() => decodeCompiledPreviewEnvelope(encoded.buffer.slice(0, encoded.byteLength - 2)), /out-of-bounds/)
})

test("Host compiled-preview compiles all 56 jelly-match-demo components, caches hits, handles float drafts, and rejects stale revisions", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-compiled-jelly-"))
  const dataDir = path.join(tempRoot, "maker-data")
  const workspaceDir = path.join(tempRoot, "samples")
  t.after(() => rm(tempRoot, { recursive: true, force: true, maxRetries: 5 }))

  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    sampleProjectsDir: path.resolve(process.cwd(), "examples"),
    sampleWorkspaceDir: workspaceDir,
  })
  t.after(() => host.close())

  const summary = await host.desktop.openSampleProject({ sampleId: "jelly-match-demo" })
  const projectId = summary.project.projectId
  const sourceRevision = summary.project.sourceRevision
  const authHeaders = { Authorization: `Bearer ${host.token}` }

  // Read project outline via session-state to enumerate every package & component.
  const stateRes = await fetch(
    `${host.origin}/api/projects/${encodeURIComponent(projectId)}/session-state?sourceRevision=${sourceRevision}`,
    { headers: authHeaders },
  )
  assert.equal(stateRes.status, 200)
  const { state } = await stateRes.json() as {
    state: {
      sessionId: string
      revision: number
      project: {
        packages: Array<{
          id: string
          name: string
          resources: Array<{ id: string; kind: string; name: string }>
        }>
      }
    }
  }

  const allComponents = state.project.packages.flatMap((pkg) =>
    pkg.resources
      .filter((res) => res.kind === "component")
      .map((res) => ({ packageId: pkg.id, packageName: pkg.name, componentId: res.id, componentName: res.name })),
  )
  assert.equal(allComponents.length, 56, `Expected 56 jelly-match-demo components, got ${allComponents.length}`)

  let spineFileObserved = false
  let soundFileObserved = false
  let multiPackageObserved = false
  let branchControllerObserved = false

  for (const comp of allComponents) {
    const res = await fetch(
      `${host.origin}/api/projects/${encodeURIComponent(projectId)}/compiled-preview?sourceRevision=${sourceRevision}&packageId=${encodeURIComponent(comp.packageId)}&componentId=${encodeURIComponent(comp.componentId)}`,
      { headers: authHeaders },
    )
    assert.equal(
      res.status,
      200,
      `Expected 200 for ${comp.packageName}/${comp.componentName}, got ${res.status}: ${res.status === 200 ? "" : await res.text()}`,
    )
    assert.equal(res.headers.get("x-maker-preview-mode"), "compiled-fui")
    assert.equal(res.headers.get("x-maker-preview-cache"), "miss")

    const buf = await res.arrayBuffer()
    const compiled = decodeCompiledPreviewEnvelope(buf)
    assert.equal(compiled.target.packageId, comp.packageId)
    assert.equal(compiled.target.componentId, comp.componentId)
    assert.ok(compiled.packages.length >= 1, `${comp.packageName}/${comp.componentName} must emit >=1 .fui package`)
    if (compiled.packages.length > 1) multiPackageObserved = true

    for (const pkg of compiled.packages) {
      const view = new DataView(pkg.fuiData)
      assert.equal(view.getUint32(0, false), FGUI_MAGIC, `Invalid FGUI magic for ${pkg.packageName}`)
      const parsedDoc = await parseFuiPackage(pkg.fuiData, pkg.fileName)
      const parsedPkg = parsedDoc.getRoot().getPackageById(pkg.packageId)
      assert.ok(parsedPkg, `BinaryReader failed to parse ${pkg.packageName}`)
      if (comp.packageName === "Main" && comp.componentName === "MainPanel" && pkg.packageId === comp.packageId) {
        const parsedComp = parsedPkg.getResourceById(comp.componentId) as any
        if (parsedComp?.listControllers?.().some((ctrl: any) => ctrl.getName() === "langBranch")) {
          branchControllerObserved = true
        }
      }
    }
    if (compiled.files.some((f) => f.path.endsWith(".atlas") || f.path.endsWith(".json"))) {
      spineFileObserved = true
    }
    if (compiled.files.some((f) => f.mimeType.startsWith("audio/"))) {
      soundFileObserved = true
    }
  }

  assert.equal(multiPackageObserved, true, "Expected cross-package dependency closure in jelly-match-demo")
  assert.equal(branchControllerObserved, true, "Expected Main/MainPanel langBranch controller preserved in compiled .fui")
  assert.equal(spineFileObserved, true, "Expected Spine skeleton/atlas sidecars in jelly-match-demo compiled preview")
  assert.equal(soundFileObserved, true, "Expected WAV audio resources in jelly-match-demo compiled preview")

  // Repeat request for the most recently compiled component hits LRU cache.
  const recent = allComponents[allComponents.length - 1]!
  const cachedRes = await fetch(
    `${host.origin}/api/projects/${encodeURIComponent(projectId)}/compiled-preview?sourceRevision=${sourceRevision}&packageId=${encodeURIComponent(recent.packageId)}&componentId=${encodeURIComponent(recent.componentId)}`,
    { headers: authHeaders },
  )
  assert.equal(cachedRes.status, 200)
  assert.equal(cachedRes.headers.get("x-maker-preview-cache"), "hit")

  // Stale sourceRevision returns 409.
  const staleRes = await fetch(
    `${host.origin}/api/projects/${encodeURIComponent(projectId)}/compiled-preview?sourceRevision=${"0".repeat(64)}&packageId=${encodeURIComponent(recent.packageId)}&componentId=${encodeURIComponent(recent.componentId)}`,
    { headers: authHeaders },
  )
  assert.equal(staleRes.status, 409)

  // Apply an unsaved draft transaction with floating-point geometry (tests #225 sanitizer parity + cache invalidation).
  const lobbyComp = allComponents.find((c) => c.packageName === "Lobby" && c.componentName === "LobbyMain") ?? allComponents[0]!
  const lobbyPkg = state.project.packages.find((p) => p.id === lobbyComp.packageId)!
  const lobbyFull = await fetch(
    `${host.origin}/api/projects/${encodeURIComponent(projectId)}/session-state?sourceRevision=${sourceRevision}`,
    { headers: authHeaders },
  ).then((r) => r.json()) as any
  const lobbyRes = lobbyFull.state.project.packages
    .find((p: any) => p.id === lobbyPkg.id)
    .resources.find((r: any) => r.id === lobbyComp.componentId)
  const firstChild = lobbyRes.component.displayList[0]
  assert.ok(firstChild, "Expected at least one child in target component")

  const patched = await host.desktop.patchNode({
    sessionId: summary.session.sessionId,
    expectedRevision: summary.session.revision,
    packageId: lobbyComp.packageId,
    componentId: lobbyComp.componentId,
    displayNodeId: firstChild.id,
    targetPath: `/${lobbyComp.packageId}/${lobbyComp.componentId}/${firstChild.id}`,
    patch: { x: firstChild.position.x + 1 },
  })
  assert.equal(patched.ok, true)
  if (!patched.ok || !patched.summary) return

  // Old sourceRevision is now rejected with 409, while new sourceRevision compiles cleanly with cache miss.
  const oldRevRes = await fetch(
    `${host.origin}/api/projects/${encodeURIComponent(projectId)}/compiled-preview?sourceRevision=${sourceRevision}&packageId=${encodeURIComponent(lobbyComp.packageId)}&componentId=${encodeURIComponent(lobbyComp.componentId)}`,
    { headers: authHeaders },
  )
  assert.equal(oldRevRes.status, 409)

  const newRevRes = await fetch(
    `${host.origin}/api/projects/${encodeURIComponent(projectId)}/compiled-preview?sourceRevision=${patched.summary.project.sourceRevision}&packageId=${encodeURIComponent(lobbyComp.packageId)}&componentId=${encodeURIComponent(lobbyComp.componentId)}`,
    { headers: authHeaders },
  )
  assert.equal(newRevRes.status, 200)
  assert.equal(newRevRes.headers.get("x-maker-preview-cache"), "miss")
})

test("Host compiled-preview supports float coords (#225), WebP images, SVG images, and project branches in unsaved drafts", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-compiled-edge-"))
  const dataDir = path.join(tempRoot, "maker-data")
  const projectDir = path.join(tempRoot, "EdgeProj")
  t.after(() => rm(tempRoot, { recursive: true, force: true, maxRetries: 5 }))

  await mkdir(projectDir, { recursive: true })
  const doc = new Document()
  doc.getRoot().setProjectId("edge-preview").setProjectType(ProjectType.LayaBox).setBranches(["en"])
  const mainPkg = doc.createPackage("Main").setId("MAIN0001")
  const webpRes = doc.createImageResource("banner.webp").setId("WEBP0001").setPath("/").setFileName("banner.webp").setExported(true).setWidth(32).setHeight(24)
  mainPkg.addResource(webpRes)
  const svgRes = doc.createImageResource("icon_vec.svg").setId("SVGI0001").setPath("/").setFileName("icon_vec.svg").setExported(true).setWidth(40).setHeight(40)
  mainPkg.addResource(svgRes)
  const panel = doc.createComponent("Panel").setId("PANL0001").setExported(true).setSize(320, 200)
  const webpNode = doc.createGImage("webpNode").setId("n_webp").setSrc("WEBP0001").setXY(10, 10).setSize(32, 24)
  const svgNode = doc.createGImage("svgNode").setId("n_svg").setSrc("SVGI0001").setXY(60, 20).setSize(40, 40)
  panel.addChild(webpNode)
  panel.addChild(svgNode)
  mainPkg.addResource(panel)
  await new NodeIO().writeProject(doc, path.join(projectDir, "EdgeProj.fairy"))
  const webpBuf = await sharp({
    create: { width: 32, height: 24, channels: 4, background: { r: 60, g: 180, b: 240, alpha: 1 } },
  }).webp({ quality: 90 }).toBuffer()
  const svgBytes = new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40"><rect width="40" height="40" rx="8" fill="#38bdf8"/></svg>`,
  )
  await writeFile(path.join(projectDir, "assets", "Main", "banner.webp"), webpBuf)
  await writeFile(path.join(projectDir, "assets", "Main", "icon_vec.svg"), svgBytes)

  const host = await startMakerHost({ port: 0, dataDir, desktopMode: true })
  t.after(() => host.close())

  const opened = await host.desktop.openProject(projectDir)

  // Apply fractional floating-point coordinates/size in an unsaved draft (tests #225 sanitizer parity).
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js")
  const client = new Client({ name: "compiled-edge-test", version: "1" })
  const transport = new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${host.token}` } },
  })
  await client.connect(transport)
  t.after(async () => {
    await transport.terminateSession().catch(() => undefined)
    await client.close().catch(() => undefined)
  })

  const txRes = await client.callTool({
    name: "openfairygui_backend_apply_transaction",
    arguments: {
      sessionId: opened.session.sessionId,
      expectedRevision: opened.session.revision,
      operations: [
        {
          kind: "setDisplayNodeProps",
          selector: { packageId: "MAIN0001", componentResourceId: "PANL0001", displayNodeId: "n_webp" },
          props: {
            position: { x: 12.75, y: 18.4 },
            size: { width: 32.5, height: 24.9 },
          },
        },
        {
          kind: "setDisplayNodeProps",
          selector: { packageId: "MAIN0001", componentResourceId: "PANL0001", displayNodeId: "n_svg" },
          props: {
            position: { x: 64.2, y: 20.8 },
          },
        },
      ],
    },
  })
  assert.equal(Boolean(txRes.isError), false, JSON.stringify(txRes))
  const txBody = (txRes.structuredContent as { backendResult: { ok: boolean } }).backendResult
  assert.equal(txBody.ok, true, JSON.stringify(txBody))

  const updatedSummary = host.desktop.getProjectSummary(opened.project.projectId)
  assert.ok(updatedSummary)
  const previewRes = await fetch(
    `${host.origin}/api/projects/${encodeURIComponent(updatedSummary.project.projectId)}/compiled-preview?sourceRevision=${updatedSummary.project.sourceRevision}&packageId=MAIN0001&componentId=PANL0001`,
    { headers: { Authorization: `Bearer ${host.token}` } },
  )
  assert.equal(previewRes.status, 200, `Expected 200 for float+WebP+SVG draft, got ${previewRes.status}: ${previewRes.status === 200 ? "" : await previewRes.text()}`)

  const compiled = decodeCompiledPreviewEnvelope(await previewRes.arrayBuffer())
  assert.deepEqual(compiled.branches, ["en"])
  assert.equal(compiled.diagnostics.length, 0, `Expected zero warnings for WebP+SVG+float draft, got ${JSON.stringify(compiled.diagnostics)}`)
  assert.equal(compiled.files.filter((f) => f.mimeType === "image/png").length, 2, "Both WebP and SVG must be emitted as PNG atlas textures")
  const parsedDoc = await parseFuiPackage(compiled.packages[0]!.fuiData, compiled.packages[0]!.fileName)
  const parsedPanel = parsedDoc.getRoot().getPackageById("MAIN0001")?.getResourceById("PANL0001") as any
  assert.ok(parsedPanel)
  const children = parsedPanel.listChildren()
  assert.equal(children.length, 2)
  assert.equal(children[0].getX(), 12, "Float x=12.75 must truncate to 12 matching ProjectWriter")
  assert.equal(children[0].getY(), 18, "Float y=18.4 must truncate to 18 matching ProjectWriter")
})
