import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { BackendRuntime } from "@openfairygui/backend"
import { Document, ProjectType, liftDocumentToUamProject } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"

import { createHeadlessBrowser, type HeadlessBrowserInstance, type HeadlessPage } from "../src/server/headless-browser"
import { startMakerHost } from "../src/server/index"
import { VIEWER_PROTOCOL_VERSION } from "../src/viewer-protocol"

class FakePage {
  closed = false
  gotoUrls: string[] = []
  private readonly closeListeners: Array<() => void> = []

  constructor(private readonly onGoto?: (url: string, page: FakePage) => Promise<void> | void) {}

  isClosed() {
    return this.closed
  }

  once(event: string, listener: () => void) {
    if (event === "close") this.closeListeners.push(listener)
    return this as unknown as HeadlessPage
  }

  async goto(url: string) {
    this.gotoUrls.push(url)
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
  let launches = 0
  let browserCloses = 0
  const pages: FakePage[] = []
  const launchBrowser = async (): Promise<HeadlessBrowserInstance> => {
    launches += 1
    return {
      browser: {
        async close() {
          browserCloses += 1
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
    }
  }
  return {
    launchBrowser,
    pages,
    get launches() { return launches },
    get browserCloses() { return browserCloses },
  }
}

test("createHeadlessBrowser reuses open tabs by default, recreates on reload, and cancels in-flight opens on closePage", async () => {
  let releaseGoto!: () => void
  let blockSecondGoto = false
  const gotoBlocked = new Promise<void>((resolve) => { releaseGoto = resolve })
  let enteredBlockedGoto!: () => void
  const blockedEntered = new Promise<void>((resolve) => { enteredBlockedGoto = resolve })
  const closedUrls: string[] = []
  const launcher = createFakeLauncher(async () => {
    if (!blockSecondGoto) return
    blockSecondGoto = false
    enteredBlockedGoto()
    await gotoBlocked
  })
  const headless = createHeadlessBrowser({
    token: "012345678901234567890123",
    launchBrowser: launcher.launchBrowser,
    onPageClosed: (url) => closedUrls.push(url),
  })
  const url = "http://127.0.0.1:3847/projects/p1/viewer"
  try {
    await headless.open(url)
    await headless.open(url)
    assert.equal(launcher.pages.length, 1)
    assert.equal(headless.hasPage(url), true)

    await headless.open(url, { reload: true })
    assert.equal(launcher.pages.length, 2)
    assert.equal(launcher.pages[0].closed, true)
    assert.equal(launcher.pages[1].closed, false)
    assert.deepEqual(closedUrls, [url])

    // External close clears tracking and notifies once; subsequent closePage is a no-op.
    await launcher.pages[1].close()
    assert.equal(headless.hasPage(url), false)
    await headless.closePage(url)
    assert.deepEqual(closedUrls, [url, url])

    // Cancelling an in-flight open must close the newly created tab instead of leaking it.
    blockSecondGoto = true
    const inFlight = headless.open(url, { reload: true })
    await blockedEntered
    await headless.closePage(url)
    releaseGoto()
    await inFlight
    assert.equal(launcher.pages.length, 3)
    assert.equal(launcher.pages[2].closed, true)
    assert.equal(headless.hasPage(url), false)
    assert.deepEqual(headless.openUrls(), [])
  } finally {
    await headless.close()
  }
})

test("createHeadlessBrowser evicts LRU idle tabs, respects touch/busy, and reclaims idle tabs + browser on prune", async () => {
  let currentTime = 1_000
  const busy = new Set<string>()
  const closedUrls: string[] = []
  const launcher = createFakeLauncher()
  const headless = createHeadlessBrowser({
    token: "012345678901234567890123",
    maxPages: 2,
    idleTtlMs: 60_000,
    now: () => currentTime,
    isBusy: (url) => busy.has(url),
    onPageClosed: (url) => closedUrls.push(url),
    launchBrowser: launcher.launchBrowser,
  })
  const url = (id: string) => `http://127.0.0.1:3847/artifacts/${id}/player`
  try {
    await headless.open(url("a"))
    currentTime += 10_000
    await headless.open(url("b"))
    currentTime += 10_000
    headless.touch(url("a"))

    // B is now older than A, so opening C evicts B.
    await headless.open(url("c"))
    assert.deepEqual(headless.openUrls(), [url("a"), url("c")])
    assert.deepEqual(closedUrls, [url("b")])

    // Busy A is protected; opening D evicts idle C instead.
    busy.add(url("a"))
    currentTime += 10_000
    await headless.open(url("d"))
    assert.deepEqual(headless.openUrls(), [url("a"), url("d")])
    assert.deepEqual(closedUrls, [url("b"), url("c")])

    // Advance past A's TTL (A last touched at 21_000, D opened at 31_000): busy A survives.
    currentTime = 85_000
    await headless.prune()
    assert.deepEqual(headless.openUrls(), [url("a"), url("d")])

    // Once A is no longer busy, prune reclaims A while leaving D open.
    busy.delete(url("a"))
    await headless.prune()
    assert.deepEqual(headless.openUrls(), [url("d")])
    assert.equal(launcher.browserCloses, 0)

    // Advance past D's TTL and browser idle window: prune reclaims D and closes the idle browser.
    currentTime = 100_000
    await headless.prune()
    assert.deepEqual(headless.openUrls(), [])
    assert.equal(launcher.browserCloses, 1)

    // Next open lazily relaunches the browser.
    currentTime = 105_000
    await headless.open(url("e"))
    assert.equal(launcher.launches, 2)
    assert.deepEqual(headless.openUrls(), [url("e")])
  } finally {
    await headless.close()
  }
})

test("Host reloads invalidated session previews, reclaims LRU/replaced headless pages, and prunes idle tabs", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "maker-headless-host-"))
  t.after(() => rm(root, { recursive: true, force: true }))

  let currentTime = 10_000
  const runtime = new BackendRuntime()
  let hostOrigin = ""
  let hostToken = ""
  const registeredByPage = new Map<FakePage, string>()
  const pageByUrl = new Map<string, FakePage[]>()

  const launcher = createFakeLauncher(async (url, page) => {
    pageByUrl.set(url, [...(pageByUrl.get(url) ?? []), page])
    const headers = { Authorization: `Bearer ${hostToken}`, "Content-Type": "application/json" }
    const { pathname } = new URL(url)
    const viewerMatch = /^\/projects\/([^/]+)\/viewer$/.exec(pathname)
    if (viewerMatch) {
      const projectId = decodeURIComponent(viewerMatch[1])
      const { project } = await fetch(`${hostOrigin}/api/projects/${projectId}`, { headers }).then((response) => response.json()) as {
        project: { sourceRevision: string }
      }
      const response = await fetch(`${hostOrigin}/api/renderers`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          projectId,
          sourceRevision: project.sourceRevision,
          protocolVersion: VIEWER_PROTOCOL_VERSION,
          catalog: { schemaVersion: 1, source: { projectId: "headless-unit" }, packages: [{ packageId: "MAIN0001", packageName: "Main", components: [{ id: "ROOT0001", name: "Main" }] }] },
        }),
      })
      assert.equal(response.status, 201, await response.clone().text())
      const { session } = await response.json() as { session: { renderSessionId: string } }
      registeredByPage.set(page, session.renderSessionId)
      return
    }
    const playerMatch = /^\/artifacts\/([^/]+)\/player$/.exec(pathname)
    if (playerMatch) {
      const artifactId = decodeURIComponent(playerMatch[1])
      const { artifact } = await fetch(`${hostOrigin}/api/artifacts/${artifactId}`, { headers }).then((response) => response.json()) as {
        artifact: { digest: string }
      }
      const response = await fetch(`${hostOrigin}/api/renderers`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "player", artifactId, sourceRevision: artifact.digest, protocolVersion: VIEWER_PROTOCOL_VERSION }),
      })
      assert.equal(response.status, 201, await response.clone().text())
      const { session } = await response.json() as { session: { renderSessionId: string } }
      registeredByPage.set(page, session.renderSessionId)
    }
  })

  const host = await startMakerHost({
    port: 0,
    runtime,
    dataDir: root,
    headless: { maxPages: 2, idleTtlMs: 60_000, launchBrowser: launcher.launchBrowser, now: () => currentTime },
  })
  hostOrigin = host.origin
  hostToken = host.token
  const headers = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" }
  const client = new Client({ name: "headless-host-test", version: "1" })
  const transport = new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), { requestInit: { headers } })
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }) as CallToolResult
    const text = result.content.find((content) => content.type === "text")
    return (result.structuredContent ?? (text?.type === "text" ? JSON.parse(text.text) : undefined)) as any
  }
  const importArtifact = async (label: string) => {
    const doc = new Document()
    doc.getRoot().setProjectId(`proj-${label}`).setProjectType(ProjectType.LayaBox)
    const pkg = doc.createPackage("Main").setId("MAIN0001")
    pkg.addResource(doc.createComponent("Main").setId("ROOT0001").setExported(true).setSize(100, 50)
      .addChild(doc.createGTextField("label").setId("TEXT0001").setText(label)))
    const binaryPath = path.join(root, `${label}.fui`)
    await new NodeIO().writeBinary(doc, binaryPath, { compressed: true })
    const bytes = await readFile(binaryPath)
    const created = await fetch(`${host.origin}/api/artifact-imports`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: label, source: { kind: "published-folder" }, files: [{ path: `${label}.fui`, size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") }] }),
    }).then((response) => response.json()) as { importId: string }
    const uploaded = await fetch(`${host.origin}/api/artifact-imports/${created.importId}/files?path=${encodeURIComponent(`${label}.fui`)}`, {
      method: "PUT", headers: { Authorization: `Bearer ${host.token}` }, body: bytes,
    })
    assert.equal(uploaded.ok, true)
    const { artifact } = await fetch(`${host.origin}/api/artifact-imports/${created.importId}/complete`, { method: "POST", headers }).then((response) => response.json()) as {
      artifact: { artifactId: string; digest: string; playerUrl: string }
    }
    return artifact
  }

  try {
    await client.connect(transport)
    const doc = new Document()
    doc.getRoot().setProjectId("headless-unit")
    doc.createPackage("Main").setId("MAIN0001").addResource(doc.createComponent("Main").setId("ROOT0001").setSize(200, 100)
      .addChild(doc.createGTextField("label").setId("TEXT0001").setText("Before")))
    const opened = await call("openfairygui_backend_open_project_session", { project: liftDocumentToUamProject(doc), sessionId: "s1" })
    assert.equal(opened.backendResult.ok, true)

    // 1. Open session preview and trigger headless Viewer connect at revision 0.
    const preview0 = await call("open_session_preview", { sessionId: "s1", expectedRevision: 0 })
    assert.equal(preview0.ok, true)
    const projectId = preview0.project.projectId as string
    const viewerUrl = preview0.project.viewerUrl as string
    const listed0 = await call("list_viewer_components", { projectId })
    assert.equal(listed0.projects[0].browserRequired, false)
    const firstViewerPage = pageByUrl.get(viewerUrl)![0]
    assert.equal(firstViewerPage.closed, false)

    // 2. Editing the session invalidates the preview and closes its headless page; listing again reloads a fresh page.
    const edited = await call("openfairygui_backend_apply_transaction", {
      sessionId: "s1",
      expectedRevision: 0,
      operations: [{ kind: "setDisplayNodeProps", selector: { packageId: "MAIN0001", componentResourceId: "ROOT0001", displayNodeId: "TEXT0001" }, props: { text: "After" } }],
    })
    assert.equal(edited.backendResult.ok, true)
    assert.equal(firstViewerPage.closed, true, "editing a previewed session must close its stale headless tab")

    const listed1 = await call("list_viewer_components", { projectId })
    assert.equal(listed1.projects[0].browserRequired, false)
    assert.notEqual(listed1.projects[0].renderSession.renderSessionId, listed0.projects[0].renderSession.renderSessionId)
    const secondViewerPage = pageByUrl.get(viewerUrl)![1]
    assert.equal(secondViewerPage.closed, false)

    // 3. Closing the Backend session closes the headless preview tab too.
    await call("openfairygui_backend_close_session", { sessionId: "s1" })
    assert.equal(secondViewerPage.closed, true, "closing a Backend session must close its headless preview tab")

    // 4. LRU eviction across 3 Player artifacts under maxPages=2 closes the oldest tab and disconnects its render session.
    const art1 = await importArtifact("a1")
    const art2 = await importArtifact("a2")
    const art3 = await importArtifact("a3")
    const p1 = await call("open_artifact_player", { artifactId: art1.artifactId })
    assert.equal(p1.browserRequired, false)
    currentTime += 5_000
    const p2 = await call("open_artifact_player", { artifactId: art2.artifactId })
    assert.equal(p2.browserRequired, false)
    currentTime += 5_000
    const p3 = await call("open_artifact_player", { artifactId: art3.artifactId })
    assert.equal(p3.browserRequired, false)

    assert.equal(pageByUrl.get(art1.playerUrl)![0].closed, true, "oldest headless Player tab must be evicted at maxPages")
    assert.equal((await fetch(`${host.origin}/api/render-sessions/${p1.renderSession.renderSessionId}`, { headers })).status, 404, "evicting a headless tab must disconnect its render session immediately")
    assert.equal(pageByUrl.get(art2.playerUrl)![0].closed, false)
    assert.equal(pageByUrl.get(art3.playerUrl)![0].closed, false)

    // 5. A real browser taking over the same URL replaces the headless session and closes the superseded headless tab without killing the human session.
    const human = await fetch(`${host.origin}/api/renderers`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "player", artifactId: art2.artifactId, sourceRevision: art2.digest, protocolVersion: VIEWER_PROTOCOL_VERSION }),
    }).then((response) => response.json()) as { session: { renderSessionId: string } }
    assert.equal(pageByUrl.get(art2.playerUrl)![0].closed, true, "headless tab superseded by a real browser must close")
    assert.equal((await fetch(`${host.origin}/api/render-sessions/${human.session.renderSessionId}`, { headers })).status, 200, "real browser session must stay connected")

    // 6. Evicted artifact transparently reopens on demand with a brand-new render session.
    const p1Reopened = await call("open_artifact_player", { artifactId: art1.artifactId })
    assert.equal(p1Reopened.browserRequired, false)
    assert.notEqual(p1Reopened.renderSession.renderSessionId, p1.renderSession.renderSessionId)
    assert.equal(pageByUrl.get(art1.playerUrl)!.length, 2)
    assert.equal(pageByUrl.get(art1.playerUrl)![1].closed, false)

    // 7. Disconnecting the render session while the headless tab had somehow stayed alive still forces a clean reload on next open.
    await fetch(`${host.origin}/api/render-sessions/${p1Reopened.renderSession.renderSessionId}`, { method: "DELETE", headers })
    assert.equal(pageByUrl.get(art1.playerUrl)![1].closed, true)
    const p1Third = await call("open_artifact_player", { artifactId: art1.artifactId })
    assert.equal(p1Third.browserRequired, false)
    assert.equal(pageByUrl.get(art1.playerUrl)!.length, 3)

    // 8. Broker activity touches its headless page so periodic Host pruning reclaims only truly idle tabs.
    const activeUrl = art1.playerUrl
    const idleUrl = art3.playerUrl
    assert.equal(pageByUrl.get(activeUrl)!.at(-1)!.closed, false)
    assert.equal(pageByUrl.get(idleUrl)!.at(-1)!.closed, false)
    currentTime += 40_000
    // Touch art1 via a real broker interaction (empty long-polls must not count as usage).
    const interaction = await fetch(`${host.origin}/api/render-sessions/${p1Third.renderSession.renderSessionId}/interactions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ runtimeEventSeq: 1, targetId: "TEXT0001", event: "click" }),
    })
    assert.equal(interaction.status, 200, await interaction.clone().text())
    currentTime += 30_000
    // Opening a brand-new URL runs prune() first: art3 is 70s idle (>60s) and pruned, while art1 is only 30s idle and survives.
    const art4 = await importArtifact("a4")
    const p4 = await call("open_artifact_player", { artifactId: art4.artifactId })
    assert.equal(p4.browserRequired, false)
    assert.equal(pageByUrl.get(idleUrl)!.at(-1)!.closed, true, "idle headless tab must be pruned past idleTtlMs")
    assert.equal((await fetch(`${host.origin}/api/render-sessions/${p3.renderSession.renderSessionId}`, { headers })).status, 404)
    assert.equal(pageByUrl.get(activeUrl)!.at(-1)!.closed, false, "headless tab touched by broker activity must survive pruning")

    assert.ok(registeredByPage.size >= 7)
  } finally {
    await transport.terminateSession().catch(() => undefined)
    await client.close()
    await host.close()
  }
})
