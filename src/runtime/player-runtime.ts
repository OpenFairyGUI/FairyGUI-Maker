import { PLAYER_RUNTIME_PROFILE, type ArtifactManifest, type PlayerRenderSource } from "../artifact-protocol"
import { artifactPackageClosure } from "./artifact-resources"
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
import { computeStageRootLayout } from "@openfairygui/preview-kit"
import { createPickOverlay, type PickOverlayController } from "./pick-overlay"
import { captureStageToPngBlob, disableRuntimeStorage, flushRuntimeFrame, nextRuntimeFrame } from "./platform"
import { checkBudget, checkImageDimensions, checkRuntimeMetadata, createMetadataBudget, decompressFuiIfNeeded, ObservationBudget, ResourceBudget, RUNTIME_LIMITS } from "./resource-budget"
import { DEFAULT_SPINE_VERSION, initSpineRuntime } from "./spine-runtime"
import {
  type ViewerCommand,
  type ViewerInteractionEvent,
  type ViewerObservation,
  type ViewerRendered,
  type ViewerRuntimeMessage,
} from "../viewer-protocol"

declare const Laya: any
declare const fgui: any

const runtime = {
  sourceRevision: "",
  artifactId: "",
  rootPackageId: "",
  resourcesLoaded: false,
  requiredFiles: [] as string[],
  manifest: null as ArtifactManifest | null,
  current: null as any,
  objects: new Map<string, any>(),
  paths: new WeakMap<object, string>(),
  packageIds: [] as string[],
  loaderUrls: new Set<string>(),
  imageUrls: new Set<string>(),
  audios: new Map<string, HTMLAudioElement>(),
  blobUrls: [] as string[],
  ownedTextures: [] as any[],
  ownedSpineTemplets: [] as any[],
  spineItems: [] as NativeSpineItem[],
  ownedObjects: new Set<any>(),
  budget: new ResourceBudget(),
  preloadedTextureCount: 0,
  loading: new AbortController(),
  port: null as MessagePort | null,
  interactionSeq: 0,
  zoom: 1,
  background: "#202226",
  fitMode: "contain" as "contain" | "fullscreen",
  locale: "",
  stringsXml: "",
  branch: "",
  originalStringTables: new WeakMap<object, string[]>(),
  lastPkgSpec: null as { packageId: string; packageName: string } | null,
  lastComponentSpec: null as { id: string; name: string } | null,
  rootDesignWidth: 0,
  rootDesignHeight: 0,
  panX: 0,
  panY: 0,
  checkerboard: false,
  muted: false,
  checkerSprite: null as any,
  lastRootKey: "",
  width: Math.max(1, innerWidth),
  height: Math.max(1, innerHeight),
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
  const resolution = {
    scaleMode: "noscale",
    backgroundColor: runtime.background,
    designWidth: Math.max(1, innerWidth),
    designHeight: Math.max(1, innerHeight),
    alignV: "top",
    alignH: "left",
    screenMode: "none",
  }
  Object.assign(Laya.PlayerConfig, { resolution, spineVersion: DEFAULT_SPINE_VERSION })
  Object.assign(Laya.Config, { FPS: 60, isAntialias: true, useRetinalCanvas: false, isAlpha: false })
  disableRuntimeStorage()
  await Laya.init(resolution)
  initSpineRuntime()
  if (!fgui.GRoot.inst.displayObject.parent) Laya.stage.addChild(fgui.GRoot.inst.displayObject)
  installResourceLoadBudget(runtime.loaderUrls, runtime.imageUrls)
  installConstructionBudget()
  fgui.GRoot.prototype.playOneShotSound = (url: string, volume = 1) => playRuntimeAudio(runtime.audios, url,
    runtime.muted || Laya.SoundManager.muted || Laya.SoundManager.soundMuted ? 0 : volume * Laya.SoundManager.soundVolume)
  bindInteractionEvents()
  pickOverlay = createPickOverlay({
    getRoot: () => runtime.current,
    getStageSize: () => ({
      width: Math.max(1, Number(Laya.stage?.width) || runtime.width),
      height: Math.max(1, Number(Laya.stage?.height) || runtime.height),
    }),
    getObjectId: (obj) => runtime.paths.get(obj),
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

async function handleCommand(command: ViewerCommand) {
  try {
    if (!command || typeof command.requestId !== "string") return
    if (command.expectedRuntimeEventSeq !== undefined && command.expectedRuntimeEventSeq !== runtime.interactionSeq) {
      respond(command.requestId, undefined, "state_version_conflict: a runtime interaction occurred before execution; refresh the Broker state")
      return
    }
    switch (command.kind) {
      case "prepare-artifact":
        validateSource(command.source)
        await loadArtifact(command.source)
        respond(command.requestId, { files: runtime.requiredFiles })
        return
      case "unload-artifact":
        resetArtifact()
        respond(command.requestId)
        return
      case "render-artifact": {
        const value = await renderArtifact(command.source)
        post({ kind: "rendered", value })
        respond(command.requestId, value)
        return
      }
      case "set-view": {
        const nextFitMode = command.view.fitMode === "fullscreen" || command.view.fitMode === "contain"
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
        const needsRebuild = Boolean(runtime.current && runtime.lastPkgSpec && runtime.lastComponentSpec)
          && (nextStringsXml !== runtime.stringsXml || nextBranch !== runtime.branch)
        runtime.zoom = view.zoom
        runtime.background = view.background
        runtime.width = view.width
        runtime.height = view.height
        runtime.fitMode = nextFitMode
        runtime.locale = nextLocale
        runtime.stringsXml = nextStringsXml
        runtime.branch = nextBranch
        applyPlayerLocalizationAndBranch()
        Laya.stage.bgColor = view.background
        if (needsRebuild) {
          await rebuildCurrentArtifactComponent()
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
      case "play-transition":
        playNativeTransition(runtime.current, command.transitionName)
        respond(command.requestId)
        return
      case "observe":
        respond(command.requestId, createObservation())
        return
      case "apply-operations": {
        if (!runtime.current) throw new Error("请先播放一个 FairyGUI 组件。")
        checkRuntimeMetadata(command.operations)
        const budget = new ObservationBudget()
        const observations = command.operations.map((operation) => applyNativeOperation(operation, runtime.objects, runtime.paths, budget, "Player"))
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
      case "render-compiled-preview":
        throw new Error("Player runtime 不接受工程态 Compiled Preview。")
      case "sync-source-revision":
        throw new Error("Player runtime 不支持热切换工程修订版本。")
    }
  } catch (error) {
    if (command?.kind === "render-artifact" || command?.kind === "prepare-artifact") resetArtifact()
    respond(command.requestId, undefined, formatError(error))
  }
}

async function renderArtifact(source: PlayerRenderSource): Promise<ViewerRendered> {
  validateSource(source)
  if (runtime.artifactId !== source.artifact.artifactId || runtime.rootPackageId !== source.packageId) {
    await loadArtifact(source)
  }
  if (!runtime.resourcesLoaded) {
    await preloadArtifactFiles(source.artifact, transferredFiles(source))
    runtime.resourcesLoaded = true
    runtime.preloadedTextureCount = runtime.budget.textures
  }
  clearCurrent()
  const pkgSpec = source.artifact.packages.find(({ packageId }) => packageId === source.packageId)
  const componentSpec = pkgSpec?.components.find(({ id }) => id === source.componentId)
  if (!pkgSpec || !componentSpec) throw new Error(`Artifact 组件不存在：${source.packageId}/${source.componentId}`)
  applyPlayerLocalizationAndBranch()
  const pkg = fgui.UIPackage.getById(pkgSpec.packageId)
  const item = pkg?.getItemById(source.componentId)
  if (!pkg || !item || item.name !== componentSpec.name) throw new Error(`UIPackage 未注册组件：${pkgSpec.packageName}/${componentSpec.name}`)
  const current = pkg.createObject(componentSpec.name)
  if (!current) throw new Error(`无法创建组件：${pkgSpec.packageName}/${componentSpec.name}`)
  const rootKey = `${pkgSpec.packageId}/${componentSpec.id}`
  if (runtime.lastRootKey && runtime.lastRootKey !== rootKey) {
    runtime.panX = 0
    runtime.panY = 0
  }
  runtime.lastRootKey = rootKey
  runtime.lastPkgSpec = { packageId: pkgSpec.packageId, packageName: pkgSpec.packageName }
  runtime.lastComponentSpec = { id: componentSpec.id, name: componentSpec.name }
  runtime.rootDesignWidth = Math.max(1, Number(current.sourceWidth || current.width || 1))
  runtime.rootDesignHeight = Math.max(1, Number(current.sourceHeight || current.height || 1))
  runtime.current = current
  fgui.GRoot.inst.removeChildren(0, -1, false)
  fgui.GRoot.inst.addChild(current)
  runtime.paths = new WeakMap()
  indexNativeObjects(current, `/${pkgSpec.packageId}/${componentSpec.id}`, runtime.objects, runtime.paths)
  layoutCurrent()
  await nextRuntimeFrame()
  pickOverlay?.refreshSelected()
  const observation = createObservation()
  return {
    packageId: pkgSpec.packageId,
    componentId: componentSpec.id,
    packageName: pkgSpec.packageName,
    componentName: componentSpec.name,
    width: Number(current.width || 0),
    height: Number(current.height || 0),
    transitions: nativeTransitionNames(current),
    diagnostics: [],
    ...observation,
  }
}

function applyPlayerLocalizationAndBranch() {
  applyNativeLocalizationAndBranch(runtime.packageIds, runtime.originalStringTables, runtime.branch, runtime.stringsXml)
}

async function rebuildCurrentArtifactComponent() {
  if (!runtime.lastPkgSpec || !runtime.lastComponentSpec) return
  clearCurrent()
  const pkg = fgui.UIPackage.getById(runtime.lastPkgSpec.packageId)
  if (!pkg) return
  const current = pkg.createObject(runtime.lastComponentSpec.name)
  if (!current) return
  runtime.rootDesignWidth = Math.max(1, Number(current.sourceWidth || current.width || 1))
  runtime.rootDesignHeight = Math.max(1, Number(current.sourceHeight || current.height || 1))
  runtime.current = current
  fgui.GRoot.inst.removeChildren(0, -1, false)
  fgui.GRoot.inst.addChild(current)
  runtime.paths = new WeakMap()
  indexNativeObjects(current, `/${runtime.lastPkgSpec.packageId}/${runtime.lastComponentSpec.id}`, runtime.objects, runtime.paths)
  layoutCurrent()
  await nextRuntimeFrame()
  pickOverlay?.refreshSelected()
}

function transferredFiles({ artifact, files }: PlayerRenderSource) {
  if (!Array.isArray(files)) throw new Error("Player requires parent-transferred Artifact files")
  checkBudget(files.length, RUNTIME_LIMITS.nodes, "artifact_files")
  const metadata = new Map(artifact.files.map(file => [file.path, file]))
  const bytesByPath = new Map(files.map(({ path, data }) => [path, data]))
  if (bytesByPath.size !== files.length) throw new Error("Duplicate Artifact bytes")
  return (path: string) => {
    const file = metadata.get(path), data = bytesByPath.get(path)
    if (!file || !(data instanceof ArrayBuffer) || data.byteLength !== file.size) throw new Error(`Artifact file size mismatch: ${path}`)
    return new Uint8Array(data)
  }
}

async function loadArtifact(source: PlayerRenderSource) {
  const { artifact } = source
  if (artifact.runtimeProfile !== PLAYER_RUNTIME_PROFILE) throw new Error(`Player 不支持 runtime profile：${artifact.runtimeProfile}`)
  resetArtifact()
  const readFile = transferredFiles(source)
  const packages = artifactPackageClosure(artifact.packages, source.packageId)
  let inflatedBytes = 0
  let packageItems = 0
  const metadataBudget = createMetadataBudget()
  for (const pkg of packages) {
    const binaryUrl = artifactFileUrl(artifact.artifactId, pkg.binaryPath)
    const signal = AbortSignal.any([runtime.loading.signal, AbortSignal.timeout(RUNTIME_LIMITS.loadMs)])
    const encoded = readFile(pkg.binaryPath)
    runtime.budget.encoded(encoded.byteLength)
    const bytes = await decompressFuiIfNeeded(encoded, signal, RUNTIME_LIMITS.inflatedBytes - inflatedBytes)
    inflatedBytes += bytes.byteLength
    packageItems += validateNativePackageMetadata(bytes, metadataBudget)
    checkBudget(packageItems, RUNTIME_LIMITS.nodes, "package_items")
    const loaded = fgui.UIPackage.addPackage(binaryUrl.replace(/(?:\.fui|_fui\.bytes)$/i, ""), bytes.buffer)
    runtime.packageIds.push(loaded.id)
    if (loaded.id !== pkg.packageId || loaded.name !== pkg.packageName) throw new Error(`FairyGUI 包身份不匹配：${pkg.binaryPath}`)
  }
  const { requiredFiles, spineItems } = collectNativeRequiredResources({
    packageIds: runtime.packageIds,
    packageNames: artifact.packages.map((pkg) => pkg.packageName),
    files: artifact.files,
    urlForPath: (filePath) => artifactFileUrl(artifact.artifactId, filePath),
    budget: runtime.budget,
    missingResourcePolicy: "throw",
  })
  runtime.spineItems = spineItems
  runtime.requiredFiles = requiredFiles
  runtime.artifactId = artifact.artifactId
  runtime.rootPackageId = source.packageId
  runtime.manifest = artifact
}

async function preloadArtifactFiles(artifact: ArtifactManifest, readFile: (path: string) => Uint8Array<ArrayBuffer>) {
  await preloadNativePackageFiles({
    files: artifact.files,
    requiredFiles: runtime.requiredFiles,
    spineItems: runtime.spineItems,
    packageIds: runtime.packageIds,
    urlForPath: (filePath) => artifactFileUrl(artifact.artifactId, filePath),
    readFile,
    loadingSignal: runtime.loading.signal,
    budget: runtime.budget,
    loaderUrls: runtime.loaderUrls,
    imageUrls: runtime.imageUrls,
    blobUrls: runtime.blobUrls,
    audios: runtime.audios,
    ownedTextures: runtime.ownedTextures,
    ownedSpineTemplets: runtime.ownedSpineTemplets,
  })
}

function validateSource(source: PlayerRenderSource) {
  if (source?.artifact?.schemaVersion !== 1 || !Array.isArray(source.artifact.packages) || !Array.isArray(source.artifact.files)) throw new Error("Player Artifact 契约无效。")
  if (source.artifact.digest !== runtime.sourceRevision) throw new Error("Player Artifact 与当前会话版本不一致。")
  checkRuntimeMetadata(source)
  checkBudget(source.artifact.files.length, RUNTIME_LIMITS.nodes, "artifact_files")
}

function createObservation(budget = new ObservationBudget()): ViewerObservation {
  if (!runtime.current) throw new Error("当前没有已播放组件。")
  return createNativeObservation(runtime.current, runtime.paths, budget)
}

function bindInteractionEvents() {
  const relay = (eventName: ViewerInteractionEvent["event"]) => (event: any) => {
    const object = event?.target?.$owner
    const targetId = object && runtime.paths.get(object)
    if (!targetId) return
    const data: Record<string, string | number | boolean | null> = {}
    if ("text" in object && typeof object.text === "string") data.text = object.text
    if ("value" in object && typeof object.value === "number") data.value = object.value
    if ("selected" in object && typeof object.selected === "boolean") data.selected = object.selected
    if ("selectedIndex" in object && typeof object.selectedIndex === "number") data.selectedIndex = object.selectedIndex
    runtime.interactionSeq += 1
    post({ kind: "interaction", value: { runtimeEventSeq: runtime.interactionSeq, targetId, event: eventName, data } })
  }
  Laya.stage.on(Laya.Event.CLICK, Laya.stage, relay("click"))
  Laya.stage.on(Laya.Event.INPUT, Laya.stage, relay("input"))
  Laya.stage.on(Laya.Event.CHANGE, Laya.stage, relay("change"))
  Laya.stage.on(Laya.Event.MOUSE_WHEEL, Laya.stage, relay("scroll"))
}

function resetArtifact() {
  runtime.loading.abort()
  runtime.loading = new AbortController()
  clearCurrent()
  for (const audio of runtime.audios.values()) {
    audio.pause()
    audio.removeAttribute("src")
    audio.load()
  }
  runtime.audios.clear()
  for (const packageId of runtime.packageIds.reverse()) {
    try { fgui.UIPackage.removePackage(packageId) } catch { /* already removed */ }
  }
  runtime.packageIds = []
  runtime.artifactId = ""
  runtime.rootPackageId = ""
  runtime.resourcesLoaded = false
  runtime.requiredFiles = []
  runtime.spineItems = []
  runtime.manifest = null
  for (const templet of runtime.ownedSpineTemplets) { try { templet.destroy?.() } catch {} }
  runtime.ownedSpineTemplets = []
  for (const texture of runtime.ownedTextures) { try { texture.destroy?.() } catch {} }
  runtime.ownedTextures = []
  for (const url of runtime.loaderUrls) { try { Laya.loader.clearRes(url) } catch {} }
  runtime.loaderUrls.clear()
  runtime.imageUrls.clear()
  for (const url of runtime.blobUrls) URL.revokeObjectURL(url)
  runtime.blobUrls = []
  runtime.budget = new ResourceBudget()
  runtime.preloadedTextureCount = 0
}

function clearCurrent() {
  fgui.GRoot.inst?.removeChildren(0, -1, true)
  for (const object of runtime.ownedObjects) {
    if (!object.parent && !object.isDisposed) { try { object.dispose() } catch {} }
  }
  runtime.ownedObjects.clear()
  runtime.budget.nodes = 0
  runtime.budget.textures = runtime.preloadedTextureCount
  runtime.current = null
  runtime.objects.clear()
  runtime.paths = new WeakMap()
}

function installConstructionBudget() {
  installNativeConstructionBudget({
    getBudget: () => runtime.budget,
    getOwnedObjects: () => runtime.ownedObjects,
    getOwnedTextures: () => runtime.ownedTextures,
  })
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
  if (!fgui.GRoot?.inst) return
  Laya.stage.size(runtime.width, runtime.height)
  syncStageCanvasFit(runtime.width, runtime.height)
  fgui.GRoot.inst.setSize(runtime.width, runtime.height)
  updateCheckerboard()
  layoutCurrent()
}

function layoutCurrent() {
  const current = runtime.current
  if (!current) return
  const designW = Math.max(1, Number(runtime.rootDesignWidth || current.sourceWidth || current.width || 1))
  const designH = Math.max(1, Number(runtime.rootDesignHeight || current.sourceHeight || current.height || 1))
  const layout = computeStageRootLayout({
    stageWidth: Number(fgui.GRoot.inst.width),
    stageHeight: Number(fgui.GRoot.inst.height),
    designWidth: designW,
    designHeight: designH,
    fitMode: runtime.fitMode,
    zoom: runtime.zoom,
    panX: runtime.panX,
    panY: runtime.panY,
    pivotX: Number(current.pivotX || 0),
    pivotY: Number(current.pivotY || 0),
    pivotAsAnchor: Boolean(current.pivotAsAnchor),
  })
  if (current.width !== layout.targetWidth || current.height !== layout.targetHeight) {
    current.setSize(layout.targetWidth, layout.targetHeight, true)
  }
  current.setScale(layout.scale, layout.scale)
  current.setXY(layout.x, layout.y)
  pickOverlay?.refreshSelected()
}

function artifactFileUrl(artifactId: string, filePath: string) {
  // Virtual cache keys only, never authenticated Host URLs.
  return `/runtime-artifact/${encodeURIComponent(artifactId)}/${filePath.split("/").map(encodeURIComponent).join("/")}`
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
