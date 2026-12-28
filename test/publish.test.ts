import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { BinaryReader, Document } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import { BinaryWriter } from "@openfairygui/core/project-io"

import { startMakerHost } from "../src/server/index"

test("publish_artifact turns a saved Backend session revision into a host-published Player artifact", async () => {
  // The default Host allowlist is process.cwd(), so the project must live under it.
  const root = await mkdtemp(join(process.cwd(), ".maker-path-test-"))
  const dataDir = join(root, "data")
  const projectDir = join(root, "project")
  const document = new Document()
  document.getRoot().setProjectId("publish-test")
  document.createPackage("Main").setId("MAIN0001").addResource(document.createComponent("Before").setId("PANL0001").setExported(true).setSize(120, 80))
  await mkdir(projectDir, { recursive: true })
  await new NodeIO().writeProject(document, join(projectDir, "Publish.fairy"))

  let host = await startMakerHost({ port: 0, dataDir })
  const client = new Client({ name: "publish-test", version: "1" })
  let sessionId: string | undefined
  const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })).structuredContent as any
  const backend = async (method: string, args: Record<string, unknown>) => (await call(`openfairygui_backend_${method}`, args)).backendResult
  const api = (path: string, init: RequestInit = {}) => fetch(`${host.origin}${path}`, { ...init, headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json", ...init.headers } })
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${host.token}` } } }))
    const opened = await backend("open_session", { projectPath: projectDir })
    assert.equal(opened.ok, true, JSON.stringify(opened))
    sessionId = opened.data.sessionId
    const projectFiles = (await readdir(projectDir, { recursive: true })).sort()

    // A freshly opened session is its own saved revision.
    const first = await call("publish_artifact", { sessionId, expectedRevision: 0 })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.deepEqual(first.artifact.source, { kind: "host-publish", sessionId, revision: 0 })
    assert.deepEqual(first.artifact.verification, { content: "host-validated", source: "host-published" })
    assert.deepEqual(first.artifact.packages, [{ packageId: "MAIN0001", packageName: "Main", components: 1 }])
    assert.equal(first.browserRequired, true)
    assert.match(first.artifact.playerUrl, /\/artifacts\/artifact_[a-f0-9]{24}\/player$/)
    assert.deepEqual((await readdir(projectDir, { recursive: true })).sort(), projectFiles, "publish must not write into the project")
    assert.deepEqual(await readdir(join(dataDir, "publishes")), [], "staging is removed after import")

    assert.equal((await call("publish_artifact", { sessionId, expectedRevision: 1 })).error.code, "publish_revision_stale")
    assert.equal((await call("publish_artifact", { sessionId: "missing-session", expectedRevision: 0 })).error.code, "publish_session_unavailable")

    const edited = await backend("apply_transaction", { sessionId, expectedRevision: 0, operations: [{ kind: "renameResource", selector: { packageId: "MAIN0001", resourceId: "PANL0001" }, newName: "After" }] })
    assert.equal(edited.ok, true, JSON.stringify(edited))
    assert.equal((await call("publish_artifact", { sessionId, expectedRevision: 1 })).error.code, "publish_requires_saved_session")

    const saveInput = { sessionId, expectedRevision: 1 }
    const approval = (await backend("save_session", saveInput)).error.approval
    assert.equal((await api(`/api/save-approvals/${approval.approvalRequestId}/decision`, {
      method: "POST", headers: { "x-maker-approval-token": host.approvalToken }, body: '{"decision":"approve"}',
    })).status, 200)
    assert.equal((await backend("save_session", saveInput)).ok, true)

    const second = await call("publish_artifact", { sessionId, expectedRevision: 1, name: "After save" })
    assert.equal(second.ok, true, JSON.stringify(second))
    assert.notEqual(second.artifact.digest, first.artifact.digest)
    assert.equal(second.artifact.name, "After save")
    const stored = await (await api(`/api/artifacts/${second.artifact.artifactId}`)).json()
    assert.deepEqual(stored.artifact.packages[0].components.map(({ name }: { name: string }) => name), ["After"])

    // Clients can only declare provenance; host-publish is reserved for the Host itself.
    const forged = await api("/api/artifact-imports", { method: "POST", body: JSON.stringify({
      name: "Forged", source: { kind: "host-publish", sessionId, revision: 1 }, files: [{ path: "Main.fui", size: 1, sha256: "0".repeat(64) }],
    }) })
    assert.equal(forged.status, 400)

    await backend("close_session", { sessionId }); sessionId = undefined
    await client.close()
    await host.close()
    host = await startMakerHost({ port: 0, dataDir })
    const reloaded = await (await api(`/api/artifacts/${second.artifact.artifactId}`)).json()
    assert.deepEqual(reloaded.artifact.source, { kind: "host-publish", sessionId: second.artifact.source.sessionId, revision: 1 })
    assert.equal(reloaded.artifact.verification.source, "host-published")
  } finally {
    if (sessionId) await backend("close_session", { sessionId }).catch(() => undefined)
    await client.close().catch(() => undefined)
    await host.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("publishProject and exportToGame sanitize in-session float values after saveSession to match saved XML", async (t) => {
  const root = await mkdtemp(join(process.cwd(), ".maker-float-publish-"))
  const dataDir = join(root, "data")
  const projectDir = join(root, "project")
  const exportDir = join(root, "export")
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))

  const document = new Document()
  document.getRoot().setProjectId("float-publish-test")
  const pkg = document.createPackage("Main").setId("MAIN0001")
  const panel = document.createComponent("Panel").setId("PANL0001").setExported(true).setSize(425, 240)
  panel.addChild(
    document.createGTextField("title")
      .setId("n1")
      .setXY(10, 18)
      .setSize(100, 36)
      .setFontSize(18)
      .setText("Float coords"),
  )
  pkg.addResource(panel)
  await mkdir(projectDir, { recursive: true })
  await new NodeIO().writeProject(document, join(projectDir, "FloatPublish.fairy"))

  const host = await startMakerHost({ port: 0, dataDir, desktopMode: true })
  const client = new Client({ name: "float-publish-test", version: "1" })
  t.after(async () => {
    await client.close().catch(() => undefined)
    await host.close()
  })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${host.token}` } },
  }))

  const opened = await host.desktop.openProject(projectDir)
  // Inject a float via apply_transaction in the live session (425 * 0.55 === 233.75000000000003).
  // saveSession writes Math.trunc(233.75000000000003) === 233 to XML while leaving the float in memory.
  const tx = (await client.callTool({
    name: "openfairygui_backend_apply_transaction",
    arguments: {
      sessionId: opened.session.sessionId,
      expectedRevision: opened.session.revision,
      operations: [{
        kind: "setDisplayNodeProps",
        selector: { packageId: "MAIN0001", componentResourceId: "PANL0001", displayNodeId: "n1" },
        props: {
          position: { x: 1066 + 425 * 0.46, y: 18.75 },
          size: { width: 425 * 0.55, height: 36 },
        },
      }],
    },
  })).structuredContent as any
  assert.equal(tx.backendResult.ok, true, JSON.stringify(tx))
  const nextRevision = tx.backendResult.data.revision as number

  const saved = await host.desktop.saveProject({
    sessionId: opened.session.sessionId,
    expectedRevision: nextRevision,
  })
  assert.equal(saved.summary.session.dirty, false)
  const savedXml = await readFile(join(projectDir, "assets", "Main", "Panel.xml"), "utf8")
  assert.match(savedXml, /xy="1261,18"/)
  assert.match(savedXml, /size="233,36"/)

  // Publishing immediately in the same session used to fail with:
  // Error: int32 value is out of range: 233.75000000000003
  const published = await host.desktop.publishProject(opened.session.sessionId, nextRevision)
  assert.ok(published.artifactId)
  assert.match(published.playerUrl, /\/artifacts\/artifact_[a-f0-9]{24}\/player$/)

  const exported = await host.desktop.exportToGame({
    sessionId: opened.session.sessionId,
    expectedRevision: nextRevision,
    outputDir: exportDir,
    targetType: "layabox",
  })
  assert.equal(exported.ok, true, exported.ok ? "" : JSON.stringify(exported.error))
  if (exported.ok) {
    const fuiEntry = exported.files.find((file) => file.relativePath.endsWith(".fui"))
    assert.ok(fuiEntry, "expected a published .fui file")
    const binaryDoc = await new NodeIO().readBinary(join(exportDir, fuiEntry.relativePath))
    const publishedPanel = binaryDoc.getRoot().listPackages()[0]?.getResourceById("PANL0001") as any
    const publishedChild = publishedPanel?.listChildren?.()[0] as any
    assert.equal(publishedChild?.getX(), 1261)
    assert.equal(publishedChild?.getY(), 18)
    assert.equal(publishedChild?.getWidth(), 233)
    assert.equal(publishedChild?.getFontSize(), 18)
  }
})

test("Core 0.16.0 BinaryWriter natively truncates int32 and int16 fields consistently with ProjectWriter", () => {
  const doc = new Document()
  const pkg = doc.createPackage("Main").setId("MAIN0001")
  const comp = doc.createComponent("Comp").setId("COMP0001").setSize(400.9, 240.6)
  const text = doc.createGTextField("label")
    .setId("n1")
    .setXY(1066 + 425 * 0.46, 18.75)
    .setSize(425 * 0.55, 36.9)
    .setFontSize(18.9)
    .setLeading(3.8)
    .setLetterSpacing(1.5)
  const list = doc.createGList("grid")
    .setId("n2")
    .setLineGap(8.9)
    .setColumnGap(10.7)
  comp.addChild(text)
  comp.addChild(list)
  pkg.addResource(comp)

  const bytes = new BinaryWriter().encode(doc, { compressed: false })
  const decoded = BinaryReader.decode(bytes)
  const decodedComp = decoded.getRoot().listPackages()[0]?.getResourceById("COMP0001") as any
  const decodedText = decodedComp?.listChildren?.()[0] as any
  const decodedList = decodedComp?.listChildren?.()[1] as any

  assert.equal(decodedComp.getWidth(), 400)
  assert.equal(decodedComp.getHeight(), 240)
  assert.equal(decodedText.getX(), 1261)
  assert.equal(decodedText.getY(), 18)
  assert.equal(decodedText.getWidth(), 233)
  assert.equal(decodedText.getHeight(), 36)
  assert.equal(decodedText.getFontSize(), 18)
  assert.equal(decodedText.getLeading(), 3)
  assert.equal(decodedText.getLetterSpacing(), 1)
  assert.equal(decodedList.getLineGap(), 8)
  assert.equal(decodedList.getColumnGap(), 10)
})
