import { readFguiObjectGlobalBounds } from "@openfairygui/preview-kit"
import { prepareRuntimeAudio } from "./audio-budget"
import { inspectRuntimeFont, type RuntimeFontEvidence } from "./font-evidence"
import { loadRuntimeTexture, reserveImage } from "./image-budget"
import { checkBudget, ObservationBudget, ResourceBudget, RUNTIME_LIMITS } from "./resource-budget"
import { buildSpineTempletFromMemory, isSpineRuntimeAvailable } from "./spine-runtime"
import { parseStringsXmlToRecord } from "./strings-xml"
import type {
  ViewerControlKind,
  ViewerObjectSnapshot,
  ViewerObservation,
  ViewerOperation,
} from "../viewer-protocol"

declare const Laya: any
declare const fgui: any

export type NativeSpineItem = {
  item: any
  skeletonPath: string
  atlasPath: string | null
  dir: string
}

export type NativeFileEntry = {
  path: string
  mimeType: string
  size: number
}

function finiteNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

export function validateNativePackageMetadata(bytes: Uint8Array<ArrayBuffer>, budget: ObservationBudget) {
  const buffer = new fgui.ByteBuffer(bytes.buffer)
  buffer.pos = 9
  budget.text(buffer.readUTFString())
  budget.text(buffer.readUTFString())
  buffer.skip(20)
  const start = buffer.pos
  if (!buffer.seek(start, 4)) throw new Error("FairyGUI string table is missing")
  const count = buffer.getInt32()
  checkBudget(count, RUNTIME_LIMITS.metadataEntries, "package_strings")
  for (let index = 0; index < count; index++) {
    budget.entry()
    budget.text(buffer.readUTFString())
  }
  if (buffer.seek(start, 5)) {
    const extCount = buffer.getInt32()
    checkBudget(extCount, RUNTIME_LIMITS.metadataEntries, "package_strings")
    for (let index = 0; index < extCount; index++) {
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

export function collectNativeRequiredResources(options: {
  packageIds: readonly string[]
  packageNames: readonly string[]
  files: readonly NativeFileEntry[]
  urlForPath: (filePath: string) => string
  budget: ResourceBudget
  missingResourcePolicy: "throw" | "warn"
  onWarning?: (message: string) => void
}): { requiredFiles: string[]; spineItems: NativeSpineItem[] } {
  const byUrl = new Map(options.files.map((file) => [options.urlForPath(file.path), file]))
  const byLowerPath = new Map(options.files.map((file) => [file.path.toLowerCase(), file]))
  const required = new Set<string>()
  const spineItems: NativeSpineItem[] = []
  const declaredPackageAtlases = new Set<string>()

  for (const packageId of options.packageIds) {
    const pkg = fgui.UIPackage.getById(packageId)
    if (!pkg) continue
    for (const item of pkg.getItems()) {
      if (
        ![
          fgui.PackageItemType.Atlas,
          fgui.PackageItemType.Sound,
          fgui.PackageItemType.Misc,
          fgui.PackageItemType.Spine,
          fgui.PackageItemType.DragonBones,
        ].includes(item.type)
        || !item.file
      ) {
        continue
      }
      const url = new URL(item.file, location.href)
      let file = url.origin === location.origin ? byUrl.get(url.pathname) : undefined
      if (!file && url.origin === location.origin) {
        try {
          file = byUrl.get(decodeURIComponent(url.pathname))
        } catch {
          file = undefined
        }
      }
      if (!file) {
        const lastSlash = item.file.lastIndexOf("/")
        const baseName = lastSlash >= 0 ? item.file.slice(lastSlash + 1) : item.file
        file = byLowerPath.get(baseName.toLowerCase())
      }
      if (!file) {
        if (options.missingResourcePolicy === "throw") {
          throw new Error(`Artifact resource not found: ${item.file}`)
        }
        options.onWarning?.(`Preview resource not found: ${item.file}`)
        continue
      }
      item.file = options.urlForPath(file.path)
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
    const packagePrefixes = options.packageNames.map((name) => name.toLowerCase())
    const spineDirs = new Set(spineItems.map((entry) => entry.dir))
    for (const file of options.files) {
      const fileDir = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/") + 1) : ""
      if (!spineDirs.has(fileDir)) continue
      if (!/\.(?:png|webp|jpe?g)$/i.test(file.path)) continue
      const lowerPath = file.path.toLowerCase()
      if (declaredPackageAtlases.has(lowerPath)) continue
      const baseLower = file.path.slice(fileDir.length).toLowerCase()
      const isOtherPackageAtlas = packagePrefixes.some((prefix) =>
        baseLower.startsWith(`${prefix}_atlas`)
        && /^_atlas\d+(?:_\d+)?\.(?:png|webp|jpe?g)$/.test(baseLower.slice(prefix.length)),
      )
      if (isOtherPackageAtlas) continue
      required.add(file.path)
    }
  }

  const requiredFiles = [...required]
  for (const filePath of requiredFiles) {
    const file = byUrl.get(options.urlForPath(filePath))!
    options.budget.encoded(file.size)
    if (file.mimeType.startsWith("audio/")) options.budget.audio(file.size)
  }
  return { requiredFiles, spineItems }
}

export async function preloadNativePackageFiles(options: {
  files: readonly NativeFileEntry[]
  requiredFiles: readonly string[]
  spineItems: readonly NativeSpineItem[]
  packageIds: readonly string[]
  urlForPath: (filePath: string) => string
  readFile: (filePath: string) => Uint8Array<ArrayBuffer>
  loadingSignal: AbortSignal
  budget: ResourceBudget
  loaderUrls: Set<string>
  imageUrls: Set<string>
  blobUrls: string[]
  audios: Map<string, HTMLAudioElement>
  ownedTextures?: any[]
  ownedSpineTemplets: any[]
  onSpineError?: (entry: NativeSpineItem, error: unknown) => void
}) {
  const metadata = new Map(options.files.map((file) => [file.path, file]))
  const texturesByLowerPath = new Map<string, any>()
  const rawBytesByPath = new Map<string, Uint8Array<ArrayBuffer>>()

  for (const filePath of options.requiredFiles) {
    const file = metadata.get(filePath)
    if (!file) continue
    const url = options.urlForPath(file.path)
    options.loaderUrls.add(url)
    const signal = AbortSignal.any([options.loadingSignal, AbortSignal.timeout(RUNTIME_LIMITS.loadMs)])
    signal.throwIfAborted()
    const bytes = options.readFile(file.path)
    if (file.mimeType.startsWith("image/")) {
      const image = await reserveImage(bytes.buffer, file.mimeType, options.budget, signal)
      const blobUrl = URL.createObjectURL(new Blob([image.data], { type: file.mimeType }))
      options.blobUrls.push(blobUrl)
      options.loaderUrls.add(blobUrl)
      options.imageUrls.add(blobUrl)
      options.imageUrls.add(url)
      const texture = await loadRuntimeTexture(blobUrl, signal)
      options.ownedTextures?.push(texture)
      Laya.loader.cacheRes(url, texture)
      texturesByLowerPath.set(file.path.toLowerCase(), texture)
    } else if (file.mimeType.startsWith("audio/")) {
      const blobUrl = URL.createObjectURL(new Blob([bytes], { type: file.mimeType }))
      options.blobUrls.push(blobUrl)
      const audio = new Audio()
      options.audios.set(blobUrl, audio)
      await prepareRuntimeAudio(audio, blobUrl, signal)
      for (const packageId of options.packageIds) {
        const pkg = fgui.UIPackage.getById(packageId)
        if (!pkg) continue
        for (const item of pkg.getItems()) {
          if (item.file === url) item.file = blobUrl
        }
      }
    } else {
      rawBytesByPath.set(file.path, bytes)
      Laya.loader.cacheRes(url, bytes.buffer)
    }
  }

  if (options.spineItems.length > 0 && isSpineRuntimeAvailable()) {
    for (const entry of options.spineItems) {
      if (!entry.atlasPath) continue
      const skeletonBytes = rawBytesByPath.get(entry.skeletonPath)
      const atlasBytes = rawBytesByPath.get(entry.atlasPath)
      if (!skeletonBytes || !atlasBytes) continue
      const atlasText = new TextDecoder("utf-8").decode(atlasBytes)
      const signal = AbortSignal.any([options.loadingSignal, AbortSignal.timeout(RUNTIME_LIMITS.loadMs)])
      try {
        const built = await buildSpineTempletFromMemory({
          fileName: entry.skeletonPath,
          skeletonBytes: skeletonBytes.buffer,
          atlasText,
          resolveTexture2D: (pageName) => texturesByLowerPath.get(`${entry.dir}${pageName}`.toLowerCase()),
          signal,
        })
        options.ownedSpineTemplets.push(built.templet)
        entry.item.templet = built.templet
        entry.item.decoded = true
        Laya.loader.cacheRes(entry.item.file, built.templet)
      } catch (error) {
        if (options.onSpineError) options.onSpineError(entry, error)
        else throw error
      }
    }
  }
}

export function applyNativeLocalizationAndBranch(
  packageIds: readonly string[],
  originalStringTables: WeakMap<object, string[]>,
  branch: string,
  stringsXml: string,
) {
  for (const packageId of packageIds) {
    const pkg = fgui.UIPackage.getById(packageId)
    const items = Array.isArray(pkg?._items) ? pkg._items : []
    for (const item of items) {
      const table = item?.rawData?.stringTable
      if (Array.isArray(table)) {
        let original = originalStringTables.get(table)
        if (!original) {
          original = table.slice()
          originalStringTables.set(table, original)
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
  fgui.UIPackage.branch = branch || ""
  if (stringsXml.trim()) {
    fgui.TranslationHelper.strings = parseStringsXmlToRecord(stringsXml)
  } else {
    fgui.TranslationHelper.strings = null
  }
}

export function indexNativeObjects(
  root: any,
  rootPath: string,
  objects: Map<string, any>,
  paths: WeakMap<object, string>,
) {
  objects.clear()
  const index = (object: any, objectPath: string, depth = 1) => {
    checkBudget(depth, RUNTIME_LIMITS.depth, "scene_depth")
    checkBudget(objects.size + 1, RUNTIME_LIMITS.nodes, "scene_nodes")
    checkBudget(objectPath.length, RUNTIME_LIMITS.stringLength, "object_path")
    objects.set(objectPath, object)
    paths.set(object, objectPath)
    if (!(object instanceof fgui.GComponent)) return
    const isListContainer = typeof fgui.GList === "function" && object instanceof fgui.GList
    const used = new Set<string>()
    for (let childIndex = 0; childIndex < object.numChildren; childIndex += 1) {
      const child = object.getChildAt(childIndex)
      let segment = isListContainer
        ? `item:${childIndex}`
        : String(child.id || child.name || `@${childIndex}`).replaceAll("/", "%2F")
      if (used.has(segment)) segment = `${segment}:${childIndex}`
      used.add(segment)
      index(child, `${objectPath}/${segment}`, depth + 1)
    }
  }
  index(root, rootPath)
}

export function walkNativeObjects(root: any, visit: (object: any) => void, depth = 1, budget = new ObservationBudget()) {
  budget.entry(depth)
  visit(root)
  if (!(root instanceof fgui.GComponent)) return
  for (let index = 0; index < root.numChildren; index += 1) {
    walkNativeObjects(root.getChildAt(index), visit, depth + 1, budget)
  }
}

export function settleNativeGearTweens(root: any) {
  walkNativeObjects(root, (obj) => {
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

export function nativeControlKind(object: any): ViewerControlKind | undefined {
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

export function nativeTransitionNames(component: any): string[] {
  if (!(component instanceof fgui.GComponent)) return []
  const result: string[] = []
  for (let index = 0; index < 1_000; index += 1) {
    const transition = component.getTransitionAt(index)
    if (!transition) break
    result.push(transition.name)
  }
  return result
}

export function playNativeTransition(component: any, name?: string) {
  if (!(component instanceof fgui.GComponent)) throw new Error("当前对象没有 Transition。")
  const transition = name ? component.getTransition(name) : component.getTransitionAt(0)
  if (!transition) throw new Error(name ? `Transition 不存在：${name}` : "当前组件没有 Transition。")
  transition.play()
}

export function snapshotNativeObject(
  object: any,
  paths: WeakMap<object, string>,
  budget: ObservationBudget,
  depth = 1,
  fonts = new Map<string, RuntimeFontEvidence["availability"]>(),
): ViewerObjectSnapshot {
  budget.node(depth)
  const snapshot: ViewerObjectSnapshot = {
    id: budget.text(paths.get(object)),
    name: budget.text(object.name),
    type: budget.text(object.constructor?.name || "GObject"),
    x: finiteNumber(object.x),
    y: finiteNumber(object.y),
    width: finiteNumber(object.width),
    height: finiteNumber(object.height),
    visible: object.visible !== false && object.internalVisible !== false && object.internalVisible2 !== false,
  }
  const kind = nativeControlKind(object)
  if (kind) snapshot.controlKind = kind
  if ("grayed" in object) snapshot.enabled = object.grayed !== true
  if ("selected" in object && typeof object.selected === "boolean") snapshot.selected = object.selected
  if ("value" in object && typeof object.value === "number") snapshot.value = object.value
  if ("selectedIndex" in object && typeof object.selectedIndex === "number") snapshot.selectedIndex = object.selectedIndex
  if ("text" in object && typeof object.text === "string") {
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
  if (typeof object.font === "string") snapshot.font = inspectRuntimeFont(object, budget.text(object.font), fonts)
  if (object instanceof fgui.GComponent) {
    checkBudget(object.numChildren, RUNTIME_LIMITS.nodes, "observation_nodes")
    snapshot.children = Array.from({ length: object.numChildren }, (_, index) => (
      snapshotNativeObject(object.getChildAt(index), paths, budget, depth + 1, fonts)
    ))
  }
  return snapshot
}

export function snapshotNativeControllers(
  root: any,
  paths: WeakMap<object, string>,
  budget: ObservationBudget,
): ViewerObservation["controllers"] {
  const snapshots: ViewerObservation["controllers"] = []
  walkNativeObjects(root, (object) => {
    if (!(object instanceof fgui.GComponent)) return
    for (const controller of object.controllers as any[]) {
      budget.entry()
      checkBudget(controller.pageCount, RUNTIME_LIMITS.observationEntries, "observation_pages")
      snapshots.push({
        targetId: budget.text(paths.get(object)),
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

export function snapshotNativeTransitions(
  root: any,
  paths: WeakMap<object, string>,
  budget: ObservationBudget,
): ViewerObservation["availableTransitions"] {
  const snapshots: ViewerObservation["availableTransitions"] = []
  walkNativeObjects(root, (object) => {
    if (!(object instanceof fgui.GComponent)) return
    const targetId = paths.get(object) ?? ""
    for (const name of nativeTransitionNames(object)) {
      budget.entry()
      snapshots.push({ targetId: budget.text(targetId), name: budget.text(name) })
    }
  })
  return snapshots
}

export function createNativeObservation(
  current: any,
  paths: WeakMap<object, string>,
  budget = new ObservationBudget(),
): ViewerObservation {
  if (!current) throw new Error("当前没有已渲染组件。")
  return {
    objectTree: snapshotNativeObject(current, paths, budget),
    controllers: snapshotNativeControllers(current, paths, budget),
    availableTransitions: snapshotNativeTransitions(current, paths, budget),
  }
}

export function applyNativeOperation(
  operation: ViewerOperation,
  objects: Map<string, any>,
  paths: WeakMap<object, string>,
  budget: ObservationBudget,
  label = "Runtime",
): ViewerObjectSnapshot {
  const target = objects.get(operation.targetId)
  if (!target) throw new Error(`${label} 对象不存在：${operation.targetId}`)
  if (operation.op === "set-property") {
    const { property, value } = operation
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
  } else if (operation.op === "set-controller-page") {
    if (!(target instanceof fgui.GComponent)) throw new Error(`对象没有 Controller：${operation.targetId}`)
    const controller = target.getController(operation.controllerName)
    if (!controller || controller.getPageIndexById(operation.pageId) < 0) {
      throw new Error(`Controller page 不存在：${operation.controllerName}/${operation.pageId}`)
    }
    controller.selectedPageId = operation.pageId
    settleNativeGearTweens(target)
  } else if (operation.op === "play-transition") {
    if (!(target instanceof fgui.GComponent)) throw new Error(`对象没有 Transition：${operation.targetId}`)
    const transition = target.getTransition(operation.transitionName)
    if (!transition) throw new Error(`Transition 不存在：${operation.transitionName}`)
    transition.play(null, operation.times ?? 1)
  } else if (operation.event === "input") {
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
  } else {
    target.displayObject.event(Laya.Event.CLICK)
  }
  return snapshotNativeObject(target, paths, budget)
}

export function installNativeConstructionBudget(options: {
  getBudget: () => ResourceBudget
  getOwnedObjects: () => Set<any>
  getOwnedTextures: () => any[]
  isActive?: () => boolean
  syncImplicitTextIconGearDefaults?: boolean
  onExternalLoader?: (kind: "loader" | "loader3D", target: any) => void
}) {
  const active = () => (options.isActive ? options.isActive() : true)
  const factory = fgui.UIObjectFactory.newObject
  let factoryDepth = 0
  let componentDepth = 0
  fgui.UIObjectFactory.newObject = function (...args: any[]) {
    if (!active()) return factory.apply(this, args)
    if (factoryDepth === 0) options.getBudget().node(Math.max(1, componentDepth + 1))
    factoryDepth++
    try {
      const object = factory.apply(this, args)
      if (object) options.getOwnedObjects().add(object)
      return object
    } finally {
      factoryDepth--
    }
  }
  const construct = fgui.GComponent.prototype.constructFromResource2
  fgui.GComponent.prototype.constructFromResource2 = function (...args: any[]) {
    if (!active()) return construct.apply(this, args)
    componentDepth++
    try {
      checkBudget(componentDepth, RUNTIME_LIMITS.depth, "scene_depth")
      return construct.apply(this, args)
    } finally {
      componentDepth--
    }
  }
  const create = fgui.UIPackage.prototype.internalCreateObject
  fgui.UIPackage.prototype.internalCreateObject = function (...args: any[]) {
    const constructing = fgui.UIPackage._constructing
    try {
      return create.apply(this, args)
    } finally {
      fgui.UIPackage._constructing = constructing
    }
  }
  const texture = Laya.Texture.create
  Laya.Texture.create = function (...args: any[]) {
    if (!active()) return texture.apply(this, args)
    options.getBudget().texture()
    const result = texture.apply(this, args)
    options.getOwnedTextures().push(result)
    return result
  }
  const originalLoadExternal = fgui.GLoader.prototype.loadExternal
  fgui.GLoader.prototype.loadExternal = function (...args: any[]) {
    if (!active()) return originalLoadExternal.apply(this, args)
    if (options.onExternalLoader) {
      options.onExternalLoader("loader", this)
      return
    }
    throw new Error("Player external Loader URLs are outside the runtime resource budget")
  }
  const originalLoadExternal3D = fgui.GLoader3D.prototype.loadExternal
  fgui.GLoader3D.prototype.loadExternal = function (...args: any[]) {
    if (!active()) return originalLoadExternal3D.apply(this, args)
    if (options.onExternalLoader) {
      options.onExternalLoader("loader3D", this)
      return
    }
    throw new Error("Player external 3D resources are outside the runtime resource budget")
  }
  // Official FairyGUI's GTextField/GButton/GLabel/GComboBox run super.setup_afterAdd()
  // (which initializes GearText/GearIcon) BEFORE reading block 6 text/title/icon.
  // Opt-in for Viewer engineering preview only; Player stays 100% faithful to official runtime semantics.
  if (options.syncImplicitTextIconGearDefaults) {
    for (const GearClass of [fgui.GearText, fgui.GearIcon]) {
      if (!GearClass?.prototype) continue
      const origSetup = GearClass.prototype.setup
      const origAddStatus = GearClass.prototype.addStatus
      if (typeof origSetup !== "function" || typeof origAddStatus !== "function") continue
      GearClass.prototype.addStatus = function (pageId: any, buffer: any) {
        if (pageId == null) this.__makerHasExplicitDefault = true
        return origAddStatus.call(this, pageId, buffer)
      }
      GearClass.prototype.setup = function (buffer: any) {
        this.__makerHasExplicitDefault = false
        const result = origSetup.call(this, buffer)
        this.__makerImplicitDefault = !this.__makerHasExplicitDefault
        return result
      }
    }
    for (const OwnerClass of [fgui.GTextField, fgui.GButton, fgui.GLabel, fgui.GComboBox, fgui.GLoader]) {
      if (!OwnerClass?.prototype?.setup_afterAdd) continue
      const origAfterAdd = OwnerClass.prototype.setup_afterAdd
      OwnerClass.prototype.setup_afterAdd = function (buffer: any, beginPos: number) {
        const result = origAfterAdd.call(this, buffer, beginPos)
        const gears = this._gears
        if (Array.isArray(gears)) {
          const gearText = gears[6]
          if (gearText?.__makerImplicitDefault) {
            gearText._default = this.text
            gearText.__makerImplicitDefault = false
          }
          const gearIcon = gears[7]
          if (gearIcon?.__makerImplicitDefault) {
            gearIcon._default = this.icon
            gearIcon.__makerImplicitDefault = false
          }
        }
        return result
      }
    }
  }
}
