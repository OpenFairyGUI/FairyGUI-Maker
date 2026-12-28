import {
  parseFntSource,
  parseJta,
  parseSpineJson,
  probeSpineSkelVersion,
  type UamAssetResource,
  type UamComponentResource,
  type UamDisplayNode,
  type UamGearBinding,
  type UamTextProperties,
  type UamTransitionItem,
  type UamTransitionModel,
} from "@openfairygui/core"
import { playRuntimeAudio } from "./audio-budget"
import {
  applyNativeLocalizationAndBranch,
  applyNativeOperation,
  collectNativeRequiredResources,
  createNativeObservation,
  indexNativeObjects,
  installNativeConstructionBudget,
  nativeTransitionNames,
  playNativeTransition,
  preloadNativePackageFiles,
  validateNativePackageMetadata,
  type NativeSpineItem,
} from "./fgui-package-runtime"
import { installResourceLoadBudget, loadRuntimeTexture, reserveImage, setImageProbeWorker } from "./image-budget"
import { acceptRuntimeConnection } from "../runtime-channel"
import { computeStageRootLayout, readFguiObjectGlobalBounds } from "@openfairygui/preview-kit"
import { createPickOverlay, type PickOverlayController } from "./pick-overlay"
import { captureStageToPngBlob, disableRuntimeStorage, flushRuntimeFrame, nextRuntimeFrame } from "./platform"
import { inspectRuntimeFont, type RuntimeFontEvidence } from "./font-evidence"
import { checkBudget, checkImageDimensions, checkRuntimeMetadata, createMetadataBudget, decompressFuiIfNeeded, ObservationBudget, ResourceBudget, RUNTIME_LIMITS } from "./resource-budget"
import { buildSpineTempletFromMemory, createSpineSkeletonForTemplet, DEFAULT_SPINE_VERSION, initSpineRuntime, isSpineRuntimeAvailable } from "./spine-runtime"
import { parseStringsXmlToMap } from "./strings-xml"
import {
  type ViewerCompiledPreviewSource,
  type ViewerControlKind,
  type ViewerCommand,
  type ViewerDiagnostic,
  type ViewerDispatchEventOperation,
  type ViewerFitMode,
  type ViewerInteractionEvent,
  type ViewerObjectSnapshot,
  type ViewerObservation,
  type ViewerOperation,
  type ViewerRendered,
  type ViewerRuntimeMessage,
  type ViewerScene,
} from "../viewer-protocol"

declare const Laya: any
declare const fgui: any

type ComponentRecord = {
  path: string
  packageId: string
  resource: UamComponentResource
  object: any
  nodes: Map<string, any>
  controllers: Map<string, number>
  previousControllers: Map<string, number>
}

type InteractiveControl = {
  path: string
  kind: ViewerControlKind
  object: any
  record: ComponentRecord
  ownerRecord: ComponentRecord
  enabled: boolean
  touchable: boolean
  selected: boolean
  value: number
  min: number
  max: number
  selectedIndex: number
  visibleItemCount: number
  selectionController: string
  items: string[]
  icons: string[]
  title: string
  selectedTitle: string
  icon: string
  selectedIcon: string
  mode: number
  downEffect: number
  downEffectValue: number
  sound: string
  soundVolumeScale: number
  wholeNumbers: boolean
  reverse: boolean
  titleType: number
  relatedController: string
  relatedPage: string
  over: boolean
  down: boolean
  downScaled: boolean
  downAppliedScale: number
  downDarkened: boolean
  downDarkenedColors: Map<any, string | null>
  visual: {
    barH?: any
    barV?: any
    grip?: any
    barWidthDelta?: number
    barHeightDelta?: number
    barStartX?: number
    barStartY?: number
    gripHasBarRelation?: boolean
    gripOffsetFromBarRight?: number
    gripOffsetFromBarBottom?: number
    gripX?: number
    gripY?: number
  } | null
  popup: any | null
}

type ScrollState = {
  path: string
  object: any
  scrollType: number
  x: number
  y: number
  maxX: number
  maxY: number
}

type PreparedSkeletonInfo = {
  kind: "spine" | "dragonBones"
  spineVersion: string | null
  width: number
  height: number
  anchorX: number
  anchorY: number
  animations: string[]
  skins: string[]
}

type PreparedAsset = {
  resource: UamAssetResource
  url?: string
  texture?: any
  frames?: Array<{ addDelay: number; texture?: any }>
  skeleton?: PreparedSkeletonInfo
  spineTemplet?: any
  spineVersionResolved?: string
  spineVersionExact?: boolean
  spineError?: string
}

const runtime = {
  sourceRevision: "",
  compiledMode: false,
  compiledPackageIds: [] as string[],
  compiledOriginalStringTables: new WeakMap<object, string[]>(),
  compiledSpineItems: [] as NativeSpineItem[],
  compiledTarget: null as ViewerCompiledPreviewSource["target"] | null,
  compiledPreviewSeq: 0,
  scene: null as ViewerScene | null,
  current: null as any,
  rootRecord: null as ComponentRecord | null,
  objects: new Map<string, any>(),
  objectPaths: new WeakMap<object, string>(),
  records: new Map<string, ComponentRecord>(),
  recordByObject: new WeakMap<object, ComponentRecord>(),
  gearBaselines: new WeakMap<object, Map<UamGearBinding, () => void>>(),
  gearTweeners: new WeakMap<object, Map<UamGearBinding, any>>(),
  loaderComponentChildren: new WeakMap<object, any>(),
  loaderIconTokens: new WeakMap<object, number>(),
  controls: new Map<string, InteractiveControl>(),
  scrollAreas: new Map<string, ScrollState>(),
  listItemOwners: new Map<string, { listPath: string; index: number }>(),
  components: new Map<string, ViewerScene["components"][number]>(),
  assets: new Map<string, ViewerScene["assets"][number]>(),
  prepared: new Map<string, PreparedAsset>(),
  audios: new Map<string, HTMLAudioElement>(),
  muted: false,
  diagnostics: [] as ViewerDiagnostic[],
  blobUrls: [] as string[],
  loaderUrls: new Set<string>(),
  imageUrls: new Set<string>(),
  ownedTextures: [] as any[],
  ownedSpineTemplets: [] as any[],
  ownedObjects: new Set<any>(),
  budget: new ResourceBudget(),
  preloadedTextureCount: 0,
  loading: new AbortController(),
  bitmapFonts: [] as string[],
  tweeners: [] as any[],
  zoom: 1,
  background: "#202226",
  fitMode: "contain" as ViewerFitMode,
  locale: "",
  stringsXml: "",
  branch: "",
  translations: new Map<string, Map<string, string>>(),
  rootDesignWidth: 0,
  rootDesignHeight: 0,
  panX: 0,
  panY: 0,
  checkerboard: false,
  checkerSprite: null as any,
  lastRootKey: "",
  width: Math.max(1, innerWidth),
  height: Math.max(1, innerHeight),
  port: null as MessagePort | null,
  interactionSeq: 0,
}

let commandQueue = Promise.resolve()
window.addEventListener("pagehide", () => runtime.loading.abort())

acceptRuntimeConnection(connect)

async function connect(sourceRevision: string, port: MessagePort, imageProbeWorker: string) {
  try {
    setImageProbeWorker(imageProbeWorker)
    await boot()
    runtime.port = port
    runtime.sourceRevision = sourceRevision
    port.onmessage = (event: MessageEvent<ViewerCommand>) => {
      commandQueue = commandQueue.then(() => runtime.port === port ? handleCommand(event.data) : undefined)
    }
    port.start()
    post({ kind: "ready", sourceRevision })
  } catch (error) {
    port.postMessage({ kind: "fatal", error: formatError(error) } satisfies ViewerRuntimeMessage)
  }
}

async function boot() {
  if (typeof Laya === "undefined" || typeof fgui === "undefined") throw new Error("LayaAir 或 FairyGUI Web runtime 未加载。")
  const stageConfig = {
    scaleMode: "noscale",
    backgroundColor: runtime.background,
    designWidth: Math.max(1, innerWidth),
    designHeight: Math.max(1, innerHeight),
    alignV: "top",
    alignH: "left",
    screenMode: "none",
  }
  Object.assign(Laya.PlayerConfig, { resolution: stageConfig, spineVersion: DEFAULT_SPINE_VERSION })
  Object.assign(Laya.Config, { FPS: 60, isAntialias: true, useRetinalCanvas: false, isAlpha: false })
  disableRuntimeStorage()
  await Laya.init(stageConfig)
  initSpineRuntime()
  if (!fgui.GRoot.inst.displayObject.parent) Laya.stage.addChild(fgui.GRoot.inst.displayObject)
  installResourceLoadBudget(runtime.loaderUrls, runtime.imageUrls)
  installNativeConstructionBudget({
    getBudget: () => runtime.budget,
    getOwnedObjects: () => runtime.ownedObjects,
    getOwnedTextures: () => runtime.ownedTextures,
    isActive: () => runtime.compiledMode,
    onExternalLoader: (kind, target) => {
      addDiagnosticOnce(
        "warning",
        kind === "loader3D" ? "loader3d_external_unsupported" : "external_loader_unsupported",
        objectPath(target),
        "外部 URL 不在只读预览资源预算中。",
      )
    },
  })
  fgui.GRoot.prototype.playOneShotSound = (url: string, volume = 1) => playRuntimeAudio(
    runtime.audios,
    url,
    runtime.muted || Laya.SoundManager?.muted || Laya.SoundManager?.soundMuted ? 0 : volume * (Laya.SoundManager?.soundVolume ?? 1),
  )
  bindCompiledInteractionEvents()
  pickOverlay = createPickOverlay({
    getRoot: () => runtime.current,
    getStageSize: () => ({
      width: Math.max(1, Number(Laya.stage?.width) || runtime.width),
      height: Math.max(1, Number(Laya.stage?.height) || runtime.height),
    }),
    getObjectId: (obj) => objectPath(obj),
    getObjectById: (targetId) => runtime.objects.get(targetId),
    onPick: (picked) => post({ kind: "element-picked", value: picked }),
    onWheelZoom: (deltaZoom) => post({ kind: "wheel-zoom", deltaZoom }),
    onPanDelta: (dx, dy) => {
      runtime.panX = Math.round(runtime.panX + dx)
      runtime.panY = Math.round(runtime.panY + dy)
      layoutCurrent()
    },
    onPanEnd: () => post({ kind: "pan-changed", panX: runtime.panX, panY: runtime.panY }),
  })
  window.addEventListener("resize", () => {
    syncStageCanvasFit(runtime.width, runtime.height)
    pickOverlay?.refreshSelected()
  })
  resize()
}

let pickOverlay: PickOverlayController | null = null

function bindCompiledInteractionEvents() {
  const relay = (eventName: ViewerInteractionEvent["event"]) => (event: any) => {
    if (!runtime.compiledMode) return
    const object = event?.target?.$owner
    const targetId = object && runtime.objectPaths.get(object)
    if (!targetId) return
    const data: Record<string, string | number | boolean | null> = {}
    if ("text" in object && typeof object.text === "string") data.text = object.text
    if ("value" in object && typeof object.value === "number") data.value = object.value
    if ("selected" in object && typeof object.selected === "boolean") data.selected = object.selected
    if ("selectedIndex" in object && typeof object.selectedIndex === "number") data.selectedIndex = object.selectedIndex
    emitInteraction(targetId, eventName, data)
  }
  Laya.stage.on(Laya.Event.CLICK, Laya.stage, relay("click"))
  Laya.stage.on(Laya.Event.INPUT, Laya.stage, relay("input"))
  Laya.stage.on(Laya.Event.CHANGE, Laya.stage, relay("change"))
  Laya.stage.on(Laya.Event.MOUSE_WHEEL, Laya.stage, relay("scroll"))
}

async function handleCommand(command: ViewerCommand) {
  try {
    if (!command || typeof command.requestId !== "string") return
    if (command.expectedRuntimeEventSeq !== undefined && command.expectedRuntimeEventSeq !== runtime.interactionSeq) {
      respond(command.requestId, undefined, "state_version_conflict: a runtime interaction occurred before execution; refresh the Broker state")
      return
    }
    switch (command.kind) {
      case "render": {
        const value = await renderScene(command.scene)
        post({ kind: "rendered", value })
        respond(command.requestId, value)
        return
      }
      case "render-compiled-preview": {
        const value = await renderCompiledPreview(command.source)
        post({ kind: "rendered", value })
        respond(command.requestId, value)
        return
      }
      case "set-view": {
        const nextFitMode: ViewerFitMode = command.view.fitMode === "fullscreen" || command.view.fitMode === "contain"
          ? command.view.fitMode
          : runtime.fitMode
        const nextLocale = typeof command.view.locale === "string" ? command.view.locale : runtime.locale
        const nextStringsXml = typeof command.view.stringsXml === "string" ? command.view.stringsXml : runtime.stringsXml
        const nextBranch = typeof command.view.branch === "string" ? command.view.branch : runtime.branch
        const view = {
          zoom: runtime.zoom,
          background: runtime.background,
          width: runtime.width,
          height: runtime.height,
          ...command.view,
          fitMode: nextFitMode,
          locale: nextLocale,
          stringsXml: nextStringsXml,
          branch: nextBranch,
        }
        if (!Number.isFinite(view.zoom) || view.zoom < 0.1 || view.zoom > 4 || !/^#[0-9a-fA-F]{6}$/.test(view.background)) throw new Error("Invalid render view")
        if (!Number.isInteger(view.width) || !Number.isInteger(view.height)) throw new Error("Invalid viewport")
        checkImageDimensions(view.width, view.height)
        const needsRebuild = (Boolean(runtime.scene) || Boolean(runtime.compiledMode && runtime.compiledTarget))
          && (nextStringsXml !== runtime.stringsXml || nextBranch !== runtime.branch)
        runtime.zoom = view.zoom
        runtime.background = view.background
        runtime.width = view.width
        runtime.height = view.height
        runtime.fitMode = nextFitMode
        runtime.locale = nextLocale
        runtime.stringsXml = nextStringsXml
        runtime.branch = nextBranch
        runtime.translations = parseStringsXmlToMap(nextStringsXml)
        Laya.stage.bgColor = view.background
        if (runtime.compiledMode) {
          applyNativeLocalizationAndBranch(runtime.compiledPackageIds, runtime.compiledOriginalStringTables, runtime.branch, runtime.stringsXml)
          if (needsRebuild) {
            await rebuildCompiledPreviewComponent()
          }
        } else if (needsRebuild) {
          await rebuildCurrentScene()
        }
        resize()
        respond(command.requestId, { view, ...(runtime.current ? { observation: createObservation() } : {}) })
        return
      }
      case "set-pick-mode":
        pickOverlay?.setEnabled(Boolean(command.enabled))
        respond(command.requestId, { enabled: Boolean(command.enabled) })
        return
      case "set-selected-target":
        pickOverlay?.setSelectedTarget(typeof command.targetId === "string" && command.targetId ? command.targetId : null)
        respond(command.requestId, { targetId: command.targetId ?? null })
        return
      case "set-stage-display": {
        if (typeof command.panX === "number" && Number.isFinite(command.panX)) runtime.panX = Math.round(command.panX)
        if (typeof command.panY === "number" && Number.isFinite(command.panY)) runtime.panY = Math.round(command.panY)
        if (typeof command.checkerboard === "boolean") runtime.checkerboard = command.checkerboard
        if (typeof command.muted === "boolean") runtime.muted = command.muted
        updateCheckerboard()
        layoutCurrent()
        respond(command.requestId, { panX: runtime.panX, panY: runtime.panY, checkerboard: runtime.checkerboard, muted: runtime.muted })
        return
      }
      case "sync-source-revision": {
        const nextRevision = typeof command.sourceRevision === "string" ? command.sourceRevision.trim() : ""
        if (!nextRevision || nextRevision.length > 128) throw new Error("Invalid sourceRevision")
        runtime.sourceRevision = nextRevision
        runtime.interactionSeq = 0
        respond(command.requestId, { sourceRevision: nextRevision })
        return
      }
      case "play-transition":
        if (runtime.compiledMode) playNativeTransition(runtime.current, command.transitionName)
        else playRootTransition(command.transitionName)
        respond(command.requestId)
        return
      case "observe":
        respond(command.requestId, createObservation())
        return
      case "apply-operations": {
        if (!runtime.current) throw new Error("请先渲染一个 FairyGUI 组件。")
        checkRuntimeMetadata(command.operations)
        const budget = new ObservationBudget()
        const observations = runtime.compiledMode
          ? command.operations.map((operation) => applyNativeOperation(operation, runtime.objects, runtime.objectPaths, budget, "Viewer"))
          : command.operations.map((operation) => applyOperation(operation, budget))
        await nextRuntimeFrame()
        pickOverlay?.refreshSelected()
        respond(command.requestId, { observations, observation: createObservation(budget) })
        return
      }
      case "capture": {
        checkImageDimensions(runtime.width, runtime.height)
        flushRuntimeFrame()
        const runtimeEventSeq = runtime.interactionSeq
        const observation = runtime.current ? createObservation() : undefined
        const blob = await captureStageToPngBlob(runtime.width, runtime.height)
        const data = await blob.arrayBuffer()
        runtime.port?.postMessage({ kind: "response", requestId: command.requestId, ok: true, runtimeEventSeq, value: { data, type: blob.type, observation } } satisfies ViewerRuntimeMessage, [data])
        return
      }
    }
  } catch (error) {
    if (command?.kind === "render" || command?.kind === "render-compiled-preview") resetScene()
    respond(command.requestId, undefined, formatError(error))
  }
}

function compiledPreviewFileUrl(previewKey: string, filePath: string) {
  return `/runtime-preview/${encodeURIComponent(previewKey)}/${filePath.split("/").map(encodeURIComponent).join("/")}`
}

function compiledPreviewPackagePrefix(previewKey: string, publishName: string) {
  return `/runtime-preview/${encodeURIComponent(previewKey)}/${encodeURIComponent(publishName)}`
}

async function renderCompiledPreview(source: ViewerCompiledPreviewSource): Promise<ViewerRendered> {
  if (source?.schemaVersion !== 1 || !Array.isArray(source.packages) || !Array.isArray(source.files) || !source.target) {
    throw new Error("Compiled Preview 契约无效。")
  }
  if (source.sourceRevision !== runtime.sourceRevision) {
    throw new Error("Compiled Preview 与当前工程修订版本不一致。")
  }
  checkRuntimeMetadata(source)
  checkBudget(source.packages.length, RUNTIME_LIMITS.nodes, "compiled_preview_packages")
  checkBudget(source.files.length, RUNTIME_LIMITS.nodes, "compiled_preview_files")

  resetScene()
  runtime.compiledMode = true
  runtime.diagnostics = source.diagnostics.map((item) => ({ ...item }))

  const previewKey = `p${++runtime.compiledPreviewSeq}`
  const bytesByPath = new Map<string, Uint8Array<ArrayBuffer>>()
  for (const file of source.files) {
    if (!(file.data instanceof ArrayBuffer) || file.data.byteLength !== file.size) {
      throw new Error(`Compiled Preview file size mismatch: ${file.path}`)
    }
    bytesByPath.set(file.path, new Uint8Array(file.data))
  }

  let inflatedBytes = 0
  let packageItems = 0
  const metadataBudget = createMetadataBudget()
  for (const pkg of source.packages) {
    if (!(pkg.fuiData instanceof ArrayBuffer)) {
      throw new Error(`Compiled Preview package binary missing: ${pkg.packageId}`)
    }
    const signal = AbortSignal.any([runtime.loading.signal, AbortSignal.timeout(RUNTIME_LIMITS.loadMs)])
    const encoded = new Uint8Array(pkg.fuiData)
    runtime.budget.encoded(encoded.byteLength)
    const bytes = await decompressFuiIfNeeded(encoded, signal, RUNTIME_LIMITS.inflatedBytes - inflatedBytes)
    inflatedBytes += bytes.byteLength
    packageItems += validateNativePackageMetadata(bytes, metadataBudget)
    checkBudget(packageItems, RUNTIME_LIMITS.nodes, "package_items")
    const loaded = fgui.UIPackage.addPackage(compiledPreviewPackagePrefix(previewKey, pkg.publishName), bytes.buffer)
    runtime.compiledPackageIds.push(loaded.id)
    if (loaded.id !== pkg.packageId) {
      throw new Error(`Compiled Preview 包 ID 不匹配：${pkg.packageId}`)
    }
  }

  const { requiredFiles, spineItems } = collectNativeRequiredResources({
    packageIds: runtime.compiledPackageIds,
    packageNames: source.packages.map((pkg) => pkg.publishName || pkg.packageName),
    files: source.files,
    urlForPath: (filePath) => compiledPreviewFileUrl(previewKey, filePath),
    budget: runtime.budget,
    missingResourcePolicy: "warn",
    onWarning: (message) => {
      addDiagnosticOnce("warning", "compiled_preview_resource_missing", `component:${source.target.packageId}/${source.target.componentId}`, message)
    },
  })
  runtime.compiledSpineItems = spineItems

  await preloadNativePackageFiles({
    files: source.files,
    requiredFiles,
    spineItems,
    packageIds: runtime.compiledPackageIds,
    urlForPath: (filePath) => compiledPreviewFileUrl(previewKey, filePath),
    readFile: (filePath) => {
      const data = bytesByPath.get(filePath)
      if (!data) throw new Error(`Compiled Preview resource missing: ${filePath}`)
      return data
    },
    loadingSignal: runtime.loading.signal,
    budget: runtime.budget,
    loaderUrls: runtime.loaderUrls,
    imageUrls: runtime.imageUrls,
    blobUrls: runtime.blobUrls,
    audios: runtime.audios,
    ownedSpineTemplets: runtime.ownedSpineTemplets,
    onSpineError: (entry, error) => {
      addDiagnosticOnce(
        "error",
        "loader3d_spine_load_failed",
        `component:${source.target.packageId}/${source.target.componentId}`,
        `Spine 运行时加载失败 (${entry.skeletonPath})：${formatError(error)}`,
      )
    },
  })
  runtime.preloadedTextureCount = runtime.budget.textures

  applyNativeLocalizationAndBranch(runtime.compiledPackageIds, runtime.compiledOriginalStringTables, runtime.branch, runtime.stringsXml)
  const pkg = fgui.UIPackage.getById(source.target.packageId)
  const item = pkg?.getItemById(source.target.componentId)
  if (!pkg || !item) {
    throw new Error(`Compiled Preview 未注册组件：${source.target.packageName}/${source.target.componentName}`)
  }
  const current = pkg.createObject(item.name || source.target.componentName)
  if (!current) {
    throw new Error(`无法创建组件：${source.target.packageName}/${source.target.componentName}`)
  }

  const rootKey = `${source.target.packageId}/${source.target.componentId}`
  if (runtime.lastRootKey && runtime.lastRootKey !== rootKey) {
    runtime.panX = 0
    runtime.panY = 0
  }
  runtime.lastRootKey = rootKey
  runtime.compiledTarget = { ...source.target }
  runtime.rootDesignWidth = Math.max(1, Number(current.sourceWidth || current.width || 1))
  runtime.rootDesignHeight = Math.max(1, Number(current.sourceHeight || current.height || 1))
  runtime.current = current
  runtime.rootRecord = null
  fgui.GRoot.inst.removeChildren(0, -1, false)
  fgui.GRoot.inst.addChild(current)
  runtime.objectPaths = new WeakMap()
  indexNativeObjects(current, `/${source.target.packageId}/${source.target.componentId}`, runtime.objects, runtime.objectPaths)
  layoutCurrent()
  await nextRuntimeFrame()
  pickOverlay?.refreshSelected()

  return {
    packageId: source.target.packageId,
    componentId: source.target.componentId,
    packageName: source.target.packageName,
    componentName: source.target.componentName,
    width: Number(current.width || 0),
    height: Number(current.height || 0),
    transitions: nativeTransitionNames(current),
    diagnostics: runtime.diagnostics.map((entry) => ({ ...entry })),
    ...createObservation(),
  }
}

async function rebuildCompiledPreviewComponent() {
  if (!runtime.compiledTarget) return
  fgui.GRoot.inst?.removeChildren(0, -1, true)
  for (const object of runtime.ownedObjects) {
    if (!object.parent && !object.isDisposed) { try { object.dispose() } catch {} }
  }
  runtime.ownedObjects.clear()
  runtime.budget.nodes = 0
  runtime.budget.textures = runtime.preloadedTextureCount
  runtime.current = null
  runtime.objects.clear()
  runtime.objectPaths = new WeakMap()

  const pkg = fgui.UIPackage.getById(runtime.compiledTarget.packageId)
  const item = pkg?.getItemById(runtime.compiledTarget.componentId)
  if (!pkg || !item) return
  const current = pkg.createObject(item.name || runtime.compiledTarget.componentName)
  if (!current) return
  runtime.rootDesignWidth = Math.max(1, Number(current.sourceWidth || current.width || 1))
  runtime.rootDesignHeight = Math.max(1, Number(current.sourceHeight || current.height || 1))
  runtime.current = current
  fgui.GRoot.inst.removeChildren(0, -1, false)
  fgui.GRoot.inst.addChild(current)
  indexNativeObjects(current, `/${runtime.compiledTarget.packageId}/${runtime.compiledTarget.componentId}`, runtime.objects, runtime.objectPaths)
  layoutCurrent()
  await nextRuntimeFrame()
  pickOverlay?.refreshSelected()
}

async function renderScene(scene: ViewerScene): Promise<ViewerRendered> {
  validateScene(scene)
  resetScene()
  runtime.scene = scene
  runtime.diagnostics = scene.diagnostics.map((item) => ({ ...item }))
  runtime.components = new Map(scene.components.map((entry) => [resourceKey(entry.packageId, entry.resource.id), entry]))
  runtime.assets = new Map(scene.assets.map((entry) => [resourceKey(entry.packageId, entry.resource.id), entry]))
  await prepareAssets()

  const rootEntry = runtime.components.get(resolveBranchedComponentKey(scene.root.packageId, scene.root.resourceId))
  if (!rootEntry) throw new Error(`Viewer Scene 缺少根组件 ${scene.root.packageId}/${scene.root.resourceId}。`)
  const rootPath = `/${scene.root.packageId}/${scene.root.resourceId}`
  const current = await buildComponent(scene.root.packageId, scene.root.resourceId, rootPath, new Set())
  const rootKey = `${scene.root.packageId}/${scene.root.resourceId}`
  if (runtime.lastRootKey && runtime.lastRootKey !== rootKey) {
    runtime.panX = 0
    runtime.panY = 0
  }
  runtime.lastRootKey = rootKey
  runtime.rootDesignWidth = Math.max(1, Number(rootEntry.resource.component.size.width || current.width || 1))
  runtime.rootDesignHeight = Math.max(1, Number(rootEntry.resource.component.size.height || current.height || 1))
  runtime.current = current
  runtime.rootRecord = runtime.records.get(rootPath) ?? null
  fgui.GRoot.inst.removeChildren(0, -1, false)
  fgui.GRoot.inst.addChild(current)
  layoutCurrent()
  playAutoTransitions()
  await nextRuntimeFrame()
  pickOverlay?.refreshSelected()

  return {
    packageId: rootEntry.packageId,
    componentId: rootEntry.resource.id,
    packageName: rootEntry.packageName,
    componentName: rootEntry.resource.name,
    width: Number(current.width || 0),
    height: Number(current.height || 0),
    transitions: rootEntry.resource.component.transitions.map(({ name }) => name),
    diagnostics: runtime.diagnostics.map((item) => ({ ...item })),
    ...createObservation(),
  }
}

async function rebuildCurrentScene() {
  const scene = runtime.scene
  if (!scene) return
  killTweeners()
  for (const control of runtime.controls.values()) closeComboPopup(control)
  fgui.GRoot?.inst?.removeChildren?.(0, -1, false)
  for (const object of runtime.ownedObjects) {
    if (!object.parent && !object.isDisposed) { try { object.dispose() } catch {} }
  }
  runtime.ownedObjects.clear()
  runtime.objects.clear()
  runtime.objectPaths = new WeakMap()
  runtime.records.clear()
  runtime.recordByObject = new WeakMap()
  runtime.gearBaselines = new WeakMap()
  runtime.gearTweeners = new WeakMap()
  runtime.loaderComponentChildren = new WeakMap()
  runtime.loaderIconTokens = new WeakMap()
  runtime.controls.clear()
  runtime.scrollAreas.clear()
  runtime.listItemOwners.clear()
  runtime.budget = new ResourceBudget()

  const rootEntry = runtime.components.get(resolveBranchedComponentKey(scene.root.packageId, scene.root.resourceId))
  if (!rootEntry) return
  const rootPath = `/${scene.root.packageId}/${scene.root.resourceId}`
  const current = await buildComponent(scene.root.packageId, scene.root.resourceId, rootPath, new Set())
  runtime.rootDesignWidth = Math.max(1, Number(rootEntry.resource.component.size.width || current.width || 1))
  runtime.rootDesignHeight = Math.max(1, Number(rootEntry.resource.component.size.height || current.height || 1))
  runtime.current = current
  runtime.rootRecord = runtime.records.get(rootPath) ?? null
  fgui.GRoot.inst.addChild(current)
  layoutCurrent()
  playAutoTransitions()
  await nextRuntimeFrame()
  pickOverlay?.refreshSelected()
}

function resolveBranchedComponentKey(packageId: string, resourceId: string): string {
  const baseKey = resourceKey(packageId, resourceId)
  if (!runtime.branch) return baseKey
  const base = runtime.components.get(baseKey)
  if (!base?.resource.branchItemIds?.length) return baseKey
  for (const branchItemId of base.resource.branchItemIds) {
    const candidateKey = resourceKey(packageId, branchItemId)
    const candidate = runtime.components.get(candidateKey)
    if (candidate?.resource.branch === runtime.branch) return candidateKey
  }
  return baseKey
}

function resolveBranchedAssetKey(packageId: string, resourceId: string): string {
  const baseKey = resourceKey(packageId, resourceId)
  if (!runtime.branch) return baseKey
  const base = runtime.prepared.get(baseKey)
  if (!base?.resource.branchItemIds?.length) return baseKey
  for (const branchItemId of base.resource.branchItemIds) {
    const candidateKey = resourceKey(packageId, branchItemId)
    const candidate = runtime.prepared.get(candidateKey)
    if (candidate?.resource.branch === runtime.branch) return candidateKey
  }
  return baseKey
}

function translateNodeField(record: ComponentRecord, nodeId: string, suffix?: string): string | undefined {
  if (runtime.translations.size === 0) return undefined
  const compMap = runtime.translations.get(`${record.packageId}${record.resource.id}`)
  if (!compMap) return undefined
  return compMap.get(suffix ? `${nodeId}-${suffix}` : nodeId)
}

function validateScene(scene: ViewerScene) {
  if (scene?.schemaVersion !== 1 || !Array.isArray(scene.components) || !Array.isArray(scene.assets)) throw new Error("Viewer Scene 契约无效。")
  if (scene.sourceRevision !== runtime.sourceRevision) throw new Error("Viewer Scene 与当前工程版本不一致，请刷新工程。")
  if (scene.components.length + scene.assets.length > 5_000) throw new Error("Viewer Scene 资源数量超过上限。")
  checkRuntimeMetadata(scene)
  const budget = new ResourceBudget()
  for (const asset of scene.assets) {
    if (!(asset.data instanceof ArrayBuffer)) throw new Error(`Viewer 资产 ${asset.packageId}/${asset.resource.id} 缺少二进制数据。`)
    budget.encoded(asset.data.byteLength)
  }
}

async function prepareAssets() {
  for (const [key, entry] of runtime.assets) {
    const resource = entry.resource as UamAssetResource
    const prepared: PreparedAsset = { resource }
    if (resource.kind === "image") {
      prepared.texture = await loadTexture(entry.data, resource.sourcePath || resource.fileName || resource.name)
    } else if (resource.kind === "movieClip") {
      prepared.frames = await loadMovieClip(entry.data, resource)
    } else if (resource.kind === "spine" || resource.kind === "dragonBones") {
      prepared.skeleton = parseRuntimeSkeletonMetadata(resource, entry.data)
      prepared.url = createBlobUrl(entry.data, mimeType(resource.sourcePath || resource.file || resource.name))
    } else {
      const fileHint = resource.sourcePath
        || ("fileName" in resource && resource.fileName ? resource.fileName : "")
        || ("file" in resource && resource.file ? resource.file : "")
        || resource.name
      prepared.url = createBlobUrl(entry.data, mimeType(fileHint))
      if (resource.kind === "sound" && prepared.url) {
        const audio = new Audio()
        audio.preload = "auto"
        audio.src = prepared.url
        runtime.audios.set(prepared.url, audio)
      }
    }
    runtime.prepared.set(key, prepared)
  }
  for (const [key, entry] of runtime.assets) {
    if (entry.resource.kind === "font") prepareBitmapFont(key, entry.resource as UamAssetResource, entry.data)
  }
  for (const [key, entry] of runtime.assets) {
    if (entry.resource.kind === "spine") {
      await prepareSpineAsset(key, entry.resource as UamAssetResource, entry.data)
    }
  }
}

async function loadTexture(data: ArrayBuffer, path: string) {
  const signal = AbortSignal.any([runtime.loading.signal, AbortSignal.timeout(RUNTIME_LIMITS.loadMs)])
  const type = mimeType(path, data)
  const image = await reserveImage(data, type, runtime.budget, signal)
  const url = createBlobUrl(image.data, type)
  runtime.imageUrls.add(url)
  const texture = await loadRuntimeTexture(url, signal)
  if (!texture) throw new Error(`无法解码 Viewer 图片资源：${path}`)
  return texture
}

async function loadMovieClip(data: ArrayBuffer, resource: UamAssetResource) {
  const parsed = parseJta(new Uint8Array(data))
  checkBudget(parsed.textures.length + parsed.frames.length + runtime.budget.textures, RUNTIME_LIMITS.textures, "textures")
  const textures: any[] = []
  for (const [index, texture] of parsed.textures.entries()) textures.push(await loadTexture(texture.raw.slice().buffer, `${resource.name}#${index}.png`))
  return parsed.frames.map((frame, index) => {
    if (frame.textureIndex < 0) return { addDelay: movieFrameDelay(resource, index, parsed.fps) }
    const base = textures[frame.textureIndex]
    runtime.budget.texture()
    const texture = Laya.Texture.create(
      base,
      0,
      0,
      frame.rectWidth || base.width,
      frame.rectHeight || base.height,
      frame.rectX,
      frame.rectY,
      parsed.boundsWidth,
      parsed.boundsHeight,
    )
    runtime.ownedTextures.push(texture)
    return { addDelay: movieFrameDelay(resource, index, parsed.fps), texture }
  })
}

function movieFrameDelay(resource: UamAssetResource, index: number, fps: number) {
  return resource.kind === "movieClip"
    ? resource.movieClip.frames[index]?.addDelay ?? Math.round(1_000 / Math.max(1, fps))
    : 0
}

function prepareBitmapFont(key: string, resource: UamAssetResource, data: ArrayBuffer) {
  const parsed = parseFntSource(new Uint8Array(data))
  const font = new Laya.BitmapFont()
  const fontProps = resource.kind === "font" ? resource.font : undefined
  font.tint = fontProps?.tint !== false
  font.autoScaleSize = fontProps?.autoScale === true || parsed.resizable
  font.fontSize = Math.max(1, parsed.fontSize || numberValue(fontProps?.fontSize, 12))
  font.lineHeight = Math.max(font.fontSize, parsed.lineHeight || numberValue(fontProps?.lineHeight, font.fontSize))
  const [packageId, resourceId] = splitResourceKey(key)
  const mainTextureId = fontProps?.textureId ?? ""
  const mainTexture = mainTextureId ? runtime.prepared.get(resourceKey(packageId, mainTextureId))?.texture : undefined

  for (const glyph of parsed.glyphs) {
    let texture = glyph.img ? runtime.prepared.get(resourceKey(packageId, glyph.img))?.texture : undefined
    if (!texture && mainTexture && glyph.width > 0 && glyph.height > 0) {
      runtime.budget.texture()
      texture = Laya.Texture.create(mainTexture, glyph.x, glyph.y, glyph.width, glyph.height)
      runtime.ownedTextures.push(texture)
    }
    if (!texture) {
      addDiagnostic("warning", "font_glyph_missing", `font:${key}`, `字体 ${resource.name} 的字符 ${glyph.charId} 缺少图片。`)
      continue
    }
    font.dict[glyph.charId] = {
      x: glyph.xoffset,
      y: glyph.yoffset,
      width: glyph.width || texture.width,
      height: glyph.height || texture.height,
      advance: glyph.xadvance || numberValue(fontProps?.xAdvance, glyph.width || texture.width),
      texture,
    }
  }
  const fontName = `ui://${packageId}${resourceId}`
  Laya.Text.registerBitmapFont(fontName, font)
  runtime.bitmapFonts.push(fontName)
}

async function buildComponent(
  packageId: string,
  resourceId: string,
  path: string,
  ancestry: Set<string>,
  options: { deferValueVisual?: boolean } = {},
): Promise<any> {
  checkBudget(path.length, RUNTIME_LIMITS.stringLength, "object_path")
  checkBudget(path.split("/").length - 2, RUNTIME_LIMITS.depth, "scene_depth")
  runtime.loading.signal.throwIfAborted()
  const key = resolveBranchedComponentKey(packageId, resourceId)
  const entry = runtime.components.get(key)
  if (!entry) return missingComponent(path, `找不到组件 ${key}`)
  if (ancestry.has(key)) return missingComponent(path, `循环组件引用 ${entry.packageName}/${entry.resource.name}`)
  const nextAncestry = new Set(ancestry).add(key)
  const object = newObject(fgui.GComponent)
  const componentProps = entry.resource.component.properties
  const compWidth = entry.resource.component.size.width
  const compHeight = entry.resource.component.size.height
  object.name = entry.resource.name
  object.sourceWidth = compWidth
  object.sourceHeight = compHeight
  object.initWidth = compWidth
  object.initHeight = compHeight
  object.setSize(compWidth, compHeight)
  if (componentProps.pivot && (componentProps.pivot.x !== 0 || componentProps.pivot.y !== 0 || componentProps.pivotAsAnchor === true)) {
    object.setPivot(componentProps.pivot.x, componentProps.pivot.y, componentProps.pivotAsAnchor === true)
  }
  object.opaque = componentProps.opaque
  registerObject(path, object)
  const initialControllerIndex = (controller: UamComponentResource["component"]["controllers"][number]) => {
    const homeType = String(controller.homePageType ?? "").toLowerCase()
    if (runtime.branch && (homeType === "branch" || homeType === "2")) {
      const idx = controller.pages.findIndex((p) => p.name === runtime.branch)
      if (idx >= 0) return idx
    }
    if ((homeType === "specific" || homeType === "1") && controller.homePage) {
      const idx = controller.pages.findIndex(
        (p) => p.id === controller.homePage || p.name === controller.homePage,
      )
      if (idx >= 0) return idx
    }
    return controller.selectedIndex
  }
  const record: ComponentRecord = {
    path,
    packageId,
    resource: entry.resource,
    object,
    nodes: new Map(),
    controllers: new Map(entry.resource.component.controllers.map((controller) => [controller.name, initialControllerIndex(controller)])),
    previousControllers: new Map(entry.resource.component.controllers.map((controller) => [controller.name, initialControllerIndex(controller)])),
  }
  runtime.records.set(path, record)
  runtime.recordByObject.set(object, record)

  if (entry.resource.component.properties.bgColorEnabled) {
    const background = newObject(fgui.GGraph)
    background.name = "__background"
    background.setSize(object.width, object.height)
    background.drawRect(0, null, entry.resource.component.properties.bgColor || "#000000")
    background.touchable = false
    object.addChild(background)
  }

  for (const node of entry.resource.component.displayList) {
    const nodePath = `${path}/${node.id}`
    const child = await buildNode(record, node, nodePath, nextAncestry)
    record.nodes.set(node.id, child)
    object.addChild(child)
  }
  linkGroupsAndRelations(record)
  applyRecordGears(record)
  applyComponentMask(record)
  if (entry.resource.component.properties.overflow === 1) object.displayObject.scrollRect = new Laya.Rectangle(0, 0, object.width, object.height)
  else if (entry.resource.component.properties.overflow === 2) {
    object.displayObject.scrollRect = new Laya.Rectangle(0, 0, object.width, object.height)
    installScrollArea(path, object, entry.resource.component.properties.scrollType)
  }
  configureComponentControl(record, options.deferValueVisual === true)
  return object
}

async function buildNode(record: ComponentRecord, node: UamDisplayNode, path: string, ancestry: Set<string>) {
  checkBudget(path.length, RUNTIME_LIMITS.stringLength, "object_path")
  checkBudget(path.split("/").length - 2, RUNTIME_LIMITS.depth, "scene_depth")
  let object: any
  let naturalWidth = 0
  let naturalHeight = 0

  if (node.kind === "component") {
    object = await buildComponent(node.resource.packageId || record.packageId, node.resource.resourceId, path, ancestry, { deferValueVisual: true })
    naturalWidth = object.width
    naturalHeight = object.height
  } else if (["button", "label", "comboBox", "progressBar", "slider", "scrollBar"].includes(node.kind)) {
    const derived = node as typeof node & { src: string; packageId: string }
    object = derived.src
      ? await buildComponent(derived.packageId || record.packageId, derived.src, path, ancestry, { deferValueVisual: true })
      : newObject(fgui.GComponent)
    naturalWidth = object.width
    naturalHeight = object.height
  } else if (node.kind === "image") {
    object = newObject(fgui.GImage)
    const prepared = runtime.prepared.get(resolveBranchedAssetKey(node.resource.packageId || record.packageId, node.resource.resourceId))
    const resource = prepared?.resource
    if (prepared && resource?.kind === "image") {
      object.image.texture = prepared.texture
      naturalWidth = resource.dimensions?.width || prepared.texture?.width || 0
      naturalHeight = resource.dimensions?.height || prepared.texture?.height || 0
      if (resource.image.scale9Grid) object.image.scale9Grid = new Laya.Rectangle(...resource.image.scale9Grid)
      object.image.scaleByTile = resource.image.scaleOption === 2
      object.image.tileGridIndice = resource.image.tileGridIndice
    } else addDiagnostic("error", "image_missing", path, `图片节点 ${node.name || node.id} 缺少源资源。`)
  } else if (node.kind === "movieClip") {
    object = newObject(fgui.GMovieClip)
    const prepared = runtime.prepared.get(resolveBranchedAssetKey(node.resource.packageId || record.packageId, node.resource.resourceId))
    if (prepared?.resource.kind === "movieClip" && object.displayObject instanceof fgui.MovieClip) {
      naturalWidth = prepared.resource.dimensions.width
      naturalHeight = prepared.resource.dimensions.height
      object.displayObject.interval = prepared.resource.movieClip.interval
      object.displayObject.repeatDelay = prepared.resource.movieClip.repeatDelay
      object.displayObject.swing = prepared.resource.movieClip.swing
      object.displayObject.frames = prepared.frames
    } else addDiagnostic("error", "movie_clip_missing", path, `MovieClip 节点 ${node.name || node.id} 缺少 JTA 资源。`)
  } else if (node.kind === "text") object = newObject(fgui.GTextField)
  else if (node.kind === "richText") object = newObject(fgui.GRichTextField)
  else if (node.kind === "textInput") object = newObject(fgui.GTextInput)
  else if (node.kind === "graph") object = newObject(fgui.GGraph)
  else if (node.kind === "group") object = newObject(fgui.GGroup)
  else if (node.kind === "list") object = newObject(fgui.GList)
  else if (node.kind === "tree") object = newObject(fgui.GTree)
  else if (node.kind === "loader") object = await buildLoader(record, node, path, ancestry)
  else if (node.kind === "loader3D") {
    const ref = parseFairyUrl(node.url)
    const prepared = ref ? runtime.prepared.get(resolveBranchedAssetKey(ref.packageId, ref.resourceId)) : undefined
    if (prepared?.spineTemplet && typeof fgui.GLoader3D === "function") {
      object = newObject(fgui.GLoader3D)
    } else {
      object = newObject(fgui.GComponent)
    }
    if (prepared?.skeleton) {
      naturalWidth = prepared.skeleton.width
      naturalHeight = prepared.skeleton.height
    } else if (prepared?.resource && "dimensions" in prepared.resource && prepared.resource.dimensions) {
      naturalWidth = prepared.resource.dimensions.width || 0
      naturalHeight = prepared.resource.dimensions.height || 0
    }
  }
  else {
    object = newObject(fgui.GComponent)
    addDiagnostic("warning", "node_runtime_partial", path, `节点类型 ${node.kind} 暂无对应的 Laya 运行时内容。`)
  }

  registerObject(path, object)
  object.name = node.name || node.id
  applyNodeBase(record, object, node, naturalWidth, naturalHeight)
  await applyNodeSpecific(record, object, node, path)
  if (node.kind === "component") applyComponentInstanceProperties(record, object, node, path)
  configureNodeControl(record, object, node, path)
  return object
}

async function buildLoader(record: ComponentRecord, node: Extract<UamDisplayNode, { kind: "loader" }>, path: string, ancestry: Set<string>) {
  const ref = parseFairyUrl(node.url)
  if (ref) {
    const component = runtime.components.get(resourceKey(ref.packageId, ref.resourceId))
    if (component) return buildComponent(ref.packageId, ref.resourceId, path, ancestry)
  }
  const loader = newObject(fgui.GLoader)
  if (!ref) {
    if (node.url) addDiagnostic("warning", "external_loader_unsupported", path, `Loader 外部 URL 不在只读工程依赖中：${node.url}`)
    return loader
  }
  const prepared = runtime.prepared.get(resolveBranchedAssetKey(ref.packageId, ref.resourceId))
  if (prepared?.resource.kind === "image") {
    loader.content.texture = prepared.texture
    loader.sourceWidth = prepared.resource.dimensions?.width || prepared.texture?.width || 0
    loader.sourceHeight = prepared.resource.dimensions?.height || prepared.texture?.height || 0
  } else if (prepared?.resource.kind === "movieClip") {
    loader.content.interval = prepared.resource.movieClip.interval
    loader.content.repeatDelay = prepared.resource.movieClip.repeatDelay
    loader.content.swing = prepared.resource.movieClip.swing
    loader.content.frames = prepared.frames
    loader.sourceWidth = prepared.resource.dimensions.width
    loader.sourceHeight = prepared.resource.dimensions.height
  } else addDiagnostic("warning", "loader_resource_missing", path, `Loader 资源不可呈现：${node.url}`)
  return loader
}

function hasExplicitNodePivot(node: UamDisplayNode) {
  return Boolean(node.pivot && (node.pivot.x !== 0 || node.pivot.y !== 0 || node.pivotAsAnchor === true))
}

function applyNodeBase(record: ComponentRecord, object: any, node: UamDisplayNode, naturalWidth: number, naturalHeight: number) {
  object.minWidth = node.minSize.width
  object.minHeight = node.minSize.height
  object.maxWidth = node.maxSize.width
  object.maxHeight = node.maxSize.height
  const width = node.size.width || naturalWidth
  const height = node.size.height || naturalHeight
  object.initWidth = width
  object.initHeight = height
  object.setXY(node.position.x, node.position.y)
  object.setSize(width, height, true)
  if (hasExplicitNodePivot(node) && node.pivot) {
    object.setPivot(node.pivot.x, node.pivot.y, node.pivotAsAnchor === true)
  }
  object.setScale(node.scale.x, node.scale.y)
  object.setSkew(node.skew.x, node.skew.y)
  object.visible = node.visible
  object.touchable = node.touchable
  object.grayed = node.grayed
  object.alpha = node.alpha
  object.rotation = node.rotation
  object.tooltips = translateNodeField(record, node.id, "tips") ?? (node.tooltips || null)
  if (node.blendMode !== "normal" && node.blendMode !== "none") object.blendMode = node.blendMode
  if (node.filter) {
    const applied = applyNodeFilter(object, node.filter, node.filterData)
    if (!applied) addDiagnostic("warning", "filter_runtime_partial", objectPath(object), `滤镜 ${node.filter} 暂未支持 Viewer 渲染。`)
  }
  const scroll = runtime.scrollAreas.get(objectPath(object))
  if (scroll) applyScroll(scroll, 0, 0)
}

async function applyNodeSpecific(record: ComponentRecord, object: any, node: UamDisplayNode, path: string) {
  if (node.kind === "image") {
    object.color = node.color
    object.flip = node.flip
    object.fillMethod = node.fillMethod
    object.fillOrigin = node.fillOrigin
    object.fillClockwise = node.fillClockwise
    object.fillAmount = normalizeFillAmount(node.fillAmount)
  } else if (node.kind === "movieClip") {
    object.color = node.color
    object.frame = node.frame
    object.playing = node.playing
  } else if (node.kind === "text" || node.kind === "richText" || node.kind === "textInput") {
    applyTextProperties(object, node, translateNodeField(record, node.id))
    if (node.kind === "textInput") {
      object.promptText = translateNodeField(record, node.id, "prompt") ?? node.promptText
      object.maxLength = node.maxLength
      object.restrict = node.restrict || null
      object.password = node.password
    }
  } else if (node.kind === "graph") {
    if (node.graphType === 1) object.drawRect(node.lineSize, node.lineColor, node.fillColor, node.cornerRadius)
    else if (node.graphType === 2) object.drawEllipse(node.lineSize, node.lineColor, node.fillColor)
    else if (node.graphType === 3) object.drawPolygon(node.lineSize, node.lineColor, node.fillColor, node.points ?? [])
    else if (node.graphType === 4) object.drawRegularPolygon(node.lineSize, node.lineColor, node.fillColor, node.sides, node.startAngle, node.distances)
  } else if (node.kind === "group") {
    object.layout = node.layout
    object.lineGap = node.lineGap
    object.columnGap = node.columnGap
    object.excludeInvisibles = node.excludeInvisibles
    object.autoSizeDisabled = node.autoSizeDisabled
    object.mainGridIndex = node.mainGridIndex
  } else if (node.kind === "list" || node.kind === "tree") {
    object.layout = node.layout
    object.lineGap = node.lineGap
    object.columnGap = node.columnGap
    object.lineCount = node.lineCount
    object.columnCount = node.columnCount
    object.selectionMode = node.selectionMode
    object.autoResizeItem = node.autoResizeItem
    object.align = horizontalAlign(node.align)
    object.verticalAlign = verticalAlign(node.vAlign)
    await populateList(record, object, node, path)
  } else if (node.kind === "loader") {
    object.fill = node.fill
    object.shrinkOnly = node.shrinkOnly
    object.autoSize = node.autoSize
    object.align = horizontalAlign(node.align)
    object.verticalAlign = verticalAlign(node.vAlign)
    object.playing = node.playing
    object.frame = node.frame
    object.color = node.color
    object.fillMethod = node.fillMethod
    object.fillOrigin = node.fillOrigin
    object.fillClockwise = node.fillClockwise
    object.fillAmount = normalizeFillAmount(node.fillAmount)
    object.updateLayout?.()
  } else if (node.kind === "loader3D") {
    if (object instanceof fgui.GLoader3D) {
      applyLoader3DSpine(object, node, path)
    } else {
      renderLoader3DPlaceholder(object, node, path)
    }
  } else if (["button", "label", "comboBox", "progressBar", "slider"].includes(node.kind)) {
    applyDerivedProperties(record, object, node)
  }
}

async function populateList(record: ComponentRecord, object: any, node: Extract<UamDisplayNode, { kind: "list" | "tree" }>, path: string) {
  for (let index = 0; index < node.listItems.length; index += 1) {
    const item = node.listItems[index]
    const ref = parseFairyUrl(item.url || node.defaultItem)
    if (!ref || !runtime.components.has(resourceKey(ref.packageId, ref.resourceId))) continue
    const child = await buildComponent(ref.packageId, ref.resourceId, `${path}/item:${index}`, new Set([resourceKey(record.packageId, record.resource.id)]))
    if (item.name) child.name = item.name
    applyControllerOverrides(child, item.controllers)
    // Prefer official TranslationHelper keys (`<nodeId>-<j>`, `<nodeId>-<j>-0`, `<nodeId>-<j>-<target>`);
    // fall back to legacy Maker keys (`item_<j>`, `item_<j>-cp-<target>`) for previously saved packs.
    const translatedTitle = translateNodeField(record, node.id, String(index))
      ?? translateNodeField(record, node.id, `item_${index}`)
      ?? item.title
    const translatedSelectedTitle = translateNodeField(record, node.id, `${index}-0`) ?? item.selectedTitle
    if (translatedTitle != null) setTextTarget(child, translatedTitle)
    if (item.icon != null) setIconTarget(child, item.icon)
    for (const override of item.propertyOverrides ?? []) {
      const target = findChildByPath(child, override.target)
      const translated = override.propertyId === 0
        ? (
          translateNodeField(record, node.id, `${index}-${override.target}`)
          ?? translateNodeField(record, node.id, `item_${index}-cp-${override.target}`)
        )
        : undefined
      if (target?.setProp) target.setProp(override.propertyId, translated ?? override.value)
    }
    const control = runtime.controls.get(objectPath(child))
    if (control) {
      if (translatedTitle != null) control.title = translatedTitle
      if (item.icon != null) control.icon = item.icon
      if (translatedSelectedTitle != null) control.selectedTitle = translatedSelectedTitle
      if (item.selectedIcon != null) control.selectedIcon = item.selectedIcon
    }
    object.addChild(child)
  }
}

function applyTextProperties(object: any, node: UamTextProperties, translatedText?: string) {
  object.font = node.font || "Arial"
  object.fontSize = node.fontSize
  object.color = node.color
  object.align = horizontalAlign(node.align)
  object.valign = verticalAlign(node.vAlign)
  object.leading = node.leading
  object.letterSpacing = node.letterSpacing
  object.autoSize = node.autoSize
  object.singleLine = node.singleLine
  object.ubbEnabled = node.ubbEnabled
  object.underline = node.underline
  object.italic = node.italic
  object.bold = node.bold
  object.strokeColor = node.strokeColor || "#000000"
  object.stroke = node.strokeColor ? node.strokeSize : 0
  object.text = translatedText ?? node.text
}

function applyDerivedProperties(record: ComponentRecord, object: any, node: UamDisplayNode) {
  if (node.kind === "button" || node.kind === "label" || node.kind === "comboBox") {
    setTextTarget(object, translateNodeField(record, node.id) ?? node.title)
    setIconTarget(object, node.icon)
    const title = findChildByName(object, "title")
    if (title) {
      if (node.titleColor) title.color = node.titleColor
      if (node.titleFontSize) title.fontSize = node.titleFontSize
    }
  }
  if (node.kind === "progressBar" || node.kind === "slider") setValueTarget(object, node.value, node.min, node.max)
}

function applyControllerOverrides(object: any, raw?: string | null) {
  if (!raw || typeof raw !== "string") return
  const targetRecord = runtime.recordByObject.get(object)
  if (!targetRecord) return
  const tokens = raw.split(",")
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const ctrlName = tokens[index]?.trim()
    const pageId = tokens[index + 1]?.trim()
    if (ctrlName && pageId) setControllerPage(targetRecord, ctrlName, pageId, false)
  }
}

function applyComponentInstanceProperties(record: ComponentRecord, object: any, node: Extract<UamDisplayNode, { kind: "component" }>, _path: string) {
  applyControllerOverrides(object, node.controllerOverrides)
  const properties = node.instanceProperties
  if (properties) {
    if ("title" in properties) setTextTarget(object, translateNodeField(record, node.id) ?? properties.title)
    if ("icon" in properties) setIconTarget(object, properties.icon)
    if (properties.extensionType === "ProgressBar" || properties.extensionType === "Slider") setValueTarget(object, properties.value, properties.min, properties.max)
  }
  for (const override of node.propertyOverrides ?? []) {
    const target = findChildByPath(object, override.target)
    const translated = override.propertyId === 0 ? translateNodeField(record, node.id, `cp-${override.target}`) : undefined
    if (target?.setProp) target.setProp(override.propertyId, translated ?? override.value)
  }
}

function configureComponentControl(record: ComponentRecord, deferValueVisual = false) {
  const kind = extensionControlKind(record.resource.component.properties.extensionType)
  if (kind) configureControl(record, record, record.object, kind, record.resource.component.properties, { deferValueVisual })
}

function configureNodeControl(ownerRecord: ComponentRecord, object: any, node: UamDisplayNode, path: string) {
  const translatedTitle = translateNodeField(ownerRecord, node.id)
  const translatedSelectedTitle = translateNodeField(ownerRecord, node.id, "0")
    ?? translateNodeField(ownerRecord, node.id, "selectedTitle")
  if (node.kind === "component") {
    if (node.instanceProperties) {
      const kind = extensionControlKind(node.instanceProperties.extensionType)
      const record = runtime.recordByObject.get(object) ?? ownerRecord
      const comboItems = node.instanceProperties.extensionType === "ComboBox" && Array.isArray(node.instanceProperties.items)
        ? {
          items: node.instanceProperties.items.map((item, index) => (
            translateNodeField(ownerRecord, node.id, String(index))
            ?? translateNodeField(ownerRecord, node.id, `item_${index}`)
            ?? (typeof item === "string" ? item : item.title)
          )),
          icons: node.instanceProperties.items.map((item) => (typeof item === "string" ? "" : (item.icon ?? ""))),
        }
        : undefined
      const translatedProps = {
        ...node.instanceProperties,
        ...(translatedTitle !== undefined && "title" in node.instanceProperties ? { title: translatedTitle } : {}),
        ...(translatedSelectedTitle !== undefined && "selectedTitle" in node.instanceProperties ? { selectedTitle: translatedSelectedTitle } : {}),
        ...(comboItems ?? {}),
      }
      if (kind) {
        configureControl(record, ownerRecord, object, kind, translatedProps)
        return
      }
    }
    const existing = runtime.controls.get(path)
    if (existing && (existing.kind === "slider" || existing.kind === "progressBar" || existing.kind === "scrollBar")) {
      applyControlVisual(existing)
    }
    return
  }
  if (["button", "label", "comboBox", "progressBar", "slider", "scrollBar"].includes(node.kind)) {
    const record = runtime.recordByObject.get(object) ?? ownerRecord
    const translatedItems = node.kind === "comboBox" && Array.isArray(node.items)
      ? node.items.map((item, index) => (
        translateNodeField(ownerRecord, node.id, String(index))
        ?? translateNodeField(ownerRecord, node.id, `item_${index}`)
        ?? item
      ))
      : undefined
    const translatedNode = {
      ...node,
      ...(translatedTitle !== undefined && "title" in node ? { title: translatedTitle } : {}),
      ...(translatedSelectedTitle !== undefined && "selectedTitle" in node ? { selectedTitle: translatedSelectedTitle } : {}),
      ...(translatedItems !== undefined ? { items: translatedItems } : {}),
    }
    configureControl(record, ownerRecord, object, node.kind as ViewerControlKind, translatedNode, { preserveExistingPivot: hasExplicitNodePivot(node) })
    return
  }
  if (node.kind === "textInput") {
    configureControl(ownerRecord, ownerRecord, object, "textInput", node)
    return
  }
  if (node.kind === "list" || node.kind === "tree") {
    const control = configureControl(ownerRecord, ownerRecord, object, node.kind, node)
    for (let index = 0; index < object.numChildren; index += 1) {
      const child = object.getChildAt(index)
      const childPath = objectPath(child)
      runtime.listItemOwners.set(childPath, { listPath: path, index })
      child.on(Laya.Event.CLICK, child, () => selectListItem(control, index, true))
    }
    if (node.overflow === 2) {
      object.displayObject.scrollRect = new Laya.Rectangle(0, 0, object.width, object.height)
      installScrollArea(path, object, node.scrollType)
    }
  }
}

function extensionControlKind(extensionType: string): ViewerControlKind | null {
  const normalized = extensionType.trim().toLocaleLowerCase()
  if (normalized === "button") return "button"
  if (normalized === "combobox") return "comboBox"
  if (normalized === "label") return "label"
  if (normalized === "progressbar") return "progressBar"
  if (normalized === "slider") return "slider"
  if (normalized === "scrollbar") return "scrollBar"
  return null
}

function configureControl(
  record: ComponentRecord,
  ownerRecord: ComponentRecord,
  object: any,
  kind: ViewerControlKind,
  source: any,
  options: { preserveExistingPivot?: boolean; deferValueVisual?: boolean } = {},
) {
  const path = objectPath(object)
  if ("opaque" in object) object.opaque = true
  else if (object.displayObject) object.displayObject.hitArea = new Laya.Rectangle(0, 0, object.width, object.height)
  let control = runtime.controls.get(path)
  if (!control) {
    control = {
      path,
      kind,
      object,
      record,
      ownerRecord,
      enabled: object.grayed !== true,
      touchable: object.touchable !== false,
      selected: false,
      value: 0,
      min: 0,
      max: 100,
      selectedIndex: -1,
      visibleItemCount: 10,
      selectionController: "",
      items: [],
      icons: [],
      title: String(findChildByName(object, "title")?.text ?? ""),
      selectedTitle: "",
      icon: "",
      selectedIcon: "",
      mode: 0,
      downEffect: 0,
      downEffectValue: 0.8,
      sound: "",
      soundVolumeScale: 1,
      wholeNumbers: false,
      reverse: false,
      titleType: 0,
      relatedController: "",
      relatedPage: "",
      over: false,
      down: false,
      downScaled: false,
      downAppliedScale: 1,
      downDarkened: false,
      downDarkenedColors: new Map(),
      visual: null,
      popup: null,
    }
    runtime.controls.set(path, control)
    bindControl(control)
  }
  control.kind = kind
  control.record = record
  control.ownerRecord = ownerRecord
  if (typeof source.checked === "boolean") control.selected = source.checked
  if (typeof source.value === "number") control.value = source.value
  if (typeof source.min === "number") control.min = source.min
  if (typeof source.max === "number") control.max = source.max
  if (typeof source.selectedIndex === "number") control.selectedIndex = source.selectedIndex
  if (typeof source.visibleItemCount === "number") control.visibleItemCount = source.visibleItemCount
  if (typeof source.selectionController === "string") control.selectionController = source.selectionController
  if (Array.isArray(source.items)) control.items = source.items.map(String)
  if (Array.isArray(source.icons)) control.icons = source.icons.map(String)
  if (typeof source.title === "string") control.title = source.title
  if (typeof source.selectedTitle === "string") control.selectedTitle = source.selectedTitle
  if (typeof source.icon === "string") control.icon = source.icon
  if (typeof source.selectedIcon === "string") control.selectedIcon = source.selectedIcon
  if (typeof source.mode === "number") control.mode = source.mode
  else if (typeof source.buttonMode === "number") control.mode = source.buttonMode
  if (typeof source.downEffect === "number") control.downEffect = source.downEffect
  if (typeof source.downEffectValue === "number") control.downEffectValue = source.downEffectValue
  if (typeof source.sound === "string" && source.sound) control.sound = source.sound
  if (typeof source.soundVolumeScale === "number" && Number.isFinite(source.soundVolumeScale)) control.soundVolumeScale = source.soundVolumeScale
  if (typeof source.wholeNumbers === "boolean") control.wholeNumbers = source.wholeNumbers
  if (typeof source.reverse === "boolean") control.reverse = source.reverse
  if (typeof source.titleType === "number") control.titleType = source.titleType
  if (typeof source.controller === "string") control.relatedController = source.controller
  if (typeof source.page === "string") control.relatedPage = source.page
  control.enabled = typeof source.enabled === "boolean" ? source.enabled : object.grayed !== true
  control.touchable = object.touchable !== false
  if (kind === "button" && typeof source.downEffect === "number" && source.downEffect === 2 && !options.preserveExistingPivot) {
    object.setPivot(0.5, 0.5, object.pivotAsAnchor === true)
  }
  if (kind === "slider" || kind === "progressBar" || kind === "scrollBar") {
    captureValueVisual(control)
    if (options.deferValueVisual) return control
  }
  applyControlVisual(control)
  return control
}

function bindControl(control: InteractiveControl) {
  if (control.kind === "button") {
    control.object.on(Laya.Event.ROLL_OVER, control.object, () => {
      control.over = true
      updateButtonState(control)
    })
    control.object.on(Laya.Event.ROLL_OUT, control.object, () => {
      control.over = false
      updateButtonState(control)
    })
    control.object.on(Laya.Event.MOUSE_DOWN, control.object, () => {
      if (!control.enabled) return
      control.down = true
      updateButtonState(control)
      Laya.stage.once(Laya.Event.MOUSE_UP, control.object, () => {
        control.down = false
        updateButtonState(control)
      })
    })
    control.object.on(Laya.Event.CLICK, control.object, () => activateButton(control, true))
  } else if (control.kind === "comboBox") {
    control.object.on(Laya.Event.CLICK, control.object, () => activateComboBox(control, undefined, true))
  } else if (control.kind === "slider" || control.kind === "scrollBar") {
    control.object.on(Laya.Event.MOUSE_DOWN, control.object, (event: any) => beginSliderDrag(control, event))
  } else if (control.kind === "textInput") {
    control.object.on(Laya.Event.INPUT, control.object, () => {
      emitInteraction(control.path, "input", { text: String(control.object.text ?? "") })
    })
  }
}

function applyControlVisual(control: InteractiveControl) {
  control.object.touchable = control.enabled && control.touchable
  control.object.grayed = !control.enabled
  if (control.kind === "button") {
    setTextTarget(control.object, control.selected && control.selectedTitle ? control.selectedTitle : control.title)
    setIconTarget(control.object, control.selected && control.selectedIcon ? control.selectedIcon : control.icon)
    updateButtonState(control)
  } else if (control.kind === "comboBox") {
    const selected = control.items[control.selectedIndex]
    if (selected != null) setTextTarget(control.object, selected)
    const icon = control.icons[control.selectedIndex]
    if (icon) setIconTarget(control.object, icon)
  } else if (control.kind === "slider" || control.kind === "progressBar" || control.kind === "scrollBar") {
    updateValueVisual(control)
  }
}

function darkenHexColor(factor: number) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(factor) ? factor : 0.8))
  const channel = Math.round(clamped * 255)
  const hex = channel.toString(16).padStart(2, "0")
  return `#${hex}${hex}${hex}`
}

function updateButtonState(control: InteractiveControl) {
  let state = "up"
  if (!control.enabled) state = control.selected ? "selectedDisabled" : "disabled"
  else if (control.down) state = control.selected ? "selectedOver" : "down"
  else if (control.over) state = control.selected ? "selectedOver" : "over"
  else if (control.selected) state = "down"
  setControllerPage(control.record, "button", state, true)
  const pressed = control.down && control.enabled
  if (control.downEffect === 1) {
    if (pressed && !control.downDarkened) {
      const darkColor = darkenHexColor(control.downEffectValue)
      const count = Number(control.object.numChildren ?? 0)
      for (let index = 0; index < count; index += 1) {
        const child = control.object.getChildAt(index)
        if (!child || child instanceof fgui.GTextField) continue
        const originalColor = "color" in child && typeof child.color === "string"
          ? child.color
          : (typeof child.getProp === "function" ? child.getProp(fgui.ObjectPropID.Color) : null)
        control.downDarkenedColors.set(child, typeof originalColor === "string" ? originalColor : null)
        setObjectColor(child, darkColor)
      }
      control.downDarkened = true
    } else if (!pressed && control.downDarkened) {
      for (const [child, originalColor] of control.downDarkenedColors) {
        setObjectColor(child, originalColor || "#FFFFFF")
      }
      control.downDarkenedColors.clear()
      control.downDarkened = false
    }
  } else if (control.downDarkened) {
    for (const [child, originalColor] of control.downDarkenedColors) {
      setObjectColor(child, originalColor || "#FFFFFF")
    }
    control.downDarkenedColors.clear()
    control.downDarkened = false
  }
  if (control.downEffect === 2) {
    const factor = Number.isFinite(control.downEffectValue) && control.downEffectValue > 0 ? control.downEffectValue : 0.8
    if (pressed && !control.downScaled) {
      control.object.setScale(control.object.scaleX * factor, control.object.scaleY * factor)
      control.downScaled = true
      control.downAppliedScale = factor
    } else if (!pressed && control.downScaled) {
      const applied = control.downAppliedScale > 0 ? control.downAppliedScale : factor
      control.object.setScale(control.object.scaleX / applied, control.object.scaleY / applied)
      control.downScaled = false
      control.downAppliedScale = 1
    }
  } else if (control.downScaled) {
    const applied = control.downAppliedScale > 0 ? control.downAppliedScale : 1
    control.object.setScale(control.object.scaleX / applied, control.object.scaleY / applied)
    control.downScaled = false
    control.downAppliedScale = 1
  }
}

function activateButton(control: InteractiveControl, human: boolean) {
  if (!control.enabled) return
  if (human && control.sound) playSound(control.sound, control.soundVolumeScale)
  if (control.mode === 1) control.selected = !control.selected
  else if (control.mode === 2) control.selected = true
  applyControlVisual(control)
  if (control.relatedController && control.relatedPage) setControllerPage(control.ownerRecord, control.relatedController, control.relatedPage, true, 0, human)
  const listOwner = runtime.listItemOwners.get(control.path)
  if (listOwner) {
    const list = runtime.controls.get(listOwner.listPath)
    if (list) selectListItem(list, listOwner.index, false)
  }
  if (human) emitInteraction(control.path, "click", { selected: control.selected })
}

function activateComboBox(control: InteractiveControl, requestedIndex?: number, human = false) {
  if (!control.enabled || control.items.length === 0) return
  if (requestedIndex == null) {
    if (control.popup) closeComboPopup(control)
    else openComboPopup(control)
    if (human) emitInteraction(control.path, "click", { open: !!control.popup })
    return
  }
  control.selectedIndex = Math.max(0, Math.min(control.items.length - 1, requestedIndex))
  applyControlVisual(control)
  if (control.selectionController) {
    const controller = control.ownerRecord.resource.component.controllers.find(({ name }) => name === control.selectionController)
    const page = controller?.pages[control.selectedIndex]
    if (page) setControllerPage(control.ownerRecord, controller.name, page.id, true, 0, human)
  }
  if (human) emitInteraction(control.path, "change", { selectedIndex: control.selectedIndex, text: control.items[control.selectedIndex] ?? "" })
}

function openComboPopup(control: InteractiveControl) {
  const count = 2 + control.items.length * 2
  if (runtime.budget.nodes + count > RUNTIME_LIMITS.nodes) {
    addDiagnosticOnce("error", "resource_budget_exceeded", control.path, "ComboBox popup exceeds scene_nodes")
    return
  }
  const rowHeight = Math.max(24, Math.min(48, control.object.height || 28))
  const visibleCount = Math.max(1, Math.min(control.items.length, control.visibleItemCount || 10))
  const popup = newObject(fgui.GComponent)
  popup.name = "__viewer_combo_popup"
  popup.setSize(Math.max(80, control.object.width), rowHeight * visibleCount)
  const background = newObject(fgui.GGraph)
  background.setSize(popup.width, popup.height)
  background.drawRect(1, "#52525b", "#18181b")
  background.touchable = false
  popup.addChild(background)
  for (let index = 0; index < control.items.length; index += 1) {
    const row = newObject(fgui.GComponent)
    row.name = `item:${index}`
    row.setXY(0, index * rowHeight)
    row.setSize(popup.width, rowHeight)
    row.opaque = true
    const label = newObject(fgui.GTextField)
    label.setSize(row.width, row.height)
    label.fontSize = Math.max(12, Math.min(18, rowHeight - 10))
    label.color = index === control.selectedIndex ? "#60a5fa" : "#f4f4f5"
    label.valign = "middle"
    label.text = `  ${control.items[index]}`
    label.touchable = false
    row.addChild(label)
    row.on(Laya.Event.CLICK, row, () => {
      closeComboPopup(control)
      activateComboBox(control, index, true)
    })
    popup.addChild(row)
  }
  const globalPoint = control.object.localToGlobal(0, control.object.height)
  const localPoint = fgui.GRoot.inst.globalToLocal(globalPoint.x, globalPoint.y)
  popup.setXY(localPoint.x, localPoint.y)
  fgui.GRoot.inst.addChild(popup)
  control.popup = popup
}

function closeComboPopup(control: InteractiveControl) {
  if (!control.popup) return
  for (let index = 0; index < control.popup.numChildren; index++) {
    const child = control.popup.getChildAt(index)
    for (let label = 0; label < (child.numChildren ?? 0); label++) runtime.ownedObjects.delete(child.getChildAt(label))
    runtime.ownedObjects.delete(child)
  }
  runtime.budget.nodes -= 2 + (control.popup.numChildren - 1) * 2
  runtime.ownedObjects.delete(control.popup)
  control.popup.removeFromParent?.()
  control.popup.dispose?.()
  control.popup = null
}

function selectListItem(control: InteractiveControl, index: number, human: boolean) {
  if (index < 0 || index >= control.object.numChildren) return
  control.selectedIndex = index
  for (let itemIndex = 0; itemIndex < control.object.numChildren; itemIndex += 1) {
    const itemControl = runtime.controls.get(objectPath(control.object.getChildAt(itemIndex)))
    if (itemControl?.kind === "button") {
      itemControl.selected = itemIndex === index
      applyControlVisual(itemControl)
    }
  }
  const source = control.record.resource.component.displayList.find(({ id }) => `${control.record.path}/${id}` === control.path)
  if ((source?.kind === "list" || source?.kind === "tree") && source.selectionController) {
    const controller = control.ownerRecord.resource.component.controllers.find(({ name }) => name === source.selectionController)
    const page = controller?.pages[index]
    if (page) setControllerPage(control.ownerRecord, controller.name, page.id, true)
  }
  if (human) emitInteraction(control.path, "change", { selectedIndex: index })
}

function beginSliderDrag(control: InteractiveControl, event: any) {
  if (!control.enabled) return
  const update = (input: any) => setSliderFromPointer(control, input)
  const finish = (input: any) => {
    update(input)
    Laya.stage.off(Laya.Event.MOUSE_MOVE, control.object, update)
    emitInteraction(control.path, "change", { value: control.value })
  }
  update(event)
  Laya.stage.on(Laya.Event.MOUSE_MOVE, control.object, update)
  Laya.stage.once(Laya.Event.MOUSE_UP, control.object, finish)
}

function setSliderFromPointer(control: InteractiveControl, event: any) {
  const point = control.object.globalToLocal(numberOr(event?.stageX, 0), numberOr(event?.stageY, 0))
  const vertical = !!findChildByName(control.object, "bar_v") || control.object.height > control.object.width
  const ratio = vertical
    ? 1 - Math.max(0, Math.min(1, point.y / Math.max(1, control.object.height)))
    : Math.max(0, Math.min(1, point.x / Math.max(1, control.object.width)))
  setControlValue(control, control.min + ratio * (control.max - control.min))
}

function setControlValue(control: InteractiveControl, value: number) {
  const clamped = Math.max(control.min, Math.min(control.max, value))
  control.value = control.wholeNumbers ? Math.round(clamped) : clamped
  updateValueVisual(control)
}

function hasRelationToTargets(record: ComponentRecord, childObject: any, targets: Array<any>): boolean {
  const validTargets = targets.filter(Boolean)
  if (!childObject || validTargets.length === 0) return false
  const targetIds = new Set<string>()
  for (const [nodeId, nodeObj] of record.nodes) {
    if (validTargets.includes(nodeObj)) targetIds.add(nodeId)
  }
  if (targetIds.size === 0) return false
  for (const node of record.resource.component.displayList) {
    if (record.nodes.get(node.id) !== childObject) continue
    if (node.relations.some((rel) => Boolean(rel.targetNodeId) && targetIds.has(rel.targetNodeId))) {
      return true
    }
  }
  return false
}

function captureValueVisual(control: InteractiveControl) {
  if (control.visual) return control.visual
  const barH = findChildByName(control.object, "bar")
  const barV = findChildByName(control.object, "bar_v")
  const grip = findChildByName(control.object, "grip")
  const compWidth = Number(control.object.width || 0)
  const compHeight = Number(control.object.height || 0)
  const gripHasBarRelation = hasRelationToTargets(control.record, grip, [barH, barV])
  control.visual = {
    barH,
    barV,
    grip,
    barWidthDelta: barH ? compWidth - Number(barH.width || 0) : undefined,
    barHeightDelta: barV ? compHeight - Number(barV.height || 0) : undefined,
    barStartX: barH?.x,
    barStartY: barV?.y,
    gripHasBarRelation,
    gripOffsetFromBarRight: grip && barH && Number(grip.x || 0) >= compWidth * 0.5
      ? Number(grip.x || 0) - (Number(barH.x || 0) + Number(barH.width || 0))
      : undefined,
    gripOffsetFromBarBottom: grip && barV && Number(grip.y || 0) >= compHeight * 0.5
      ? Number(grip.y || 0) - (Number(barV.y || 0) + Number(barV.height || 0))
      : undefined,
    gripX: grip?.x,
    gripY: grip?.y,
  }
  return control.visual
}

function setBarFillAmount(bar: any, percent: number): boolean {
  if ((bar instanceof fgui.GImage || bar instanceof fgui.GLoader) && Number(bar.fillMethod ?? 0) !== 0) {
    bar.fillAmount = percent
    return true
  }
  return false
}

function updateValueVisual(control: InteractiveControl) {
  const range = Math.max(0.000001, control.max - control.min)
  const ratio = Math.max(0, Math.min(1, (control.value - control.min) / range))
  const visual = captureValueVisual(control)
  const fullWidth = visual.barWidthDelta != null ? Math.max(0, Number(control.object.width || 0) - visual.barWidthDelta) : undefined
  const fullHeight = visual.barHeightDelta != null ? Math.max(0, Number(control.object.height || 0) - visual.barHeightDelta) : undefined
  if (visual.barH && fullWidth != null) {
    const fillPercent = control.reverse ? 1 - ratio : ratio
    if (control.kind !== "progressBar" || !setBarFillAmount(visual.barH, fillPercent)) {
      const nextWidth = Math.round(fullWidth * ratio)
      visual.barH.width = nextWidth
      if (control.reverse) {
        visual.barH.x = (visual.barStartX ?? 0) + (fullWidth - nextWidth)
      }
    }
  }
  if (visual.barV && fullHeight != null) {
    const fillPercent = control.reverse ? 1 - ratio : ratio
    if (control.kind !== "progressBar" || !setBarFillAmount(visual.barV, fillPercent)) {
      const nextHeight = Math.round(fullHeight * ratio)
      visual.barV.height = nextHeight
      if (control.reverse) {
        visual.barV.y = (visual.barStartY ?? 0) + (fullHeight - nextHeight)
      }
    }
  }
  if (visual.grip && !visual.gripHasBarRelation) {
    if (control.kind === "slider") {
      addDiagnosticOnce(
        "warning",
        "slider_grip_missing_bar_relation",
        control.path,
        "Slider 的 grip 子节点未绑定到 bar/bar_v 的 Relation（如 Right_Right / Bottom_Bottom）；Viewer 虽做了临时兜底，但在发布后的原生 FairyGUI 运行时中手柄会固定在原地不随数值移动。",
      )
    }
    if (visual.barV) {
      if (visual.gripOffsetFromBarBottom != null) {
        visual.grip.y = Number(visual.barV.y || 0) + Number(visual.barV.height || 0) + visual.gripOffsetFromBarBottom
      } else {
        visual.grip.y = (visual.gripY ?? 0) + (1 - ratio) * Math.max(0, control.object.height - visual.grip.height)
      }
    } else if (visual.barH && visual.gripOffsetFromBarRight != null) {
      visual.grip.x = Number(visual.barH.x || 0) + Number(visual.barH.width || 0) + visual.gripOffsetFromBarRight
    } else {
      visual.grip.x = (visual.gripX ?? 0) + ratio * Math.max(0, control.object.width - visual.grip.width)
    }
  }
  const title = control.titleType === 1
    ? `${formatControlValue(control.value)}/${formatControlValue(control.max)}`
    : control.titleType === 2
      ? formatControlValue(control.value)
      : control.titleType === 3
        ? formatControlValue(control.max)
        : `${Math.round(ratio * 100)}%`
  setTextTarget(control.object, title)
}

function formatControlValue(value: number) {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100)
}

function installScrollArea(path: string, object: any, scrollType: number) {
  if ("opaque" in object) object.opaque = true
  let contentWidth = object.width
  let contentHeight = object.height
  for (let index = 0; index < Number(object.numChildren ?? 0); index += 1) {
    const child = object.getChildAt(index)
    contentWidth = Math.max(contentWidth, child.x + child.width)
    contentHeight = Math.max(contentHeight, child.y + child.height)
  }
  const state: ScrollState = {
    path,
    object,
    scrollType,
    x: 0,
    y: 0,
    maxX: Math.max(0, contentWidth - object.width),
    maxY: Math.max(0, contentHeight - object.height),
  }
  runtime.scrollAreas.set(path, state)
  object.on(Laya.Event.MOUSE_WHEEL, object, (event: any) => {
    const delta = numberOr(event?.delta, numberOr(event?.deltaY, 0))
    if (state.scrollType === 0) applyScroll(state, -delta * 30, 0)
    else applyScroll(state, 0, -delta * 30)
    emitInteraction(path, "scroll", { x: state.x, y: state.y })
  })
  object.on(Laya.Event.MOUSE_DOWN, object, (event: any) => {
    let previousX = numberOr(event?.stageX, 0)
    let previousY = numberOr(event?.stageY, 0)
    let moved = false
    const move = (input: any) => {
      const nextX = numberOr(input?.stageX, previousX)
      const nextY = numberOr(input?.stageY, previousY)
      const deltaX = previousX - nextX
      const deltaY = previousY - nextY
      moved ||= Math.abs(deltaX) + Math.abs(deltaY) > 1
      previousX = nextX
      previousY = nextY
      applyScroll(state, deltaX, deltaY)
    }
    const finish = () => {
      Laya.stage.off(Laya.Event.MOUSE_MOVE, object, move)
      if (moved) emitInteraction(path, "scroll", { x: state.x, y: state.y })
    }
    Laya.stage.on(Laya.Event.MOUSE_MOVE, object, move)
    Laya.stage.once(Laya.Event.MOUSE_UP, object, finish)
  })
}

function applyScroll(state: ScrollState, deltaX: number, deltaY: number) {
  let contentWidth = state.object.width
  let contentHeight = state.object.height
  for (let index = 0; index < Number(state.object.numChildren ?? 0); index += 1) {
    const child = state.object.getChildAt(index)
    contentWidth = Math.max(contentWidth, child.x + child.width)
    contentHeight = Math.max(contentHeight, child.y + child.height)
  }
  state.maxX = Math.max(0, contentWidth - state.object.width)
  state.maxY = Math.max(0, contentHeight - state.object.height)
  if (state.scrollType === 0 || state.scrollType === 2) state.x = Math.max(0, Math.min(state.maxX, state.x + deltaX))
  if (state.scrollType === 1 || state.scrollType === 2) state.y = Math.max(0, Math.min(state.maxY, state.y + deltaY))
  state.object.displayObject.scrollRect = new Laya.Rectangle(state.x, state.y, state.object.width, state.object.height)
}

function emitInteraction(targetId: string, event: ViewerInteractionEvent["event"], data?: ViewerInteractionEvent["data"]) {
  runtime.interactionSeq += 1
  post({ kind: "interaction", value: { runtimeEventSeq: runtime.interactionSeq, targetId, event, data } })
}

function linkGroupsAndRelations(record: ComponentRecord) {
  for (const relation of record.resource.component.relations ?? []) {
    const target = relation.targetNodeId ? record.nodes.get(relation.targetNodeId) : null
    if (target) record.object.addRelation(target, relation.type, relation.usePercent)
    else if (relation.targetNodeId) {
      addDiagnostic("warning", "relation_target_missing", record.path, `组件 Relation target ${relation.targetNodeId} 不存在。`)
    }
  }
  for (const node of record.resource.component.displayList) {
    const object = record.nodes.get(node.id)
    if (!object) continue
    if ("group" in node && node.group) {
      const group = record.nodes.get(node.group)
      if (group instanceof fgui.GGroup) object.group = group
    }
    for (const relation of node.relations) {
      const target = relation.targetNodeId ? record.nodes.get(relation.targetNodeId) : record.object
      if (target) object.addRelation(target, relation.type, relation.usePercent)
      else addDiagnostic("warning", "relation_target_missing", `${record.path}/${node.id}`, `Relation target ${relation.targetNodeId} 不存在。`)
    }
  }
}

function applyComponentMask(record: ComponentRecord) {
  const maskId = record.resource.component.properties.mask
  if (!maskId) return
  const mask = record.nodes.get(maskId)
  if (mask) record.object.setMask(mask.displayObject, record.resource.component.properties.reversedMask)
  else addDiagnostic("warning", "mask_target_missing", record.path, `Mask target ${maskId} 不存在。`)
}

function setControllerPage(record: ComponentRecord, controllerName: string, pageIdOrName: string, runActions: boolean, depth = 0, animate = false) {
  if (depth > 32) {
    addDiagnosticOnce("error", "controller_action_cycle", `${record.path}/controller:${controllerName}`, "Controller action recursion exceeded 32 steps.")
    return false
  }
  const controller = record.resource.component.controllers.find(({ name }) => name === controllerName)
  if (!controller) return false
  const nextIndex = controller.pages.findIndex(({ id, name }) => id === pageIdOrName || name.toLocaleLowerCase() === pageIdOrName.toLocaleLowerCase())
  if (nextIndex < 0) return false
  const previousIndex = record.controllers.get(controller.name) ?? controller.selectedIndex
  if (previousIndex === nextIndex) return true
  record.previousControllers.set(controller.name, previousIndex)
  record.controllers.set(controller.name, nextIndex)
  applyRecordGears(record, animate)
  if (runActions) runControllerActions(record, controller, previousIndex, nextIndex, depth, animate)
  if (depth === 0) pickOverlay?.refreshSelected()
  return true
}

function runControllerActions(record: ComponentRecord, controller: ComponentRecord["resource"]["component"]["controllers"][number], previousIndex: number, nextIndex: number, depth: number, animate = false) {
  const previousPage = controller.pages[previousIndex]
  const nextPage = controller.pages[nextIndex]
  for (const action of controller.actions) {
    const matches = (action.fromPageIds.length === 0 || (!!previousPage && action.fromPageIds.includes(previousPage.id)))
      && (action.toPageIds.length === 0 || (!!nextPage && action.toPageIds.includes(nextPage.id)))
    if (!matches) {
      if (action.actionType === 0 && action.stopOnExit) {
        addDiagnosticOnce("info", "controller_transition_stop_partial", `${record.path}/controller:${controller.name}`, "Controller stopOnExit 在 Viewer 中由下一次场景或 Transition 操作统一清理。")
      }
      continue
    }
    if (action.actionType === 0) {
      const transition = record.resource.component.transitions.find(({ name }) => name === action.transitionName)
      if (!transition) {
        addDiagnosticOnce("warning", "controller_transition_missing", `${record.path}/controller:${controller.name}`, `Controller Transition ${action.transitionName} 不存在。`)
        continue
      }
      schedule(Math.max(0, action.delay), () => playTransition(record, transition, Math.max(1, action.playTimes)))
    } else if (action.actionType === 1 && action.controllerName) {
      const targetObject = action.targetNodeId ? record.nodes.get(action.targetNodeId) : record.object
      const targetRecord = targetObject ? runtime.recordByObject.get(targetObject) ?? record : record
      const targetController = targetRecord.resource.component.controllers.find(({ name }) => name === action.controllerName)
      if (!targetController) continue
      let targetPage = action.targetPage
      if (targetPage === "~1") targetPage = targetController.pages[nextIndex]?.id ?? ""
      else if (targetPage === "~2") targetPage = nextPage?.name ?? ""
      if (targetPage) setControllerPage(targetRecord, targetController.name, targetPage, true, depth + 1, animate)
    }
  }
}

function applyRecordGears(record: ComponentRecord, animate = false) {
  for (const node of record.resource.component.displayList) {
    const object = record.nodes.get(node.id)
    if (!object) continue
    let visible = node.visible
    // Capture before any gear writes: a null page value restores the owner's initial property.
    let baselines = runtime.gearBaselines.get(object)
    if (!baselines) runtime.gearBaselines.set(object, baselines = new Map())
    for (const gear of node.gears) {
      if (gear.kind !== "display" && gear.kind !== "display2" && !baselines.has(gear)) baselines.set(gear, captureGearBaseline(object, gear))
    }
    for (const gear of node.gears) {
      const controller = record.resource.component.controllers.find(({ name }) => name === gear.controllerName)
      const selectedIndex = controller ? record.controllers.get(controller.name) ?? controller.selectedIndex : -1
      const pageId = controller?.pages[selectedIndex]?.id
      if (!controller) {
        addDiagnosticOnce("warning", "gear_controller_missing", `${record.path}/${node.id}`, `Gear ${gear.kind} 的 Controller ${gear.controllerName} 不存在。`)
        continue
      }
      if (gear.kind === "display" || gear.kind === "display2") {
        visible = visible && (!!pageId && gear.visibleOnPageIds.includes(pageId))
        continue
      }
      if (gear.positionsInPercent) {
        addDiagnosticOnce("warning", "percent_gear_unsupported", `${record.path}/${node.id}`, `Gear ${gear.kind} 的百分比坐标在当前 UAM 中不完整，已保留基础值。`)
        continue
      }
      const stateIndex = gear.states.findIndex((state) => state.pageId === pageId)
      const matchedState = stateIndex >= 0 ? gear.states[stateIndex] : undefined
      let value = matchedState?.value ?? gear.defaultValue
      if (gear.kind === "text" && value) {
        const translatedGearText = matchedState
          ? translateNodeField(record, node.id, `texts_${stateIndex}`)
          : translateNodeField(record, node.id, "texts_def")
        if (translatedGearText !== undefined) {
          value = { ...value, text: translatedGearText }
        }
      }
      if (value) applyGearValue(object, gear, value, animate)
      else baselines.get(gear)?.()
    }
    object.visible = visible
  }
}

function captureGearBaseline(object: any, gear: Exclude<UamGearBinding, { kind: "display" | "display2" }>): () => void {
  if (gear.kind === "look") {
    const { alpha, rotation, grayed, touchable } = object
    return () => applyGearValue(object, gear, { alpha, rotation, grayed, touchable })
  }
  if (gear.kind === "xy") {
    const { x, y } = object
    return () => applyGearValue(object, gear, { x, y })
  }
  if (gear.kind === "size") {
    const { width, height, scaleX, scaleY } = object
    return () => applyGearValue(object, gear, { width, height, scaleX, scaleY })
  }
  if (gear.kind === "color") {
    const color = "color" in object ? object.color : object.getProp?.(fgui.ObjectPropID.Color)
    const outlineColor = "strokeColor" in object ? object.strokeColor : null
    return () => {
      if (color !== undefined) setObjectColor(object, color)
      if (outlineColor !== null) object.strokeColor = outlineColor
    }
  }
  if (gear.kind === "animation") {
    const { frame, playing, animationName, skinName } = object
    return () => applyGearValue(object, gear, { frame, playing, animationName, skinName })
  }
  if (gear.kind === "fontSize") {
    const target = "fontSize" in object ? object : findChildByName(object, "title")
    const fontSize = target?.fontSize
    return () => { if (target) target.fontSize = fontSize }
  }
  if (gear.kind === "text") {
    const target = typeof object?.text === "string" ? object : findChildByName(object, "title")
    const text = target && "text" in target ? target.text : undefined
    return () => { if (text !== undefined) target.text = text }
  }
  const target = (object instanceof fgui.GLoader || object instanceof fgui.GImage) ? object : findChildByName(object, "icon")
  if (target instanceof fgui.GImage) {
    const texture = target.image.texture
    return () => { target.image.texture = texture }
  }
  if (target instanceof fgui.GLoader) {
    const { texture } = target.content
    const { sourceWidth, sourceHeight } = target
    return () => {
      target.content.texture = texture
      target.sourceWidth = sourceWidth
      target.sourceHeight = sourceHeight
      target.updateLayout?.()
    }
  }
  return () => {}
}

function trackGearTweener(object: any, gear: UamGearBinding, tweener: any) {
  let map = runtime.gearTweeners.get(object)
  if (!map) runtime.gearTweeners.set(object, map = new Map())
  const prev = map.get(gear)
  if (prev) { try { prev.kill?.(false) } catch {} }
  map.set(gear, tweener)
  runtime.tweeners.push(tweener)
  return tweener
}

function applyGearValue(object: any, gear: Exclude<UamGearBinding, { kind: "display" | "display2" }>, value: any, animate = false) {
  const shouldTween = Boolean(animate && gear.tween && typeof gear.tweenDuration === "number" && gear.tweenDuration > 0)
  const duration = shouldTween ? Math.max(0.01, gear.tweenDuration) : 0
  const delay = shouldTween ? Math.max(0, gear.tweenDelay || 0) : 0
  const ease = gear.easeType ?? 5

  if (gear.kind === "look") {
    object.grayed = value.grayed
    object.touchable = value.touchable
    if (shouldTween && (object.alpha !== value.alpha || object.rotation !== value.rotation)) {
      trackGearTweener(object, gear, fgui.GTween.to2(object.alpha, object.rotation, value.alpha, value.rotation, duration)
        .setDelay(delay)
        .setEase(ease)
        .onUpdate((t: any) => {
          object.alpha = t.value.x
          object.rotation = t.value.y
        }))
    } else {
      object.alpha = value.alpha
      object.rotation = value.rotation
    }
  } else if (gear.kind === "xy") {
    if (shouldTween && (object.x !== value.x || object.y !== value.y)) {
      trackGearTweener(object, gear, fgui.GTween.to2(object.x, object.y, value.x, value.y, duration)
        .setDelay(delay)
        .setEase(ease)
        .onUpdate((t: any) => object.setXY(t.value.x, t.value.y)))
    } else {
      object.setXY(value.x, value.y)
    }
  } else if (gear.kind === "size") {
    if (shouldTween && (object.width !== value.width || object.height !== value.height || object.scaleX !== value.scaleX || object.scaleY !== value.scaleY)) {
      trackGearTweener(object, gear, fgui.GTween.to4(object.width, object.height, object.scaleX, object.scaleY, value.width, value.height, value.scaleX, value.scaleY, duration)
        .setDelay(delay)
        .setEase(ease)
        .onUpdate((t: any) => {
          object.setSize(t.value.x, t.value.y)
          object.setScale(t.value.z, t.value.w)
        }))
    } else {
      object.setSize(value.width, value.height)
      object.setScale(value.scaleX, value.scaleY)
    }
  } else if (gear.kind === "color") {
    setObjectColor(object, value.color)
    if (value.outlineColor && "strokeColor" in object) object.strokeColor = value.outlineColor
  } else if (gear.kind === "animation") {
    if ("frame" in object && value.frame !== undefined) object.frame = value.frame
    if ("playing" in object && value.playing !== undefined) object.playing = value.playing
    if ("animationName" in object && typeof value.animationName === "string") object.animationName = value.animationName
    if ("skinName" in object && typeof value.skinName === "string") object.skinName = value.skinName
  } else if (gear.kind === "text") setTextTarget(object, value.text)
  else if (gear.kind === "icon") setIconTarget(object, value.icon)
  else if (gear.kind === "fontSize") {
    const target = "fontSize" in object ? object : findChildByName(object, "title")
    if (target) target.fontSize = value.fontSize
  }
}

function playRootTransition(name?: string) {
  const record = runtime.rootRecord
  if (!record) throw new Error("当前组件尚未建立 Transition 上下文。")
  const transition = name
    ? record.resource.component.transitions.find((candidate) => candidate.name === name)
    : record.resource.component.transitions[0]
  if (!transition) throw new Error("当前组件没有可播放的 Transition。")
  killTweeners()
  playTransition(record, transition)
}

function playAutoTransitions() {
  for (const record of runtime.records.values()) {
    for (const transition of record.resource.component.transitions) {
      if (!transition.autoPlay) continue
      const trigger = fgui.GTween.delayedCall(Math.max(0, transition.autoPlayDelay)).onComplete(() => {
        playTransition(record, transition, Math.max(1, transition.autoPlayTimes))
      })
      runtime.tweeners.push(trigger)
    }
  }
}

function playTransition(record: ComponentRecord, transition: UamTransitionModel, times = 1) {
  const fps = Math.max(1, transition.fps || 24)
  const repetitions = Math.max(1, times)
  const duration = transition.items.reduce((max, item) => Math.max(max, item.time + (item.tween ? item.duration : 0)), 0) / fps
  for (let cycle = 0; cycle < repetitions; cycle += 1) {
    for (const item of transition.items) playTransitionItem(record, item, fps, cycle * duration)
  }
}

function playTransitionItem(record: ComponentRecord, item: UamTransitionItem, fps: number, cycleDelay: number) {
  const target = item.targetNodeId ? record.nodes.get(item.targetNodeId) : record.object
  if (!target) {
    addDiagnosticOnce("warning", "transition_target_missing", `${record.path}/transition`, `Transition target ${item.targetNodeId} 不存在。`)
    return
  }
  const delay = cycleDelay + item.time / fps
  const duration = Math.max(0, item.duration / fps)
  if (!item.tween || duration === 0) {
    schedule(delay, () => applyTransitionValue(record, target, item.actionType, item.endValue.length ? item.endValue : item.startValue))
    return
  }

  const start = item.startValue
  const end = item.endValue
  let tweener: any
  const setPair = (setter: (x: number, y: number) => void, fallbackX: number, fallbackY: number, rootOffset = false) => {
    const first = transitionPair(start, fallbackX, fallbackY, record, item.actionType)
    const last = transitionPair(end, first[0], first[1], record, item.actionType)
    const offsetX = rootOffset ? target.x : 0
    const offsetY = rootOffset ? target.y : 0
    tweener = fgui.GTween.to2(first[0] + offsetX, first[1] + offsetY, last[0] + offsetX, last[1] + offsetY, duration)
      .onUpdate((value: any) => setter(value.value.x, value.value.y))
  }
  if (item.actionType === 0) setPair((x, y) => target.setXY(x, y), target.x, target.y, target === record.object)
  else if (item.actionType === 1) setPair((x, y) => target.setSize(x, y), target.width, target.height)
  else if (item.actionType === 2) setPair((x, y) => target.setScale(x, y), target.scaleX, target.scaleY)
  else if (item.actionType === 3) setPair((x, y) => target.setPivot(x, y, target.pivotAsAnchor), target.pivotX, target.pivotY)
  else if (item.actionType === 13) setPair((x, y) => target.setSkew(x, y), target.skewX, target.skewY)
  else if (item.actionType === 4 || item.actionType === 5) {
    const fallback = item.actionType === 4 ? target.alpha : target.rotation
    tweener = fgui.GTween.to(numberOr(start[0], fallback), numberOr(end[0], fallback), duration)
      .onUpdate((value: any) => {
        if (item.actionType === 4) target.alpha = value.value.x
        else target.rotation = value.value.x
      })
  } else if (item.actionType === 6) {
    const fallback = fgui.ToolSet.convertFromHtmlColor("#FFFFFF", false)
    tweener = fgui.GTween.toColor(colorNumber(start[0], fallback), colorNumber(end[0], fallback), duration)
      .onUpdate((value: any) => setObjectColor(target, fgui.ToolSet.convertToHtmlColor(value.value.color, false)))
  } else if (item.actionType === 12) {
    const first = numberTuple(start, 4, [0, 0, 0, 0])
    const last = numberTuple(end, 4, first)
    tweener = fgui.GTween.to4(...first, ...last, duration)
      .onUpdate((value: any) => fgui.ToolSet.setColorFilter(target.displayObject, [value.value.x, value.value.y, value.value.z, value.value.w]))
  } else {
    schedule(delay, () => applyTransitionValue(record, target, item.actionType, end.length ? end : start))
    return
  }
  tweener.setDelay(delay).setEase(item.easeType).setRepeat(item.repeat, item.yoyo)
  runtime.tweeners.push(tweener)
}

function applyTransitionValue(record: ComponentRecord, target: any, actionType: number, values: unknown[]) {
  if (actionType === 0) {
    const [x, y] = transitionPair(values, target.x, target.y, record, actionType)
    target.setXY(target === record.object ? target.x + x : x, target === record.object ? target.y + y : y)
  } else if (actionType === 1) {
    const [x, y] = transitionPair(values, target.width, target.height, record, actionType)
    target.setSize(x, y)
  } else if (actionType === 2) {
    const [x, y] = transitionPair(values, target.scaleX, target.scaleY, record, actionType)
    target.setScale(x, y)
  } else if (actionType === 3) {
    const [x, y] = transitionPair(values, target.pivotX, target.pivotY, record, actionType)
    target.setPivot(x, y, target.pivotAsAnchor)
  } else if (actionType === 4) target.alpha = numberOr(values[0], target.alpha)
  else if (actionType === 5) target.rotation = numberOr(values[0], target.rotation)
  else if (actionType === 6) setObjectColor(target, String(values[0] ?? "#FFFFFF"))
  else if (actionType === 7) {
    if (values[0] !== "-" && "frame" in target) target.frame = numberOr(values[0], target.frame)
    if ("playing" in target) target.playing = values[1] === "p" || values[1] === true || values[1] === "true"
  } else if (actionType === 8) target.visible = values[0] === true || values[0] === "true"
  else if (actionType === 9) playSound(String(values[0] ?? ""), numberOr(values[1], 100) / 100)
  else if (actionType === 10) {
    const nested = runtime.recordByObject.get(target) ?? record
    const transition = nested.resource.component.transitions.find(({ name }) => name === String(values[0] ?? ""))
    if (transition) playTransition(nested, transition, Math.max(1, numberOr(values[1], 1)))
  } else if (actionType === 11) {
    const tweener = fgui.GTween.shake(target.x, target.y, numberOr(values[0], 0), numberOr(values[1], 0))
      .onUpdate((value: any) => target.setXY(value.value.x, value.value.y))
    runtime.tweeners.push(tweener)
  } else if (actionType === 12) fgui.ToolSet.setColorFilter(target.displayObject, numberTuple(values, 4, [0, 0, 0, 0]))
  else if (actionType === 13) {
    const [x, y] = transitionPair(values, target.skewX, target.skewY, record, actionType)
    target.setSkew(x, y)
  } else if (actionType === 14) setTextTarget(target, String(values[0] ?? ""))
  else if (actionType === 15) setIconTarget(target, String(values[0] ?? ""))
}

function transitionPair(values: unknown[], fallbackX: number, fallbackY: number, record: ComponentRecord, actionType: number): [number, number] {
  if (actionType === 0 && values.length >= 4) {
    const hasX = values[0] !== "-"
    const hasY = values[1] !== "-"
    return [hasX ? numberOr(values[2], fallbackX) * record.object.width : fallbackX, hasY ? numberOr(values[3], fallbackY) * record.object.height : fallbackY]
  }
  return [numberOr(values[0], fallbackX), numberOr(values[1], fallbackY)]
}

function applyOperation(operation: ViewerOperation, budget: ObservationBudget) {
  const target = runtime.objects.get(operation.targetId)
  if (!target) throw new Error(`找不到 Viewer 对象 ID：${operation.targetId}`)
  if (operation.op === "set-controller-page") {
    const record = runtime.recordByObject.get(target)
    if (!record || !setControllerPage(record, operation.controllerName, operation.pageId, true)) {
      throw new Error(`对象 ${operation.targetId} 不存在 Controller page：${operation.controllerName}/${operation.pageId}`)
    }
    return snapshotObject(target, budget)
  }
  if (operation.op === "play-transition") {
    const record = runtime.recordByObject.get(target)
    const transition = record?.resource.component.transitions.find(({ name }) => name === operation.transitionName)
    if (!record || !transition) throw new Error(`对象 ${operation.targetId} 不存在 Transition：${operation.transitionName}`)
    playTransition(record, transition, operation.times ?? 1)
    return snapshotObject(target, budget)
  }
  if (operation.op === "dispatch-event") {
    dispatchSemanticEvent(operation, target)
    return snapshotObject(target, budget)
  }

  const control = runtime.controls.get(operation.targetId)
  if (operation.property === "visible") {
    if (typeof operation.value !== "boolean") throw new Error("visible 必须是 boolean。")
    target.visible = operation.value
  } else if (operation.property === "text") {
    if (typeof operation.value !== "string") throw new Error("text 必须是 string。")
    if (control && ["button", "comboBox", "label"].includes(control.kind)) control.title = operation.value
    setTextTarget(target, operation.value)
  } else if (operation.property === "icon") {
    if (typeof operation.value !== "string" && operation.value !== null) throw new Error("icon 必须是 string 或 null。")
    if (control && ["button", "comboBox", "label"].includes(control.kind)) control.icon = operation.value ?? ""
    setIconTarget(target, operation.value)
  } else if (operation.property === "value") {
    if (typeof operation.value !== "number") throw new Error("value 必须是 number。")
    if (control && ["slider", "progressBar", "scrollBar"].includes(control.kind)) setControlValue(control, operation.value)
    else if ("value" in target) target.value = operation.value
    else throw new Error(`对象 ${operation.targetId} 不支持 value。`)
  } else if (operation.property === "selectedIndex") {
    if (typeof operation.value !== "number" || !Number.isInteger(operation.value)) throw new Error("selectedIndex 必须是 integer。")
    if (control?.kind === "comboBox") activateComboBox(control, operation.value)
    else if (control?.kind === "list" || control?.kind === "tree") selectListItem(control, operation.value, false)
    else if ("selectedIndex" in target) target.selectedIndex = operation.value
    else throw new Error(`对象 ${operation.targetId} 不支持 selectedIndex。`)
  } else if (operation.property === "enabled" || operation.property === "selected") {
    if (typeof operation.value !== "boolean") throw new Error(`${operation.property} 必须是 boolean。`)
    if (control) {
      if (operation.property === "enabled") control.enabled = operation.value
      else control.selected = operation.value
      applyControlVisual(control)
    } else if (operation.property in target) target[operation.property] = operation.value
    else throw new Error(`对象 ${operation.targetId} 不支持 ${operation.property}。`)
  }
  return snapshotObject(target, budget)
}

function dispatchSemanticEvent(operation: ViewerDispatchEventOperation, target: any) {
  const control = runtime.controls.get(operation.targetId)
  if (operation.event === "click") {
    if (control?.kind === "button") activateButton(control, false)
    else if (control?.kind === "comboBox") activateComboBox(control, operation.data?.selectedIndex)
    else if (control?.kind === "list" || control?.kind === "tree") {
      if (operation.data?.selectedIndex == null) throw new Error("List click 需要 selectedIndex。")
      selectListItem(control, operation.data.selectedIndex, false)
    } else {
      const owner = runtime.listItemOwners.get(operation.targetId)
      const list = owner ? runtime.controls.get(owner.listPath) : null
      if (list && owner) selectListItem(list, owner.index, false)
      else throw new Error(`对象 ${operation.targetId} 不支持 click。`)
    }
  } else if (operation.event === "input") {
    if (control?.kind === "textInput") {
      if (typeof operation.data?.text !== "string") throw new Error("TextInput input 需要 text。")
      target.text = operation.data.text
    } else if (control?.kind === "slider") {
      if (typeof operation.data?.value !== "number") throw new Error("Slider input 需要 value。")
      setControlValue(control, operation.data.value)
    } else throw new Error(`对象 ${operation.targetId} 不支持 input。`)
  } else {
    const scroll = runtime.scrollAreas.get(operation.targetId)
    if (!scroll) throw new Error(`对象 ${operation.targetId} 不支持 scroll。`)
    applyScroll(scroll, operation.data?.deltaX ?? 0, operation.data?.deltaY ?? 0)
  }
}

function setTextTarget(object: any, value: string | null) {
  if (typeof object?.text === "string") object.text = value ?? ""
  else {
    const target = findChildByName(object, "title")
    if (target && "text" in target) target.text = value ?? ""
  }
}

function clearLoaderComponentChild(target: any) {
  const mounted = runtime.loaderComponentChildren.get(target)
  if (!mounted) return
  runtime.loaderComponentChildren.delete(target)
  try {
    mounted.displayObject?.removeSelf?.()
    mounted.dispose?.()
  } catch {}
}

function fitLoaderComponentChild(loader: any, comp: any) {
  const boxW = Math.max(1, Number(loader.width || 0))
  const boxH = Math.max(1, Number(loader.height || 0))
  const srcW = Math.max(1, Number(comp.sourceWidth || comp.width || 1))
  const srcH = Math.max(1, Number(comp.sourceHeight || comp.height || 1))
  const fill = Number(loader.fill ?? 0)
  let drawW = srcW
  let drawH = srcH
  if (fill === 4) {
    drawW = boxW
    drawH = boxH
  } else if (fill === 1 || fill === 2 || fill === 3 || fill === 5) {
    let ratio = Math.min(boxW / srcW, boxH / srcH)
    if (fill === 2) ratio = boxW / srcW
    else if (fill === 3) ratio = boxH / srcH
    else if (fill === 5) ratio = Math.max(boxW / srcW, boxH / srcH)
    if (loader.shrinkOnly && ratio > 1) ratio = 1
    drawW = Math.max(1, srcW * ratio)
    drawH = Math.max(1, srcH * ratio)
  }
  comp.setScale(drawW / srcW, drawH / srcH)
  const align = String(loader.align ?? "left")
  const valign = String(loader.valign ?? "top")
  const x = align === "center" ? (boxW - drawW) / 2 : align === "right" ? boxW - drawW : 0
  const y = valign === "middle" ? (boxH - drawH) / 2 : valign === "bottom" ? boxH - drawH : 0
  comp.setXY(Math.round(x), Math.round(y))
}

function setIconTarget(object: any, value: string | null) {
  const target = (object instanceof fgui.GLoader || object instanceof fgui.GImage) ? object : findChildByName(object, "icon")
  if (!target) return
  const token = (runtime.loaderIconTokens.get(target) ?? 0) + 1
  runtime.loaderIconTokens.set(target, token)
  clearLoaderComponentChild(target)
  if (!value) {
    if (target instanceof fgui.GImage) target.image.texture = null
    else if (target instanceof fgui.GLoader) {
      target.content.texture = null
      if ("frames" in target.content) target.content.frames = null
      target.sourceWidth = 0
      target.sourceHeight = 0
      target.updateLayout?.()
    }
    return
  }
  const ref = parseFairyUrl(value)
  if (!ref) return
  const prepared = runtime.prepared.get(resolveBranchedAssetKey(ref.packageId, ref.resourceId))
  if (target instanceof fgui.GImage && prepared?.texture) {
    target.image.texture = prepared.texture
    return
  }
  if (!(target instanceof fgui.GLoader)) return
  if (prepared?.resource.kind === "image" && prepared.texture) {
    if ("frames" in target.content) target.content.frames = null
    target.content.texture = prepared.texture
    target.sourceWidth = prepared.resource.dimensions?.width || prepared.texture.width
    target.sourceHeight = prepared.resource.dimensions?.height || prepared.texture.height
    target.updateLayout?.()
    return
  }
  if (prepared?.resource.kind === "movieClip" && prepared.frames) {
    target.content.texture = null
    target.content.interval = prepared.resource.movieClip.interval
    target.content.repeatDelay = prepared.resource.movieClip.repeatDelay
    target.content.swing = prepared.resource.movieClip.swing
    target.content.frames = prepared.frames
    target.sourceWidth = prepared.resource.dimensions.width
    target.sourceHeight = prepared.resource.dimensions.height
    target.updateLayout?.()
    return
  }
  const compResource = runtime.components.get(resourceKey(ref.packageId, ref.resourceId))
  if (compResource) {
    target.content.texture = null
    if ("frames" in target.content) target.content.frames = null
    const iconPath = `${objectPath(target)}/__icon`
    void buildComponent(ref.packageId, ref.resourceId, iconPath, new Set()).then((comp) => {
      if (runtime.loaderIconTokens.get(target) !== token) {
        try { comp.dispose?.() } catch {}
        return
      }
      clearLoaderComponentChild(target)
      fitLoaderComponentChild(target, comp)
      target.displayObject.addChild(comp.displayObject)
      runtime.loaderComponentChildren.set(target, comp)
    }).catch(() => undefined)
  }
}

function setValueTarget(object: any, value: number, min: number, max: number) {
  if ("min" in object) object.min = min
  if ("max" in object) object.max = max
  if ("value" in object) object.value = value
  const title = findChildByName(object, "title")
  if (title && "text" in title) title.text = `${Math.round(((value - min) / Math.max(1, max - min)) * 100)}%`
}

function setObjectColor(object: any, value: string) {
  if ("color" in object) object.color = value
  else if (object.setProp) object.setProp(fgui.ObjectPropID.Color, value)
}

function applyNodeFilter(object: any, filter: string, filterData: string): boolean {
  if (filter.trim().toLowerCase() !== "color") return false
  if (!object?.displayObject || typeof fgui?.ToolSet?.setColorFilter !== "function") return false
  const parts = String(filterData || "0,0,0,0").split(",").map((part) => Number(part.trim()))
  const values: [number, number, number, number] = [
    Number.isFinite(parts[0]) ? parts[0]! : 0,
    Number.isFinite(parts[1]) ? parts[1]! : 0,
    Number.isFinite(parts[2]) ? parts[2]! : 0,
    Number.isFinite(parts[3]) ? parts[3]! : 0,
  ]
  fgui.ToolSet.setColorFilter(object.displayObject, values)
  return true
}

function playSound(url: string, volume: number) {
  if (runtime.muted || !url) return
  const ref = parseFairyUrl(url)
  const prepared = ref ? runtime.prepared.get(resolveBranchedAssetKey(ref.packageId, ref.resourceId)) : undefined
  if (!prepared?.url) return
  const played = playRuntimeAudio(runtime.audios, prepared.url, volume)
  if (!played) {
    try { Laya.SoundManager.playSound(prepared.url, 1, null, 0, 0, Math.max(0, volume)) } catch {}
  }
}

function missingComponent(path: string, message: string) {
  addDiagnostic("error", "component_missing", path, message)
  const object = newObject(fgui.GComponent)
  object.setSize(180, 40)
  const text = newObject(fgui.GTextField)
  text.setSize(180, 40)
  text.color = "#ef4444"
  text.text = message
  object.addChild(text)
  registerObject(path, object)
  return object
}

function registerObject(path: string, object: any) {
  runtime.objects.set(path, object)
  runtime.objectPaths.set(object, path)
}

function newObject(type: new () => any) {
  runtime.budget.node(1)
  const object = new type()
  runtime.ownedObjects.add(object)
  return object
}

function objectPath(object: any) {
  return runtime.objectPaths.get(object) ?? "viewer"
}

function snapshotObject(object: any, budget: ObservationBudget, depth = 1, fonts = new Map<string, RuntimeFontEvidence['availability']>()): ViewerObjectSnapshot {
  budget.node(depth)
  const path = objectPath(object)
  const control = runtime.controls.get(path)
  const snapshot: ViewerObjectSnapshot = {
    id: budget.text(path),
    name: budget.text(object?.name),
    type: budget.text(object?.constructor?.name ?? "GObject"),
    x: Number(object?.x ?? 0),
    y: Number(object?.y ?? 0),
    width: Number(object?.width ?? 0),
    height: Number(object?.height ?? 0),
    visible: object?.visible !== false,
  }
  if (control) {
    snapshot.controlKind = control.kind
    snapshot.enabled = control.enabled
    if (control.kind === "button") snapshot.selected = control.selected
    if (["slider", "progressBar", "scrollBar"].includes(control.kind)) snapshot.value = control.value
    if (["comboBox", "list", "tree"].includes(control.kind)) snapshot.selectedIndex = control.selectedIndex
  }
  if (typeof object?.text === "string") {
    snapshot.text = budget.text(object.text)
    const measuredW = Number(object.textWidth ?? object.displayObject?.textWidth ?? object._displayObject?.textWidth ?? object._textField?.textWidth ?? NaN)
    const measuredH = Number(object.textHeight ?? object.displayObject?.textHeight ?? object._displayObject?.textHeight ?? object._textField?.textHeight ?? NaN)
    if (Number.isFinite(measuredW) && measuredW >= 0) snapshot.textWidth = Math.round(measuredW)
    if (Number.isFinite(measuredH) && measuredH >= 0) snapshot.textHeight = Math.round(measuredH)
    if (typeof object.singleLine === "boolean") snapshot.singleLine = object.singleLine
    if (typeof object.autoSize === "number") snapshot.autoSize = object.autoSize
    const globalBounds = readFguiObjectGlobalBounds(object)
    if (globalBounds) {
      snapshot.globalBounds = {
        x: Math.round(globalBounds.x),
        y: Math.round(globalBounds.y),
        width: Math.round(globalBounds.width),
        height: Math.round(globalBounds.height),
      }
    }
  }
  if (typeof object?.font === "string") snapshot.font = inspectRuntimeFont(object, budget.text(object.font), fonts)
  checkBudget(object.numChildren ?? 0, RUNTIME_LIMITS.nodes, "observation_nodes")
  if (Number(object?.numChildren ?? 0) > 0) snapshot.children = Array.from({ length: object.numChildren }, (_, index) => snapshotObject(object.getChildAt(index), budget, depth + 1, fonts))
  return snapshot
}

function snapshotControllers(budget: ObservationBudget) {
  return [...runtime.records.values()].flatMap((record) => record.resource.component.controllers.map((controller) => {
    budget.entry()
    const selectedIndex = record.controllers.get(controller.name) ?? controller.selectedIndex
    const page = controller.pages[selectedIndex]
    return {
      targetId: budget.text(record.path),
      name: budget.text(controller.name),
      selectedIndex,
      pageId: budget.text(page?.id),
      pageName: budget.text(page?.name),
      pages: controller.pages.map(({ id, name }) => { budget.entry(); return { id: budget.text(id), name: budget.text(name) } }),
    }
  }))
}

function snapshotTransitions(budget: ObservationBudget): ViewerObservation["availableTransitions"] {
  return [...runtime.records.values()].flatMap((record) => record.resource.component.transitions.map(({ name }) => {
    budget.entry()
    return { targetId: budget.text(record.path), name: budget.text(name) }
  }))
}

function createObservation(budget = new ObservationBudget()): ViewerObservation {
  if (!runtime.current) throw new Error("请先渲染一个 FairyGUI 组件。")
  if (runtime.compiledMode) {
    return createNativeObservation(runtime.current, runtime.objectPaths, budget)
  }
  return { objectTree: snapshotObject(runtime.current, budget), controllers: snapshotControllers(budget), availableTransitions: snapshotTransitions(budget) }
}

function findChildByName(root: any, name: string): any | null {
  if (!root || Number(root.numChildren ?? 0) === 0) return null
  const direct = root.getChild?.(name)
  if (direct) return direct
  for (let index = 0; index < root.numChildren; index += 1) {
    const found = findChildByName(root.getChildAt(index), name)
    if (found) return found
  }
  return null
}

function findChildByPath(root: any, path: string) {
  let current = root
  for (const segment of path.split(/[/.]/).filter(Boolean)) {
    current = current?.getChild?.(segment)
    if (!current) return null
  }
  return current
}

function updateCheckerboard() {
  if (!Laya.stage) return
  if (!runtime.checkerboard) {
    if (runtime.checkerSprite) runtime.checkerSprite.visible = false
    return
  }
  if (!runtime.checkerSprite) {
    const sprite = new Laya.Sprite()
    sprite.mouseEnabled = false
    Laya.stage.addChildAt(sprite, 0)
    runtime.checkerSprite = sprite
  }
  const sprite = runtime.checkerSprite
  const w = Math.max(1, runtime.width)
  const h = Math.max(1, runtime.height)
  const tile = w * h > 1920 * 1080 ? 24 : 16
  sprite.visible = true
  sprite.graphics.clear()
  sprite.graphics.drawRect(0, 0, w, h, "#1e2128")
  for (let y = 0; y < h; y += tile) {
    const rowOffset = ((y / tile) % 2) * tile
    for (let x = rowOffset; x < w; x += tile * 2) {
      sprite.graphics.drawRect(x, y, Math.min(tile, w - x), Math.min(tile, h - y), "#2a2f3a")
    }
  }
}

function layoutCurrent() {
  const current = runtime.current
  if (!current) return
  const root = fgui.GRoot.inst
  const rootControl = runtime.rootRecord ? runtime.controls.get(runtime.rootRecord.path) : undefined
  const designW = Math.max(1, Number(runtime.rootDesignWidth || current.sourceWidth || current.width || 1))
  const designH = Math.max(1, Number(runtime.rootDesignHeight || current.sourceHeight || current.height || 1))
  const layout = computeStageRootLayout({
    stageWidth: Number(root.width),
    stageHeight: Number(root.height),
    designWidth: designW,
    designHeight: designH,
    fitMode: runtime.fitMode,
    zoom: runtime.zoom,
    panX: runtime.panX,
    panY: runtime.panY,
    pivotX: Number(current.pivotX || 0),
    pivotY: Number(current.pivotY || 0),
    pivotAsAnchor: Boolean(current.pivotAsAnchor),
    downAppliedScale: rootControl?.downScaled && rootControl.downAppliedScale > 0 ? rootControl.downAppliedScale : 1,
  })
  if (current.width !== layout.targetWidth || current.height !== layout.targetHeight) {
    current.setSize(layout.targetWidth, layout.targetHeight, true)
    syncValueControlsAfterLayout()
  }
  current.setScale(layout.effectiveScale, layout.effectiveScale)
  current.setXY(layout.x, layout.y)
  pickOverlay?.refreshSelected()
}

function syncValueControlsAfterLayout() {
  for (const control of runtime.controls.values()) {
    if (control.kind === "progressBar" || control.kind === "slider") {
      updateValueVisual(control)
    }
  }
}

function syncStageCanvasFit(width: number, height: number) {
  if (!Laya.stage) return
  const vw = Math.max(1, window.innerWidth || width)
  const vh = Math.max(1, window.innerHeight || height)
  const needsFitDown = width > vw || height > vh
  const targetScaleMode = needsFitDown ? "showall" : "noscale"
  const targetAlignH = needsFitDown ? "center" : "left"
  const targetAlignV = needsFitDown ? "middle" : "top"
  if (Laya.stage.scaleMode !== targetScaleMode) Laya.stage.scaleMode = targetScaleMode
  if (Laya.stage.alignH !== targetAlignH) Laya.stage.alignH = targetAlignH
  if (Laya.stage.alignV !== targetAlignV) Laya.stage.alignV = targetAlignV
  Laya.stage.needUpdateCanvasSize?.()
}

function resize() {
  const { width, height } = runtime
  Laya.stage?.size?.(width, height)
  syncStageCanvasFit(width, height)
  fgui.GRoot?.inst?.setSize(width, height)
  updateCheckerboard()
  layoutCurrent()
}

function resetScene() {
  runtime.loading.abort()
  runtime.loading = new AbortController()
  killTweeners()
  for (const control of runtime.controls.values()) closeComboPopup(control)
  fgui.GRoot?.inst?.removeChildren?.(0, -1, false)
  for (const object of runtime.ownedObjects) {
    if (!object.parent && !object.isDisposed) { try { object.dispose() } catch {} }
  }
  runtime.ownedObjects.clear()
  for (const packageId of runtime.compiledPackageIds.reverse()) {
    try { fgui.UIPackage.removePackage(packageId) } catch { /* already removed */ }
  }
  runtime.compiledPackageIds = []
  runtime.compiledSpineItems = []
  runtime.compiledTarget = null
  runtime.compiledMode = false
  if (typeof fgui !== "undefined") {
    fgui.TranslationHelper.strings = null
    fgui.UIPackage.branch = ""
  }
  runtime.current = null
  runtime.rootRecord = null
  for (const fontName of runtime.bitmapFonts) Laya.Text.unregisterBitmapFont?.(fontName, true)
  runtime.bitmapFonts = []
  for (const templet of runtime.ownedSpineTemplets) {
    try { templet.destroy?.() } catch {}
  }
  runtime.ownedSpineTemplets = []
  for (const texture of runtime.ownedTextures) {
    try { texture.destroy?.() } catch {}
  }
  runtime.ownedTextures = []
  for (const url of runtime.loaderUrls) {
    try { Laya.loader.clearRes?.(url) } catch {}
  }
  runtime.loaderUrls.clear()
  runtime.imageUrls.clear()
  for (const url of runtime.blobUrls) URL.revokeObjectURL(url)
  runtime.blobUrls = []
  runtime.scene = null
  runtime.objects.clear()
  runtime.objectPaths = new WeakMap()
  runtime.records.clear()
  runtime.recordByObject = new WeakMap()
  runtime.gearBaselines = new WeakMap()
  runtime.gearTweeners = new WeakMap()
  for (const audio of runtime.audios.values()) {
    try {
      audio.pause()
      audio.removeAttribute("src")
      audio.load()
    } catch {}
  }
  runtime.audios.clear()
  runtime.controls.clear()
  runtime.scrollAreas.clear()
  runtime.listItemOwners.clear()
  runtime.components.clear()
  runtime.assets.clear()
  runtime.prepared.clear()
  runtime.diagnostics = []
  runtime.budget = new ResourceBudget()
  runtime.preloadedTextureCount = 0
}

function killTweeners() {
  for (const tweener of runtime.tweeners) {
    try { tweener.kill?.(false) } catch {}
  }
  runtime.tweeners = []
}

function schedule(delay: number, callback: () => void) {
  if (delay <= 0) {
    callback()
    return
  }
  const tweener = fgui.GTween.delayedCall(delay).onComplete(callback)
  runtime.tweeners.push(tweener)
}

function addDiagnostic(level: ViewerDiagnostic["level"], code: string, path: string, message: string) {
  runtime.diagnostics.push({ level, code, path, message })
}

function addDiagnosticOnce(level: ViewerDiagnostic["level"], code: string, path: string, message: string) {
  if (!runtime.diagnostics.some((item) => item.code === code && item.path === path && item.message === message)) addDiagnostic(level, code, path, message)
}

function createBlobUrl(data: ArrayBuffer, type: string) {
  const url = URL.createObjectURL(new Blob([data], { type }))
  runtime.blobUrls.push(url)
  runtime.loaderUrls.add(url)
  return url
}

function resourceKey(packageId: string, resourceId: string) {
  return `${packageId}/${resourceId}`
}

function splitResourceKey(value: string): [string, string] {
  const index = value.indexOf("/")
  return [value.slice(0, index), value.slice(index + 1)]
}

function parseFairyUrl(value: string | null | undefined) {
  if (!value?.startsWith("ui://") || value.length < 14) return null
  return { packageId: value.slice(5, 13), resourceId: value.slice(13) }
}

function horizontalAlign(value: number) {
  return value === 1 ? "center" : value === 2 ? "right" : "left"
}

function verticalAlign(value: number) {
  return value === 1 ? "middle" : value === 2 ? "bottom" : "top"
}

function normalizeFillAmount(value: number) {
  return value > 1 ? value / 100 : value
}

function numberOr(value: unknown, fallback: number) {
  if (value === "-" || value === "" || value == null) return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function numberValue(value: unknown, fallback: number) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function numberTuple(values: unknown[], length: number, fallback: number[]) {
  return Array.from({ length }, (_, index) => numberOr(values[index], fallback[index] ?? 0)) as [number, number, number, number]
}

function colorNumber(value: unknown, fallback: number) {
  return typeof value === "string" ? fgui.ToolSet.convertFromHtmlColor(value, false) : numberOr(value, fallback)
}

function mimeType(path: string, data?: ArrayBuffer) {
  const bytes = data ? new Uint8Array(data, 0, Math.min(data.byteLength, 12)) : null
  if (/\.png$/i.test(path) || (bytes?.[0] === 0x89 && bytes?.[1] === 0x50)) return "image/png"
  if (/\.jpe?g$/i.test(path) || (bytes?.[0] === 0xff && bytes?.[1] === 0xd8)) return "image/jpeg"
  if (/\.webp$/i.test(path)) return "image/webp"
  if (/\.svg$/i.test(path)) return "image/svg+xml"
  if (/\.mp3$/i.test(path)) return "audio/mpeg"
  if (/\.wav$/i.test(path)) return "audio/wav"
  if (/\.ogg$/i.test(path)) return "audio/ogg"
  if (/\.fnt$/i.test(path)) return "text/plain"
  return "application/octet-stream"
}

function parseRuntimeSkeletonMetadata(resource: UamAssetResource, data: ArrayBuffer): PreparedSkeletonInfo {
  const kind: "spine" | "dragonBones" = resource.kind === "dragonBones" ? "dragonBones" : "spine"
  const skeletonProps = (resource.kind === "spine" || resource.kind === "dragonBones") ? resource.skeleton : undefined
  const declaredW = "dimensions" in resource && resource.dimensions?.width ? resource.dimensions.width : 0
  const declaredH = "dimensions" in resource && resource.dimensions?.height ? resource.dimensions.height : 0
  let spineVersion: string | null = null
  let width = declaredW
  let height = declaredH
  const hasExplicitAnchorX = typeof skeletonProps?.anchorX === "number" && Number.isFinite(skeletonProps.anchorX) && (skeletonProps.anchorX !== 0 || declaredW > 0)
  const hasExplicitAnchorY = typeof skeletonProps?.anchorY === "number" && Number.isFinite(skeletonProps.anchorY) && (skeletonProps.anchorY !== 0 || declaredH > 0)
  let anchorX = hasExplicitAnchorX ? skeletonProps!.anchorX : Math.round(width / 2)
  let anchorY = hasExplicitAnchorY ? skeletonProps!.anchorY : height
  let animations: string[] = []
  let skins: string[] = []

  const fileHint = (
    ("fileName" in resource && resource.fileName ? resource.fileName : "")
    || ("file" in resource && resource.file ? resource.file : "")
    || resource.name
    || ""
  ).toLowerCase()
  const bytes = new Uint8Array(data)
  if (kind === "spine" && (fileHint.endsWith(".json") || (bytes[0] === 0x7b))) {
    try {
      const meta = parseSpineJson(new TextDecoder("utf-8").decode(bytes))
      spineVersion = meta.version
      if (!width && meta.width && meta.width > 0) width = Math.round(meta.width)
      if (!height && meta.height && meta.height > 0) height = Math.round(meta.height)
      animations = meta.animations
      skins = meta.skins
    } catch {
      // Fall back to declared resource dimensions/skeleton props.
    }
  } else if (kind === "spine" && bytes.byteLength >= 8) {
    const probed = probeSpineSkelVersion(bytes)
    spineVersion = probed.version
    if (!spineVersion) {
      const header = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.byteLength, 128)))
      const match = /\b([34]\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?)\b/.exec(header)
      if (match) spineVersion = match[1]!
    }
    if (!width && probed.bounds && probed.bounds.width > 0) width = Math.round(probed.bounds.width)
    if (!height && probed.bounds && probed.bounds.height > 0) height = Math.round(probed.bounds.height)
  }

  if (!hasExplicitAnchorX) anchorX = Math.round(width / 2)
  if (!hasExplicitAnchorY) anchorY = height
  return { kind, spineVersion, width: width || 120, height: height || 120, anchorX, anchorY, animations, skins }
}

function resourceFileName(resource: UamAssetResource): string {
  return (
    ("fileName" in resource && resource.fileName ? resource.fileName : "")
    || ("file" in resource && resource.file ? resource.file : "")
    || resource.name
    || ""
  )
}

function resourceFolderPath(resource: UamAssetResource): string {
  const raw = (resource.path || "/").replaceAll("\\", "/")
  return raw.endsWith("/") ? raw : `${raw}/`
}

async function prepareSpineAsset(key: string, resource: UamAssetResource, data: ArrayBuffer) {
  const prepared = runtime.prepared.get(key)
  if (!prepared || resource.kind !== "spine") return
  if (!isSpineRuntimeAvailable()) {
    prepared.spineError = "LayaAir Spine 运行时未加载"
    return
  }

  const [packageId] = splitResourceKey(key)
  const skeletonFile = resourceFileName(resource)
  const skeletonFolder = resourceFolderPath(resource)
  const stem = skeletonFile.replace(/\.(?:json|skel(?:\.bytes)?|bin)$/i, "").toLowerCase()
  const pmaStem = stem.replace(/-(?:pro|ess)$/i, "-pma")
  const requireIds = resource.skeleton?.requireIds ?? []
  const atlasNames = (resource.skeleton?.atlasNames ?? []).map((name) => name.toLowerCase())

  // 1. Locate companion `.atlas` / `.atlas.txt` bytes (prefer explicit requireIds, then same-package folder fallback).
  let atlasEntry: ViewerScene["assets"][number] | undefined
  for (const reqId of requireIds) {
    const candidate = runtime.assets.get(resourceKey(packageId, reqId))
    if (!candidate) continue
    const name = resourceFileName(candidate.resource as UamAssetResource).toLowerCase()
    if (candidate.resource.kind === "misc" || /\.atlas(?:\.txt)?$/i.test(name)) {
      atlasEntry = candidate
      break
    }
  }
  if (!atlasEntry) {
    const candidateNames = new Set([
      `${stem}.atlas`,
      `${stem}.atlas.txt`,
      `${pmaStem}.atlas`,
      `${pmaStem}.atlas.txt`,
      ...atlasNames.flatMap((name) => [name, `${name}.atlas`, `${name}.atlas.txt`]),
    ])
    for (const [assetKey, candidate] of runtime.assets) {
      if (!assetKey.startsWith(`${packageId}/`)) continue
      const res = candidate.resource as UamAssetResource
      const file = resourceFileName(res).toLowerCase()
      const base = file.slice(file.lastIndexOf("/") + 1)
      if (!candidateNames.has(base) && !candidateNames.has(res.name.toLowerCase())) continue
      if (resourceFolderPath(res) === skeletonFolder || !atlasEntry) {
        atlasEntry = candidate
        if (resourceFolderPath(res) === skeletonFolder) break
      }
    }
  }
  if (!atlasEntry) {
    prepared.spineError = `缺少 Spine 配套 .atlas 资源 (${skeletonFile})`
    return
  }

  const atlasText = new TextDecoder("utf-8").decode(new Uint8Array(atlasEntry.data))

  // 2. Build texture lookup: explicit requireIds first, then same-folder / same-package images by basename.
  const requiredImagesByBase = new Map<string, any>()
  for (const reqId of requireIds) {
    const reqPrepared = runtime.prepared.get(resourceKey(packageId, reqId))
    if (reqPrepared?.resource.kind !== "image" || !reqPrepared.texture) continue
    const file = resourceFileName(reqPrepared.resource).replaceAll("\\", "/")
    const base = file.slice(file.lastIndexOf("/") + 1).toLowerCase()
    if (base) requiredImagesByBase.set(base, reqPrepared.texture)
    if (reqPrepared.resource.name) requiredImagesByBase.set(reqPrepared.resource.name.toLowerCase(), reqPrepared.texture)
  }

  const resolveTexture2D = (pageName: string) => {
    const lower = pageName.toLowerCase()
    const direct = requiredImagesByBase.get(lower)
    if (direct) return direct
    let packageFallback: any
    for (const [assetKey, candidate] of runtime.prepared) {
      if (!assetKey.startsWith(`${packageId}/`) || candidate.resource.kind !== "image" || !candidate.texture) continue
      const file = resourceFileName(candidate.resource).replaceAll("\\", "/")
      const base = file.slice(file.lastIndexOf("/") + 1).toLowerCase()
      if (base !== lower && candidate.resource.name.toLowerCase() !== lower) continue
      if (resourceFolderPath(candidate.resource) === skeletonFolder) return candidate.texture
      packageFallback ??= candidate.texture
    }
    return packageFallback
  }

  try {
    const signal = AbortSignal.any([runtime.loading.signal, AbortSignal.timeout(RUNTIME_LIMITS.loadMs)])
    const built = await buildSpineTempletFromMemory({
      fileName: skeletonFile,
      skeletonBytes: data,
      atlasText,
      resolveTexture2D,
      declaredSpineVersion: prepared.skeleton?.spineVersion,
      signal,
    })
    runtime.ownedSpineTemplets.push(built.templet)
    prepared.spineTemplet = built.templet
    prepared.spineVersionResolved = built.version
    prepared.spineVersionExact = built.exactVersion
    if (prepared.skeleton) {
      if (prepared.skeleton.animations.length === 0 && built.animations.length > 0) {
        prepared.skeleton.animations = built.animations
      }
      if (prepared.skeleton.skins.length === 0 && built.skins.length > 0) {
        prepared.skeleton.skins = built.skins
      }
      if (!prepared.skeleton.spineVersion && built.detectedVersion) {
        prepared.skeleton.spineVersion = built.detectedVersion
      }
    }
  } catch (error) {
    prepared.spineError = formatError(error)
  }
}

function applyLoader3DSpine(object: any, node: Extract<UamDisplayNode, { kind: "loader3D" }>, path: string) {
  const ref = parseFairyUrl(node.url)
  const prepared = ref ? runtime.prepared.get(resolveBranchedAssetKey(ref.packageId, ref.resourceId)) : undefined
  const skeleton = prepared?.skeleton
  const templet = prepared?.spineTemplet
  if (!prepared || !skeleton || !templet) return

  if (prepared.spineVersionExact === false && skeleton.spineVersion) {
    addDiagnostic(
      "warning",
      "loader3d_spine_version_fallback",
      path,
      `Spine 版本 "${skeleton.spineVersion}" 未精确匹配，已使用 Spine ${prepared.spineVersionResolved} 运行时兼容渲染。`,
    )
  }
  if (node.animationName && skeleton.animations.length > 0 && !skeleton.animations.includes(node.animationName)) {
    addDiagnostic("warning", "loader3d_animation_missing", path, `Spine 动画 "${node.animationName}" 不在可用列表 [${skeleton.animations.join(", ")}] 中。`)
  }
  if (node.skinName && skeleton.skins.length > 0 && !skeleton.skins.includes(node.skinName)) {
    addDiagnostic("warning", "loader3d_skin_missing", path, `Spine 皮肤 "${node.skinName}" 不在可用列表 [${skeleton.skins.join(", ")}] 中。`)
  }

  const srcW = Math.max(1, skeleton.width || Math.round(Number(templet.width) || 0) || Math.round(object.width) || 120)
  const srcH = Math.max(1, skeleton.height || Math.round(Number(templet.height) || 0) || Math.round(object.height) || 120)
  object.sourceWidth = srcW
  object.sourceHeight = srcH
  object._align = horizontalAlign(node.align)
  object._verticalAlign = verticalAlign(node.vAlign)
  object._fill = node.fill
  object._shrinkOnly = node.shrinkOnly
  object._autoSize = node.autoSize
  object._animationName = node.animationName || ""
  object._skinName = node.skinName || ""
  object._playing = node.playing
  object._frame = node.frame
  object._loop = node.loop
  object._color = node.color || "#FFFFFF"

  const spineSkeleton = createSpineSkeletonForTemplet(templet)
  const anchor = new Laya.Point(skeleton.anchorX, skeleton.anchorY)
  object.setSkeleton(spineSkeleton, anchor)
}

function renderLoader3DPlaceholder(object: any, node: Extract<UamDisplayNode, { kind: "loader3D" }>, path: string) {
  const ref = parseFairyUrl(node.url)
  const prepared = ref ? runtime.prepared.get(resolveBranchedAssetKey(ref.packageId, ref.resourceId)) : undefined
  const skeleton = prepared?.skeleton
  const boxW = Math.max(24, Math.round(object.width || skeleton?.width || 120))
  const boxH = Math.max(24, Math.round(object.height || skeleton?.height || 120))
  if (!object.width || !object.height) object.setSize(boxW, boxH)

  let statusColor = skeleton?.kind === "dragonBones" ? "#a78bfa" : "#38bdf8"
  let statusNote = ""
  if (!node.url) {
    statusColor = "#94a3b8"
    statusNote = "未绑定骨骼 URL"
  } else if (!ref) {
    statusColor = "#f59e0b"
    statusNote = "外部 3D URL"
    addDiagnostic("warning", "loader3d_external_unsupported", path, `Loader3D 外部 URL 不在只读工程依赖中：${node.url}`)
  } else if (!prepared || !skeleton) {
    statusColor = "#ef4444"
    statusNote = "骨骼资源缺失"
    addDiagnostic("error", "loader3d_resource_missing", path, `Loader3D 骨骼资源缺失：${node.url}`)
  } else if (prepared.spineError) {
    statusColor = "#ef4444"
    statusNote = "Spine 加载失败"
    addDiagnostic("error", "loader3d_spine_load_failed", path, `Spine 运行时加载失败：${prepared.spineError}`)
  } else {
    if (node.animationName && skeleton.animations.length > 0 && !skeleton.animations.includes(node.animationName)) {
      statusColor = "#f59e0b"
      statusNote = `未知动画: ${node.animationName}`
      addDiagnostic("warning", "loader3d_animation_missing", path, `Spine 动画 "${node.animationName}" 不在可用列表 [${skeleton.animations.join(", ")}] 中。`)
    } else if (node.skinName && skeleton.skins.length > 0 && !skeleton.skins.includes(node.skinName)) {
      statusColor = "#f59e0b"
      statusNote = `未知皮肤: ${node.skinName}`
      addDiagnostic("warning", "loader3d_skin_missing", path, `Spine 皮肤 "${node.skinName}" 不在可用列表 [${skeleton.skins.join(", ")}] 中。`)
    }
  }

  // Background bounding box + dashed inner guide + anchor crosshair drawn via native Laya graphics.
  const bg = newObject(fgui.GGraph)
  bg.name = "__loader3d_box"
  bg.setSize(boxW, boxH)
  bg.drawRect(2, statusColor, "rgba(15, 23, 42, 0.72)", [6, 6, 6, 6])
  bg.touchable = false
  object.addChild(bg)

  const guideSprite = new Laya.Sprite()
  guideSprite.mouseEnabled = false
  const g = guideSprite.graphics
  g.drawLine(8, 8, Math.max(8, boxW - 8), Math.max(8, boxH - 8), "rgba(148, 163, 184, 0.18)", 1)
  g.drawLine(Math.max(8, boxW - 8), 8, 8, Math.max(8, boxH - 8), "rgba(148, 163, 184, 0.18)", 1)
  // Draw skeleton anchor marker inside bounds.
  const srcW = Math.max(1, skeleton?.width || boxW)
  const srcH = Math.max(1, skeleton?.height || boxH)
  const ax = Math.max(6, Math.min(boxW - 6, Math.round(((skeleton?.anchorX ?? srcW / 2) / srcW) * boxW)))
  const ay = Math.max(6, Math.min(boxH - 6, Math.round(((skeleton?.anchorY ?? srcH) / srcH) * boxH)))
  g.drawLine(ax - 7, ay, ax + 7, ay, statusColor, 1.5)
  g.drawLine(ax, ay - 7, ax, ay + 7, statusColor, 1.5)
  g.drawCircle(ax, ay, 3, statusColor)
  object.displayObject.addChild(guideSprite)

  // Compact top-left kind/version badge.
  const badgeLabel = skeleton
    ? `${skeleton.kind === "dragonBones" ? "DB" : "SPINE"}${skeleton.spineVersion ? ` ${skeleton.spineVersion}` : ""}`
    : "LOADER3D"
  if (boxW >= 72 && boxH >= 36) {
    const badge = newObject(fgui.GGraph)
    badge.name = "__loader3d_badge_bg"
    const badgeW = Math.min(boxW - 12, Math.max(54, badgeLabel.length * 7 + 12))
    badge.setXY(6, 6)
    badge.setSize(badgeW, 18)
    badge.drawRect(0, null, statusColor, [3, 3, 3, 3])
    badge.touchable = false
    object.addChild(badge)

    const badgeText = newObject(fgui.GTextField)
    badgeText.name = "__loader3d_badge"
    badgeText.setXY(6, 7)
    badgeText.setSize(badgeW, 16)
    badgeText.font = "Arial"
    badgeText.fontSize = 10
    badgeText.bold = true
    badgeText.color = "#0f172a"
    badgeText.align = "center"
    badgeText.valign = "middle"
    badgeText.autoSize = 0
    badgeText.text = badgeLabel
    badgeText.touchable = false
    object.addChild(badgeText)
  }

  // Center metadata summary (resource name, animation, skin, dimensions).
  if (boxW >= 64 && boxH >= 48) {
    const metaLines: string[] = [
      prepared?.resource.name || node.name || "Spine",
    ]
    if (node.animationName) {
      metaLines.push(`anim: ${node.animationName}${node.loop ? " (loop)" : ""}`)
    } else if (skeleton && skeleton.animations.length > 0) {
      metaLines.push(`anims: ${skeleton.animations.slice(0, 3).join(", ")}${skeleton.animations.length > 3 ? "…" : ""}`)
    }
    if (node.skinName) metaLines.push(`skin: ${node.skinName}`)
    if (statusNote) metaLines.push(statusNote)
    metaLines.push(`${boxW}×${boxH}`)

    const label = newObject(fgui.GTextField)
    label.name = "__loader3d_meta"
    label.setXY(8, Math.min(28, Math.max(6, Math.round(boxH * 0.2))))
    label.setSize(Math.max(20, boxW - 16), Math.max(20, boxH - 32))
    label.font = "Arial"
    label.fontSize = boxH >= 120 ? 12 : 10
    label.color = statusNote ? "#fde68a" : "#e2e8f0"
    label.align = "center"
    label.valign = "middle"
    label.autoSize = 0
    label.singleLine = false
    label.text = metaLines.join("\n")
    label.touchable = false
    object.addChild(label)
  }
}

function respond(requestId: string, value?: unknown, error?: string) {
  post(error ? { kind: "response", requestId, ok: false, error } : { kind: "response", requestId, ok: true, value, runtimeEventSeq: runtime.interactionSeq })
}

function post(message: ViewerRuntimeMessage) {
  runtime.port?.postMessage(message)
}

function formatError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2_000)
}
