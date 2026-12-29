import { computeStageRootLayout } from "@openfairygui/preview-kit"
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
import { installResourceLoadBudget, setImageProbeWorker } from "./image-budget"
import { acceptRuntimeConnection } from "../runtime-channel"
import { createPickOverlay, type PickOverlayController } from "./pick-overlay"
import { captureStageToPngBlob, disableRuntimeStorage, flushRuntimeFrame, nextRuntimeFrame } from "./platform"
import {
  checkBudget,
  checkImageDimensions,
  checkRuntimeMetadata,
  createMetadataBudget,
  decompressFuiIfNeeded,
  ObservationBudget,
  ResourceBudget,
  RUNTIME_LIMITS,
} from "./resource-budget"
import { DEFAULT_SPINE_VERSION, initSpineRuntime } from "./spine-runtime"
import {
  type ViewerCommand,
  type ViewerCompiledPreviewSource,
  type ViewerDiagnostic,
  type ViewerFitMode,
  type ViewerInteractionEvent,
  type ViewerObservation,
  type ViewerRendered,
  type ViewerRuntimeMessage,
} from "../viewer-protocol"

declare const Laya: any
declare const fgui: any

const runtime = {
  sourceRevision: "",
  compiledPackageIds: [] as string[],
  compiledOriginalStringTables: new WeakMap<object, string[]>(),
  compiledSpineItems: [] as NativeSpineItem[],
  compiledTarget: null as ViewerCompiledPreviewSource["target"] | null,
  compiledPreviewSeq: 0,
  current: null as any,
  objects: new Map<string, any>(),
  objectPaths: new WeakMap<object, string>(),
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
  zoom: 1,
  background: "#202226",
  fitMode: "contain" as ViewerFitMode,
  locale: "",
  stringsXml: "",
  branch: "",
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

let pickOverlay: PickOverlayController | null = null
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
    isActive: () => true,
    syncImplicitTextIconGearDefaults: true,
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
  bindInteractionEvents()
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

function bindInteractionEvents() {
  const relay = (eventName: ViewerInteractionEvent["event"]) => (event: any) => {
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
        const needsRebuild = Boolean(runtime.compiledTarget)
          && (nextStringsXml !== runtime.stringsXml || nextBranch !== runtime.branch)
        runtime.zoom = view.zoom
        runtime.background = view.background
        runtime.width = view.width
        runtime.height = view.height
        runtime.fitMode = nextFitMode
        runtime.locale = nextLocale
        runtime.stringsXml = nextStringsXml
        runtime.branch = nextBranch
        Laya.stage.bgColor = view.background
        applyNativeLocalizationAndBranch(runtime.compiledPackageIds, runtime.compiledOriginalStringTables, runtime.branch, runtime.stringsXml)
        if (needsRebuild) {
          await rebuildCompiledPreviewComponent()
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
        playNativeTransition(runtime.current, command.transitionName)
        respond(command.requestId)
        return
      case "observe":
        respond(command.requestId, createObservation())
        return
      case "apply-operations": {
        if (!runtime.current) throw new Error("请先渲染一个 FairyGUI 组件。")
        checkRuntimeMetadata(command.operations)
        const budget = new ObservationBudget()
        const observations = command.operations.map((operation) => applyNativeOperation(operation, runtime.objects, runtime.objectPaths, budget, "Viewer"))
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
      case "render-artifact":
      case "prepare-artifact":
      case "unload-artifact":
        throw new Error("Viewer runtime 不接受发布态 Artifact。")
    }
  } catch (error) {
    if (command?.kind === "render-compiled-preview") resetScene()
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
    ownedTextures: runtime.ownedTextures,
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

function objectPath(object: any) {
  return runtime.objectPaths.get(object) ?? "viewer"
}

function createObservation(budget = new ObservationBudget()): ViewerObservation {
  if (!runtime.current) throw new Error("请先渲染一个 FairyGUI 组件。")
  return createNativeObservation(runtime.current, runtime.objectPaths, budget)
}

function emitInteraction(targetId: string, event: ViewerInteractionEvent["event"], data?: ViewerInteractionEvent["data"]) {
  runtime.interactionSeq += 1
  post({ kind: "interaction", value: { runtimeEventSeq: runtime.interactionSeq, targetId, event, data } })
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
    downAppliedScale: current._downScaled && Number(current._downEffectValue) > 0 ? Number(current._downEffectValue) : 1,
  })
  if (current.width !== layout.targetWidth || current.height !== layout.targetHeight) {
    current.setSize(layout.targetWidth, layout.targetHeight, true)
  }
  current.setScale(layout.effectiveScale, layout.effectiveScale)
  current.setXY(layout.x, layout.y)
  pickOverlay?.refreshSelected()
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
  if (typeof fgui !== "undefined") {
    fgui.TranslationHelper.strings = null
    fgui.UIPackage.branch = ""
  }
  runtime.current = null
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
  runtime.objects.clear()
  runtime.objectPaths = new WeakMap()
  for (const audio of runtime.audios.values()) {
    try {
      audio.pause()
      audio.removeAttribute("src")
      audio.load()
    } catch {}
  }
  runtime.audios.clear()
  runtime.diagnostics = []
  runtime.budget = new ResourceBudget()
  runtime.preloadedTextureCount = 0
}

function addDiagnostic(level: ViewerDiagnostic["level"], code: string, path: string, message: string) {
  runtime.diagnostics.push({ level, code, path, message })
}

function addDiagnosticOnce(level: ViewerDiagnostic["level"], code: string, path: string, message: string) {
  if (!runtime.diagnostics.some((item) => item.code === code && item.path === path && item.message === message)) addDiagnostic(level, code, path, message)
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
