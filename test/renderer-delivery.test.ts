import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import test, { type TestContext } from "node:test"
import { ViewerRenderBroker, rendererInteractionSchema, rendererResultSchema } from "../src/server/viewer"
import { VIEWER_PROTOCOL_VERSION, type ViewerBrokerCommand, type ViewerInteractionEvent } from "../src/viewer-protocol"
import { startRendererDelivery } from "../src/web/lib/renderer-delivery"
import { createRenderSessionClient } from "../src/web/lib/render-session"

const project = { projectId: "delivery", sourceRevision: "revision", viewerUrl: "http://localhost/viewer" }
const registration = { projectId: project.projectId, sourceRevision: project.sourceRevision, protocolVersion: VIEWER_PROTOCOL_VERSION } as const
const event = (runtimeEventSeq: number): ViewerInteractionEvent => ({ runtimeEventSeq, targetId: "/button", event: "click", data: { selected: true } })
async function until(ready: () => boolean) {
  for (let i = 0; i < 500; i++) { if (ready()) return; await sleep(10) }
  assert.fail("Delivery did not reach the expected state")
}

async function renderer(t: TestContext, options: {
  execute?: (command: ViewerBrokerCommand) => Promise<Record<string, unknown>>
  post?: (path: string, body: string, signal: AbortSignal, accept: () => Response) => Promise<Response>
  duringRegistration?: (emit: (value: ViewerInteractionEvent) => void) => void
} = {}) {
  const broker = new ViewerRenderBroker(() => project)
  const registered = broker.registerRenderer(registration)!
  const lifetime = new AbortController()
  const errors: Error[] = []
  let handler: ((event: ViewerInteractionEvent) => void) | null = null
  const emit = (value: ViewerInteractionEvent) => handler?.(value)
  const windowBefore = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() })
  t.after(() => {
    lifetime.abort()
    broker.close()
    if (windowBefore) Object.defineProperty(globalThis, "window", windowBefore)
    else Reflect.deleteProperty(globalThis, "window")
  })
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const target = new URL(url, "http://localhost")
    const signal = init.signal!
    if (init.method === "DELETE") { broker.disconnectRenderer(registered.renderSessionId); return new Response(null, { status: 204 }) }
    if (target.pathname.endsWith("/commands")) {
      const batch = await broker.readCommands(registered.renderSessionId, Number(target.searchParams.get("after")), signal)
      return batch ? Response.json(batch) : Response.json({ error: "session closed" }, { status: 404 })
    }
    const accept = () => {
      try {
        const body = JSON.parse(init.body as string)
        if (target.pathname.endsWith("/results")) {
          const accepted = broker.submitResult(registered.renderSessionId, rendererResultSchema.parse(body))
          return Response.json({ accepted, commandSeq: body.commandSeq, requestId: body.requestId })
        }
        const session = broker.recordInteraction(registered.renderSessionId, rendererInteractionSchema.parse(body))
        return Response.json({ accepted: !!session, runtimeEventSeq: body.runtimeEventSeq, session })
      } catch (error) { return Response.json({ error: String(error) }, { status: 409 }) }
    }
    return options.post ? options.post(target.pathname, init.body as string, signal, accept) : accept()
  })
  const delivery = await startRendererDelivery(
    async () => { options.duringRegistration?.(emit); return { session: registered } },
    { setInteractionHandler: (value) => { handler = value } },
    async (command) => ({ runtimeEventSeq: command.executionState?.runtimeEventSeq ?? 0, ...await (options.execute?.(command) ?? {}) }),
    (error) => errors.push(error),
    lifetime.signal,
  )
  return { broker, id: registered.renderSessionId, emit, errors, delivery, hasHandler: () => !!handler }
}

test("result retries preserve one execution and exact bytes before acceptance and after lost ACK", async (t) => {
  for (const failed of [false, true]) await t.test(failed ? "failed execution" : "successful mutation", async (t) => {
    let executions = 0
    const posts: string[] = []
    const r = await renderer(t, {
      execute: async () => { executions++; if (failed) throw new Error("partial update failed"); return { selected: true } },
      post: async (_path, body, _signal, accept) => {
        posts.push(body)
        if (posts.length === 1) throw new TypeError("offline before Host")
        const response = accept()
        if (posts.length === 2) throw new TypeError("lost Host ACK")
        return response
      },
    })
    const pending = r.broker.executeForProject(project.projectId, "update", {}, randomUUID())!
    if (failed) await assert.rejects(pending, /partial update failed/)
    else assert.equal((await pending).stateVersion, 1)
    await until(() => posts.length === 3)
    assert.equal(executions, 1)
    assert.equal(new Set(posts).size, 1)
    assert.equal(r.broker.getSession(r.id)?.stateVersion, 1)
    assert.deepEqual(r.errors, [])
  })
})

test("interaction outbox captures registration-time events and retries its head without gaps", async (t) => {
  const seqs: number[] = []
  const r = await renderer(t, {
    duringRegistration: (emit) => { emit(event(1)); emit(event(2)) },
    post: async (_path, body, _signal, accept) => {
      seqs.push(JSON.parse(body).runtimeEventSeq)
      if (seqs.length === 1) return Response.json({ error: "busy" }, { status: 503 })
      const response = accept()
      if (seqs.length === 2) throw new TypeError("ACK lost")
      return response
    },
  })
  r.emit(event(3))
  await until(() => r.broker.getSession(r.id)?.lastAcceptedRuntimeEventSeq === 3)
  assert.deepEqual(seqs, [1, 1, 1, 2, 3])
  assert.equal(r.broker.getSession(r.id)?.stateVersion, 3)
  assert.deepEqual(r.errors, [])
})

test("stop cancels in-flight delivery and never submits a late execution result", async (t) => {
  for (const duringPost of [false, true]) await t.test(duringPost ? "during POST" : "during execution", async (t) => {
    let finish!: (value: Record<string, unknown>) => void
    let started = false
    let posts = 0
    let aborted = false
    const r = await renderer(t, {
      execute: () => { started = true; return duringPost ? Promise.resolve({}) : new Promise((resolve) => { finish = resolve }) },
      post: async (_path, _body, signal) => {
        posts++
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => { aborted = true; reject(signal.reason) }, { once: true }))
      },
    })
    const pending = r.broker.executeForProject(project.projectId, "update", {})!
    const rejected = assert.rejects(pending, /disconnected/)
    await until(() => duringPost ? posts === 1 : started)
    r.delivery.stop()
    if (!duringPost) finish({})
    await rejected
    await sleep(300)
    assert.equal(posts, duringPost ? 1 : 0)
    assert.equal(aborted, duringPost)
    assert.equal(r.hasHandler(), false)
    assert.equal(r.broker.getSession(r.id), null)
    assert.deepEqual(r.errors, [])
  })
})

test("gap, outbox count/bytes overflow, invalid ACK and permanent HTTP failures stop visibly", async (t) => {
  for (const kind of ["gap", "count", "bytes", "event", "ack", "http"] as const) await t.test(kind, async (t) => {
    const r = await renderer(t, {
      post: async () => {
        if (kind === "ack") return Response.json({ accepted: true, runtimeEventSeq: 900 })
        if (kind === "http") return Response.json({ error: "session missing" }, { status: 404 })
        throw new TypeError("offline")
      },
    })
    if (kind === "gap") r.emit(event(2))
    else if (kind === "count") for (let seq = 1; seq <= 257; seq++) r.emit(event(seq))
    else if (kind === "bytes") for (let seq = 1; seq <= 40; seq++) r.emit({ ...event(seq), data: { text: "a".repeat(30_000) } })
    else if (kind === "event") r.emit({ ...event(1), data: { text: "a".repeat(65_536) } })
    else r.emit(event(1))
    await until(() => r.errors.length === 1)
    assert.match(r.errors[0].message, /刷新页面重新连接/)
    assert.equal(r.hasHandler(), false)
    assert.equal(r.broker.getSession(r.id), null)
  })
})

test("stop during registration closes a late session without starting a poll or an execution", async (t) => {
  const target = new EventTarget()
  Object.defineProperty(globalThis, "window", { configurable: true, value: target })
  t.after(() => { Reflect.deleteProperty(globalThis, "window") })
  const requests: string[] = []
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => { requests.push(init.method ?? "GET"); return new Response(null, { status: 204 }) })
  const lifetime = new AbortController()
  let finish!: (value: { session: { renderSessionId: string } }) => void
  const pending = startRendererDelivery(() => new Promise<{ session: { renderSessionId: string } }>((resolve) => { finish = resolve }), { setInteractionHandler() {} }, async () => assert.fail("late execution"), () => assert.fail("late error"), lifetime.signal)
  lifetime.abort()
  finish({ session: { renderSessionId: "late" } })
  await assert.rejects(pending, { name: "AbortError" })
  assert.deepEqual(requests, ["DELETE"])
})

test("a bfcache restore reloads instead of resuming a stopped renderer", async (t) => {
  const r = await renderer(t)
  let reloads = 0
  Reflect.set(window, "location", { reload: () => { reloads++ } })
  const pagehide = new Event("pagehide")
  Object.defineProperty(pagehide, "persisted", { value: true })
  window.dispatchEvent(pagehide)
  assert.equal(r.broker.getSession(r.id), null)
  assert.equal(r.hasHandler(), false)
  window.dispatchEvent(new Event("pageshow"))
  window.dispatchEvent(new Event("pageshow"))
  assert.equal(reloads, 1)
})

test("replacement rejects pending commands, wakes polls and retains only bounded expiring reasons", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] })
  const broker = new ViewerRenderBroker(() => project)
  try {
    const first = broker.registerRenderer(registration)!
    const pending = broker.executeForProject(project.projectId, "capture", {})!
    const rejected = assert.rejects(pending, /renderer_replaced/)
    await broker.readCommands(first.renderSessionId, 0, new AbortController().signal)
    const poll = broker.readCommands(first.renderSessionId, 1, new AbortController().signal)
    const second = broker.registerRenderer(registration)!
    await rejected
    assert.equal(await poll, null)
    assert.equal(broker.getSession(first.renderSessionId), null)
    assert.match(broker.getSessionError(first.renderSessionId), /renderer_replaced/)
    broker.disconnectRenderer(first.renderSessionId)
    assert.ok(broker.getSession(second.renderSessionId), "old-tab cleanup must not disconnect its replacement")
    for (let i = 0; i < 256; i++) broker.registerRenderer(registration)
    assert.equal(broker.getSessionError(first.renderSessionId), "Render session not found")
    const last = broker.registerRenderer(registration)!
    broker.disconnectRenderer(last.renderSessionId)
    assert.match(broker.getSessionError(last.renderSessionId), /disconnected/)
    t.mock.timers.setTime(Date.now() + 5 * 60_000 + 1)
    broker.pruneExpiredSessions()
    assert.equal(broker.getSessionError(last.renderSessionId), "Render session not found")
  } finally { broker.close() }
})

test("a prolonged delivery failure stops instead of keeping an outbox alive forever", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] })
  const r = await renderer(t, { post: async () => {
    t.mock.timers.setTime(Date.now() + 60_001)
    throw new TypeError("offline")
  } })
  r.emit(event(1))
  await until(() => r.errors.length === 1)
  assert.match(r.errors[0].message, /renderer_delivery_timeout/)
  assert.equal(r.broker.getSession(r.id), null)
})

test("Broker replay receipts are canonical, bounded, conflict-safe and do not advance state twice", async () => {
  const broker = new ViewerRenderBroker(() => project)
  try {
    const { renderSessionId: id } = broker.registerRenderer(registration)!
    const requestId = randomUUID()
    const pending = broker.executeForProject(project.projectId, "update", { a: 1, b: 2 }, requestId)!
    assert.equal(broker.executeForProject(project.projectId, "update", { b: 2, a: 1 }, requestId), pending)
    await broker.readCommands(id, 0, new AbortController().signal)
    const result = { commandSeq: 1, requestId, ok: true, value: { runtimeEventSeq: 0, a: 1, b: { c: 2, d: [1, 2] } } }
    assert.equal(broker.submitResult(id, result), true)
    await pending
    assert.equal(broker.submitResult(id, { ...result, value: { b: { d: [1, 2], c: 2 }, a: 1, runtimeEventSeq: 0 } }), true)
    assert.throws(() => broker.submitResult(id, { ...result, value: { a: 2, runtimeEventSeq: 0 } }), /result_conflict/)
    assert.throws(() => broker.submitResult(id, { ...result, requestId: randomUUID() }), /result_conflict/)
    assert.equal(broker.getSession(id)?.stateVersion, 1)
    const interaction = { ...event(1), data: { selected: true, index: 2 } }
    broker.recordInteraction(id, interaction)
    broker.recordInteraction(id, { ...interaction, data: { index: 2, selected: true } })
    assert.throws(() => broker.recordInteraction(id, { ...event(1), data: { selected: false } }), /interaction_conflict/)
    assert.throws(() => broker.recordInteraction(id, event(3)), /interaction_sequence_gap/)
    assert.equal(broker.getSession(id)?.stateVersion, 2)
    for (let seq = 2; seq <= 257; seq++) {
      broker.recordInteraction(id, event(seq))
      const requestId = randomUUID()
      const pending = broker.executeForProject(project.projectId, "capture", {}, requestId)!
      await broker.readCommands(id, seq - 1, new AbortController().signal)
      broker.submitResult(id, { commandSeq: seq, requestId, ok: true, value: { runtimeEventSeq: seq } })
      await pending
    }
    assert.throws(() => broker.recordInteraction(id, interaction), /interaction_conflict/)
    assert.throws(() => broker.submitResult(id, result), /result_conflict/)
    assert.equal(broker.getSession(id)?.lastAcceptedRuntimeEventSeq, 257)
    assert.equal(rendererInteractionSchema.safeParse({ ...event(1), data: { text: "a".repeat(16_385) } }).success, false)
  } finally { broker.close() }
})

test("unacknowledged command timeout invalidates the whole uncertain session; TTL reclaims idle sessions", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const broker = new ViewerRenderBroker(() => project)
  try {
    const { renderSessionId: id } = broker.registerRenderer(registration)!
    const requestId = randomUUID()
    const first = broker.executeForProject(project.projectId, "update", {}, requestId)!
    const second = broker.executeForProject(project.projectId, "capture", {})!
    const rejected = Promise.all([assert.rejects(first, /execution status is unknown/), assert.rejects(second, /execution status is unknown/)])
    t.mock.timers.tick(30_000)
    await rejected
    assert.equal(broker.getSession(id), null)
    assert.equal(broker.submitResult(id, { commandSeq: 1, requestId, ok: true }), false)
    const fresh = broker.registerRenderer(registration)!
    assert.notEqual(fresh.renderSessionId, id)
    t.mock.timers.tick(5 * 60_000 + 1)
    broker.pruneExpiredSessions()
    assert.equal(broker.getSession(fresh.renderSessionId), null)
  } finally { broker.close() }
})

test("renderInitial skips once session advances and silently yields on concurrent 409 without bumping Agent stateVersion", async (t) => {
  const broker = new ViewerRenderBroker(() => project)
  const registered = broker.registerRenderer(registration)!
  const lifetime = new AbortController()
  const states: number[] = []
  t.after(() => { lifetime.abort(); broker.close() })

  const postedKinds: string[] = []
  let getSessions = 0
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    const target = new URL(url, "http://localhost")
    if (target.pathname === `/api/render-sessions/${registered.renderSessionId}` && (!init.method || init.method === "GET")) {
      getSessions += 1
      return Response.json({ session: broker.getSession(registered.renderSessionId) })
    }
    if (target.pathname === `/api/render-sessions/${registered.renderSessionId}/commands` && init.method === "POST") {
      const body = JSON.parse(init.body as string) as { kind: "render" | "observe"; expectedStateVersion?: number; payload?: Record<string, unknown>; requestId: string }
      postedKinds.push(body.kind)
      if (body.kind !== "render") {
        return Response.json({ error: "observe skipped in unit mock" }, { status: 503 })
      }
      try {
        const result = await broker.executeForSession(registered.renderSessionId, body.expectedStateVersion!, body.kind, body.payload!, body.requestId)
        return Response.json({ result, session: broker.getSession(registered.renderSessionId) })
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 })
      }
    }
    return Response.json({ error: `unexpected fetch ${init.method ?? "GET"} ${target.pathname}` }, { status: 500 })
  })

  const client = createRenderSessionClient(registered, (next) => states.push(next.semanticStateVersion), lifetime.signal)

  // Simulate an MCP Agent completing render_artifact_component while the page is still at local v0.
  const agentRender = broker.executeForProject(project.projectId, "render", { packageId: "MAIN", componentId: "ROOT" }, randomUUID())!
  const batch = await broker.readCommands(registered.renderSessionId, 0, new AbortController().signal)
  broker.submitResult(registered.renderSessionId, {
    commandSeq: batch!.commands[0].commandSeq,
    requestId: batch!.commands[0].requestId,
    ok: true,
    value: { runtimeEventSeq: 0, rendered: { packageId: "MAIN", componentId: "ROOT", packageName: "Main", componentName: "Main", width: 200, height: 100, objectTree: { id: "root", name: "Main", kind: "component", x: 0, y: 0, width: 200, height: 100, visible: true, children: [] }, controllers: [], transitions: [], diagnostics: [] } },
  })
  assert.equal((await agentRender).semanticStateVersion, 1)

  // Page startup renderInitial fires with stale local v0 -> Broker rejects with 409, client refreshes silently, stateVersion stays 1.
  const firstAttempt = await client.renderInitial("MAIN", "ROOT")
  assert.equal(firstAttempt, null)
  assert.deepEqual(postedKinds.filter((kind) => kind === "render"), ["render"])
  assert.equal(getSessions, 1)
  assert.equal(broker.getSession(registered.renderSessionId)?.stateVersion, 1)
  assert.equal(client.state.semanticStateVersion, 1)

  // Subsequent renderInitial call sees local stateVersion >= 1 and skips without any extra render request.
  const secondAttempt = await client.renderInitial("MAIN", "ROOT")
  assert.equal(secondAttempt, null)
  assert.deepEqual(postedKinds.filter((kind) => kind === "render"), ["render"])
  assert.equal(states.at(-1), 1)
})

test("createRenderSessionClient serializes and coalesces local renders/updates without self-inflicted 409 conflicts", async (t) => {
  const broker = new ViewerRenderBroker(() => project)
  const registered = broker.registerRenderer(registration)!
  const lifetime = new AbortController()
  t.after(() => { lifetime.abort(); broker.close() })

  const renderedPayload = (componentId: string) => ({
    packageId: "MAIN",
    componentId,
    packageName: "Main",
    componentName: componentId,
    width: 200,
    height: 100,
    objectTree: { id: `root_${componentId}`, name: componentId, kind: "component", x: 0, y: 0, width: 200, height: 100, visible: true, children: [] },
    controllers: [],
    transitions: [],
    diagnostics: [],
  })

  // Start at semanticStateVersion 1 (like after renderInitial completes).
  const initialRender = broker.executeForSession(registered.renderSessionId, 0, "render", { packageId: "MAIN", componentId: "INIT" }, randomUUID())!
  const initBatch = await broker.readCommands(registered.renderSessionId, 0, new AbortController().signal)
  broker.submitResult(registered.renderSessionId, {
    commandSeq: initBatch!.commands[0].commandSeq,
    requestId: initBatch!.commands[0].requestId,
    ok: true,
    value: { runtimeEventSeq: 0, rendered: renderedPayload("INIT") },
  })
  await initialRender
  let after = initBatch!.commands[0].commandSeq

  const postedRenders: Array<{ componentId: string; expectedStateVersion: number }> = []
  const postedViews: Array<{ zoom?: number; expectedViewStateVersion: number }> = []
  let activeDeliveries = 0

  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    const target = new URL(url, "http://localhost")
    if (target.pathname === `/api/render-sessions/${registered.renderSessionId}` && (!init.method || init.method === "GET")) {
      return Response.json({ session: broker.getSession(registered.renderSessionId) })
    }
    if (target.pathname === `/api/render-sessions/${registered.renderSessionId}/commands` && init.method === "POST") {
      const body = JSON.parse(init.body as string) as {
        kind: "render" | "update" | "view" | "observe"
        expectedStateVersion?: number
        expectedViewStateVersion?: number
        payload?: Record<string, unknown>
        requestId: string
      }
      if (body.kind === "observe") {
        return Response.json({ error: "observe skipped" }, { status: 503 })
      }
      if (body.kind === "render") {
        postedRenders.push({ componentId: String(body.payload?.componentId), expectedStateVersion: body.expectedStateVersion! })
      } else if (body.kind === "view") {
        postedViews.push({ zoom: body.payload?.zoom as number | undefined, expectedViewStateVersion: body.expectedViewStateVersion! })
      }
      try {
        const pending = body.kind === "view"
          ? broker.executeViewForSession(registered.renderSessionId, body.expectedViewStateVersion!, body.payload as { zoom?: number }, body.requestId)
          : broker.executeForSession(registered.renderSessionId, body.expectedStateVersion!, body.kind, body.payload!, body.requestId)
        activeDeliveries += 1
        void (async () => {
          const batch = await broker.readCommands(registered.renderSessionId, after, new AbortController().signal)
          const command = batch?.commands[0]
          if (!command) return
          await sleep(15)
          const current = broker.getSession(registered.renderSessionId)
          broker.submitResult(registered.renderSessionId, {
            commandSeq: command.commandSeq,
            requestId: command.requestId,
            ok: true,
            value: {
              runtimeEventSeq: current?.lastAcceptedRuntimeEventSeq ?? 0,
              ...(command.kind === "render" ? { rendered: renderedPayload(String(command.payload.componentId)) } : {}),
            },
          })
          after = command.commandSeq
          activeDeliveries -= 1
        })()
        const result = await pending
        return Response.json({ result, session: broker.getSession(registered.renderSessionId) })
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 })
      }
    }
    return Response.json({ error: `unexpected fetch ${init.method ?? "GET"} ${target.pathname}` }, { status: 500 })
  })

  let pendingDrain: Promise<void> | null = null
  const client = createRenderSessionClient(
    broker.getSession(registered.renderSessionId)!,
    () => undefined,
    lifetime.signal,
    { beforeSemanticCommand: () => pendingDrain ?? Promise.resolve() },
  )

  // 1. Double-clicking the same component while its render is in flight coalesces into a single command (no 409).
  const [dup1, dup2] = await Promise.all([
    client.render("MAIN", "COMP_A"),
    client.render("MAIN", "COMP_A"),
  ])
  assert.equal(dup1.semanticStateVersion, 2)
  assert.equal(dup2.semanticStateVersion, 2)
  assert.deepEqual(postedRenders, [{ componentId: "COMP_A", expectedStateVersion: 1 }])

  // 2. Rapidly clicking B -> C -> D while B is in flight skips intermediate C and lands on D cleanly.
  const [resB, resC, resD] = await Promise.all([
    client.render("MAIN", "COMP_B"),
    client.render("MAIN", "COMP_C"),
    client.render("MAIN", "COMP_D"),
  ])
  assert.equal(resB.semanticStateVersion, 3)
  assert.equal(resC.semanticStateVersion, 4)
  assert.equal(resD.semanticStateVersion, 4)
  assert.deepEqual(postedRenders.slice(1), [
    { componentId: "COMP_B", expectedStateVersion: 2 },
    { componentId: "COMP_D", expectedStateVersion: 3 },
  ])
  assert.equal(client.state.rendered?.componentId, "COMP_D")

  // 3. Pending local canvas interaction drains and updates client state before the next render sends its CAS version.
  pendingDrain = (async () => {
    await sleep(10)
    const afterInteraction = broker.recordInteraction(registered.renderSessionId, event(1))!
    client.accept(afterInteraction)
  })()
  const afterInteractRender = await client.render("MAIN", "COMP_E")
  pendingDrain = null
  assert.equal(afterInteractRender.semanticStateVersion, 6)
  assert.deepEqual(postedRenders.at(-1), { componentId: "COMP_E", expectedStateVersion: 5 })

  // 4. Rapid local setView calls serialize without self-inflicted view_state_version_conflict.
  const [v1, v2] = await Promise.all([
    client.setView({ zoom: 1.25 }),
    client.setView({ zoom: 1.5 }),
  ])
  assert.equal(v1.viewStateVersion, 1)
  assert.equal(v2.viewStateVersion, 2)
  assert.deepEqual(postedViews, [
    { zoom: 1.25, expectedViewStateVersion: 0 },
    { zoom: 1.5, expectedViewStateVersion: 1 },
  ])
  assert.equal(activeDeliveries, 0)
})

test("createRenderSessionClient refuses to replay queued local mutations after an external Agent 409 conflict", async (t) => {
  const broker = new ViewerRenderBroker(() => project)
  const registered = broker.registerRenderer(registration)!
  const lifetime = new AbortController()
  t.after(() => { lifetime.abort(); broker.close() })

  let commandCalls = 0
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    const target = new URL(url, "http://localhost")
    if (target.pathname === `/api/render-sessions/${registered.renderSessionId}` && (!init.method || init.method === "GET")) {
      return Response.json({ session: broker.getSession(registered.renderSessionId) })
    }
    if (target.pathname === `/api/render-sessions/${registered.renderSessionId}/commands` && init.method === "POST") {
      commandCalls += 1
      const body = JSON.parse(init.body as string) as { kind: "render" | "update"; expectedStateVersion: number; payload: Record<string, unknown>; requestId: string }
      try {
        const pending = broker.executeForSession(registered.renderSessionId, body.expectedStateVersion, body.kind, body.payload, body.requestId)
        return Response.json({ result: await pending, session: broker.getSession(registered.renderSessionId) })
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 })
      }
    }
    return Response.json({ error: `unexpected fetch ${init.method ?? "GET"} ${target.pathname}` }, { status: 500 })
  })

  // Start client at v0 while an external Agent advances the Broker to v1.
  const client = createRenderSessionClient(registered, () => undefined, lifetime.signal)
  const agentUpdate = broker.executeForProject(project.projectId, "update", { operations: [] }, randomUUID())!
  const batch = await broker.readCommands(registered.renderSessionId, 0, new AbortController().signal)
  broker.submitResult(registered.renderSessionId, {
    commandSeq: batch!.commands[0].commandSeq,
    requestId: batch!.commands[0].requestId,
    ok: true,
    value: { runtimeEventSeq: 0 },
  })
  await agentUpdate
  assert.equal(broker.getSession(registered.renderSessionId)?.stateVersion, 1)

  // Queue two local mutations while client is stale at v0: the first hits 409, refreshes UI to v1,
  // and the second queued mutation MUST also reject rather than silently overwriting the Agent's v1 state.
  const first = client.render("MAIN", "STALE_A")
  const second = client.applyOperations([{ op: "play-transition", targetId: "root", transitionName: "t0" }])
  await assert.rejects(first, /状态冲突：界面已刷新，请确认后重新操作。state_version_conflict: expected 0, current 1/)
  await assert.rejects(second, /状态冲突：界面已刷新，请确认后重新操作。state_version_conflict: expected 0, current 1/)
  assert.equal(commandCalls, 1)
  assert.equal(broker.getSession(registered.renderSessionId)?.stateVersion, 1)
  assert.equal(client.state.semanticStateVersion, 1)
})
