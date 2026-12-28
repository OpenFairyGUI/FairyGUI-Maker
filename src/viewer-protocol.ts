import type { UamAssetResource, UamComponentResource } from "@openfairygui/core"
import type { PlayerRenderSource } from "./artifact-protocol"

export const VIEWER_PROTOCOL_VERSION = 7
export const MAX_RENDERER_INTERACTION_BYTES = 64 * 1024

// Shared between Maker Host (`sessionReadLimits`) and browser Viewer session preview reads
// so large multi-package models and >1 MiB textures/atlases/audio stay aligned end to end.
// MCP wire tool calls remain independently bounded by `@openfairygui/mcp`.
export const MAKER_SESSION_READ_LIMITS = {
  modelMaxBytes: 32 * 1024 * 1024,
  resourceMaxBytes: 32 * 1024 * 1024,
} as const

export type ViewerComponent = {
  id: string
  name: string
}

export type ViewerCatalogPackage = {
  packageId: string
  packageName: string
  components: ViewerComponent[]
}

export type ViewerProjectCatalog = {
  schemaVersion: 1
  source: { projectId: string }
  packages: ViewerCatalogPackage[]
}

export type ViewerDiagnostic = {
  level: "info" | "warning" | "error"
  code: string
  path: string
  message: string
}

export type ViewerSceneComponent = {
  packageId: string
  packageName: string
  resource: UamComponentResource
}

export type ViewerSceneAsset = {
  packageId: string
  packageName: string
  resource: Omit<UamAssetResource, "sourceBytes">
  data: ArrayBuffer
}

export type ViewerScene = {
  schemaVersion: 1
  sourceRevision: string
  projectId: string
  root: { packageId: string; resourceId: string }
  components: ViewerSceneComponent[]
  assets: ViewerSceneAsset[]
  branches?: string[]
  diagnostics: ViewerDiagnostic[]
}

export type ViewerCompiledPreviewFile = {
  path: string
  mimeType: string
  size: number
  data: ArrayBuffer
}

export type ViewerCompiledPreviewPackage = {
  packageId: string
  packageName: string
  publishName: string
  fileName: string
  fuiData: ArrayBuffer
  dependencyPackageIds: string[]
}

export type ViewerCompiledPreviewSource = {
  schemaVersion: 1
  sourceRevision: string
  projectId: string
  target: {
    packageId: string
    packageName: string
    componentId: string
    componentName: string
  }
  packages: ViewerCompiledPreviewPackage[]
  files: ViewerCompiledPreviewFile[]
  diagnostics: ViewerDiagnostic[]
  branches?: string[]
}

export type ViewerConnectMessage = {
  type: "fairygui.viewer.connect"
  protocolVersion: typeof VIEWER_PROTOCOL_VERSION
  sourceRevision: string
  nonce: string
  imageProbeWorker: string
}

export type ViewerCommand = { expectedRuntimeEventSeq?: number } & (
  | { kind: "render"; requestId: string; scene: ViewerScene }
  | { kind: "render-compiled-preview"; requestId: string; source: ViewerCompiledPreviewSource }
  | { kind: "render-artifact"; requestId: string; source: PlayerRenderSource }
  | { kind: "prepare-artifact"; requestId: string; source: PlayerRenderSource }
  | { kind: "unload-artifact"; requestId: string }
  | { kind: "capture"; requestId: string }
  | { kind: "observe"; requestId: string }
  | { kind: "set-view"; requestId: string; view: Partial<ViewerViewState> }
  | { kind: "set-pick-mode"; requestId: string; enabled: boolean }
  | { kind: "play-transition"; requestId: string; transitionName?: string }
  | { kind: "apply-operations"; requestId: string; operations: ViewerOperation[] }
  | { kind: "sync-source-revision"; requestId: string; sourceRevision: string }
  | { kind: "set-selected-target"; requestId: string; targetId: string | null }
  | { kind: "set-stage-display"; requestId: string; panX?: number; panY?: number; checkerboard?: boolean; muted?: boolean }
)

export type ViewerFitMode = "contain" | "fullscreen"

export type ViewerViewState = {
  zoom: number
  background: string
  width: number
  height: number
  fitMode?: ViewerFitMode
  locale?: string
  stringsXml?: string
  branch?: string
}
export type RenderStateVersions = { semanticStateVersion: number; viewStateVersion: number }
export type RenderCommandResult = RenderStateVersions & {
  renderSessionId: string
  sourceRevision: string
  /** Compatibility alias for semanticStateVersion. */
  stateVersion: number
  value: Record<string, unknown>
}
export type RenderSessionState = RenderStateVersions & {
  stateSeq: number
  renderSessionId: string
  sourceRevision: string
  stateVersion: number
  commandSeq: number
  lastAcceptedRuntimeEventSeq: number
  rendered: ViewerRendered | null
  observation: ViewerObservation | null
  view: ViewerViewState
}

export type ViewerRendered = {
  packageId: string
  componentId: string
  packageName: string
  componentName: string
  width: number
  height: number
  transitions: string[]
  diagnostics: ViewerDiagnostic[]
  objectTree: ViewerObjectSnapshot
  controllers: ViewerControllerSnapshot[]
  availableTransitions: ViewerTransitionSnapshot[]
}

export type ViewerObjectSnapshot = {
  id: string
  name: string
  type: string
  x: number
  y: number
  width: number
  height: number
  visible: boolean
  controlKind?: ViewerControlKind
  enabled?: boolean
  selected?: boolean
  value?: number
  selectedIndex?: number
  text?: string
  textWidth?: number
  textHeight?: number
  singleLine?: boolean
  autoSize?: number
  globalBounds?: { x: number; y: number; width: number; height: number }
  font?: import('./runtime/font-evidence').RuntimeFontEvidence
  children?: ViewerObjectSnapshot[]
}

export type ViewerControlKind = "button" | "comboBox" | "label" | "list" | "tree" | "progressBar" | "slider" | "scrollBar" | "textInput"

export type ViewerControllerSnapshot = {
  targetId: string
  name: string
  selectedIndex: number
  pageId: string
  pageName: string
  pages: Array<{ id: string; name: string }>
}

export type ViewerTransitionSnapshot = {
  targetId: string
  name: string
}

export type ViewerObservation = {
  objectTree: ViewerObjectSnapshot
  controllers: ViewerControllerSnapshot[]
  availableTransitions: ViewerTransitionSnapshot[]
}

export type ViewerSetPropertyOperation = {
  op: "set-property"
  targetId: string
  property: "text" | "visible" | "enabled" | "selected" | "value" | "selectedIndex" | "icon"
  value: string | number | boolean | null
}

export type ViewerSetControllerPageOperation = {
  op: "set-controller-page"
  targetId: string
  controllerName: string
  pageId: string
}

export type ViewerPlayTransitionOperation = {
  op: "play-transition"
  targetId: string
  transitionName: string
  times?: number
}

export type ViewerDispatchEventOperation = {
  op: "dispatch-event"
  targetId: string
  event: "click" | "input" | "scroll"
  data?: { text?: string; value?: number; selectedIndex?: number; deltaX?: number; deltaY?: number }
}

export type ViewerOperation =
  | ViewerSetPropertyOperation
  | ViewerSetControllerPageOperation
  | ViewerPlayTransitionOperation
  | ViewerDispatchEventOperation

export type ViewerInteractionEvent = {
  runtimeEventSeq: number
  targetId: string
  event: "click" | "input" | "change" | "scroll"
  data?: Record<string, string | number | boolean | null>
}

export type ViewerBrokerCommand = {
  commandSeq: number
  requestId: string
  kind: "render" | "capture" | "observe" | "update" | "view"
  payload: Record<string, unknown>
  expectedStateVersion?: number
  expectedViewStateVersion?: number
  /** Assigned once, when the head command is dispatched. */
  executionState?: RenderStateVersions & { runtimeEventSeq: number }
}

export type ViewerPickedElement = {
  targetId: string
  name: string
  type: string
  bounds: { x: number; y: number; width: number; height: number }
  stagePoint?: { x: number; y: number }
  viewportPercent?: { x: number; y: number }
}

export type ViewerRuntimeMessage =
  | { kind: "ready"; sourceRevision: string }
  | { kind: "fatal"; error: string }
  | { kind: "rendered"; value: ViewerRendered }
  | { kind: "interaction"; value: ViewerInteractionEvent }
  | { kind: "element-picked"; value: ViewerPickedElement }
  | { kind: "wheel-zoom"; deltaZoom: number }
  | { kind: "pan-changed"; panX: number; panY: number }
  | { kind: "response"; requestId: string; ok: true; value?: unknown; runtimeEventSeq: number }
  | { kind: "response"; requestId: string; ok: false; error: string }

export function isViewerConnectMessage(value: unknown): value is ViewerConnectMessage {
  const message = value as Partial<ViewerConnectMessage> | null
  return message?.type === "fairygui.viewer.connect"
    && message.protocolVersion === VIEWER_PROTOCOL_VERSION
    && typeof message.sourceRevision === "string"
    && message.sourceRevision.length > 0 && message.sourceRevision.length <= 128
    && typeof message.nonce === "string" && /^[a-f0-9-]{36}$/.test(message.nonce)
    && typeof message.imageProbeWorker === "string" && message.imageProbeWorker.length > 0 && message.imageProbeWorker.length <= 256 * 1024
}
