import { PLAYER_RUNTIME_PROFILE, type ArtifactManifest, type PlayerRenderSource } from "../artifact-protocol"
import { artifactPackageClosure } from "./artifact-resources"
import { playRuntimeAudio, prepareRuntimeAudio } from "./audio-budget"
import { installResourceLoadBudget, loadRuntimeTexture, reserveImage, setImageProbeWorker } from "./image-budget"
import { acceptRuntimeConnection } from "../runtime-channel"
import { computeStageRootLayout } from "@openfairygui/preview-kit"
import { createPickOverlay, type PickOverlayController } from "./pick-overlay"
import { captureStageToPngBlob, disableRuntimeStorage, flushRuntimeFrame, nextRuntimeFrame } from "./platform"
import { inspectRuntimeFont, type RuntimeFontEvidence } from "./font-evidence"
import { checkBudget, checkImageDimensions, checkRuntimeMetadata, createMetadataBudget, decompressFuiIfNeeded, ObservationBudget, ResourceBudget, RUNTIME_LIMITS } from "./resource-budget"
import { buildSpineTempletFromMemory, DEFAULT_SPINE_VERSION, initSpineRuntime, isSpineRuntimeAvailable } from "./spine-runtime"
import { parseStringsXmlToRecord } from "./strings-xml"
import {
  type ViewerCommand,
  type ViewerControlKind,
  type ViewerInteractionEvent,
  type ViewerObjectSnapshot,
  type ViewerObservation,
  type ViewerOperation,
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
  spineItems: [] as Array<{ item: any; skeletonPath: string; atlasPath: string | null; dir: string }>,
  ownedObjects: new Set<any>(),
  budget: new ResourceBudget(),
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
        playTransition(runtime.current, command.transitionName)
        respond(command.requestId)
        return
      case "observe":
        respond(command.requestId, createObservation())
        return
      case "apply-operations": {
        if (!runtime.current) throw new Error("请先播放一个 FairyGUI 组件。")
        checkRuntimeMetadata(command.operations)
        const budget = new ObservationBudget()
        const observations = command.operations.map((operation) => applyOperation(operation, budget))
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
      case "render":
        throw new Error("Player runtime 不接受工程态 Viewer Scene。")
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
  indexObjects(current, `/${pkgSpec.packageId}/${componentSpec.id}`)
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
    transitions: transitionNames(current),
    diagnostics: [],
    ...observation,
  }
}

function applyPlayerLocalizationAndBranch() {
  for (const packageId of runtime.packageIds) {
    const pkg = fgui.UIPackage.getById(packageId)
    const items = Array.isArray(pkg?._items) ? pkg._items : []
    for (const item of items) {
      const table = item?.rawData?.stringTable
      if (Array.isArray(table)) {
        let original = runtime.originalStringTables.get(table)
        if (!original) {
          original = table.slice()
          runtime.originalStringTables.set(table, original)
        } else {
          table.length = original.length
          for (let i = 0; i < original.length; i += 1) table[i] = original[i]
        }
      }
      if (item && typeof item.decoded === "boolean" && !(item.type === fgui.PackageItemType.Spine && item.templet)) {
        item.decoded = false
      }
    }
  }
  fgui.UIPackage.branch = runtime.branch || ""
  if (runtime.stringsXml.trim()) {
    fgui.TranslationHelper.strings = parseStringsXmlToRecord(runtime.stringsXml)
  } else {
    fgui.TranslationHelper.strings = null
  }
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
  indexObjects(current, `/${runtime.lastPkgSpec.packageId}/${runtime.lastComponentSpec.id}`)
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
    packageItems += validatePackageMetadata(bytes, metadataBudget)
    checkBudget(packageItems, RUNTIME_LIMITS.nodes, "package_items")
    const loaded = fgui.UIPackage.addPackage(binaryUrl.replace(/(?:\.fui|_fui\.bytes)$/i, ""), bytes.buffer)
    runtime.packageIds.push(loaded.id)
    if (loaded.id !== pkg.packageId || loaded.name !== pkg.packageName) throw new Error(`FairyGUI 包身份不匹配：${pkg.binaryPath}`)
  }
  const byUrl = new Map(artifact.files.map(file => [artifactFileUrl(artifact.artifactId, file.path), file]))
  const byLowerPath = new Map(artifact.files.map(file => [file.path.toLowerCase(), file]))
  const required = new Set<string>()
  const spineItems: typeof runtime.spineItems = []
  const declaredPackageAtlases = new Set<string>()
  for (const packageId of runtime.packageIds) {
    for (const item of fgui.UIPackage.getById(packageId).getItems()) {
      if (![fgui.PackageItemType.Atlas, fgui.PackageItemType.Sound, fgui.PackageItemType.Misc, fgui.PackageItemType.Spine, fgui.PackageItemType.DragonBones].includes(item.type) || !item.file) continue
      const url = new URL(item.file, location.href)
      const file = url.origin === location.origin ? byUrl.get(url.pathname) : undefined
      if (!file) throw new Error(`Artifact resource not found: ${item.file}`)
      item.file = artifactFileUrl(artifact.artifactId, file.path)
      required.add(file.path)
      if (item.type === fgui.PackageItemType.Atlas) declaredPackageAtlases.add(file.path.toLowerCase())
      if (item.type === fgui.PackageItemType.Spine) {
        const dir = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/") + 1) : ""
        const baseName = file.path.slice(dir.length)
        const stem = baseName.replace(/\.(?:json|skel(?:\.bytes)?|bin)$/i, "")
        const pmaStem = stem.replace(/-(?:pro|ess)$/i, "-pma")
        const atlasCandidates = [
          `${dir}${stem}.atlas`,
          `${dir}${stem}.atlas.txt`,
          ...(pmaStem !== stem ? [`${dir}${pmaStem}.atlas`, `${dir}${pmaStem}.atlas.txt`] : []),
        ]
        let atlasPath: string | null = null
        for (const candidate of atlasCandidates) {
          const matched = byLowerPath.get(candidate.toLowerCase())
          if (matched) {
            atlasPath = matched.path
            required.add(matched.path)
            break
          }
        }
        spineItems.push({ item, skeletonPath: file.path, atlasPath, dir })
      }
    }
  }
  if (spineItems.length > 0) {
    // Include sibling raster texture pages (non-package-atlas PNG/WebP/JPG) in the same directory as each Spine item.
    const packagePrefixes = artifact.packages.map((pkg) => pkg.packageName.toLowerCase())
    const spineDirs = new Set(spineItems.map((entry) => entry.dir))
    for (const file of artifact.files) {
      const fileDir = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/") + 1) : ""
      if (!spineDirs.has(fileDir)) continue
      if (!/\.(?:png|webp|jpe?g)$/i.test(file.path)) continue
      const lowerPath = file.path.toLowerCase()
      if (declaredPackageAtlases.has(lowerPath)) continue
      const baseLower = file.path.slice(fileDir.length).toLowerCase()
      const isOtherPackageAtlas = packagePrefixes.some((prefix) =>
        baseLower.startsWith(`${prefix}_atlas`) && /^_atlas\d+(?:_\d+)?\.(?:png|webp|jpe?g)$/.test(baseLower.slice(prefix.length)),
      )
      if (isOtherPackageAtlas) continue
      required.add(file.path)
    }
  }
  runtime.spineItems = spineItems
  runtime.requiredFiles = [...required]
  for (const filePath of required) {
    const file = byUrl.get(artifactFileUrl(artifact.artifactId, filePath))!
    runtime.budget.encoded(file.size)
    if (file.mimeType.startsWith("audio/")) runtime.budget.audio(file.size)
  }
  runtime.artifactId = artifact.artifactId
  runtime.rootPackageId = source.packageId
  runtime.manifest = artifact
}

async function preloadArtifactFiles(artifact: ArtifactManifest, readFile: (path: string) => Uint8Array<ArrayBuffer>) {
  const metadata = new Map(artifact.files.map(file => [file.path, file]))
  const texturesByLowerPath = new Map<string, any>()
  const rawBytesByPath = new Map<string, Uint8Array<ArrayBuffer>>()
  for (const filePath of runtime.requiredFiles) {
    const file = metadata.get(filePath)!
    const url = artifactFileUrl(artifact.artifactId, file.path)
    runtime.loaderUrls.add(url)
    const signal = AbortSignal.any([runtime.loading.signal, AbortSignal.timeout(RUNTIME_LIMITS.loadMs)])
    signal.throwIfAborted()
    const bytes = readFile(file.path)
    if (file.mimeType.startsWith("image/")) {
      const image = await reserveImage(bytes.buffer, file.mimeType, runtime.budget, signal)
      const blobUrl = URL.createObjectURL(new Blob([image.data], { type: file.mimeType }))
      runtime.blobUrls.push(blobUrl)
      runtime.loaderUrls.add(blobUrl)
      runtime.imageUrls.add(blobUrl)
      runtime.imageUrls.add(url)
      const texture = await loadRuntimeTexture(blobUrl, signal)
      Laya.loader.cacheRes(url, texture)
      texturesByLowerPath.set(file.path.toLowerCase(), texture)
    } else if (file.mimeType.startsWith("audio/")) {
      const blobUrl = URL.createObjectURL(new Blob([bytes], { type: file.mimeType }))
      runtime.blobUrls.push(blobUrl)
      const audio = new Audio()
      runtime.audios.set(blobUrl, audio)
      await prepareRuntimeAudio(audio, blobUrl, signal)
      for (const packageId of runtime.packageIds) {
        for (const item of fgui.UIPackage.getById(packageId).getItems()) {
          if (item.file === url) item.file = blobUrl
        }
      }
    } else {
      rawBytesByPath.set(file.path, bytes)
      Laya.loader.cacheRes(url, bytes.buffer)
    }
  }

  if (runtime.spineItems.length > 0 && isSpineRuntimeAvailable()) {
    for (const entry of runtime.spineItems) {
      if (!entry.atlasPath) continue
      const skeletonBytes = rawBytesByPath.get(entry.skeletonPath)
      const atlasBytes = rawBytesByPath.get(entry.atlasPath)
      if (!skeletonBytes || !atlasBytes) continue
      const atlasText = new TextDecoder("utf-8").decode(atlasBytes)
      const signal = AbortSignal.any([runtime.loading.signal, AbortSignal.timeout(RUNTIME_LIMITS.loadMs)])
      const built = await buildSpineTempletFromMemory({
        fileName: entry.skeletonPath,
        skeletonBytes: skeletonBytes.buffer,
        atlasText,
        resolveTexture2D: (pageName) => texturesByLowerPath.get(`${entry.dir}${pageName}`.toLowerCase()),
        signal,
      })
      runtime.ownedSpineTemplets.push(built.templet)
      entry.item.templet = built.templet
      entry.item.decoded = true
      Laya.loader.cacheRes(entry.item.file, built.templet)
    }
  }
}

function validatePackageMetadata(bytes: Uint8Array<ArrayBuffer>, budget: ObservationBudget) {
  const buffer = new fgui.ByteBuffer(bytes.buffer)
  buffer.pos = 9
  budget.text(buffer.readUTFString())
  budget.text(buffer.readUTFString())
  buffer.skip(20)
  const start = buffer.pos
  if (!buffer.seek(start, 4)) throw new Error("FairyGUI string table is missing")
  const count = buffer.getInt32()
  checkBudget(count, RUNTIME_LIMITS.metadataEntries, "package_strings")
  for (let index = 0; index < count; index++) { budget.entry(); budget.text(buffer.readUTFString()) }
  if (buffer.seek(start, 5)) {
    const count = buffer.getInt32()
    checkBudget(count, RUNTIME_LIMITS.metadataEntries, "package_strings")
    for (let index = 0; index < count; index++) {
      budget.entry()
      buffer.skip(2)
      const length = buffer.getInt32()
      checkBudget(length, RUNTIME_LIMITS.stringLength, "package_string")
      budget.text(buffer.getCustomString(length))
    }
  }
  if (!buffer.seek(start, 1)) throw new Error("FairyGUI item table is missing")
  const items = buffer.getInt16()
  checkBudget(items, RUNTIME_LIMITS.nodes, "package_items")
  return items
}

function validateSource(source: PlayerRenderSource) {
  if (source?.artifact?.schemaVersion !== 1 || !Array.isArray(source.artifact.packages) || !Array.isArray(source.artifact.files)) throw new Error("Player Artifact 契约无效。")
  if (source.artifact.digest !== runtime.sourceRevision) throw new Error("Player Artifact 与当前会话版本不一致。")
  checkRuntimeMetadata(source)
  checkBudget(source.artifact.files.length, RUNTIME_LIMITS.nodes, "artifact_files")
}

function applyOperation(operation: ViewerOperation, budget: ObservationBudget) {
  const target = runtime.objects.get(operation.targetId)
  if (!target) throw new Error(`Player 对象不存在：${operation.targetId}`)
  if (operation.op === "set-property") {
    setProperty(target, operation.property, operation.value)
  } else if (operation.op === "set-controller-page") {
    if (!(target instanceof fgui.GComponent)) throw new Error(`对象没有 Controller：${operation.targetId}`)
    const controller = target.getController(operation.controllerName)
    if (!controller || controller.getPageIndexById(operation.pageId) < 0) throw new Error(`Controller page 不存在：${operation.controllerName}/${operation.pageId}`)
    controller.selectedPageId = operation.pageId
    settleComponentGearTweens(target)
  } else if (operation.op === "play-transition") {
    if (!(target instanceof fgui.GComponent)) throw new Error(`对象没有 Transition：${operation.targetId}`)
    const transition = target.getTransition(operation.transitionName)
    if (!transition) throw new Error(`Transition 不存在：${operation.transitionName}`)
    transition.play(null, operation.times ?? 1)
  } else {
    dispatchEvent(target, operation)
  }
  return snapshotObject(target, budget)
}

function settleComponentGearTweens(root: any) {
  walkObjects(root, (obj) => {
    const gears = obj?._gears
    if (!Array.isArray(gears)) return
    for (const gear of gears) {
      const tweener = gear?._tweenConfig?._tweener
      if (tweener && typeof tweener.kill === "function") {
        try { tweener.kill(true) } catch {}
      }
    }
  })
}

function setProperty(target: any, property: string, value: string | number | boolean | null) {
  if (property === "enabled") {
    target.grayed = value !== true
    target.touchable = value === true
  } else if (property === "text" && "text" in target) target.text = String(value ?? "")
  else if (property === "icon" && "icon" in target) target.icon = value == null ? null : String(value)
  else if (property === "visible") target.visible = value === true
  else if (property === "selected" && "selected" in target) target.selected = value === true
  else if (property === "value" && "value" in target && typeof value === "number") target.value = value
  else if (property === "selectedIndex" && "selectedIndex" in target && typeof value === "number") target.selectedIndex = value
  else throw new Error(`属性不适用于目标对象：${property}`)
}

function dispatchEvent(target: any, operation: Extract<ViewerOperation, { op: "dispatch-event" }>) {
  if (operation.event === "input") {
    if (typeof operation.data?.text === "string" && "text" in target) target.text = operation.data.text
    if (typeof operation.data?.value === "number" && "value" in target) target.value = operation.data.value
    if (typeof operation.data?.selectedIndex === "number" && "selectedIndex" in target) target.selectedIndex = operation.data.selectedIndex
    target.displayObject.event(Laya.Event.INPUT)
  } else if (operation.event === "scroll") {
    const pane = target.scrollPane
    if (!pane) throw new Error(`对象不可滚动：${operation.targetId}`)
    pane.setPosX(pane.posX + (operation.data?.deltaX ?? 0), false)
    pane.setPosY(pane.posY + (operation.data?.deltaY ?? 0), false)
    target.displayObject.event(Laya.Event.SCROLL)
  } else target.displayObject.event(Laya.Event.CLICK)
}

function createObservation(budget = new ObservationBudget()): ViewerObservation {
  if (!runtime.current) throw new Error("当前没有已播放组件。")
  return { objectTree: snapshotObject(runtime.current, budget), controllers: snapshotControllers(runtime.current, budget), availableTransitions: snapshotTransitions(runtime.current, budget) }
}

function snapshotObject(object: any, budget: ObservationBudget, depth = 1, fonts = new Map<string, RuntimeFontEvidence['availability']>()): ViewerObjectSnapshot {
  budget.node(depth)
  const snapshot: ViewerObjectSnapshot = {
    id: budget.text(runtime.paths.get(object)),
    name: budget.text(object.name),
    type: budget.text(object.constructor?.name || "GObject"),
    x: number(object.x),
    y: number(object.y),
    width: number(object.width),
    height: number(object.height),
    visible: object.visible !== false && object.internalVisible !== false && object.internalVisible2 !== false,
  }
  const kind = controlKind(object)
  if (kind) snapshot.controlKind = kind
  if ("grayed" in object) snapshot.enabled = object.grayed !== true
  if ("selected" in object && typeof object.selected === "boolean") snapshot.selected = object.selected
  if ("value" in object && typeof object.value === "number") snapshot.value = object.value
  if ("selectedIndex" in object && typeof object.selectedIndex === "number") snapshot.selectedIndex = object.selectedIndex
  if ("text" in object && typeof object.text === "string") snapshot.text = budget.text(object.text)
  if (typeof object.font === "string") snapshot.font = inspectRuntimeFont(object, budget.text(object.font), fonts)
  if (object instanceof fgui.GComponent) {
    checkBudget(object.numChildren, RUNTIME_LIMITS.nodes, "observation_nodes")
    snapshot.children = Array.from({ length: object.numChildren }, (_, index) => snapshotObject(object.getChildAt(index), budget, depth + 1, fonts))
  }
  return snapshot
}

function snapshotControllers(root: any, budget: ObservationBudget) {
  const snapshots: ViewerObservation["controllers"] = []
  walkObjects(root, (object) => {
    if (!(object instanceof fgui.GComponent)) return
    for (const controller of object.controllers as any[]) {
      budget.entry()
      checkBudget(controller.pageCount, RUNTIME_LIMITS.observationEntries, "observation_pages")
      snapshots.push({
        targetId: budget.text(runtime.paths.get(object)),
        name: budget.text(controller.name),
        selectedIndex: controller.selectedIndex,
        pageId: budget.text(controller.selectedPageId),
        pageName: budget.text(controller.selectedPage),
        pages: Array.from({ length: controller.pageCount }, (_, index) => {
          budget.entry()
          return { id: budget.text(controller.getPageId(index)), name: budget.text(controller.getPageName(index)) }
        }),
      })
    }
  })
  return snapshots
}

function snapshotTransitions(root: any, budget: ObservationBudget): ViewerObservation["availableTransitions"] {
  const snapshots: ViewerObservation["availableTransitions"] = []
  walkObjects(root, (object) => {
    if (!(object instanceof fgui.GComponent)) return
    const targetId = runtime.paths.get(object) ?? ""
    for (const name of transitionNames(object)) {
      budget.entry()
      snapshots.push({ targetId: budget.text(targetId), name: budget.text(name) })
    }
  })
  return snapshots
}

function indexObjects(root: any, rootPath: string) {
  runtime.objects.clear()
  runtime.paths = new WeakMap()
  const index = (object: any, objectPath: string, depth = 1) => {
    checkBudget(depth, RUNTIME_LIMITS.depth, "scene_depth")
    checkBudget(runtime.objects.size + 1, RUNTIME_LIMITS.nodes, "scene_nodes")
    checkBudget(objectPath.length, RUNTIME_LIMITS.stringLength, "object_path")
    runtime.objects.set(objectPath, object)
    runtime.paths.set(object, objectPath)
    if (!(object instanceof fgui.GComponent)) return
    const used = new Set<string>()
    for (let childIndex = 0; childIndex < object.numChildren; childIndex += 1) {
      const child = object.getChildAt(childIndex)
      let segment = String(child.id || child.name || `@${childIndex}`).replaceAll("/", "%2F")
      if (used.has(segment)) segment = `${segment}:${childIndex}`
      used.add(segment)
      index(child, `${objectPath}/${segment}`, depth + 1)
    }
  }
  index(root, rootPath)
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

function controlKind(object: any): ViewerControlKind | undefined {
  if (object instanceof fgui.GButton) return "button"
  if (object instanceof fgui.GComboBox) return "comboBox"
  if (object instanceof fgui.GLabel) return "label"
  if (object instanceof fgui.GTree) return "tree"
  if (object instanceof fgui.GList) return "list"
  if (object instanceof fgui.GSlider) return "slider"
  if (object instanceof fgui.GProgressBar) return "progressBar"
  if (object instanceof fgui.GScrollBar) return "scrollBar"
  if (object instanceof fgui.GTextInput) return "textInput"
  return undefined
}

function transitionNames(component: any) {
  if (!(component instanceof fgui.GComponent)) return []
  const result: string[] = []
  for (let index = 0; index < 1_000; index += 1) {
    const transition = component.getTransitionAt(index)
    if (!transition) break
    result.push(transition.name)
  }
  return result
}

function playTransition(component: any, name?: string) {
  if (!(component instanceof fgui.GComponent)) throw new Error("当前对象没有 Transition。")
  const transition = name ? component.getTransition(name) : component.getTransitionAt(0)
  if (!transition) throw new Error(name ? `Transition 不存在：${name}` : "当前组件没有 Transition。")
  transition.play()
}

function walkObjects(root: any, visit: (object: any) => void, depth = 1, budget = new ObservationBudget()) {
  budget.entry(depth)
  visit(root)
  if (!(root instanceof fgui.GComponent)) return
  for (let index = 0; index < root.numChildren; index += 1) walkObjects(root.getChildAt(index), visit, depth + 1, budget)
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
}

function clearCurrent() {
  fgui.GRoot.inst?.removeChildren(0, -1, true)
  for (const object of runtime.ownedObjects) {
    if (!object.parent && !object.isDisposed) { try { object.dispose() } catch {} }
  }
  runtime.ownedObjects.clear()
  runtime.budget.nodes = 0
  runtime.current = null
  runtime.objects.clear()
  runtime.paths = new WeakMap()
}

function installConstructionBudget() {
  // Guard the native allocation seams, not a second parser of FairyGUI component bytecode.
  const factory = fgui.UIObjectFactory.newObject
  let factoryDepth = 0
  let componentDepth = 0
  fgui.UIObjectFactory.newObject = function (...args: any[]) {
    if (factoryDepth === 0) runtime.budget.node(Math.max(1, componentDepth + 1))
    factoryDepth++
    try {
      const object = factory.apply(this, args)
      if (object) runtime.ownedObjects.add(object)
      return object
    } finally { factoryDepth-- }
  }
  const construct = fgui.GComponent.prototype.constructFromResource2
  fgui.GComponent.prototype.constructFromResource2 = function (...args: any[]) {
    componentDepth++
    try {
      checkBudget(componentDepth, RUNTIME_LIMITS.depth, "scene_depth")
      return construct.apply(this, args)
    } finally { componentDepth-- }
  }
  const create = fgui.UIPackage.prototype.internalCreateObject
  fgui.UIPackage.prototype.internalCreateObject = function (...args: any[]) {
    const constructing = fgui.UIPackage._constructing
    try { return create.apply(this, args) }
    finally { fgui.UIPackage._constructing = constructing }
  }
  const texture = Laya.Texture.create
  Laya.Texture.create = function (...args: any[]) {
    runtime.budget.texture()
    const result = texture.apply(this, args)
    runtime.ownedTextures.push(result)
    return result
  }
  // External Loader URLs would bypass the validated image bytes/cache above.
  fgui.GLoader.prototype.loadExternal = function () { throw new Error("Player external Loader URLs are outside the runtime resource budget") }
  fgui.GLoader3D.prototype.loadExternal = function () { throw new Error("Player external 3D resources are outside the runtime resource budget") }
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

function number(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

function formatError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2_000)
}
