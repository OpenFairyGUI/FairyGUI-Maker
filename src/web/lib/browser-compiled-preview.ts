import { ProjectType, validateSafeSvgSource, type Document, type UamProject } from "@openfairygui/core"
import type { PreviewSourceBytesRequest } from "@openfairygui/functions"

import { projectPath } from "../../project-snapshot"
import type {
  ViewerCompiledPreviewFile,
  ViewerCompiledPreviewPackage,
  ViewerCompiledPreviewSource,
  ViewerDiagnostic,
} from "../../viewer-protocol"

const MAX_BROWSER_PREVIEW_CACHE_ENTRIES = 16
const MAX_BROWSER_MEDIA_CACHE_ENTRIES = 64
const MAX_BROWSER_MEDIA_CACHE_BYTES = 32 * 1024 * 1024

export type BrowserCompiledPreviewMediaHooks = {
  transcodeWebpToPng?: (bytes: Uint8Array) => Promise<Uint8Array>
  rasterizeSvgToPng?: (svgBytes: Uint8Array, size: { width: number; height: number }) => Promise<Uint8Array>
}

function isWebpBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
}

function previewMimeType(fileName: string): string {
  const dot = fileName.lastIndexOf(".")
  const ext = dot >= 0 ? fileName.slice(dot).toLowerCase() : ""
  if (ext === ".png") return "image/png"
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg"
  if (ext === ".webp") return "image/webp"
  if (ext === ".gif") return "image/gif"
  if (ext === ".svg") return "image/svg+xml"
  if (ext === ".mp3") return "audio/mpeg"
  if (ext === ".wav") return "audio/wav"
  if (ext === ".ogg") return "audio/ogg"
  if (ext === ".json") return "application/json"
  if (ext === ".txt" || ext === ".fnt" || ext === ".atlas") return "text/plain; charset=utf-8"
  return "application/octet-stream"
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = bytes.buffer instanceof ArrayBuffer
    ? bytes as Uint8Array<ArrayBuffer>
    : Uint8Array.from(bytes)
  const digest = await crypto.subtle.digest("SHA-256", copy)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

async function canvasToPngBytes(width: number, height: number, draw: (ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D) => void): Promise<Uint8Array> {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext("2d")
    if (!ctx) throw new Error("Browser 2D canvas context unavailable for preview image rasterization.")
    draw(ctx)
    const blob = await canvas.convertToBlob({ type: "image/png" })
    return new Uint8Array(await blob.arrayBuffer())
  }
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext("2d")
    if (!ctx) throw new Error("Browser 2D canvas context unavailable for preview image rasterization.")
    draw(ctx)
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((result) => (result ? resolve(result) : reject(new Error("Canvas PNG encoding failed."))), "image/png")
    })
    return new Uint8Array(await blob.arrayBuffer())
  }
  throw new Error("Browser canvas API unavailable for preview image rasterization.")
}

async function defaultBrowserTranscodeWebpToPng(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof createImageBitmap !== "function") {
    throw new Error("createImageBitmap is unavailable for browser WebP transcoding.")
  }
  const copy = Uint8Array.from(bytes)
  const bitmap = await createImageBitmap(new Blob([copy], { type: "image/webp" }))
  try {
    const width = Math.max(1, bitmap.width)
    const height = Math.max(1, bitmap.height)
    return await canvasToPngBytes(width, height, (ctx) => {
      ctx.drawImage(bitmap, 0, 0, width, height)
    })
  } finally {
    bitmap.close?.()
  }
}

async function defaultBrowserRasterizeSvgToPng(svgBytes: Uint8Array, size: { width: number; height: number }): Promise<Uint8Array> {
  validateSafeSvgSource(svgBytes)
  if (typeof Image === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    throw new Error("Browser Image/URL APIs are unavailable for SVG rasterization.")
  }
  const copy = Uint8Array.from(svgBytes)
  const blobUrl = URL.createObjectURL(new Blob([copy], { type: "image/svg+xml;charset=utf-8" }))
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image()
      element.decoding = "async"
      element.onload = () => resolve(element)
      element.onerror = () => reject(new Error("Browser failed to decode SVG for compiled preview."))
      element.src = blobUrl
    })
    const targetW = Math.max(1, Math.min(2048, Math.round(size.width || img.naturalWidth || 64)))
    const ratio = img.naturalWidth > 0 && img.naturalHeight > 0 ? img.naturalHeight / img.naturalWidth : 1
    const targetH = Math.max(1, Math.min(2048, Math.round(size.height || targetW * ratio || targetW)))
    return await canvasToPngBytes(targetW, targetH, (ctx) => {
      ctx.drawImage(img, 0, 0, targetW, targetH)
    })
  } finally {
    URL.revokeObjectURL(blobUrl)
  }
}

function resolveSnapshotFilePath(fairyPath: string | undefined, req: PreviewSourceBytesRequest): string | null {
  if (!fairyPath) return null
  const slash = fairyPath.lastIndexOf("/")
  const rootPrefix = slash >= 0 ? fairyPath.slice(0, slash) : ""
  const assetsDir = req.branch ? `assets_${req.branch}` : "assets"
  const relDir = (req.path || "/").replace(/^\/+/, "").replace(/\/+$/, "")
  const joined = [rootPrefix, assetsDir, req.packageName, relDir, req.fileName].filter(Boolean).join("/")
  return projectPath(joined)
}

function cloneCompiledPreviewSource(source: ViewerCompiledPreviewSource): ViewerCompiledPreviewSource {
  return {
    ...source,
    target: { ...source.target },
    packages: source.packages.map((pkg) => ({
      ...pkg,
      fuiData: pkg.fuiData.slice(0),
      dependencyPackageIds: [...pkg.dependencyPackageIds],
    })),
    files: source.files.map((file) => ({
      ...file,
      data: file.data.slice(0),
    })),
    diagnostics: source.diagnostics.map((d) => ({ ...d })),
    ...(source.branches ? { branches: [...source.branches] } : {}),
  }
}

/**
 * Compiles a single component into an in-memory `.fui` compiled-preview payload purely in the browser
 * (zero Node dependencies) using `@openfairygui/functions`'s `compileComponentPreview()`.
 */
export async function compileBrowserComponentPreview(input: {
  document: Document
  project?: UamProject
  files?: ReadonlyMap<string, Uint8Array>
  fairyPath?: string
  projectId: string
  sourceRevision: string
  packageId: string
  componentId: string
  signal?: AbortSignal
  mediaCache?: Map<string, Uint8Array>
  hooks?: BrowserCompiledPreviewMediaHooks
}): Promise<ViewerCompiledPreviewSource> {
  input.signal?.throwIfAborted()
  const { compileComponentPreview } = await import("@openfairygui/functions")
  input.signal?.throwIfAborted()

  const resourceBytes = new Map<string, Uint8Array>()
  if (input.project) {
    for (const pkg of input.project.packages) {
      for (const res of pkg.resources) {
        if (res.kind !== "component" && res.sourceBytes instanceof Uint8Array) {
          resourceBytes.set(`${pkg.id}/${res.id}`, res.sourceBytes)
        }
      }
    }
  }

  const transcodeWebp = input.hooks?.transcodeWebpToPng ?? defaultBrowserTranscodeWebpToPng
  const rasterizeSvg = input.hooks?.rasterizeSvgToPng ?? defaultBrowserRasterizeSvgToPng
  const mediaCache = input.mediaCache

  const readMediaCached = async (key: string, producer: () => Promise<Uint8Array>): Promise<Uint8Array> => {
    if (!mediaCache) return await producer()
    const cached = mediaCache.get(key)
    if (cached) {
      mediaCache.delete(key)
      mediaCache.set(key, cached)
      return cached
    }
    const produced = await producer()
    let totalBytes = 0
    for (const value of mediaCache.values()) totalBytes += value.byteLength
    if (produced.byteLength <= MAX_BROWSER_MEDIA_CACHE_BYTES) {
      while (mediaCache.size >= MAX_BROWSER_MEDIA_CACHE_ENTRIES || totalBytes + produced.byteLength > MAX_BROWSER_MEDIA_CACHE_BYTES) {
        const oldestKey = mediaCache.keys().next().value
        if (!oldestKey) break
        const oldest = mediaCache.get(oldestKey)
        mediaCache.delete(oldestKey)
        if (oldest) totalBytes = Math.max(0, totalBytes - oldest.byteLength)
      }
      mediaCache.set(key, produced)
    }
    return produced
  }

  const compiled = await compileComponentPreview(input.document, {
    selector: {
      packageId: input.packageId,
      componentResourceId: input.componentId,
    },
    targetProjectType: ProjectType.LayaBox,
    compressed: false,
    includeBranches: true,
    includeGlobalCommonResources: true,
    forceExportTarget: true,
    readSourceBytes: async (req) => {
      input.signal?.throwIfAborted()
      let bytes: Uint8Array | undefined = resourceBytes.get(`${req.packageId}/${req.resourceId}`)
      if (!bytes && input.files) {
        const candidatePath = resolveSnapshotFilePath(input.fairyPath, req)
        if (candidatePath) bytes = input.files.get(candidatePath)
      }
      if (!bytes) {
        const pkg = input.document.getRoot().getPackageById(req.packageId)
        const res = pkg?.getResourceById(req.resourceId) as { getRawBytes?: () => Uint8Array | null } | null
        const raw = res?.getRawBytes?.()
        if (raw) bytes = raw
      }
      if (!bytes) return null
      if (req.kind === "ImageResource" && (isWebpBytes(bytes) || /\.webp$/i.test(req.fileName))) {
        const key = `webp:${await sha256Hex(bytes)}`
        return await readMediaCached(key, () => transcodeWebp(bytes))
      }
      return bytes
    },
    svgRasterizer: async (svgBytes, size) => {
      input.signal?.throwIfAborted()
      validateSafeSvgSource(svgBytes)
      const width = Math.max(1, Math.min(2048, Math.round(size.width || 64)))
      const key = `svg:${width}:${await sha256Hex(svgBytes)}`
      return await readMediaCached(key, () => rasterizeSvg(svgBytes, { width, height: size.height }))
    },
  })

  input.signal?.throwIfAborted()

  const filesByPath = new Map<string, ViewerCompiledPreviewFile>()
  const packages: ViewerCompiledPreviewPackage[] = compiled.packages.map((pkg) => {
    for (const [resourceFileName, bytes] of pkg.resources.entries()) {
      if (filesByPath.has(resourceFileName)) continue
      const copy = Uint8Array.from(bytes).buffer
      filesByPath.set(resourceFileName, {
        path: resourceFileName,
        mimeType: previewMimeType(resourceFileName),
        size: copy.byteLength,
        data: copy,
      })
    }
    return {
      packageId: pkg.packageId,
      packageName: pkg.packageName,
      publishName: pkg.publishName,
      fileName: pkg.fileName,
      fuiData: Uint8Array.from(pkg.fuiBytes).buffer,
      dependencyPackageIds: [...pkg.dependencyPackageIds],
    }
  })

  const diagnostics: ViewerDiagnostic[] = compiled.warnings.map((message) => ({
    level: "warning",
    code: "compiled_preview_warning",
    path: `component:${compiled.target.packageId}/${compiled.target.componentResourceId}`,
    message,
  }))

  const branches = input.document.getRoot().listBranches?.() ?? []
  return {
    schemaVersion: 1,
    sourceRevision: input.sourceRevision,
    projectId: input.projectId,
    target: {
      packageId: compiled.target.packageId,
      packageName: compiled.target.packageName,
      componentId: compiled.target.componentResourceId,
      componentName: compiled.target.componentName,
    },
    packages,
    files: [...filesByPath.values()],
    diagnostics,
    ...(branches.length > 0 ? { branches: [...branches] } : {}),
  }
}

/**
 * Creates a cached, document-serialized `readCompiledPreview` reader for browser-authorized projects
 * (`sourceOwner === "browser"`). Always returns freshly cloned transferable `ArrayBuffer`s so
 * `MessagePort.postMessage(..., transfer)` never neuters cached preview entries.
 */
export function createBrowserCompiledPreviewReader(input: {
  document: Document
  project: UamProject
  files?: ReadonlyMap<string, Uint8Array>
  fairyPath?: string
  projectId: string
  sourceRevision: string
  hooks?: BrowserCompiledPreviewMediaHooks
}): (packageId: string, componentId: string, signal: AbortSignal) => Promise<ViewerCompiledPreviewSource | null> {
  const previewCache = new Map<string, ViewerCompiledPreviewSource>()
  const mediaCache = new Map<string, Uint8Array>()
  let lock: Promise<void> = Promise.resolve()

  return async (packageId, componentId, signal) => {
    signal.throwIfAborted()
    const key = `${packageId}/${componentId}`
    const cached = previewCache.get(key)
    if (cached) {
      previewCache.delete(key)
      previewCache.set(key, cached)
      return cloneCompiledPreviewSource(cached)
    }

    const previous = lock
    let release!: () => void
    lock = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous.catch(() => undefined)
    try {
      signal.throwIfAborted()
      const rechecked = previewCache.get(key)
      if (rechecked) {
        previewCache.delete(key)
        previewCache.set(key, rechecked)
        return cloneCompiledPreviewSource(rechecked)
      }
      const compiled = await compileBrowserComponentPreview({
        document: input.document,
        project: input.project,
        files: input.files,
        fairyPath: input.fairyPath,
        projectId: input.projectId,
        sourceRevision: input.sourceRevision,
        packageId,
        componentId,
        signal,
        mediaCache,
        hooks: input.hooks,
      })
      while (previewCache.size >= MAX_BROWSER_PREVIEW_CACHE_ENTRIES) {
        const oldestKey = previewCache.keys().next().value
        if (!oldestKey) break
        previewCache.delete(oldestKey)
      }
      previewCache.set(key, compiled)
      return cloneCompiledPreviewSource(compiled)
    } finally {
      release()
    }
  }
}
