import assert from "node:assert/strict"
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createNodeBackendRuntime } from "@openfairygui/backend/node"
import { Document, liftDocumentToUamProject, normalizeUamProject, ProjectType } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import { BinaryReader } from "@openfairygui/core/project-io"
import sharp from "sharp"

import { decodeCompiledPreviewEnvelope, encodeCompiledPreviewEnvelope } from "../src/compiled-preview-wire"
import { SessionCompiledPreviewService } from "../src/server/compiled-preview"
import { startMakerHost } from "../src/server/index"
import { createBrowserCompiledPreviewReader } from "../src/web/lib/browser-compiled-preview"
import type { ViewerCompiledPreviewSource } from "../src/viewer-protocol"

const FGUI_MAGIC = 0x46475549

async function parseFuiPackage(fuiData: ArrayBuffer, _fileName: string) {
  return BinaryReader.decode(new Uint8Array(fuiData))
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

test("Host view-only mode (sourceOwner === 'host') compiles previews with cache hits, 409 stale guard, and concurrent lock safety", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-compiled-host-"))
  const dataDir = path.join(tempRoot, "maker-data")
  const projectDir = path.join(tempRoot, "HostProj")
  t.after(() => rm(tempRoot, { recursive: true, force: true, maxRetries: 5 }))

  await mkdir(projectDir, { recursive: true })
  const doc = new Document()
  doc.getRoot().setProjectId("host-view-preview").setProjectType(ProjectType.LayaBox)
  const commonPkg = doc.createPackage("Common").setId("COMM0001")
  const bgImg = doc.createImageResource("bg.webp").setId("IMG00001").setPath("/").setFileName("bg.webp").setExported(true).setWidth(32).setHeight(32)
  const btnComp = doc.createComponent("Btn").setId("BTN00001").setExported(true).setSize(120, 48)
  btnComp.addChild(doc.createGImage("bg").setId("n0").setSrc("IMG00001").setXY(0, 0).setSize(120, 48))
  commonPkg.addResource(bgImg)
  commonPkg.addResource(btnComp)

  const mainPkg = doc.createPackage("Main").setId("MAIN0001")
  const panelA = doc.createComponent("PanelA").setId("PNLA0001").setExported(true).setSize(300, 200)
  panelA.addChild(doc.createGComponent("btn").setId("n0").setSrc("BTN00001").setPackageId("COMM0001").setXY(10, 10).setSize(120, 48))
  const panelB = doc.createComponent("PanelB").setId("PNLB0001").setExported(true).setSize(300, 200)
  panelB.addChild(doc.createGTextField("title").setId("n0").setXY(20, 20).setSize(200, 30).setText("Host Snapshot"))
  mainPkg.addResource(panelA)
  mainPkg.addResource(panelB)

  await new NodeIO().writeProject(doc, path.join(projectDir, "HostProj.fairy"))
  const webpBuf = await sharp({
    create: { width: 32, height: 32, channels: 4, background: { r: 240, g: 120, b: 60, alpha: 1 } },
  }).webp({ quality: 90 }).toBuffer()
  await writeFile(path.join(projectDir, "assets", "Common", "bg.webp"), webpBuf)

  const host = await startMakerHost({ port: 0, dataDir, projectPath: projectDir })
  t.after(() => host.close())
  assert.ok(host.project, "Expected view-only Host project")
  assert.equal(host.project.sourceOwner, "host")

  const authHeaders = { Authorization: `Bearer ${host.token}` }
  const urlFor = (packageId: string, componentId: string, rev = host.project!.sourceRevision) =>
    `${host.origin}/api/projects/${encodeURIComponent(host.project!.projectId)}/compiled-preview?sourceRevision=${rev}&packageId=${packageId}&componentId=${componentId}`

  // Concurrent requests on the same immutable HostProjectSnapshot serialize safely without mutating shared state.
  const [resA, resB] = await Promise.all([
    fetch(urlFor("MAIN0001", "PNLA0001"), { headers: authHeaders }),
    fetch(urlFor("MAIN0001", "PNLB0001"), { headers: authHeaders }),
  ])
  assert.equal(resA.status, 200)
  assert.equal(resB.status, 200)
  assert.equal(resA.headers.get("x-maker-preview-mode"), "compiled-fui")
  assert.equal(resB.headers.get("x-maker-preview-mode"), "compiled-fui")

  const compiledA = decodeCompiledPreviewEnvelope(await resA.arrayBuffer())
  const compiledB = decodeCompiledPreviewEnvelope(await resB.arrayBuffer())
  assert.equal(compiledA.packages.length, 2, "PanelA must pull cross-package Common dependency")
  assert.equal(compiledA.files.some((f) => f.mimeType === "image/png"), true, "Host snapshot WebP must transcode to PNG")
  assert.equal(compiledB.packages.length, 1)

  // Repeat request hits cache.
  const resACached = await fetch(urlFor("MAIN0001", "PNLA0001"), { headers: authHeaders })
  assert.equal(resACached.status, 200)
  assert.equal(resACached.headers.get("x-maker-preview-cache"), "hit")

  // Stale revision rejected with 409.
  const stale = await fetch(urlFor("MAIN0001", "PNLA0001", "f".repeat(64)), { headers: authHeaders })
  assert.equal(stale.status, 409)
})

test("SessionCompiledPreviewService works without hostController (custom runtime) and reuses WebP/SVG cache across revisions", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-compiled-cache-"))
  const projectDir = path.join(tempRoot, "CacheProj")
  t.after(() => rm(tempRoot, { recursive: true, force: true, maxRetries: 5 }))

  await mkdir(projectDir, { recursive: true })
  const doc = new Document()
  doc.getRoot().setProjectId("cache-proj").setProjectType(ProjectType.LayaBox)
  const pkg = doc.createPackage("Main").setId("MAIN0001")
  pkg.addResource(doc.createImageResource("a.webp").setId("WEBP0001").setPath("/").setFileName("a.webp").setExported(true).setWidth(24).setHeight(24))
  pkg.addResource(doc.createImageResource("b.svg").setId("SVGI0001").setPath("/").setFileName("b.svg").setExported(true).setWidth(32).setHeight(32))
  const comp = doc.createComponent("Card").setId("CARD0001").setExported(true).setSize(200, 120)
  comp.addChild(doc.createGImage("w").setId("n0").setSrc("WEBP0001").setXY(10, 10).setSize(24, 24))
  comp.addChild(doc.createGImage("s").setId("n1").setSrc("SVGI0001").setXY(50, 10).setSize(32, 32))
  pkg.addResource(comp)
  await new NodeIO().writeProject(doc, path.join(projectDir, "CacheProj.fairy"))
  await writeFile(
    path.join(projectDir, "assets", "Main", "a.webp"),
    await sharp({ create: { width: 24, height: 24, channels: 4, background: { r: 20, g: 200, b: 120, alpha: 1 } } }).webp().toBuffer(),
  )
  await writeFile(
    path.join(projectDir, "assets", "Main", "b.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14" fill="#f59e0b"/></svg>`,
  )

  const backend = createNodeBackendRuntime({ allowedProjectRoots: [projectDir] })
  const opened = await backend.openSession({ projectPath: projectDir })
  assert.equal(opened.ok, true)
  if (!opened.ok) return
  t.after(() => backend.closeSession({ sessionId: opened.data.sessionId }))

  // Intentionally omit `backendRuntime` to verify the pure public-contract fallback path (no hostController).
  const customRuntimeProxy = {
    readSessionState: (args: Parameters<typeof backend.readSessionState>[0]) => backend.readSessionState(args),
    readResourceBytes: (args: Parameters<typeof backend.readResourceBytes>[0]) => backend.readResourceBytes(args),
  }
  const service = new SessionCompiledPreviewService({ runtime: customRuntimeProxy })
  assert.equal(service.available, true)

  const r1 = await service.compileSessionComponent({
    sessionId: opened.data.sessionId,
    expectedRevision: opened.data.revision,
    sourceRevision: "1".repeat(64),
    projectId: "cache-proj",
    packageId: "MAIN0001",
    componentId: "CARD0001",
  })
  assert.equal(r1.ok, true, r1.ok ? "" : r1.message)
  assert.equal(service.getStats().webpTranscodes, 1)
  assert.equal(service.getStats().svgRasterizations, 1)

  // Bump revision via an unrelated x-coordinate edit and invalidate session preview cache.
  const edited = await backend.applyTransaction({
    sessionId: opened.data.sessionId,
    expectedRevision: opened.data.revision,
    operations: [
      {
        kind: "setDisplayNodeProps",
        selector: { packageId: "MAIN0001", componentResourceId: "CARD0001", displayNodeId: "n0" },
        props: { position: { x: 25, y: 10 } },
      },
    ],
  })
  assert.equal(edited.ok, true)
  if (!edited.ok) return
  service.invalidateSession(opened.data.sessionId)

  const r2 = await service.compileSessionComponent({
    sessionId: opened.data.sessionId,
    expectedRevision: edited.data.revision,
    sourceRevision: "2".repeat(64),
    projectId: "cache-proj",
    packageId: "MAIN0001",
    componentId: "CARD0001",
  })
  assert.equal(r2.ok, true, r2.ok ? "" : r2.message)
  if (!r2.ok) return
  assert.equal(r2.cacheHit, false)
  // Media cache MUST survive revision bumps when image/SVG bytes are unchanged!
  assert.equal(service.getStats().webpTranscodes, 1, "WebP must not be re-transcoded on coordinate edit")
  assert.equal(service.getStats().svgRasterizations, 1, "SVG must not be re-rasterized on coordinate edit")
  const parsedDoc = await parseFuiPackage(r2.source.packages[0]!.fuiData, r2.source.packages[0]!.fileName)
  const parsedCard = parsedDoc.getRoot().getPackageById("MAIN0001")?.getResourceById("CARD0001") as any
  assert.equal(parsedCard.listChildren()[0].getX(), 25)
})

test("Browser-side createBrowserCompiledPreviewReader compiles locally, clones transferable buffers, and shares media cache", async () => {
  const png1x1 = await sharp({
    create: { width: 16, height: 16, channels: 4, background: { r: 80, g: 160, b: 255, alpha: 1 } },
  }).png().toBuffer()
  const webp16 = await sharp({
    create: { width: 16, height: 16, channels: 4, background: { r: 255, g: 100, b: 80, alpha: 1 } },
  }).webp().toBuffer()
  const svgBytes = new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><rect width="24" height="24" fill="#22c55e"/></svg>`,
  )

  const doc = new Document()
  doc.getRoot().setProjectId("browser-local").setProjectType(ProjectType.LayaBox)
  const pkg = doc.createPackage("Main").setId("MAIN0001")
  pkg.addResource(doc.createImageResource("w.webp").setId("WEBP0001").setPath("/").setFileName("w.webp").setExported(true).setWidth(16).setHeight(16))
  pkg.addResource(doc.createImageResource("s.svg").setId("SVGI0001").setPath("/").setFileName("s.svg").setExported(true).setWidth(24).setHeight(24))
  const c1 = doc.createComponent("ViewA").setId("VIEWA001").setExported(true).setSize(120, 80)
  c1.addChild(doc.createGImage("i0").setId("n0").setSrc("WEBP0001").setXY(0, 0).setSize(16, 16))
  c1.addChild(doc.createGImage("i1").setId("n1").setSrc("SVGI0001").setXY(20, 0).setSize(24, 24))
  const c2 = doc.createComponent("ViewB").setId("VIEWB001").setExported(true).setSize(120, 80)
  c2.addChild(doc.createGImage("i0").setId("n0").setSrc("WEBP0001").setXY(4, 4).setSize(16, 16))
  pkg.addResource(c1)
  pkg.addResource(c2)

  const uam = normalizeUamProject(liftDocumentToUamProject(doc))
  const webpUam = uam.packages[0]!.resources.find((r) => r.id === "WEBP0001")!
  const svgUam = uam.packages[0]!.resources.find((r) => r.id === "SVGI0001")!
  if (webpUam.kind !== "component") webpUam.sourceBytes = new Uint8Array(webp16)
  if (svgUam.kind !== "component") svgUam.sourceBytes = svgBytes

  let webpCalls = 0
  let svgCalls = 0
  const reader = createBrowserCompiledPreviewReader({
    document: doc,
    project: uam,
    projectId: "browser-local",
    sourceRevision: "b".repeat(64),
    hooks: {
      transcodeWebpToPng: async () => {
        webpCalls += 1
        return new Uint8Array(png1x1)
      },
      rasterizeSvgToPng: async () => {
        svgCalls += 1
        return new Uint8Array(png1x1)
      },
    },
  })

  const controller = new AbortController()
  const [first, second] = await Promise.all([
    reader("MAIN0001", "VIEWA001", controller.signal),
    reader("MAIN0001", "VIEWB001", controller.signal),
  ])
  assert.ok(first && second)
  assert.equal(webpCalls, 1, "Concurrent browser previews must share WebP media cache")
  assert.equal(svgCalls, 1)
  assert.equal(first.files.filter((f) => f.mimeType === "image/png").length, 2)

  // Verify cache returns freshly cloned ArrayBuffers so postMessage transfer / mutation never corrupts cache.
  const firstFuiBytesBefore = new Uint8Array(first.packages[0]!.fuiData).slice()
  new Uint8Array(first.packages[0]!.fuiData).fill(0)
  const cachedRepeat = await reader("MAIN0001", "VIEWA001", controller.signal)
  assert.ok(cachedRepeat)
  assert.deepEqual(new Uint8Array(cachedRepeat.packages[0]!.fuiData), firstFuiBytesBefore)
  const parsed = await parseFuiPackage(cachedRepeat.packages[0]!.fuiData, cachedRepeat.packages[0]!.fileName)
  assert.equal(parsed.getRoot().getPackageById("MAIN0001")?.getResourceById("VIEWA001")?.getName(), "ViewA")
})

test("Compiled preview resilience: handles missing bytes, cyclic components, empty components, and rejects unsafe SVG", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-compiled-fault-"))
  const projectDir = path.join(tempRoot, "FaultProj")
  t.after(() => rm(tempRoot, { recursive: true, force: true, maxRetries: 5 }))

  await mkdir(projectDir, { recursive: true })
  const doc = new Document()
  doc.getRoot().setProjectId("fault-proj").setProjectType(ProjectType.LayaBox)
  const pkg = doc.createPackage("Main").setId("MAIN0001")
  pkg.addResource(doc.createImageResource("missing.png").setId("MISS0001").setPath("/").setFileName("missing.png").setExported(true).setWidth(16).setHeight(16))
  pkg.addResource(doc.createImageResource("evil.svg").setId("EVIL0001").setPath("/").setFileName("evil.svg").setExported(true).setWidth(32).setHeight(32))

  // 1. Empty component
  pkg.addResource(doc.createComponent("EmptyComp").setId("EMPT0001").setExported(true).setSize(100, 100))

  // 2. Cyclic component A <-> B + missing image bytes
  const compA = doc.createComponent("CycleA").setId("CYCA0001").setExported(true).setSize(200, 200)
  compA.addChild(doc.createGImage("brokenImg").setId("n0").setSrc("MISS0001").setXY(0, 0).setSize(16, 16))
  compA.addChild(doc.createGComponent("refB").setId("n1").setSrc("CYCB0001").setXY(20, 20).setSize(80, 80))
  const compB = doc.createComponent("CycleB").setId("CYCB0001").setExported(true).setSize(80, 80)
  compB.addChild(doc.createGComponent("refA").setId("n0").setSrc("CYCA0001").setXY(0, 0).setSize(40, 40))
  pkg.addResource(compA)
  pkg.addResource(compB)

  // 3. Component referencing malicious SVG with <script>
  const evilComp = doc.createComponent("EvilSvgComp").setId("EVLC0001").setExported(true).setSize(64, 64)
  evilComp.addChild(doc.createGImage("evil").setId("n0").setSrc("EVIL0001").setXY(0, 0).setSize(32, 32))
  pkg.addResource(evilComp)

  await new NodeIO().writeProject(doc, path.join(projectDir, "FaultProj.fairy"))
  await writeFile(
    path.join(projectDir, "assets", "Main", "evil.svg"),
    `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><script>alert(1)</script><rect width="32" height="32" fill="red"/></svg>`,
  )
  // Write a valid 1x1 PNG so openSession succeeds, then intercept readResourceBytes to simulate missing bytes.
  const png1x1 = await sharp({ create: { width: 16, height: 16, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } } }).png().toBuffer()
  await writeFile(path.join(projectDir, "assets", "Main", "missing.png"), png1x1)

  const backend = createNodeBackendRuntime({ allowedProjectRoots: [projectDir] })
  const opened = await backend.openSession({ projectPath: projectDir })
  assert.equal(opened.ok, true)
  if (!opened.ok) return
  t.after(() => backend.closeSession({ sessionId: opened.data.sessionId }))

  const faultyRuntime = {
    readSessionState: (args: Parameters<typeof backend.readSessionState>[0]) => backend.readSessionState(args),
    readResourceBytes: (args: Parameters<typeof backend.readResourceBytes>[0]) => {
      if (args.selector.resourceId === "MISS0001") {
        return { ok: false as const, error: { code: "resource_not_found" as const, message: "simulated missing bytes" } } as any
      }
      return backend.readResourceBytes(args)
    },
  }
  const service = new SessionCompiledPreviewService({ runtime: faultyRuntime })

  // Empty component compiles cleanly with zero warnings.
  const emptyRes = await service.compileSessionComponent({
    sessionId: opened.data.sessionId,
    expectedRevision: opened.data.revision,
    sourceRevision: "e".repeat(64),
    projectId: "fault-proj",
    packageId: "MAIN0001",
    componentId: "EMPT0001",
  })
  assert.equal(emptyRes.ok, true, emptyRes.ok ? "" : emptyRes.message)
  if (emptyRes.ok) assert.equal(emptyRes.source.diagnostics.length, 0)

  // Cyclic components + missing image bytes compile cleanly without crashing and emit warning diagnostic.
  const cycleRes = await service.compileSessionComponent({
    sessionId: opened.data.sessionId,
    expectedRevision: opened.data.revision,
    sourceRevision: "e".repeat(64),
    projectId: "fault-proj",
    packageId: "MAIN0001",
    componentId: "CYCA0001",
  })
  assert.equal(cycleRes.ok, true, cycleRes.ok ? "" : cycleRes.message)
  if (cycleRes.ok) {
    assert.ok(cycleRes.source.diagnostics.length >= 1, "Missing image bytes must surface a warning diagnostic")
    const parsedDoc = await parseFuiPackage(cycleRes.source.packages[0]!.fuiData, cycleRes.source.packages[0]!.fileName)
    assert.ok(parsedDoc.getRoot().getPackageById("MAIN0001")?.getResourceById("CYCA0001"))
    assert.ok(parsedDoc.getRoot().getPackageById("MAIN0001")?.getResourceById("CYCB0001"))
  }

  // Unsafe SVG with <script> fails closed explicitly via validateSafeSvgSource().
  const evilRes = await service.compileSessionComponent({
    sessionId: opened.data.sessionId,
    expectedRevision: opened.data.revision,
    sourceRevision: "e".repeat(64),
    projectId: "fault-proj",
    packageId: "MAIN0001",
    componentId: "EVLC0001",
  })
  assert.equal(evilRes.ok, false)
  if (!evilRes.ok) assert.match(evilRes.message, /script|unsafe|disallowed|forbidden/i)
})

test("Host compiled-preview compiles all slacker-squad-demo components (when present) with Spine, MovieClip, and WAV sidecars", async (t) => {
  const slackerFairy = path.resolve(process.cwd(), "examples", "slacker-squad-demo", "SlackerSquadDemo.fairy")
  const exists = await access(slackerFairy).then(() => true, () => false)
  if (!exists) {
    t.skip("examples/slacker-squad-demo is not present in this checkout")
    return
  }

  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-compiled-slacker-"))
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

  const summary = await host.desktop.openSampleProject({ sampleId: "slacker-squad-demo" })
  const projectId = summary.project.projectId
  const sourceRevision = summary.project.sourceRevision
  const authHeaders = { Authorization: `Bearer ${host.token}` }

  const stateRes = await fetch(
    `${host.origin}/api/projects/${encodeURIComponent(projectId)}/session-state?sourceRevision=${sourceRevision}`,
    { headers: authHeaders },
  )
  assert.equal(stateRes.status, 200)
  const { state } = await stateRes.json() as {
    state: {
      project: {
        packages: Array<{ id: string; name: string; resources: Array<{ id: string; kind: string; name: string }> }>
      }
    }
  }
  const allComponents = state.project.packages.flatMap((pkg) =>
    pkg.resources
      .filter((res) => res.kind === "component")
      .map((res) => ({ packageId: pkg.id, packageName: pkg.name, componentId: res.id, componentName: res.name })),
  )
  assert.ok(allComponents.length >= 58, `Expected >=58 slacker-squad-demo components, got ${allComponents.length}`)

  let spineObserved = false
  let soundObserved = false
  let movieClipAtlasObserved = false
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
    const compiled = decodeCompiledPreviewEnvelope(await res.arrayBuffer())
    assert.ok(compiled.packages.length >= 1)
    for (const pkg of compiled.packages) {
      const parsedDoc = await parseFuiPackage(pkg.fuiData, pkg.fileName)
      assert.ok(parsedDoc.getRoot().getPackageById(pkg.packageId))
    }
    if (compiled.files.some((f) => f.path.endsWith(".atlas"))) spineObserved = true
    if (compiled.files.some((f) => f.mimeType.startsWith("audio/"))) soundObserved = true
    if (compiled.files.some((f) => /_atlas_/.test(f.path))) movieClipAtlasObserved = true
  }

  assert.equal(spineObserved, true, "Expected Spine .atlas sidecars in slacker-squad-demo")
  assert.equal(soundObserved, true, "Expected WAV sound files in slacker-squad-demo")
  assert.equal(movieClipAtlasObserved, true, "Expected atlas textures in slacker-squad-demo")
})
