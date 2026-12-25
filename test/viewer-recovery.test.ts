import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { BackendRuntime } from "@openfairygui/backend"
import { Document, ProjectType, liftDocumentToUamProject } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"

import type { HeadlessBrowserInstance, HeadlessPage } from "../src/server/headless-browser"
import { startMakerHost } from "../src/server/index"
import { ViewerRenderBroker } from "../src/server/viewer"
import { VIEWER_PROTOCOL_VERSION } from "../src/viewer-protocol"
import { isHostHeadlessBrowser, RendererRequestError, sendRenderCommand } from "../src/web/lib/api"
import { brokerRendered, createRenderSessionClient } from "../src/web/lib/render-session"
import { startRendererDelivery } from "../src/web/lib/renderer-delivery"
import { classifyViewerDeliveryError, readViewerProject } from "../src/web/lib/viewer"

class FakePage {
  closed = false
  private readonly closeListeners: Array<() => void> = []

  constructor(private readonly onGoto?: (url: string, page: FakePage) => Promise<void> | void) {}

  isClosed() { return this.closed }

  once(event: string, listener: () => void) {
    if (event === "close") this.closeListeners.push(listener)
    return this as unknown as HeadlessPage
  }

  async goto(url: string) {
    await this.onGoto?.(url, this)
    return null
  }

  async close() {
    if (this.closed) return
    this.closed = true
    for (const listener of this.closeListeners.splice(0)) listener()
  }
}

function createFakeLauncher(onGoto?: (url: string, page: FakePage) => Promise<void> | void) {
  const pages: FakePage[] = []
  const launchBrowser = async (): Promise<HeadlessBrowserInstance> => ({
    browser: {
      async close() {
        await Promise.all(pages.map((page) => page.close()))
      },
    },
    context: {
      async addCookies() {},
      async newPage() {
        const page = new FakePage(onGoto)
        pages.push(page)
        return page as unknown as HeadlessPage
      },
    },
  })
  return { launchBrowser, pages }
}

test("desktopMode disables clean backend session idle expiry while CLI mode retains default TTL", async (t) => {
  const desktopDir = await mkdtemp(path.join(tmpdir(), "maker-desktop-idle-"))
  const cliDir = await mkdtemp(path.join(tmpdir(), "maker-cli-idle-"))
  t.after(() => Promise.all([
    rm(desktopDir, { recursive: true, force: true }),
    rm(cliDir, { recursive: true, force: true }),
  ]))

  const readCapabilities = async (host: Awaited<ReturnType<typeof startMakerHost>>) => {
    const client = new Client({ name: "idle-check", version: "1" })
    const transport = new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${host.token}` } },
    })
    try {
      await client.connect(transport)
      const result = await client.callTool({ name: "openfairygui_backend_get_capabilities", arguments: {} }) as CallToolResult
      const text = result.content.find((content) => content.type === "text")
      const parsed = (result.structuredContent ?? (text?.type === "text" ? JSON.parse(text.text) : undefined)) as any
      return parsed.backendResult.data
    } finally {
      await transport.terminateSession().catch(() => undefined)
      await client.close()
    }
  }

  const desktopHost = await startMakerHost({ port: 0, dataDir: desktopDir, desktopMode: true })
  const cliHost = await startMakerHost({ port: 0, dataDir: cliDir, desktopMode: false })
  try {
    const desktopCaps = await readCapabilities(desktopHost)
    const cliCaps = await readCapabilities(cliHost)
    assert.equal(desktopCaps.runtime.idleSessionTimeoutMs, 0)
    assert.ok(cliCaps.runtime.idleSessionTimeoutMs > 0)
  } finally {
    await desktopHost.close()
    await cliHost.close()
  }
})

test("ViewerRenderBroker protects a live interactive renderer from late headless replacement on the same revision", () => {
  const project = { projectId: "project_demo", sourceRevision: "a".repeat(64), viewerUrl: "http://127.0.0.1/viewer" }
  const broker = new ViewerRenderBroker(() => project)
  try {
    const interactive = broker.registerRenderer(
      { projectId: project.projectId, sourceRevision: project.sourceRevision, protocolVersion: VIEWER_PROTOCOL_VERSION },
      { rendererKind: "interactive" },
    )!
    assert.equal(broker.getSessionRendererKind(interactive.renderSessionId), "interactive")

    // Late headless renderer on the same revision must NOT displace the interactive renderer.
    const lateHeadless = broker.registerRenderer(
      { projectId: project.projectId, sourceRevision: project.sourceRevision, protocolVersion: VIEWER_PROTOCOL_VERSION },
      { rendererKind: "headless" },
    )
    assert.equal(lateHeadless, null)
    assert.ok(broker.getSession(interactive.renderSessionId), "interactive renderer must remain connected")

    // Another interactive renderer CAN still replace the existing interactive renderer.
    const secondInteractive = broker.registerRenderer(
      { projectId: project.projectId, sourceRevision: project.sourceRevision, protocolVersion: VIEWER_PROTOCOL_VERSION },
      { rendererKind: "interactive" },
    )!
    assert.equal(broker.getSession(interactive.renderSessionId), null)
    assert.match(broker.getSessionError(interactive.renderSessionId), /renderer_replaced/)
    assert.ok(broker.getSession(secondInteractive.renderSessionId))

    // Once interactive disconnects, headless can connect and later be replaced by interactive.
    broker.disconnectRenderer(secondInteractive.renderSessionId)
    const headless = broker.registerRenderer(
      { projectId: project.projectId, sourceRevision: project.sourceRevision, protocolVersion: VIEWER_PROTOCOL_VERSION },
      { rendererKind: "headless" },
    )!
    assert.equal(broker.getSessionRendererKind(headless.renderSessionId), "headless")
    const humanTakeover = broker.registerRenderer(
      { projectId: project.projectId, sourceRevision: project.sourceRevision, protocolVersion: VIEWER_PROTOCOL_VERSION },
      { rendererKind: "interactive" },
    )!
    assert.equal(broker.getSession(headless.renderSessionId), null)
    assert.ok(broker.getSession(humanTakeover.renderSessionId))
  } finally {
    broker.close()
  }
})

test("Host ensureRenderer waits briefly for interactive hot-swap before spawning headless, and never binds headless to an interactive session", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "maker-interactive-hotswap-"))
  t.after(() => rm(root, { recursive: true, force: true }))

  const runtime = new BackendRuntime()
  let hostOrigin = ""
  let hostToken = ""
  let blockHeadlessGoto = false
  let enteredHeadlessGoto!: () => void
  let headlessGotoEntered = new Promise<void>((resolve) => { enteredHeadlessGoto = resolve })
  let releaseHeadlessGoto!: () => void
  let headlessGotoGate = new Promise<void>((resolve) => { releaseHeadlessGoto = resolve })

  const launcher = createFakeLauncher(async (url) => {
    if (blockHeadlessGoto) {
      enteredHeadlessGoto()
      await headlessGotoGate
      return
    }
    const headers = {
      Authorization: `Bearer ${hostToken}`,
      "Content-Type": "application/json",
      "X-Maker-Renderer-Kind": "headless",
    }
    const match = /^\/projects\/([^/]+)\/viewer$/.exec(new URL(url).pathname)
    if (!match) return
    const projectId = decodeURIComponent(match[1])
    const { project } = await fetch(`${hostOrigin}/api/projects/${projectId}`, { headers }).then((r) => r.json()) as { project: { sourceRevision: string } }
    await fetch(`${hostOrigin}/api/renderers`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        projectId,
        sourceRevision: project.sourceRevision,
        protocolVersion: VIEWER_PROTOCOL_VERSION,
        catalog: { schemaVersion: 1, source: { projectId: "hotswap-race" }, packages: [{ packageId: "MAIN0001", packageName: "Main", components: [{ id: "ROOT0001", name: "Main" }] }] },
      }),
    })
  })

  const host = await startMakerHost({
    port: 0,
    runtime,
    dataDir: root,
    desktopMode: true,
    headless: { maxPages: 2, idleTtlMs: 60_000, launchBrowser: launcher.launchBrowser },
  })
  hostOrigin = host.origin
  hostToken = host.token
  const authHeaders = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" }
  const client = new Client({ name: "hotswap-race-test", version: "1" })
  const transport = new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), { requestInit: { headers: authHeaders } })
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }) as CallToolResult
    const text = result.content.find((content) => content.type === "text")
    return (result.structuredContent ?? (text?.type === "text" ? JSON.parse(text.text) : undefined)) as any
  }
  const registerInteractive = async (projectId: string) => {
    const { project } = await fetch(`${host.origin}/api/projects/${projectId}`, { headers: authHeaders }).then((r) => r.json()) as {
      project: { sourceRevision: string }
    }
    const response = await fetch(`${host.origin}/api/renderers`, {
      method: "POST",
      headers: { ...authHeaders, "X-Maker-Renderer-Kind": "interactive" },
      body: JSON.stringify({
        projectId,
        sourceRevision: project.sourceRevision,
        protocolVersion: VIEWER_PROTOCOL_VERSION,
        catalog: { schemaVersion: 1, source: { projectId: "hotswap-race" }, packages: [{ packageId: "MAIN0001", packageName: "Main", components: [{ id: "ROOT0001", name: "Main" }] }] },
      }),
    })
    assert.equal(response.status, 201, await response.clone().text())
    return (await response.json()).session as { renderSessionId: string; sourceRevision: string }
  }

  try {
    await client.connect(transport)
    const doc = new Document()
    doc.getRoot().setProjectId("hotswap-race")
    doc.createPackage("Main").setId("MAIN0001").addResource(
      doc.createComponent("Main").setId("ROOT0001").setSize(200, 100)
        .addChild(doc.createGTextField("label").setId("TEXT0001").setText("V0")),
    )
    const opened = await call("openfairygui_backend_open_project_session", { project: liftDocumentToUamProject(doc), sessionId: "s1" })
    assert.equal(opened.backendResult.ok, true)
    const preview = await call("open_session_preview", { sessionId: "s1", expectedRevision: 0 })
    assert.equal(preview.ok, true)
    const projectId = preview.project.projectId as string

    // 1. Desktop Studio registers an interactive session on rev 0.
    const s0 = await registerInteractive(projectId)

    // 2. AI edits the session (invalidating s0) and immediately asks for components while Desktop Studio hot-swaps 80ms later.
    const edited = await call("openfairygui_backend_apply_transaction", {
      sessionId: "s1",
      expectedRevision: 0,
      operations: [{ kind: "setDisplayNodeProps", selector: { packageId: "MAIN0001", componentResourceId: "ROOT0001", displayNodeId: "TEXT0001" }, props: { text: "V1" } }],
    })
    assert.equal(edited.backendResult.ok, true)
    assert.equal((await fetch(`${host.origin}/api/render-sessions/${s0.renderSessionId}`, { headers: authHeaders })).status, 404)

    const listPromise = call("list_viewer_components", { projectId })
    await sleep(80)
    const s1 = await registerInteractive(projectId)
    const listed = await listPromise
    assert.equal(listed.projects[0].browserRequired, false)
    assert.equal(listed.projects[0].renderSession.renderSessionId, s1.renderSessionId)
    assert.equal(launcher.pages.length, 0, "ensureRenderer must reuse hot-swapped interactive renderer without launching headless")

    // 3. If headless IS launched (e.g. after interactive disconnected) and interactive connects while headless is booting,
    // ensureRenderer must close the redundant headless page and never bind it to the interactive session.
    await fetch(`${host.origin}/api/render-sessions/${s1.renderSessionId}`, { method: "DELETE", headers: authHeaders })
    blockHeadlessGoto = true
    const listDuringHeadless = call("list_viewer_components", { projectId })
    await headlessGotoEntered
    assert.equal(launcher.pages.length, 1)
    const s2 = await registerInteractive(projectId)
    releaseHeadlessGoto()
    const listed2 = await listDuringHeadless
    assert.equal(listed2.projects[0].renderSession.renderSessionId, s2.renderSessionId)
    await sleep(50)
    assert.equal(launcher.pages[0].closed, true, "redundant headless page must be closed once interactive connects")
    assert.equal((await fetch(`${host.origin}/api/render-sessions/${s2.renderSessionId}`, { headers: authHeaders })).status, 200, "closing redundant headless page must not disconnect interactive renderer")
  } finally {
    await transport.terminateSession().catch(() => undefined)
    await client.close()
    await host.close()
  }
})

test("classifyViewerDeliveryError and isHostHeadlessBrowser distinguish recoverable invalidation from fatal failures", () => {
  assert.equal(
    classifyViewerDeliveryError(new Error("Renderer 交付已停止：Project source changed or was removed. Reopen Viewer for the current revision.。请刷新页面重新连接；旧会话不会自动重放。")),
    "source_revision_changed",
  )
  assert.equal(
    classifyViewerDeliveryError(new Error("Renderer 交付已停止：The render source revision changed.。请刷新页面重新连接；旧会话不会自动重放。")),
    "source_revision_changed",
  )
  assert.equal(
    classifyViewerDeliveryError(new Error("session_preview_stale: refresh the preview")),
    "source_revision_changed",
  )
  assert.equal(
    classifyViewerDeliveryError(new RendererRequestError("Render source not found", 404)),
    "source_revision_changed",
  )
  assert.equal(
    classifyViewerDeliveryError(new RendererRequestError("Render session not found", 404)),
    "source_revision_changed",
  )
  assert.equal(
    classifyViewerDeliveryError(new RendererRequestError("Renderer request failed: 404", 404)),
    "source_revision_changed",
  )
  assert.equal(
    classifyViewerDeliveryError(new Error("Renderer 交付已停止：Renderer session expired. Reopen Viewer or Player.。请刷新页面重新连接；旧会话不会自动重放。")),
    "session_expired",
  )
  assert.equal(
    classifyViewerDeliveryError(new Error("Renderer 交付已停止：renderer_replaced: A newer Viewer renderer replaced this render session.。请刷新页面重新连接；旧会话不会自动重放。")),
    "fatal",
  )
  assert.equal(
    classifyViewerDeliveryError(new Error("Renderer 交付已停止：Renderer disconnected. Reopen Viewer or Player to start a new session.。请刷新页面重新连接；旧会话不会自动重放。")),
    "fatal",
  )
  assert.equal(
    classifyViewerDeliveryError(new Error("Renderer 交付已停止：render_command_timeout: Viewer renderer did not answer within 30 seconds")),
    "fatal",
  )

  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator")
  try {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "Mozilla/5.0 FairyGUIMakerHeadless/1" } })
    assert.equal(isHostHeadlessBrowser(), true)
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "Mozilla/5.0 Chrome/130.0.0.0" } })
    assert.equal(isHostHeadlessBrowser(), false)
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator)
    else Reflect.deleteProperty(globalThis, "navigator")
  }
})

test("readViewerProject retries transient 409 session_preview_stale and converges to the latest revision", async (t) => {
  const doc = new Document()
  doc.getRoot().setProjectId("retry-proj").setProjectType(ProjectType.LayaBox)
  doc.createPackage("Main").setId("MAIN0001").addResource(doc.createComponent("Main").setId("ROOT0001").setSize(100, 100))
  const uam = liftDocumentToUamProject(doc)
  const rev1 = "1".repeat(64)
  const rev2 = "2".repeat(64)
  const bindingId = randomUUID()
  let projectReads = 0
  let stateReads = 0

  t.mock.method(globalThis, "fetch", async (url: string | URL) => {
    const target = new URL(String(url), "http://localhost")
    if (target.pathname === "/api/projects/project_retry") {
      projectReads += 1
      const rev = projectReads === 1 ? rev1 : rev2
      const backendRev = projectReads === 1 ? 0 : 1
      return Response.json({
        project: {
          projectId: "project_retry",
          bindingId,
          fairyguiProjectId: "retry-proj",
          fairyPath: "Retry.fairy",
          name: "Retry",
          directoryName: "Retry",
          revision: backendRev + 1,
          sourceRevision: rev,
          sourceOwner: "session",
          access: "read-only",
          status: "ready",
          viewerUrl: "http://localhost/projects/project_retry/viewer",
          assetManagerUrl: "http://localhost/projects/project_retry/assets",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          backendSession: { sessionId: "s1", revision: backendRev, lastSavedRevision: 0, dirty: backendRev > 0 },
        },
      })
    }
    if (target.pathname === "/api/projects/project_retry/session-state") {
      stateReads += 1
      if (target.searchParams.get("sourceRevision") === rev1) {
        return Response.json({ error: "session_preview_stale: refresh the preview" }, { status: 409 })
      }
      return Response.json({
        state: {
          sessionId: "s1",
          revision: 1,
          lastSavedRevision: 0,
          dirty: true,
          readComplete: true,
          uamFidelity: "full",
          readDiagnostics: [],
          project: uam,
        },
      })
    }
    return Response.json({ error: `unexpected ${target.pathname}` }, { status: 404 })
  })

  const bundle = await readViewerProject({
    projectId: "project_retry",
    bindingId,
    fairyguiProjectId: "retry-proj",
    fairyPath: "Retry.fairy",
    sourceOwner: "session",
    sourceRevision: rev1,
  })
  assert.equal(projectReads, 2)
  assert.equal(stateReads, 2)
  assert.equal(bundle.sourceRevision, rev2)
  assert.equal(bundle.backendSession?.revision, 1)
})

test("Desktop Studio delivery invalidation on patchNode preserves RendererRequestError cause and recovers cleanly onto the new revision", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "maker-desktop-e2e-recover-"))
  const projectDir = path.join(root, "proj")
  const dataDir = path.join(root, "data")
  await mkdir(projectDir, { recursive: true })
  t.after(() => rm(root, { recursive: true, force: true }))

  const doc = new Document()
  doc.getRoot().setProjectId("RECOVER01").setProjectType(ProjectType.LayaBox)
  const pkg = doc.createPackage("Main").setId("MAIN0001")
  pkg.addResource(
    doc.createComponent("Panel").setId("COMP0001").setExported(true).setSize(300, 200)
      .addChild(doc.createGTextField("title").setId("n1").setText("Initial").setXY(10, 20)),
  )
  await new NodeIO().writeProject(doc, path.join(projectDir, "Recover.fairy"))

  const host = await startMakerHost({ port: 0, dataDir, desktopMode: true })
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() })
  const nativeFetch = globalThis.fetch
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const resolved = raw.startsWith("/") ? `${host.origin}${raw}` : raw
    const headers = new Headers(init?.headers)
    headers.set("Authorization", `Bearer ${host.token}`)
    return nativeFetch(resolved, { ...init, headers })
  })
  const lifetime = new AbortController()
  t.after(async () => {
    lifetime.abort()
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow)
    else Reflect.deleteProperty(globalThis, "window")
    await host.close()
  })

  const opened = await host.desktop.openProject(projectDir)
  const bundle0 = await readViewerProject(opened.project)
  const errors: Error[] = []
  const delivery0 = await startRendererDelivery(
    async (signal) => {
      const res = await fetch("/api/renderers", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Maker-Renderer-Kind": "interactive" },
        body: JSON.stringify({
          projectId: opened.project.projectId,
          sourceRevision: bundle0.sourceRevision,
          protocolVersion: VIEWER_PROTOCOL_VERSION,
          catalog: bundle0.catalog,
        }),
        signal,
      })
      assert.equal(res.status, 201)
      return await res.json()
    },
    { setInteractionHandler() {} },
    async () => ({ runtimeEventSeq: 0 }),
    (error) => errors.push(error),
    lifetime.signal,
  )

  // Wait briefly so delivery0 has an open long-poll sitting on the broker, then mutate the node via desktop.patchNode.
  await sleep(30)
  const patched = await host.desktop.patchNode({
    sessionId: opened.session.sessionId,
    expectedRevision: opened.session.revision,
    packageId: "MAIN0001",
    componentId: "COMP0001",
    displayNodeId: "n1",
    targetPath: "n1",
    patch: { x: 42 },
  })
  assert.equal(patched.ok, true)

  for (let i = 0; i < 100 && errors.length === 0; i += 1) await sleep(10)
  assert.equal(errors.length, 1)
  assert.equal(classifyViewerDeliveryError(errors[0]), "source_revision_changed")
  assert.ok(errors[0].cause instanceof RendererRequestError)
  assert.equal(errors[0].cause.status, 404)

  // Recovery flow: fetch fresh summary + readViewerProject + register a fresh delivery on the new revision.
  const fresh = await host.desktop.getProjectSummary(opened.project.projectId)
  assert.ok(fresh)
  assert.notEqual(fresh.project.sourceRevision, opened.project.sourceRevision)
  const bundle1 = await readViewerProject(fresh.project)
  assert.equal(bundle1.sourceRevision, fresh.project.sourceRevision)
  const delivery1 = await startRendererDelivery(
    async (signal) => {
      const res = await fetch("/api/renderers", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Maker-Renderer-Kind": "interactive" },
        body: JSON.stringify({
          projectId: fresh.project.projectId,
          sourceRevision: bundle1.sourceRevision,
          protocolVersion: VIEWER_PROTOCOL_VERSION,
          catalog: bundle1.catalog,
        }),
        signal,
      })
      assert.equal(res.status, 201)
      return await res.json()
    },
    { setInteractionHandler() {} },
    async () => ({ runtimeEventSeq: 0 }),
    (error) => assert.fail(`Recovered delivery must stay alive: ${error.message}`),
    lifetime.signal,
  )
  assert.notEqual(delivery1.renderSessionId, delivery0.renderSessionId)
  delivery1.stop()
})

test("sendRenderCommand rethrows AbortError instead of fabricating Renderer request failed: 404 when aborted during 404 body read", async (t) => {
  const controller = new AbortController()
  t.mock.method(globalThis, "fetch", async () => ({
    ok: false,
    status: 404,
    async json() {
      controller.abort(new DOMException("The operation was aborted.", "AbortError"))
      throw new DOMException("The operation was aborted.", "AbortError")
    },
  } as unknown as Response))

  await assert.rejects(
    sendRenderCommand(
      "render_aborted",
      { kind: "view", requestId: randomUUID(), expectedViewStateVersion: 0, payload: { zoom: 1 } },
      controller.signal,
    ),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  )
})

test("rapid 12-revision mutation burst converges cleanly to the latest revision without exhausting recovery", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "maker-desktop-burst-"))
  const projectDir = path.join(root, "proj")
  const dataDir = path.join(root, "data")
  await mkdir(projectDir, { recursive: true })
  t.after(() => rm(root, { recursive: true, force: true }))

  const doc = new Document()
  doc.getRoot().setProjectId("BURST0001").setProjectType(ProjectType.LayaBox)
  doc.createPackage("Main").setId("MAIN0001").addResource(
    doc.createComponent("Panel").setId("COMP0001").setExported(true).setSize(300, 200)
      .addChild(doc.createGTextField("title").setId("n1").setText("V0").setXY(0, 0)),
  )
  await new NodeIO().writeProject(doc, path.join(projectDir, "Burst.fairy"))

  const host = await startMakerHost({ port: 0, dataDir, desktopMode: true })
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() })
  const nativeFetch = globalThis.fetch
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const resolved = raw.startsWith("/") ? `${host.origin}${raw}` : raw
    const headers = new Headers(init?.headers)
    headers.set("Authorization", `Bearer ${host.token}`)
    return nativeFetch(resolved, { ...init, headers })
  })
  const lifetime = new AbortController()
  t.after(async () => {
    lifetime.abort()
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow)
    else Reflect.deleteProperty(globalThis, "window")
    await host.close()
  })

  const opened = await host.desktop.openProject(projectDir)
  let currentRev = opened.session.revision
  for (let i = 1; i <= 12; i += 1) {
    const patched = await host.desktop.patchNode({
      sessionId: opened.session.sessionId,
      expectedRevision: currentRev,
      packageId: "MAIN0001",
      componentId: "COMP0001",
      displayNodeId: "n1",
      targetPath: "n1",
      patch: { x: i * 10 },
    })
    assert.equal(patched.ok, true)
    if (patched.ok) currentRev = patched.revision
  }

  const fresh = await host.desktop.getProjectSummary(opened.project.projectId)
  assert.ok(fresh)
  assert.equal(fresh.session.revision, 12)
  const bundle = await readViewerProject(fresh.project)
  assert.equal(bundle.sourceRevision, fresh.project.sourceRevision)
  const delivery = await startRendererDelivery(
    async (signal) => {
      const res = await fetch("/api/renderers", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Maker-Renderer-Kind": "interactive" },
        body: JSON.stringify({
          projectId: fresh.project.projectId,
          sourceRevision: bundle.sourceRevision,
          protocolVersion: VIEWER_PROTOCOL_VERSION,
          catalog: bundle.catalog,
        }),
        signal,
      })
      assert.equal(res.status, 201)
      return await res.json()
    },
    { setInteractionHandler() {} },
    async () => ({ runtimeEventSeq: 0 }),
    (error) => assert.fail(`Final delivery must stay connected: ${error.message}`),
    lifetime.signal,
  )
  assert.ok(delivery.renderSessionId)
  delivery.stop()
})

test("brokerRendered and createRenderSessionClient preserve controllers across interaction observation refreshes", async (t) => {
  const makeController = (selectedIndex: number) => ({
    targetId: "root",
    name: "screen",
    selectedIndex,
    pageId: String(selectedIndex),
    pageName: `page_${selectedIndex}`,
    pages: [
      { id: "0", name: "page_0" },
      { id: "1", name: "page_1" },
      { id: "2", name: "page_2" },
    ],
  })
  const baseRendered = {
    packageId: "PKG1",
    componentId: "COMP1",
    packageName: "Main",
    componentName: "MainPanel",
    width: 1920,
    height: 1080,
    transitions: [],
    diagnostics: [],
    objectTree: { id: "root", name: "MainPanel", type: "GComponent", x: 0, y: 0, width: 1920, height: 1080, visible: true },
    controllers: [makeController(0)],
    availableTransitions: [],
  }
  const makeState = (
    stateSeq: number,
    semanticStateVersion: number,
    observation: ReturnType<typeof makeController> | null,
    overrides: Partial<{ sourceRevision: string; rendered: typeof baseRendered }> = {},
  ) => ({
    renderSessionId: "render_test_1",
    sourceRevision: overrides.sourceRevision ?? "rev_1",
    stateSeq,
    stateVersion: semanticStateVersion,
    semanticStateVersion,
    viewStateVersion: 0,
    commandSeq: stateSeq,
    lastAcceptedRuntimeEventSeq: semanticStateVersion,
    rendered: overrides.rendered ?? baseRendered,
    observation: observation
      ? { objectTree: baseRendered.objectTree, controllers: [observation], availableTransitions: [] }
      : null,
    view: { zoom: 1, background: "#202226", width: 1280, height: 720 },
  })

  // Direct brokerRendered fallback must never wipe controllers to [] when observation is null.
  const withoutObservation = brokerRendered(makeState(1, 1, null))
  assert.equal(withoutObservation?.controllers.length, 1)
  assert.equal(withoutObservation?.controllers[0]?.pageId, "0")

  // Simulate two consecutive canvas interactions where the broker clears observation between auto-observe rounds.
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator")
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "Mozilla/5.0 Chrome/130.0.0.0" } })
  let resolveObserve!: (value: Response) => void
  let observeCalls = 0
  t.mock.method(globalThis, "fetch", async () => {
    observeCalls += 1
    return await new Promise<Response>((resolve) => {
      resolveObserve = resolve
    })
  })
  const ac = new AbortController()
  t.after(() => {
    ac.abort()
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator)
    else Reflect.deleteProperty(globalThis, "navigator")
  })

  const emitted: Array<{ pageId: string | undefined; count: number }> = []
  const client = createRenderSessionClient(
    makeState(2, 1, makeController(1)),
    (next) => {
      const r = brokerRendered(next)
      emitted.push({ pageId: r?.controllers[0]?.pageId, count: r?.controllers.length ?? 0 })
    },
    ac.signal,
  )

  // Interaction clears observation in Broker; UI state must keep page "1" (no unmount, no flash back to "0").
  client.accept(makeState(3, 2, null))
  assert.equal(observeCalls, 1)
  assert.deepEqual(emitted, [
    { pageId: "1", count: 1 },
    { pageId: "1", count: 1 },
  ])

  // Auto-observe completes with page "2".
  resolveObserve(new Response(JSON.stringify({
    session: makeState(4, 2, makeController(2)),
    result: { value: {} },
  }), { status: 200, headers: { "Content-Type": "application/json" } }))
  await sleep(10)
  assert.equal(emitted.at(-1)?.pageId, "2")
  assert.equal(emitted.at(-1)?.count, 1)

  // Switching to a different component clears the cached observation from the previous component.
  const otherRendered = {
    ...baseRendered,
    componentId: "COMP2",
    componentName: "HeroSheet",
    controllers: [{ ...makeController(0), name: "heroTab" }],
  }
  client.accept(makeState(5, 3, null, { rendered: otherRendered }))
  assert.equal(brokerRendered(makeState(5, 3, null, { rendered: otherRendered }))?.controllers[0]?.name, "heroTab")
  assert.equal(emitted.at(-1)?.pageId, "0")
})
