declare const Laya: any
declare const fgui: any

export const SUPPORTED_SPINE_VERSIONS = ["3.7", "3.8", "4.0", "4.1", "4.2"] as const
export type SupportedSpineVersion = (typeof SUPPORTED_SPINE_VERSIONS)[number]
export const DEFAULT_SPINE_VERSION: SupportedSpineVersion = "4.2"

export type ResolvedSpineVersion = {
  version: SupportedSpineVersion
  exact: boolean
  detected: string | null
}

export type SpineAtlasPageInfo = {
  name: string
  pma: boolean | null
}

export type ParsedSpinePayload = {
  isBinary: boolean
  payload: ArrayBuffer | Record<string, unknown>
  spineVersion: string | null
}

export type BuiltSpineTemplet = {
  templet: any
  version: SupportedSpineVersion
  exactVersion: boolean
  detectedVersion: string | null
  animations: string[]
  skins: string[]
  width: number
  height: number
}

const IMAGE_PAGE_EXT_RE = /\.(?:png|webp|jpe?g)$/i
const SPINE_VERSION_SYMBOL = "__makerSpineVersion"

let initialized = false
let activeVersion: SupportedSpineVersion = DEFAULT_SPINE_VERSION
const loadedNamespaces = new Map<SupportedSpineVersion, any>()
const colorScratchByVersion = new Map<SupportedSpineVersion, { c1: any; c2: any }>()
let scriptLoadQueue: Promise<void> = Promise.resolve()

/**
 * Normalizes a Spine export version string (e.g. "4.1.24", "3.8.99") to one of the
 * bundled LayaAir Spine runtime versions ("3.7" | "3.8" | "4.0" | "4.1" | "4.2").
 */
export function normalizeSpineVersion(rawVersion: string | null | undefined): ResolvedSpineVersion {
  const cleaned = typeof rawVersion === "string" ? rawVersion.trim() : ""
  if (!cleaned) {
    return { version: DEFAULT_SPINE_VERSION, exact: false, detected: null }
  }
  const match = /^(\d+)\.(\d+)/.exec(cleaned)
  if (!match) {
    return { version: DEFAULT_SPINE_VERSION, exact: false, detected: cleaned }
  }
  const major = Number(match[1])
  const minor = Number(match[2])
  const majorMinor = `${major}.${minor}`
  if ((SUPPORTED_SPINE_VERSIONS as readonly string[]).includes(majorMinor)) {
    return { version: majorMinor as SupportedSpineVersion, exact: true, detected: cleaned }
  }
  if (major <= 3) {
    return { version: minor < 7 ? "3.7" : "3.8", exact: false, detected: cleaned }
  }
  return { version: "4.2", exact: false, detected: cleaned }
}

/**
 * Parses texture page filenames and optional `pma:` flags from a Spine `.atlas` / `.atlas.txt` file.
 */
export function parseSpineAtlasPages(atlasText: string): SpineAtlasPageInfo[] {
  const lines = atlasText.split(/\r?\n/)
  const pages: SpineAtlasPageInfo[] = []
  const seen = new Set<string>()

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim()
    if (!line) continue
    const prevBlank = i === 0 || lines[i - 1]!.trim() === ""
    if (!prevBlank || line.includes(":")) continue

    let looksLikePageHeader = IMAGE_PAGE_EXT_RE.test(line)
    let pma: boolean | null = null
    for (let look = i + 1; look < Math.min(lines.length, i + 10); look += 1) {
      const nextLine = lines[look]!.trim()
      if (!nextLine) break
      const pmaMatch = /^pma\s*:\s*(true|false)$/i.exec(nextLine)
      if (pmaMatch) {
        looksLikePageHeader = true
        pma = pmaMatch[1]!.toLowerCase() === "true"
        continue
      }
      if (/^(?:size|format|filter|repeat|scale)\s*:/i.test(nextLine)) {
        looksLikePageHeader = true
        continue
      }
      // First region line terminates page header metadata.
      break
    }
    if (!looksLikePageHeader) continue
    const normalized = line.replaceAll("\\", "/")
    if (normalized.includes("..") || normalized.startsWith("/") || normalized.includes(":")) {
      throw new Error(`Spine .atlas 引用了不安全的纹理路径：${line}`)
    }
    const base = normalized.slice(normalized.lastIndexOf("/") + 1).trim()
    if (base && !seen.has(base.toLowerCase())) {
      seen.add(base.toLowerCase())
      pages.push({ name: base, pma })
    }
  }
  return pages
}

function readVarint(bytes: Uint8Array, state: { offset: number }): number | null {
  let result = 0
  let shift = 0
  for (let i = 0; i < 5; i += 1) {
    if (state.offset >= bytes.byteLength) return null
    const b = bytes[state.offset++]!
    result |= (b & 0x7f) << shift
    if ((b & 0x80) === 0) return result
    shift += 7
  }
  return null
}

function readSpineString(bytes: Uint8Array, state: { offset: number }): string | null {
  const charCount = readVarint(bytes, state)
  if (charCount === null || charCount === 0) return ""
  const byteLen = charCount - 1
  if (byteLen === 0) return ""
  if (byteLen > 512 || state.offset + byteLen > bytes.byteLength) return null
  const slice = bytes.subarray(state.offset, state.offset + byteLen)
  state.offset += byteLen
  return new TextDecoder("utf-8", { fatal: false }).decode(slice)
}

/**
 * Best-effort Spine version detector for both `.json` and binary `.skel` buffers.
 */
export function detectSpineVersionFromBytes(fileName: string, bytes: Uint8Array): string | null {
  const lower = fileName.toLowerCase()
  const looksJson = lower.endsWith(".json") || (!/\.skel(?:\.bytes)?$|\.bin$/i.test(lower) && bytes[0] === 0x7b)
  if (looksJson) {
    try {
      const parsed = JSON.parse(new TextDecoder("utf-8").decode(bytes)) as { skeleton?: { spine?: unknown } }
      if (typeof parsed?.skeleton?.spine === "string" && parsed.skeleton.spine.trim()) {
        return parsed.skeleton.spine.trim()
      }
    } catch {
      return null
    }
    return null
  }
  if (bytes.byteLength < 8) return null
  const versionPattern = /^\d+\.\d+(?:\.\d+)*(?:-[\w.]+)?$/
  // Spine 4.x: 8-byte int64 hash followed by varint-prefixed version string.
  const v4State = { offset: 8 }
  const v4 = readSpineString(bytes, v4State)
  if (v4 && versionPattern.test(v4)) return v4
  // Spine 3.x: varint-prefixed hash string followed by version string.
  const v3State = { offset: 0 }
  if (readSpineString(bytes, v3State) !== null) {
    const v3 = readSpineString(bytes, v3State)
    if (v3 && versionPattern.test(v3)) return v3
  }
  const headerSlice = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.byteLength, 128)))
  const match = /\b([34]\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?)\b/.exec(headerSlice)
  return match ? match[1]! : null
}

export function parseSpineSkeletonPayload(fileName: string, data: ArrayBuffer): ParsedSpinePayload {
  const bytes = new Uint8Array(data)
  const lower = fileName.toLowerCase()
  const isBinary = /\.skel(?:\.bytes)?$|\.bin$/i.test(lower) || (bytes.byteLength > 0 && bytes[0] !== 0x7b && !lower.endsWith(".json"))
  if (isBinary) {
    return {
      isBinary: true,
      payload: data,
      spineVersion: detectSpineVersionFromBytes(fileName, bytes),
    }
  }
  const parsed = JSON.parse(new TextDecoder("utf-8").decode(bytes)) as Record<string, unknown>
  const skeleton = parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.skeleton && typeof parsed.skeleton === "object"
    ? parsed.skeleton as Record<string, unknown>
    : null
  const spineVersion = typeof skeleton?.spine === "string" && skeleton.spine.trim() ? skeleton.spine.trim() : null
  return {
    isBinary: false,
    payload: parsed,
    spineVersion,
  }
}

function applySpineConstVersion(version: SupportedSpineVersion) {
  const [majorStr, minorStr] = version.split(".")
  const major = Number(majorStr)
  const minor = Number(minorStr)
  const SpineConst = Laya?.SpineConst
  if (!SpineConst) return
  SpineConst.VERSION = version
  SpineConst.VersionFirst = major
  SpineConst.VersionSecond = minor
  SpineConst.NEED_SLOT = major > 4 || (major === 4 && minor >= 1)
}

function adaptSpineNamespaceOnce(version: SupportedSpineVersion, ns: any) {
  if (!ns || ns.__makerAdapted) return
  const prevSpine = (window as any).spine
  const prevVersion = activeVersion
  ;(window as any).spine = ns
  applySpineConstVersion(version)
  try {
    Laya?.SpineAdapter?.adaptJS?.()
    // Ensure Skeleton.prototype.update always exists (Spine 4.1 omits it, Laya calls it in render()).
    if (ns.Skeleton?.prototype && typeof ns.Skeleton.prototype.update !== "function") {
      ns.Skeleton.prototype.update = function (_delta?: number) {}
    }
    ns.__makerAdapted = true
  } finally {
    if (prevSpine && prevSpine !== ns) {
      ;(window as any).spine = prevSpine
      applySpineConstVersion(prevVersion)
    }
  }
}

export function activateSpineVersion(version: SupportedSpineVersion | null | undefined) {
  if (!version) return
  const ns = loadedNamespaces.get(version)
  if (!ns) return
  if (activeVersion === version && (window as any).spine === ns) return
  ;(window as any).spine = ns
  applySpineConstVersion(version)
  let scratch = colorScratchByVersion.get(version)
  if (!scratch && typeof ns.Color === "function") {
    scratch = { c1: new ns.Color(), c2: new ns.Color() }
    colorScratchByVersion.set(version, scratch)
  }
  if (scratch && Laya?.SpineNormalRenderUpdater) {
    Laya.SpineNormalRenderUpdater._TEMP_COLOR = scratch.c1
    Laya.SpineNormalRenderUpdater._TEMP_COLOR2 = scratch.c2
  }
  activeVersion = version
}

function resolveSpineRuntimeBaseUrl(): string {
  if (typeof document !== "undefined") {
    const scripts = document.querySelectorAll<HTMLScriptElement>("script[src]")
    for (const script of scripts) {
      if (/\/laya\.spine\.js(?:[?#]|$)/i.test(script.src)) {
        return script.src
      }
    }
  }
  return new URL("/viewer-runtime/laya.spine.js", location.href).href
}

/**
 * Ensures the isolated `spine-core-<version>.js` namespace is loaded and active.
 * Serialized so concurrent Spine loads never clobber `window.spine` mid-evaluation.
 */
export async function ensureSpineCoreVersion(
  version: SupportedSpineVersion,
  signal?: AbortSignal,
): Promise<any> {
  signal?.throwIfAborted()
  const cached = loadedNamespaces.get(version)
  if (cached) {
    activateSpineVersion(version)
    return cached
  }

  let resultNamespace: any
  const task = scriptLoadQueue.then(async () => {
    signal?.throwIfAborted()
    const existing = loadedNamespaces.get(version)
    if (existing) {
      activateSpineVersion(version)
      resultNamespace = existing
      return
    }
    const baseUrl = resolveSpineRuntimeBaseUrl()
    const scriptUrl = new URL(`spine-core-${version}.js`, baseUrl).href
    const prevSpine = (window as any).spine
    const prevVersion = activeVersion

    // Clear `window.spine` so `var spine; (function(spine){...})(spine||(spine={}))`
    // creates a brand-new namespace object instead of mutating the previous version's namespace.
    ;(window as any).spine = undefined
    try {
      await new Promise<void>((resolve, reject) => {
        const script = document.createElement("script")
        script.crossOrigin = "anonymous"
        script.async = false
        let settled = false
        const cleanup = () => {
          script.onload = null
          script.onerror = null
          signal?.removeEventListener("abort", onAbort)
        }
        const onAbort = () => {
          if (settled) return
          settled = true
          cleanup()
          script.remove()
          reject(signal?.reason ?? new DOMException("Spine runtime load aborted", "AbortError"))
        }
        if (signal) {
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener("abort", onAbort, { once: true })
        }
        script.onload = () => {
          if (settled) return
          settled = true
          cleanup()
          resolve()
        }
        script.onerror = () => {
          if (settled) return
          settled = true
          cleanup()
          script.remove()
          reject(new Error(`无法加载 Spine ${version} 核心运行时脚本：${scriptUrl}`))
        }
        script.src = scriptUrl
        ;(document.head || document.body || document.documentElement).appendChild(script)
      })
      const loaded = (window as any).spine
      if (!loaded || loaded === prevSpine || typeof loaded.Skeleton !== "function") {
        throw new Error(`Spine ${version} 核心运行时加载后未导出有效 spine 命名空间。`)
      }
      loadedNamespaces.set(version, loaded)
      adaptSpineNamespaceOnce(version, loaded)
      activateSpineVersion(version)
      resultNamespace = loaded
    } catch (error) {
      ;(window as any).spine = prevSpine
      applySpineConstVersion(prevVersion)
      activeVersion = prevVersion
      throw error
    }
  })
  scriptLoadQueue = task.catch(() => {})
  await task
  return resultNamespace
}

export function isSpineRuntimeAvailable(): boolean {
  return typeof Laya !== "undefined"
    && typeof Laya.SpineSkeleton === "function"
    && typeof Laya.WebSpineTempletParser === "function"
}

/**
 * Installs multi-version Spine context binding and FairyGUI GLoader3D <-> LayaAir 3.4.4 compatibility
 * patches without mutating frozen vendor scripts (`fairygui.js` / `laya.spine.js`).
 */
export function initSpineRuntime() {
  if (initialized) return
  initialized = true
  if (!isSpineRuntimeAvailable()) return

  // Register the statically preloaded default spine-core namespace (already adapted by Laya.init).
  const preloaded = (window as any).spine
  if (preloaded && typeof preloaded.Skeleton === "function") {
    preloaded.__makerAdapted = true
    loadedNamespaces.set(DEFAULT_SPINE_VERSION, preloaded)
    if (Laya.SpineNormalRenderUpdater?._TEMP_COLOR && Laya.SpineNormalRenderUpdater?._TEMP_COLOR2) {
      colorScratchByVersion.set(DEFAULT_SPINE_VERSION, {
        c1: Laya.SpineNormalRenderUpdater._TEMP_COLOR,
        c2: Laya.SpineNormalRenderUpdater._TEMP_COLOR2,
      })
    }
    applySpineConstVersion(DEFAULT_SPINE_VERSION)
    activeVersion = DEFAULT_SPINE_VERSION
  }

  // `fairygui.js` checks `templet instanceof Laya.Templet` (DragonBones / laya.ani) inside GLoader3D.onLoaded.
  // When `laya.ani.js` is not loaded, `Laya.Templet` is undefined and `instanceof` throws TypeError.
  if (typeof Laya.Templet !== "function") {
    Laya.Templet = class __MakerNoopTemplet {}
  }

  // Bind Spine version context around Spine2DRenderNode lifecycle/render methods so mixed Spine versions
  // (e.g. 3.8 + 4.1 + 4.2) can coexist cleanly on the same stage without colliding on `window.spine`.
  const renderNodeProto = Laya.Spine2DRenderNode?.prototype
  if (renderNodeProto && !renderNodeProto.__makerSpinePatched) {
    renderNodeProto.__makerSpinePatched = true

    const origInit = renderNodeProto.init
    renderNodeProto.init = function (templet: any) {
      if (templet?.[SPINE_VERSION_SYMBOL]) {
        activateSpineVersion(templet[SPINE_VERSION_SYMBOL])
      }
      return origInit.call(this, templet)
    }

    for (const method of ["onPreRender", "play", "updateWorldTransform", "setSlotAttachment", "clear", "reset"] as const) {
      const original = renderNodeProto[method]
      if (typeof original !== "function") continue
      renderNodeProto[method] = function (...args: any[]) {
        const version = this._templet?.[SPINE_VERSION_SYMBOL]
        if (version) activateSpineVersion(version)
        return original.apply(this, args)
      }
    }

    const origShowSkinByIndex = renderNodeProto.showSkinByIndex
    if (typeof origShowSkinByIndex === "function") {
      renderNodeProto.showSkinByIndex = function (skinIndex: number) {
        const templet = this._templet
        if (!templet || !this._spineRender) return
        const version = templet[SPINE_VERSION_SYMBOL]
        if (version) activateSpineVersion(version)
        const count = templet.optimize?.skinAttachArray?.length ?? 0
        if (count <= 0 || !Number.isInteger(skinIndex) || skinIndex < 0 || skinIndex >= count) return
        return origShowSkinByIndex.call(this, skinIndex)
      }
    }

    const origShowSkinByName = renderNodeProto.showSkinByName
    if (typeof origShowSkinByName === "function") {
      renderNodeProto.showSkinByName = function (name: string) {
        const templet = this._templet
        if (!templet || !this._spineRender) return
        const version = templet[SPINE_VERSION_SYMBOL]
        if (version) activateSpineVersion(version)
        const idx = typeof name === "string" && name ? templet.getSkinIndexByName(name) : -1
        if (idx >= 0) {
          return this.showSkinByIndex(idx)
        }
      }
    }
  }

  // Harden `fgui.GLoader3D` for LayaAir 3.4.4 SpineSkeleton lifecycle, layout, skin/animation, and cleanup.
  const loader3DProto = typeof fgui !== "undefined" ? fgui.GLoader3D?.prototype : undefined
  if (loader3DProto && !loader3DProto.__makerSpinePatched) {
    loader3DProto.__makerSpinePatched = true

    const origDispose = loader3DProto.dispose
    loader3DProto.dispose = function () {
      this.clearContent()
      return origDispose.call(this)
    }

    const origUpdateLayout = loader3DProto.updateLayout
    loader3DProto.updateLayout = function () {
      if (this._fill !== fgui.LoaderFillType.None && (this.sourceWidth <= 0 || this.sourceHeight <= 0)) {
        const fallbackW = Math.max(1, Number(this.sourceWidth) || Number(this._content?.templet?.width) || Number(this.width) || 1)
        const fallbackH = Math.max(1, Number(this.sourceHeight) || Number(this._content?.templet?.height) || Number(this.height) || 1)
        this.sourceWidth = fallbackW
        this.sourceHeight = fallbackH
      }
      return origUpdateLayout.call(this)
    }

    const origOnChange = loader3DProto.onChange
    loader3DProto.onChange = function () {
      if (!this._content) return
      if (!(this._content instanceof Laya.SpineSkeleton)) {
        return origOnChange.call(this)
      }
      const skeleton = this._content
      const templet = skeleton.templet
      if (!templet) return
      const version = templet[SPINE_VERSION_SYMBOL]
      if (version) activateSpineVersion(version)

      const skinCount = templet.optimize?.skinAttachArray?.length ?? 0
      if (skinCount > 0) {
        const resolvedSkin = this._skinName ? templet.getSkinIndexByName(this._skinName) : 0
        skeleton.showSkinByIndex(resolvedSkin >= 0 ? resolvedSkin : 0)
      }

      const requestedAnim = typeof this._animationName === "string" ? this._animationName : ""
      let targetAnim = ""
      let shouldPlay = Boolean(this._playing)
      if (requestedAnim && templet.hasAnimation(requestedAnim)) {
        targetAnim = requestedAnim
      } else if (!requestedAnim && templet.getAnimationCount() > 0) {
        // Show the first animation posed at frame 0 when no animation name was specified yet.
        targetAnim = templet.getAniNameByIndex(0) || ""
        shouldPlay = false
      } else if (requestedAnim && !templet.hasAnimation(requestedAnim) && templet.getAnimationCount() > 0) {
        targetAnim = templet.getAniNameByIndex(0) || ""
        shouldPlay = false
      }

      if (!targetAnim) {
        skeleton.stop()
        return
      }

      if (shouldPlay) {
        skeleton.play(targetAnim, Boolean(this._loop), true)
      } else {
        const startMs = Math.max(0, Number(this._frame) || 0)
        skeleton.play(targetAnim, false, true, startMs, 0)
        // Pose immediately at `startMs` then pause so paused GLoader3D freezes deterministically.
        const comp = skeleton._spineComponent
        const spineRender = comp?._spineRender
        if (spineRender) {
          try {
            spineRender.update(0)
            spineRender.render(startMs / 1000, 0)
          } catch {
            // Keep paused state even if offscreen matrix is not finalized yet.
          }
        }
        skeleton.paused()
        if (comp) {
          comp._skinRenderDirty = true
          skeleton.repaint?.(Laya.RepaintFlag?.UpdateRT)
        }
      }
    }
  }
}

/**
 * Builds a LayaAir 3.4.4 `SpineTemplet` completely in memory from validated bytes & preloaded `Laya.Texture2D`s
 * (zero network fetches, fully compatible with sandboxed opaque-origin CSP iframes).
 */
export async function buildSpineTempletFromMemory(options: {
  fileName: string
  skeletonBytes: ArrayBuffer
  atlasText: string
  resolveTexture2D: (pageName: string) => any
  declaredSpineVersion?: string | null
  signal?: AbortSignal
}): Promise<BuiltSpineTemplet> {
  if (!isSpineRuntimeAvailable()) {
    throw new Error("LayaAir Spine 运行时未加载。")
  }
  const parsed = parseSpineSkeletonPayload(options.fileName, options.skeletonBytes)
  const resolved = normalizeSpineVersion(parsed.spineVersion || options.declaredSpineVersion)
  if (parsed.isBinary && resolved.version === "3.7") {
    throw new Error("Spine 3.7 Web 运行时仅支持 .json 骨架文件，不支持 .skel 二进制格式。")
  }

  const spineNs = await ensureSpineCoreVersion(resolved.version, options.signal)
  activateSpineVersion(resolved.version)

  const atlasPages = parseSpineAtlasPages(options.atlasText)
  if (atlasPages.length === 0) {
    throw new Error(`Spine .atlas 未声明任何纹理页：${options.fileName}`)
  }

  const missingPages: string[] = []
  const resolvedByName = new Map<string, { tex2d: any; pma: boolean | null }>()
  for (const page of atlasPages) {
    const rawTex = options.resolveTexture2D(page.name)
    const tex2d = rawTex?.bitmap ?? rawTex
    if (!tex2d) {
      missingPages.push(page.name)
      continue
    }
    resolvedByName.set(page.name.toLowerCase(), { tex2d, pma: page.pma })
  }
  if (missingPages.length > 0) {
    throw new Error(`Spine 缺少纹理页：${missingPages.join(", ")}`)
  }

  const lookupTex = (pageName: string) => {
    const clean = pageName.replaceAll("\\", "/")
    const base = clean.slice(clean.lastIndexOf("/") + 1).toLowerCase()
    const found = resolvedByName.get(base)
    if (!found) {
      throw new Error(`Spine 纹理页未找到：${pageName}`)
    }
    return found
  }

  const parser = new Laya.WebSpineTempletParser()
  const isV4 = Laya.SpineConst.VersionFirst >= 4
  let atlas: any
  if (isV4) {
    atlas = new spineNs.TextureAtlas(options.atlasText)
  } else {
    atlas = new spineNs.TextureAtlas(options.atlasText, (pageName: string) => {
      return new Laya.SpineTexture(lookupTex(pageName).tex2d)
    })
  }

  const textureMap: Record<string, any> = {}
  let effectivePma = true
  let hasAnyPage = false
  for (const page of atlas.pages as any[]) {
    const { tex2d, pma } = lookupTex(page.name)
    if (typeof tex2d._addReference === "function") tex2d._addReference()
    textureMap[page.name] = tex2d
    const pagePma = pma !== null ? pma : Boolean(tex2d._premultiplyAlpha)
    effectivePma = effectivePma && pagePma
    hasAnyPage = true
    if (typeof page.setTexture === "function") {
      page.setTexture(new Laya.SpineTexture(tex2d))
    }
  }
  if (!hasAnyPage) {
    throw new Error(`Spine TextureAtlas 解析后没有有效纹理页：${options.fileName}`)
  }

  parser._atlas = atlas
  parser._premultipliedAlpha = effectivePma
  let templet: any
  try {
    templet = parser.parse(parsed.payload, textureMap)
  } catch (error) {
    for (const tex2d of Object.values(textureMap)) {
      if (typeof tex2d?._removeReference === "function") tex2d._removeReference()
    }
    throw error
  }

  // FairyGUI GLoader3D positions the SpineSkeleton via `content.pos(anchor.x, anchor.y)`.
  // LayaAir 3.4.4's Spine2DRenderNode also adds `templet.offsetX / -templet.offsetY` internally;
  // zeroing templet.offsetX/offsetY prevents double-offsetting so FairyGUI's anchor is authoritative.
  templet.offsetX = 0
  templet.offsetY = 0
  templet[SPINE_VERSION_SYMBOL] = resolved.version

  const animations: string[] = Array.isArray(templet.optimize?.data?.animations)
    ? templet.optimize.data.animations.map((anim: { name?: unknown }) => String(anim?.name ?? "")).filter(Boolean)
    : []
  const skins: string[] = typeof templet.optimize?.getAllSkinNames === "function"
    ? (templet.optimize.getAllSkinNames() as string[]).filter(Boolean)
    : []

  return {
    templet,
    version: resolved.version,
    exactVersion: resolved.exact,
    detectedVersion: resolved.detected,
    animations,
    skins,
    width: Math.max(0, Math.round(Number(templet.width) || 0)),
    height: Math.max(0, Math.round(Number(templet.height) || 0)),
  }
}

export function createSpineSkeletonForTemplet(templet: any): any {
  const version = templet?.[SPINE_VERSION_SYMBOL] as SupportedSpineVersion | undefined
  if (version) activateSpineVersion(version)
  const skeleton = new Laya.SpineSkeleton()
  skeleton.templet = templet
  return skeleton
}
