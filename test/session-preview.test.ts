import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { BackendRuntime } from "@openfairygui/backend"
import { createOpenFairyGuiMcpServer } from "@openfairygui/mcp"
import { Resvg } from "@resvg/resvg-js"
import { Document, liftDocumentToUamProject } from "@openfairygui/core"
import { startMakerHost } from "../src/server/index"
import { MAKER_SESSION_READ_LIMITS, VIEWER_PROTOCOL_VERSION } from "../src/viewer-protocol"
import { readViewerProject } from "../src/web/lib/viewer"

test("published factory exposes instructions, late Host tools, documentation and prompts", async () => {
  const server = createOpenFairyGuiMcpServer({ runtime: new BackendRuntime(), instructions: "Published Host guidance" })
  const client = new Client({ name: "published-composition-test", version: "1" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  try {
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)])
    assert.equal(client.getInstructions(), "Published Host guidance")
    const probe = server.registerTool("host_probe", {}, async () => ({ content: [{ type: "text", text: "ok" }] }))
    assert.ok((await client.listTools()).tools.some(({ name }) => name === "host_probe"))
    assert.deepEqual((await client.callTool({ name: "host_probe", arguments: {} })).content, [{ type: "text", text: "ok" }])
    probe.disable()
    assert.ok(!(await client.listTools()).tools.some(({ name }) => name === "host_probe"))
    probe.enable()
    assert.ok((await client.listTools()).tools.some(({ name }) => name === "host_probe"))
    probe.remove()
    assert.ok(!(await client.listTools()).tools.some(({ name }) => name === "host_probe"))
    assert.ok((await client.readResource({ uri: "openfairygui://docs/workflow" })).contents.length > 0)
    assert.ok((await client.getPrompt({ name: "openfairygui_save_session" })).messages.length > 0)
  } finally { await client.close(); await server.close() }
})

test("full Host discovers Maker preview tools alongside Backend tools", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "maker-mcp-discovery-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const host = await startMakerHost({ port: 0, dataDir: root })
  const client = new Client({ name: "mcp-discovery-test", version: "1" })
  const transport = new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${host.token}` } } })
  try {
    await client.connect(transport)
    const names = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await client.listTools({ cursor })
      for (const tool of page.tools) names.add(tool.name)
      cursor = page.nextCursor
    } while (cursor)
    const required = [
      "openfairygui_backend_open_session", "openfairygui_backend_query_entity", "openfairygui_backend_apply_transaction", "openfairygui_backend_save_session",
      "open_session_preview", "publish_artifact", "list_viewer_components", "render_component_preview", "update_render_session", "set_render_view", "inspect_project_assets",
      "list_artifact_components", "open_artifact_player", "render_artifact_component", "get_render_observation", "capture_render_screenshot", "run_ui_scenario",
      "save_visual_baseline", "compare_visual_baseline", "list_visual_baselines",
    ]
    assert.deepEqual(required.filter((name) => !names.has(name)), [], "all Host capabilities must be discoverable through tools/list")
  } finally {
    await transport.terminateSession().catch(() => undefined)
    await client.close()
    await host.close()
  }
})

test("public session preview reads unsaved UAM and bytes at one revision and expires on edits/close", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "maker-session-preview-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const document = new Document()
  document.getRoot().setProjectId("preview")
  document.createPackage("Main").setId("MAIN0001").addResource(document.createComponent("Main").setId("ROOT0001").setSize(200, 100)
    .addChild(document.createGTextField("label").setId("TEXT0001").setText("Before")))
  document.createPackage("Shared").setId("SHARED01").addResource(document.createImageResource("Icon").setId("ICON0001").setFileName("Icon.png").setWidth(1).setHeight(1))
  const project = liftDocumentToUamProject(document)
  const png = (color: string) => new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><path fill="${color}" d="M0 0h1v1H0z"/></svg>`).render().asPng()
  const before = png("red"), after = png("blue")
  Object.assign(project.packages[1].resources[0], { sourceBytes: Buffer.from(before).toString("base64") })
  const runtime = new BackendRuntime()
  const host = await startMakerHost({ port: 0, runtime, dataDir: root })
  const headers = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" }
  const client = new Client({ name: "session-preview-test", version: "1" })
  const transport = new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), { requestInit: { headers } })
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args })
    return result.structuredContent as any
  }
  const backend = async (method: string, args: Record<string, unknown>) => (await call(`openfairygui_backend_${method}`, args)).backendResult
  const read = (url: string) => fetch(`${host.origin}${url}`, { headers })
  const preview = (revision: number) => call("open_session_preview", { sessionId: "test-session", expectedRevision: revision })
  const selector = { packageId: "MAIN0001", componentResourceId: "ROOT0001", displayNodeId: "TEXT0001" }
  try {
    await client.connect(transport)
    assert.equal((await backend("open_project_session", { project, sessionId: "test-session" })).ok, true)
    const first = await preview(0)
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.project.sourceOwner, "session")
    const base = `/api/projects/${first.project.projectId}`
    const oldQuery = `sourceRevision=${first.project.sourceRevision}`
    assert.equal((await fetch(`${host.origin}${base}/session-state?${oldQuery}`)).status, 401)
    assert.equal((await read(`${base}/source-index`)).status, 404, "session source must not fall back to files")
    const state = (await (await read(`${base}/session-state?${oldQuery}`)).json()).state
    assert.equal(state.revision, 0)
    assert.equal(state.project.packages[1].resources[0].sourceBytes, undefined)
    assert.deepEqual([...new Uint8Array(await (await read(`${base}/resource-bytes?${oldQuery}&packageId=SHARED01&resourceId=ICON0001`)).arrayBuffer())], [...before])
    const failedBytes = await read(`${base}/resource-bytes?${oldQuery}&packageId=MAIN0001&resourceId=ROOT0001`)
    assert.equal(failedBytes.status, 409)
    assert.equal((await failedBytes.json()).backendError.code, "session_read_failed")
    const registered = await fetch(`${host.origin}/api/renderers`, { method: "POST", headers, body: JSON.stringify({
      projectId: first.project.projectId, sourceRevision: first.project.sourceRevision, protocolVersion: VIEWER_PROTOCOL_VERSION,
      catalog: { schemaVersion: 1, source: { projectId: "preview" }, packages: [{ packageId: "MAIN0001", packageName: "Main", components: [{ id: "ROOT0001", name: "Main" }] }] },
    }) })
    assert.equal(registered.status, 201, await registered.clone().text())
    const renderer = (await registered.json()).session
    const edit = await backend("apply_transaction", { sessionId: "test-session", expectedRevision: 0, operations: [
      { kind: "setDisplayNodeProps", selector, props: { text: "After" } },
      { kind: "replaceResourceBytes", selector: { packageId: "SHARED01", resourceId: "ICON0001" }, sourceBytes: Buffer.from(after).toString("base64") },
    ] })
    assert.equal(edit.ok, true, JSON.stringify(edit))
    assert.equal((await read(`/api/render-sessions/${renderer.renderSessionId}`)).status, 404)
    assert.equal((await read(`${base}/session-state?${oldQuery}`)).status, 409)
    assert.equal((await read(`${base}/resource-bytes?${oldQuery}&packageId=SHARED01&resourceId=ICON0001`)).status, 409)
    assert.equal((await preview(0)).error.code, "stale_read")
    const queried = await backend("query_entity", { sessionId: "test-session", target: { kind: "displayNode", selector } })
    assert.equal(queried.data.revision, 1)
    assert.equal(queried.data.entity.properties.text, "After")
    const second = await preview(1)
    assert.equal(second.project.backendSession.dirty, true)
    assert.notEqual(second.project.sourceRevision, first.project.sourceRevision)
    assert.equal(second.project.projectId, first.project.projectId)
    assert.equal((await preview(1)).project.sourceRevision, second.project.sourceRevision)
    const nextQuery = `sourceRevision=${second.project.sourceRevision}`
    assert.deepEqual([...new Uint8Array(await (await read(`${base}/resource-bytes?${nextQuery}&packageId=SHARED01&resourceId=ICON0001`)).arrayBuffer())], [...after])
    // SDK callers bypass the MCP tracking proxy; public read CAS must still prevent mixed revisions.
    assert.equal((await runtime.applyTransaction({ sessionId: "test-session", expectedRevision: 1, operations: [{ kind: "addBranch", branch: "external" }] })).ok, true)
    const stale = await read(`${base}/session-state?${nextQuery}`)
    assert.equal(stale.status, 409)
    assert.equal((await stale.json()).backendError.code, "stale_read")
    assert.equal((await preview(2)).ok, true)
    assert.equal((await backend("close_session", { sessionId: "test-session" })).ok, true)
    assert.equal((await read(base)).status, 404)
    assert.equal((await backend("open_project_session", { project, sessionId: "test-session" })).ok, true)
    const reopened = await preview(0)
    assert.notEqual(reopened.project.projectId, first.project.projectId)
    assert.notEqual(reopened.project.sourceRevision, first.project.sourceRevision)
  } finally {
    await backend("close_session", { sessionId: "test-session" }).catch(() => undefined)
    await transport.terminateSession().catch(() => undefined)
    await client.close()
    await host.close()
  }
})

test("session preview aligns browser Viewer and Host resource budgets above 1 MiB (32 MiB)", async (t) => {
  assert.equal(MAKER_SESSION_READ_LIMITS.modelMaxBytes, 32 * 1024 * 1024)
  assert.equal(MAKER_SESSION_READ_LIMITS.resourceMaxBytes, 32 * 1024 * 1024)

  const root = await mkdtemp(path.join(tmpdir(), "maker-session-large-asset-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const document = new Document()
  document.getRoot().setProjectId("large-asset-preview")
  const mainPkg = document.createPackage("Main").setId("MAIN0001")
  const misc = document.createMiscResource("LargeAtlas").setId("MISC0001").setFile("large.bin")
  mainPkg.addResource(misc)
  mainPkg.addResource(document.createComponent("Root").setId("ROOT0001").setSize(100, 100))

  // 1.5 MiB payload: strictly exceeds upstream default 1 MiB resourceBytes, within Maker's 32 MiB shared budget.
  const largePayload = new Uint8Array(1_572_864)
  for (let i = 0; i < largePayload.length; i += 4096) largePayload[i] = (i >> 12) & 0xff
  const project = liftDocumentToUamProject(document)
  Object.assign(project.packages[0].resources[0], { sourceBytes: largePayload })

  const host = await startMakerHost({ port: 0, dataDir: root })
  const headers = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" }
  const client = new Client({ name: "large-asset-preview-test", version: "1" })
  const transport = new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), { requestInit: { headers } })
  const originalFetch = globalThis.fetch
  try {
    await client.connect(transport)
    const opened = await client.callTool({
      name: "openfairygui_backend_open_project_session",
      arguments: {
        sessionId: "large-asset-session",
        project: {
          ...project,
          packages: project.packages.map((pkg) => ({
            ...pkg,
            resources: pkg.resources.map((res) => (
              res.kind === "misc" ? { ...res, sourceBytes: Buffer.from(largePayload).toString("base64") } : res
            )),
          })),
        },
      },
    })
    assert.equal((opened.structuredContent as { backendResult: { ok: boolean } }).backendResult.ok, true)

    const preview = await client.callTool({
      name: "open_session_preview",
      arguments: { sessionId: "large-asset-session", expectedRevision: 0 },
    })
    const previewBody = preview.structuredContent as { ok: boolean; project: Parameters<typeof readViewerProject>[0] }
    assert.equal(previewBody.ok, true)

    globalThis.fetch = (input, init) => {
      const url = typeof input === "string" ? (input.startsWith("/") ? `${host.origin}${input}` : input) : input
      const mergedHeaders = new Headers(init?.headers)
      mergedHeaders.set("Authorization", `Bearer ${host.token}`)
      return originalFetch(url, { ...init, headers: mergedHeaders })
    }
    const bundle = await readViewerProject(previewBody.project)
    assert.ok(bundle.readAssetBytes)
    const fetched = await bundle.readAssetBytes("MAIN0001", "MISC0001", new AbortController().signal)
    assert.equal(fetched.byteLength, largePayload.byteLength)
    assert.equal(fetched[0], largePayload[0])
    assert.equal(fetched[4096], largePayload[4096])
  } finally {
    globalThis.fetch = originalFetch
    await client.callTool({ name: "openfairygui_backend_close_session", arguments: { sessionId: "large-asset-session" } }).catch(() => undefined)
    await transport.terminateSession().catch(() => undefined)
    await client.close()
    await host.close()
  }
})
