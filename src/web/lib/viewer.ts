import type { Document, UamAssetResource, UamComponentResource, UamProject, UamResource } from "@openfairygui/core"
import type { FileSystem } from "@openfairygui/core/project-io"
import type { BackendSessionStateSnapshot } from "@openfairygui/backend"
import { collectUamResourceReferences } from "../../asset-analysis"
import { decodeCompiledPreviewEnvelope } from "../../compiled-preview-wire"
import { readBoundedResponse, RUNTIME_LIMITS } from "../../runtime/resource-budget"
import { snapshotFileSystem, type ProjectScanOptions } from "../../project-snapshot"
import {
  MAKER_SESSION_READ_LIMITS,
  VIEWER_PROTOCOL_VERSION,
  type ViewerCompiledPreviewSource,
  type ViewerDiagnostic,
  type ViewerProjectCatalog,
  type ViewerRendered,
  type RenderSessionState,
  type ViewerScene,
} from "../../viewer-protocol"

const SESSION_STATE_ENVELOPE_HEADROOM_BYTES = 64 * 1024
const MAX_COMPILED_PREVIEW_RESPONSE_BYTES = 64 * 1024 * 1024
import { getProject, refreshProject, registerViewerRenderer, RendererRequestError } from "./api"
import { startRendererDelivery } from "./renderer-delivery"
import { connectRendererChannel, executeRendererCommand, type RendererFrameSession } from "./renderer-frame"
import { createRenderSessionClient, type RenderSessionClient } from "./render-session"
import { prepareRuntimeFrame } from "../../runtime-channel"
import {
  getProjectBinding,
  queryProjectBindingPermission,
  readBrowserProjectSnapshot,
} from "./project-source"

export type ViewerProjectRef = {
  projectId: string
  bindingId: string
  fairyguiProjectId: string
  fairyPath: string
  sourceOwner: "browser" | "host" | "session"
  sourceRevision: string
}

export type ViewerProjectBundle = {
  sourceRevision: string
  project: UamProject
  catalog: ViewerProjectCatalog
  diagnostics: ViewerDiagnostic[]
  backendSession?: Pick<BackendSessionStateSnapshot, "sessionId" | "revision" | "dirty" | "lastSavedRevision">
  readAssetBytes?: (packageId: string, resourceId: string, signal: AbortSignal) => Promise<Uint8Array>
  readCompiledPreview?: (packageId: string, componentId: string, signal: AbortSignal) => Promise<ViewerCompiledPreviewSource | null>
}

export type ViewerDeliveryErrorKind =
  | "source_revision_changed"
  | "session_expired"
  | "fatal"

export function classifyViewerDeliveryError(error: unknown): ViewerDeliveryErrorKind {
  const root = error instanceof Error && error.cause !== undefined ? error.cause : error
  const message = `${error instanceof Error ? error.message : String(error)} ${root instanceof Error ? root.message : ""}`
  const status = root instanceof RendererRequestError
    ? root.status
    : error instanceof RendererRequestError
      ? error.status
      : undefined

  // Explicit terminal reasons must never be treated as recoverable revision bumps.
  if (
    /renderer_replaced/i.test(message)
    || /Renderer disconnected/i.test(message)
    || /render_command_timeout/i.test(message)
    || /render_state_uncertain/i.test(message)
    || /Maker Host closed/i.test(message)
  ) {
    return "fatal"
  }

  if (
    /Project source changed or was removed/i.test(message)
    || /The render source revision changed/i.test(message)
    || /session_preview_stale/i.test(message)
    || (status === 404 && (
      /Render source not found/i.test(message)
      || /Render session not found/i.test(message)
      || /Renderer request failed:\s*404/i.test(message)
    ))
  ) {
    return "source_revision_changed"
  }
  if (/Renderer session expired/i.test(message)) {
    return "session_expired"
  }
  return "fatal"
}

export async function readViewerProject(project: ViewerProjectRef, options: ProjectScanOptions = {}): Promise<ViewerProjectBundle> {
  const [{ ProjectReader }, core] = await Promise.all([
    import("@openfairygui/core/project-io"),
    import("@openfairygui/core"),
  ])
  if (project.sourceOwner === "session") {
    const maxAttempts = 3
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const { project: current } = await getProject(project.projectId, options.signal)
      if (current.bindingId !== project.bindingId || current.fairyguiProjectId !== project.fairyguiProjectId || current.fairyPath !== project.fairyPath || current.sourceOwner !== project.sourceOwner) {
        throw new Error("工程绑定已改变，请从 Dashboard 重新打开。")
      }
      const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(RUNTIME_LIMITS.loadMs)])
      const base = `/api/projects/${encodeURIComponent(current.projectId)}`
      const query = new URLSearchParams({ sourceRevision: current.sourceRevision })
      const response = await fetch(`${base}/session-state?${query}`, { signal })
      let state: BackendSessionStateSnapshot | undefined
      try {
        state = (await sessionPreviewJson(response, signal)).state
      } catch (error) {
        if (attempt + 1 < maxAttempts && response.status === 409 && !options.signal?.aborted) continue
        throw error
      }
      if (!state) throw new Error("session_preview_failed: Backend session model is missing")
      if (state.project.projectId !== current.fairyguiProjectId || state.sessionId !== current.backendSession?.sessionId || state.revision !== current.backendSession.revision) {
        if (attempt + 1 < maxAttempts && !options.signal?.aborted) continue
        throw new Error("session_preview_stale: 会话模型与预览版本不一致，请刷新工程。")
      }
      const bundle = viewerProjectBundle(state.project, current.sourceRevision, core.validateUamProject(state.project).map((issue) => ({ level: "warning", code: "uam_validation", path: issue.path, message: issue.message })))
      bundle.backendSession = { sessionId: state.sessionId, revision: state.revision, dirty: state.dirty, lastSavedRevision: state.lastSavedRevision }
      bundle.readAssetBytes = async (packageId, resourceId, lifetime) => {
        const readSignal = AbortSignal.any([lifetime, AbortSignal.timeout(RUNTIME_LIMITS.loadMs)])
        const resourceQuery = new URLSearchParams({ sourceRevision: current.sourceRevision, packageId, resourceId })
        const bytes = await fetch(`${base}/resource-bytes?${resourceQuery}`, { signal: readSignal })
        if (!bytes.ok) await sessionPreviewJson(bytes, readSignal)
        return readBoundedResponse(bytes, MAKER_SESSION_READ_LIMITS.resourceMaxBytes, readSignal)
      }
      bundle.readCompiledPreview = async (packageId, componentId, lifetime) => {
        const readSignal = AbortSignal.any([lifetime, AbortSignal.timeout(RUNTIME_LIMITS.loadMs)])
        const previewQuery = new URLSearchParams({ sourceRevision: current.sourceRevision, packageId, componentId })
        const response = await fetch(`${base}/compiled-preview?${previewQuery}`, { signal: readSignal })
        if (response.status === 409) {
          await sessionPreviewJson(response, readSignal)
        }
        if (response.status === 501 || response.status === 422 || response.status === 404) {
          return null
        }
        if (!response.ok) {
          await sessionPreviewJson(response, readSignal)
        }
        const bytes = await readBoundedResponse(response, MAX_COMPILED_PREVIEW_RESPONSE_BYTES, readSignal)
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        return decodeCompiledPreviewEnvelope(buffer)
      }
      return bundle
    }
  }
  const { project: current } = await getProject(project.projectId, options.signal)
  if (current.bindingId !== project.bindingId || current.fairyguiProjectId !== project.fairyguiProjectId || current.fairyPath !== project.fairyPath || current.sourceOwner !== project.sourceOwner) {
    throw new Error("工程绑定已改变，请从 Dashboard 重新打开。")
  }
  let sourceRevision = current.sourceRevision
  let document: Document
  if (project.sourceOwner === "host") {
    document = await new ProjectReader(await createHostProjectFileSystem(project.projectId, sourceRevision, options.signal)).read(project.fairyPath, {
      hydrateResourceBytes: true,
      ...(options.signal ? { signal: options.signal } : {}),
    })
  } else {
    const browserSource = await getProjectBinding(project.bindingId)
    if (!browserSource) throw new Error("当前浏览器中找不到该工程的文件夹授权，请从 Dashboard 重新创建绑定。")
    const permission = await queryProjectBindingPermission(project.bindingId)
    if (permission !== "granted" && permission !== "unavailable") {
      throw new Error("需要重新授权读取 FairyGUI 工程文件夹。")
    }
    const snapshot = await readBrowserProjectSnapshot(browserSource.directory, options)
    if (snapshot.fairyPath !== current.fairyPath || snapshot.fairyguiProjectId !== current.fairyguiProjectId) throw new Error("目录中的工程身份已改变，请重新绑定。")
    sourceRevision = snapshot.sourceRevision
    document = snapshot.document
  }
  const root = document.getRoot()
  if (root.getProjectId() !== project.fairyguiProjectId) {
    throw new Error("文件夹中的 FairyGUI 工程 ID 与 Dashboard 绑定不一致，请重新创建项目绑定。")
  }

  const uam = core.normalizeUamProject(core.liftDocumentToUamProject(document))
  const diagnostics = core.validateUamProject(uam).map<ViewerDiagnostic>((issue) => ({
    level: "warning",
    code: "uam_validation",
    path: issue.path,
    message: issue.message,
  }))
  options.signal?.throwIfAborted()
  if (project.sourceOwner === "browser") {
    // Publish only after the frozen bytes and UAM are ready; a concurrent refresh must fail CAS, never overwrite it.
    await refreshProject(project.projectId, { bindingId: current.bindingId, fairyguiProjectId: current.fairyguiProjectId, expectedSourceRevision: current.sourceRevision, nextSourceRevision: sourceRevision }, options.signal)
  }

  return viewerProjectBundle(uam, sourceRevision, diagnostics)
}

async function sessionPreviewJson(response: Response, signal: AbortSignal) {
  const bytes = await readBoundedResponse(response, MAKER_SESSION_READ_LIMITS.modelMaxBytes + SESSION_STATE_ENVELOPE_HEADROOM_BYTES, signal)
  const result = JSON.parse(new TextDecoder().decode(bytes)) as { state?: BackendSessionStateSnapshot; error?: string; backendError?: { code: string; reason?: string } }
  if (!response.ok) throw new Error(`${result.backendError?.code ?? "session_preview_failed"}${result.backendError?.reason ? `:${result.backendError.reason}` : ""}: ${result.error ?? response.status}`)
  return result
}

function viewerProjectBundle(project: UamProject, sourceRevision: string, diagnostics: ViewerDiagnostic[]): ViewerProjectBundle {
  return {
    sourceRevision,
    project,
    catalog: {
      schemaVersion: 1,
      source: { projectId: project.projectId },
      packages: project.packages.map((pkg) => ({
        packageId: pkg.id,
        packageName: pkg.name,
        components: pkg.resources
          .filter((resource): resource is UamComponentResource => resource.kind === "component")
          .map((resource) => ({ id: resource.id, name: resource.name })),
      })),
    },
    diagnostics,
  }
}

async function createHostProjectFileSystem(projectId: string, sourceRevision: string, signal?: AbortSignal): Promise<FileSystem> {
  const base = `/api/projects/${encodeURIComponent(projectId)}`
  const indexResponse = await fetch(`${base}/source-index?sourceRevision=${sourceRevision}`, { signal })
  if (!indexResponse.ok) throw new Error("Host 中找不到 CLI 授权的工程快照。")
  const { files } = await indexResponse.json() as { files: Array<{ path: string; size: number }> }
  const filePaths = new Set(files.map(({ path }) => path))
  const cache = new Map<string, Promise<Uint8Array>>()
  const readRaw = (filePath: string) => {
    const safePath = filePath
    if (!filePaths.has(safePath)) return Promise.reject(new Error(`工程文件不存在：${safePath}`))
    const existing = cache.get(safePath)
    if (existing) return existing
    const pending = fetch(`${base}/source-file?path=${encodeURIComponent(safePath)}&sourceRevision=${sourceRevision}`, { signal }).then(async (response) => {
      if (!response.ok) throw new Error(`工程文件读取失败：${safePath}`)
      return new Uint8Array(await response.arrayBuffer())
    })
    cache.set(safePath, pending)
    return pending
  }
  return snapshotFileSystem(filePaths, readRaw)
}

export async function compileViewerScene(bundle: ViewerProjectBundle, packageId: string, componentId: string, lifetime?: AbortSignal): Promise<ViewerScene> {
  const signal = AbortSignal.any([...(lifetime ? [lifetime] : []), AbortSignal.timeout(RUNTIME_LIMITS.loadMs)])
  const diagnostics: ViewerDiagnostic[] = []
  const packages = new Map(bundle.project.packages.map((pkg) => [pkg.id, pkg]))
  const components = new Map<string, ViewerScene["components"][number]>()
  const assets = new Map<string, ViewerScene["assets"][number]>()
  const visiting = new Set<string>()
  let byteLength = 0

  const diagnostic = (level: ViewerDiagnostic["level"], code: string, path: string, message: string) => {
    diagnostics.push({ level, code, path, message })
  }
  const resourceAt = (ownerPackageId: string, resourceId: string): { packageId: string; packageName: string; resource: UamResource } | null => {
    const pkg = packages.get(ownerPackageId)
    const resource = pkg?.resources.find((candidate) => candidate.id === resourceId)
    if (!pkg || !resource) return null
    return { packageId: pkg.id, packageName: pkg.name, resource }
  }
  const addResource = async (ownerPackageId: string, resourceId: string, path: string): Promise<void> => {
    signal.throwIfAborted()
    if (!resourceId) return
    if (components.size + assets.size >= 5_000) throw new Error("Viewer 组件依赖超过 5000 个资源，已停止读取。")
    const entry = resourceAt(ownerPackageId, resourceId)
    if (!entry) {
      diagnostic("error", "resource_missing", path, `找不到 FairyGUI 资源 ${ownerPackageId}/${resourceId}。`)
      return
    }
    const key = resourceKey(entry.packageId, entry.resource.id)
    if (entry.resource.kind === "component") {
      if (visiting.has(key)) {
        diagnostic("warning", "component_cycle", path, `检测到循环组件引用 ${entry.packageName}/${entry.resource.name}。`)
        return
      }
      if (components.has(key)) return
      visiting.add(key)
      components.set(key, { packageId: entry.packageId, packageName: entry.packageName, resource: structuredClone(entry.resource) })
      for (const reference of collectUamResourceReferences(entry.packageId, entry.resource, (invalidPath, value) => {
        diagnostic("warning", "url_invalid", invalidPath, `无法解析 FairyGUI URL：${value}`)
      })) await addResource(reference.packageId, reference.resourceId, reference.path)
      for (const transition of entry.resource.component.transitions) {
        for (const item of transition.items) {
          if (item.actionType < 0 || item.actionType > 15) {
            diagnostic("warning", "transition_action_unsupported", `component:${entry.packageId}/${entry.resource.id}/transition:${transition.name}`, `Transition ${transition.name} 包含未知 actionType ${item.actionType}。`)
          }
        }
      }
      visiting.delete(key)
      return
    }
    if (assets.has(key)) return
    const sourceBytes = entry.resource.sourceBytes ?? await bundle.readAssetBytes?.(entry.packageId, entry.resource.id, signal)
    signal.throwIfAborted()
    if (!sourceBytes?.byteLength) {
      diagnostic("error", "asset_bytes_missing", path, `资源 ${entry.packageName}/${entry.resource.name} 没有可读取的源文件字节。`)
      return
    }
    byteLength += sourceBytes.byteLength
    if (byteLength > 256 * 1024 * 1024) throw new Error("Viewer 组件依赖超过 256 MiB，已停止读取。")
    const { sourceBytes: _sourceBytes, ...resource } = entry.resource
    assets.set(key, {
      packageId: entry.packageId,
      packageName: entry.packageName,
      resource: structuredClone(resource) as Omit<UamAssetResource, "sourceBytes">,
      data: sourceBytes.slice().buffer,
    })
    for (const reference of collectUamResourceReferences(entry.packageId, { ...entry.resource, sourceBytes })) {
      await addResource(reference.packageId, reference.resourceId, reference.path)
    }
  }

  await addResource(packageId, componentId, `component:${packageId}/${componentId}`)
  const root = resourceAt(packageId, componentId)
  if (!root || root.resource.kind !== "component") throw new Error(`找不到 Viewer 组件 ${packageId}/${componentId}。`)

  return {
    schemaVersion: 1,
    sourceRevision: bundle.sourceRevision,
    projectId: bundle.project.projectId,
    root: { packageId, resourceId: componentId },
    components: [...components.values()],
    assets: [...assets.values()],
    ...(bundle.project.branches?.length ? { branches: [...bundle.project.branches] } : {}),
    diagnostics,
  }
}

type HotSwappableViewerFrame = RendererFrameSession & {
  setBundle(nextBundle: ViewerProjectBundle): void
  syncSourceRevision(sourceRevision: string): Promise<Record<string, unknown>>
}

async function connectViewerFrame(frame: HTMLIFrameElement, initialBundle: ViewerProjectBundle, signal: AbortSignal): Promise<HotSwappableViewerFrame> {
  if (!frame.contentWindow) throw new Error("Viewer iframe 尚未就绪。")
  let activeBundle = initialBundle
  const connection = await prepareRuntimeFrame(frame, signal)
  const runtime = await connectRendererChannel(frame.contentWindow, "Viewer", { ...connection, sourceRevision: activeBundle.sourceRevision }, signal)
  return {
    ...runtime,
    setBundle(nextBundle: ViewerProjectBundle) {
      activeBundle = nextBundle
    },
    async render(packageId, componentId, expectedRuntimeEventSeq) {
      const component = activeBundle.catalog.packages.find((pkg) => pkg.packageId === packageId)?.components.find((item) => item.id === componentId)
      if (!component) throw new Error(`Viewer resource not found: ${packageId}/${componentId}`)
      const compiledDisabled = (globalThis as { __FAIRYGUI_DISABLE_COMPILED_PREVIEW__?: boolean }).__FAIRYGUI_DISABLE_COMPILED_PREVIEW__ === true
      if (!compiledDisabled && activeBundle.readCompiledPreview) {
        try {
          const compiled = await activeBundle.readCompiledPreview(packageId, componentId, signal)
          if (compiled) {
            const transfer: Transferable[] = [
              ...compiled.packages.map((pkg) => pkg.fuiData),
              ...compiled.files.map((file) => file.data),
            ]
            return await runtime.send<ViewerRendered & { runtimeEventSeq: number }>(
              { kind: "render-compiled-preview", source: compiled, expectedRuntimeEventSeq },
              transfer,
            )
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (signal.aborted || /session_preview_stale|state_version_conflict/i.test(message)) {
            throw error
          }
          console.warn("[FairyGUI Viewer] Compiled preview fell back to UAM ViewerScene:", error)
        }
      }
      const scene = await compileViewerScene(activeBundle, packageId, componentId, signal)
      return runtime.send<ViewerRendered & { runtimeEventSeq: number }>({ kind: "render", scene, expectedRuntimeEventSeq }, scene.assets.map(({ data }) => data))
    },
  }
}

export type ViewerRendererHandle = {
  client: RenderSessionClient
  renderSessionId: string
  setPickMode: (enabled: boolean) => Promise<Record<string, unknown>>
  setPickHandler: (handler: Parameters<RendererFrameSession["setPickHandler"]>[0]) => void
  setSelectedTarget: (targetId: string | null) => Promise<Record<string, unknown>>
  setStageDisplay: (display: { panX?: number; panY?: number; checkerboard?: boolean; muted?: boolean }) => Promise<Record<string, unknown>>
  setWheelZoomHandler: (handler: ((deltaZoom: number) => void) | null) => void
  setPanChangedHandler: (handler: ((pan: { panX: number; panY: number }) => void) | null) => void
  hotSwap: (nextBundle: ViewerProjectBundle) => Promise<RenderSessionClient>
  stop: () => void
}

export async function startViewerRenderer(projectId: string, bundle: ViewerProjectBundle, iframe: HTMLIFrameElement, onState: (state: RenderSessionState) => void, onError: (error: Error) => void, signal: AbortSignal): Promise<ViewerRendererHandle> {
  const frame = await connectViewerFrame(iframe, bundle, signal)
  if (signal.aborted) { frame.destroy(); signal.throwIfAborted() }

  let generation = 0
  type ActiveDelivery = {
    delivery: Awaited<ReturnType<typeof startRendererDelivery>>
    client: RenderSessionClient
    stop: () => void
  }
  let active: ActiveDelivery | null = null

  const stopActive = () => {
    const previous = active
    active = null
    previous?.stop()
  }

  const bindDelivery = async (targetBundle: ViewerProjectBundle): Promise<ActiveDelivery> => {
    const myGeneration = ++generation
    const initialView = { width: Math.max(1, Math.round(iframe.clientWidth)), height: Math.max(1, Math.round(iframe.clientHeight)) }
    await frame.setView(initialView)
    if (signal.aborted) signal.throwIfAborted()

    const deliveryController = new AbortController()
    const abortDelivery = () => deliveryController.abort(signal.reason)
    signal.addEventListener("abort", abortDelivery, { once: true })
    const cleanup = () => {
      signal.removeEventListener("abort", abortDelivery)
      deliveryController.abort()
    }

    let boundClient: RenderSessionClient | undefined
    let earlyState: RenderSessionState | null = null
    try {
      const delivery = await startRendererDelivery(
        (deliverySignal) => registerViewerRenderer({
          projectId,
          sourceRevision: targetBundle.sourceRevision,
          protocolVersion: VIEWER_PROTOCOL_VERSION,
          catalog: targetBundle.catalog,
          view: initialView,
        }, deliverySignal),
        frame,
        (command) => executeRendererCommand("Viewer", frame, command),
        (error) => {
          cleanup()
          if (myGeneration !== generation || signal.aborted) return
          onError(error)
        },
        deliveryController.signal,
        (state) => {
          if (myGeneration !== generation) return
          if (boundClient) boundClient.accept(state)
          else if (!earlyState || state.stateSeq >= earlyState.stateSeq) earlyState = state
        },
      )
      boundClient = createRenderSessionClient(earlyState ?? delivery.session, onState, deliveryController.signal, {
        beforeSemanticCommand: delivery.drain,
      })
      return {
        delivery,
        client: boundClient,
        stop: () => {
          delivery.stop()
          cleanup()
        },
      }
    } catch (error) {
      cleanup()
      throw error
    }
  }

  try {
    active = await bindDelivery(bundle)
  } catch (error) {
    frame.destroy()
    throw error
  }

  const handle: ViewerRendererHandle = {
    get client() {
      if (!active) throw new Error("Viewer render delivery is not connected.")
      return active.client
    },
    get renderSessionId() { return active?.delivery.renderSessionId ?? "" },
    setPickMode: (enabled: boolean) => frame.setPickMode(enabled),
    setPickHandler: (handler: Parameters<RendererFrameSession["setPickHandler"]>[0]) => frame.setPickHandler(handler),
    setSelectedTarget: (targetId: string | null) => frame.setSelectedTarget?.(targetId) ?? Promise.resolve({}),
    setStageDisplay: (display: { panX?: number; panY?: number; checkerboard?: boolean }) =>
      frame.setStageDisplay?.(display) ?? Promise.resolve({}),
    setWheelZoomHandler: (handler) => frame.setWheelZoomHandler?.(handler),
    setPanChangedHandler: (handler) => frame.setPanChangedHandler?.(handler),
    async hotSwap(nextBundle: ViewerProjectBundle) {
      signal.throwIfAborted()
      generation += 1
      stopActive()
      await frame.syncSourceRevision(nextBundle.sourceRevision)
      signal.throwIfAborted()
      frame.setBundle(nextBundle)
      active = await bindDelivery(nextBundle)
      return active.client
    },
    stop: () => {
      generation += 1
      stopActive()
      frame.destroy()
    },
  }
  return handle
}

function resourceKey(packageId: string, resourceId: string) {
  return `${packageId}/${resourceId}`
}
