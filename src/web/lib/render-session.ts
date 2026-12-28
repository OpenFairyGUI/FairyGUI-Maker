import type { RenderSessionState, ViewerOperation, ViewerRendered, ViewerViewState } from "../../viewer-protocol"
import { getRenderSession, isHostHeadlessBrowser, RendererRequestError, sendRenderCommand } from "./api"
type WithoutRequestId<T> = T extends unknown ? Omit<T, "requestId"> : never
type RenderCommandResult = Awaited<ReturnType<typeof sendRenderCommand>>["result"]
type PendingDeferred<T> = {
  resolve: (value: T) => void
  reject: (error: unknown) => void
}
type SemanticTask =
  | { kind: "render"; key: string; packageId: string; componentId: string; waiters: Array<PendingDeferred<RenderCommandResult>> }
  | { kind: "render-initial"; packageId: string; componentId: string; waiters: Array<PendingDeferred<RenderCommandResult | null>> }
  | { kind: "update"; operations: ViewerOperation[]; waiters: Array<PendingDeferred<RenderCommandResult>> }
type ViewTask = {
  view: Partial<ViewerViewState>
  waiters: Array<PendingDeferred<RenderCommandResult>>
}

class RenderStateConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RenderStateConflictError"
  }
}

export { isHostHeadlessBrowser }

export function brokerRendered(state: RenderSessionState | null): ViewerRendered | null {
  if (!state?.rendered) return null
  return state.observation ? { ...state.rendered, ...state.observation } : state.rendered
}

function renderedComponentKey(state: RenderSessionState): string | null {
  return state.rendered
    ? `${state.sourceRevision}:${state.rendered.packageId}:${state.rendered.componentId}`
    : null
}

/** Workbench commands use HTTP; only the renderer delivery loop owns the MessageChannel. */
export function createRenderSessionClient(
  initial: RenderSessionState,
  onState: (state: RenderSessionState) => void,
  signal: AbortSignal,
  options?: { beforeSemanticCommand?: () => Promise<void> },
) {
  let state = initial
  let lastObservation: RenderSessionState["observation"] = initial.observation
  let lastRenderedKey = renderedComponentKey(initial)
  let observing = false
  let activeSemantic: { kind: SemanticTask["kind"]; key?: string; promise: Promise<RenderCommandResult | null> } | null = null
  let pumpingSemantic = false
  const semanticQueue: SemanticTask[] = []
  let pumpingView = false
  const viewQueue: ViewTask[] = []

  const scheduleObserve = () => {
    if (signal.aborted || isHostHeadlessBrowser() || !state.rendered || state.observation || observing) return
    observing = true
    void observe()
      .then(() => {
        observing = false
        if (!signal.aborted && state.rendered && !state.observation) scheduleObserve()
      })
      .catch(() => { observing = false })
  }
  const accept = (next: RenderSessionState) => {
    if (signal.aborted || next.renderSessionId !== state.renderSessionId || next.stateSeq < state.stateSeq) return
    const nextKey = renderedComponentKey(next)
    if (nextKey !== lastRenderedKey) {
      lastRenderedKey = nextKey
      lastObservation = null
    }
    if (next.observation) lastObservation = next.observation
    state = next
    // Preserve the last observation for the same rendered component while auto-observe refreshes
    // after an in-canvas interaction, so controller controls never unmount or change toolbar height.
    const presented = !next.observation && next.rendered && lastObservation
      ? { ...next, observation: lastObservation }
      : next
    onState(presented)
    scheduleObserve()
  }
  const refresh = async () => { accept((await getRenderSession(state.renderSessionId, signal)).session) }
  const send = async (input: WithoutRequestId<Parameters<typeof sendRenderCommand>[1]>) => {
    try {
      const response = await sendRenderCommand(state.renderSessionId, { ...input, requestId: crypto.randomUUID() } as Parameters<typeof sendRenderCommand>[1], signal)
      accept(response.session)
      return response.result
    } catch (error) {
      const refreshed = await refresh().then(() => true, () => false)
      if (error instanceof RendererRequestError && error.status === 409) {
        throw new RenderStateConflictError(`状态冲突：${refreshed ? "界面已刷新，请确认后重新操作。" : "状态刷新失败，请重新连接。"}${error.message}`)
      }
      throw error
    }
  }
  const flushLocalInteractions = async () => {
    if (options?.beforeSemanticCommand) await options.beforeSemanticCommand()
    signal.throwIfAborted()
  }
  const rejectQueued = <T,>(queue: Array<{ waiters: Array<PendingDeferred<T>> }>, error: unknown) => {
    while (queue.length > 0) {
      const next = queue.shift()!
      for (const waiter of next.waiters) waiter.reject(error)
    }
  }
  const pumpSemantic = () => {
    if (pumpingSemantic) return
    pumpingSemantic = true
    void (async () => {
      try {
        while (semanticQueue.length > 0) {
          if (signal.aborted) {
            rejectQueued(semanticQueue, signal.reason ?? new DOMException("Aborted", "AbortError"))
            return
          }
          const task = semanticQueue.shift()!
          let runPromise: Promise<RenderCommandResult | null>
          if (task.kind === "render") {
            runPromise = (async () => {
              await flushLocalInteractions()
              return send({ kind: "render", expectedStateVersion: state.semanticStateVersion, payload: { packageId: task.packageId, componentId: task.componentId } })
            })()
          } else if (task.kind === "render-initial") {
            runPromise = (async () => {
              await flushLocalInteractions()
              if (state.semanticStateVersion !== 0 || state.rendered) return null
              try {
                const response = await sendRenderCommand(
                  state.renderSessionId,
                  { kind: "render", expectedStateVersion: 0, payload: { packageId: task.packageId, componentId: task.componentId }, requestId: crypto.randomUUID() },
                  signal,
                )
                accept(response.session)
                return response.result
              } catch (error) {
                if (error instanceof RendererRequestError && error.status === 409) {
                  await refresh().catch(() => undefined)
                  return null
                }
                throw error
              }
            })()
          } else {
            runPromise = (async () => {
              await flushLocalInteractions()
              return send({ kind: "update", expectedStateVersion: state.semanticStateVersion, payload: { operations: task.operations } })
            })()
          }
          activeSemantic = {
            kind: task.kind,
            key: task.kind === "render" ? task.key : undefined,
            promise: runPromise,
          }
          try {
            const result = await runPromise
            for (const waiter of task.waiters) (waiter.resolve as (value: RenderCommandResult | null) => void)(result)
          } catch (error) {
            for (const waiter of task.waiters) waiter.reject(error)
            // Never silently replay queued local commands after an external 409 conflict or abort.
            if (error instanceof RenderStateConflictError || signal.aborted) {
              rejectQueued(semanticQueue, error)
              return
            }
          } finally {
            activeSemantic = null
          }
        }
      } finally {
        pumpingSemantic = false
        if (semanticQueue.length > 0 && !signal.aborted) pumpSemantic()
      }
    })()
  }
  const pumpView = () => {
    if (pumpingView) return
    pumpingView = true
    void (async () => {
      try {
        while (viewQueue.length > 0) {
          if (signal.aborted) {
            rejectQueued(viewQueue, signal.reason ?? new DOMException("Aborted", "AbortError"))
            return
          }
          const task = viewQueue.shift()!
          try {
            const result = await send({ kind: "view", expectedViewStateVersion: state.viewStateVersion, payload: task.view })
            for (const waiter of task.waiters) waiter.resolve(result)
          } catch (error) {
            for (const waiter of task.waiters) waiter.reject(error)
            if (error instanceof RenderStateConflictError || signal.aborted) {
              rejectQueued(viewQueue, error)
              return
            }
          }
        }
      } finally {
        pumpingView = false
        if (viewQueue.length > 0 && !signal.aborted) pumpView()
      }
    })()
  }
  const observe = () => send({ kind: "observe", afterStateVersion: state.semanticStateVersion, afterViewStateVersion: state.viewStateVersion })
  accept(initial)
  return {
    accept,
    refresh,
    get state() { return state },
    render(packageId: string, componentId: string): Promise<RenderCommandResult> {
      const key = `${packageId}:${componentId}`
      // Coalesce duplicate double-clicks on the component already being rendered.
      if (activeSemantic?.kind === "render" && activeSemantic.key === key && semanticQueue.length === 0) {
        return activeSemantic.promise as Promise<RenderCommandResult>
      }
      return new Promise<RenderCommandResult>((resolve, reject) => {
        const tail = semanticQueue.at(-1)
        if (tail?.kind === "render") {
          tail.key = key
          tail.packageId = packageId
          tail.componentId = componentId
          tail.waiters.push({ resolve, reject })
        } else {
          semanticQueue.push({ kind: "render", key, packageId, componentId, waiters: [{ resolve, reject }] })
        }
        pumpSemantic()
      })
    },
    /** Default startup render: only runs on an untouched session (v0) and yields silently if an Agent rendered first. */
    renderInitial(packageId: string, componentId: string): Promise<RenderCommandResult | null> {
      if (!activeSemantic && semanticQueue.length === 0 && (state.semanticStateVersion !== 0 || state.rendered)) {
        return Promise.resolve(null)
      }
      return new Promise<RenderCommandResult | null>((resolve, reject) => {
        semanticQueue.push({ kind: "render-initial", packageId, componentId, waiters: [{ resolve, reject }] })
        pumpSemantic()
      })
    },
    applyOperations(operations: ViewerOperation[]): Promise<RenderCommandResult> {
      return new Promise<RenderCommandResult>((resolve, reject) => {
        semanticQueue.push({ kind: "update", operations, waiters: [{ resolve, reject }] })
        pumpSemantic()
      })
    },
    setView(view: Partial<ViewerViewState>): Promise<RenderCommandResult> {
      return new Promise<RenderCommandResult>((resolve, reject) => {
        viewQueue.push({ view, waiters: [{ resolve, reject }] })
        pumpView()
      })
    },
    observe,
    async capture() {
      await flushLocalInteractions()
      const result = await send({ kind: "capture", afterStateVersion: state.semanticStateVersion, afterViewStateVersion: state.viewStateVersion })
      const bytes = Uint8Array.from(atob(String(result.value.screenshotBase64)), (char) => char.charCodeAt(0))
      return { blob: new Blob([bytes], { type: "image/png" }), result }
    },
  }
}

export type RenderSessionClient = ReturnType<typeof createRenderSessionClient>

export function watchRenderViewport(
  frame: HTMLIFrameElement,
  clientOrGetter: RenderSessionClient | (() => RenderSessionClient | null),
  onError: (error: Error) => void,
  signal: AbortSignal,
) {
  let timer: ReturnType<typeof setTimeout>
  let pending = false
  let dirty = false
  const resolveClient = () => (typeof clientOrGetter === "function" ? clientOrGetter() : clientOrGetter)
  const update = async () => {
    if (pending || signal.aborted) return
    const client = resolveClient()
    if (!client) return
    const width = Math.max(1, Math.round(frame.clientWidth))
    const height = Math.max(1, Math.round(frame.clientHeight))
    dirty = false
    if (width === client.state.view.width && height === client.state.view.height) return
    pending = true
    try { await client.setView({ width, height }) }
    catch (error) { if (!signal.aborted) onError(error instanceof Error ? error : new Error(String(error))) }
    finally { pending = false; if (dirty) void update() }
  }
  // ponytail: coalesce panel drags to one in-flight viewport command; never retry a conflicting user operation.
  const observer = new ResizeObserver(() => { dirty = true; clearTimeout(timer); timer = setTimeout(() => void update(), 100) })
  observer.observe(frame)
  signal.addEventListener("abort", () => { clearTimeout(timer); observer.disconnect() }, { once: true })
}
