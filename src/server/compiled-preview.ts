import { createHash } from "node:crypto"
import path from "node:path"
import {
  createNodeBackendHostController,
  type BackendRuntime,
  type NodeBackendHostController,
} from "@openfairygui/backend/node"
import {
  materializeUamProject,
  ProjectType,
  validateSafeSvgSource,
  type Document,
} from "@openfairygui/core"
import { compileComponentPreview, type PreviewSourceBytesRequest } from "@openfairygui/functions"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import { Resvg } from "@resvg/resvg-js"
import sharp from "sharp"

import { encodeCompiledPreviewEnvelope } from "../compiled-preview-wire"
import { projectPath } from "../project-snapshot"
import type {
  ViewerCompiledPreviewFile,
  ViewerCompiledPreviewPackage,
  ViewerCompiledPreviewSource,
  ViewerDiagnostic,
} from "../viewer-protocol"
import type { HostProjectSnapshot } from "./project-snapshot"

const MAX_CACHE_ENTRIES = 24
const MAX_CACHE_TOTAL_BYTES = 96 * 1024 * 1024
const MAX_MEDIA_CACHE_ENTRIES = 128
const MAX_MEDIA_CACHE_BYTES = 64 * 1024 * 1024
const MAX_PREVIEW_PAYLOAD_BYTES = 64 * 1024 * 1024

type CacheEntry = {
  key: string
  scopeKey: string
  revisionKey: string
  payload: Uint8Array<ArrayBuffer>
  source: ViewerCompiledPreviewSource
  durationMs: number
  byteLength: number
}

export type SessionCompiledPreviewResult =
  | {
    ok: true
    payload: Uint8Array<ArrayBuffer>
    source: ViewerCompiledPreviewSource
    cacheHit: boolean
    durationMs: number
  }
  | {
    ok: false
    code: string
    message: string
    stale?: boolean
    fallback?: boolean
  }

export type CompiledPreviewStats = {
  previewEntries: number
  mediaEntries: number
  webpTranscodes: number
  svgRasterizations: number
}

function isWebpBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function previewMimeType(fileName: string): string {
  const ext = path.posix.extname(fileName).toLowerCase()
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

function resolveSnapshotResourcePath(fairyPath: string, req: PreviewSourceBytesRequest): string {
  const base = path.posix.dirname(fairyPath)
  const rootPrefix = base && base !== "." ? base : ""
  const assetsDir = req.branch ? `assets_${req.branch}` : "assets"
  const relDir = (req.path || "/").replace(/^\/+/, "").replace(/\/+$/, "")
  const joined = [rootPrefix, assetsDir, req.packageName, relDir, req.fileName].filter(Boolean).join("/")
  return projectPath(joined)
}

/**
 * Host-owned in-memory single-component `.fui` preview compiler for both Backend sessions
 * (`sourceOwner === "session"`, including custom injected runtimes) and immutable Host project
 * snapshots (`sourceOwner === "host"`, e.g. CLI `--view` and Design Import Draft previews).
 *
 * Uses `@openfairygui/functions`'s `compileComponentPreview()` (zero Sharp atlas packing, zero disk I/O),
 * caches transcoded WebP -> PNG and Resvg SVG -> PNG outputs by content hash across revisions,
 * and serializes shared `Document` compilations to avoid concurrent temporary-atlas interleaving.
 */
export class SessionCompiledPreviewService {
  private readonly hostController?: NodeBackendHostController
  private readonly cache = new Map<string, CacheEntry>()
  private cacheBytes = 0
  private readonly mediaCache = new Map<string, Uint8Array>()
  private mediaCacheBytes = 0
  private readonly docLocks = new Map<string, Promise<void>>()
  private webpTranscodes = 0
  private svgRasterizations = 0

  constructor(private readonly deps: {
    runtime: Pick<OpenFairyGuiBackendRuntime, "readResourceBytes" | "readSessionState">
    backendRuntime?: BackendRuntime
  }) {
    this.hostController = deps.backendRuntime ? createNodeBackendHostController(deps.backendRuntime) : undefined
  }

  get available(): boolean {
    return true
  }

  getStats(): CompiledPreviewStats {
    return {
      previewEntries: this.cache.size,
      mediaEntries: this.mediaCache.size,
      webpTranscodes: this.webpTranscodes,
      svgRasterizations: this.svgRasterizations,
    }
  }

  invalidateSession(sessionId: string): void {
    const scope = `session:${sessionId}`
    for (const [key, entry] of [...this.cache.entries()]) {
      if (entry.scopeKey !== scope) continue
      this.cache.delete(key)
      this.cacheBytes = Math.max(0, this.cacheBytes - entry.byteLength)
    }
  }

  invalidateProject(projectId: string): void {
    const scope = `host:${projectId}`
    for (const [key, entry] of [...this.cache.entries()]) {
      if (entry.scopeKey !== scope) continue
      this.cache.delete(key)
      this.cacheBytes = Math.max(0, this.cacheBytes - entry.byteLength)
    }
    this.docLocks.delete(scope)
  }

  clear(): void {
    this.cache.clear()
    this.cacheBytes = 0
    this.mediaCache.clear()
    this.mediaCacheBytes = 0
    this.docLocks.clear()
  }

  private getCached(key: string): CacheEntry | undefined {
    const existing = this.cache.get(key)
    if (!existing) return undefined
    // Refresh LRU recency.
    this.cache.delete(key)
    this.cache.set(key, existing)
    return existing
  }

  private setCached(entry: CacheEntry): void {
    if (entry.byteLength > MAX_CACHE_TOTAL_BYTES) return
    const existing = this.cache.get(entry.key)
    if (existing) {
      this.cache.delete(entry.key)
      this.cacheBytes = Math.max(0, this.cacheBytes - existing.byteLength)
    }
    while (this.cache.size >= MAX_CACHE_ENTRIES || this.cacheBytes + entry.byteLength > MAX_CACHE_TOTAL_BYTES) {
      const oldestKey = this.cache.keys().next().value
      if (!oldestKey) break
      const oldest = this.cache.get(oldestKey)
      this.cache.delete(oldestKey)
      if (oldest) this.cacheBytes = Math.max(0, this.cacheBytes - oldest.byteLength)
    }
    this.cache.set(entry.key, entry)
    this.cacheBytes += entry.byteLength
  }

  private getMediaCached(key: string): Uint8Array | undefined {
    const existing = this.mediaCache.get(key)
    if (!existing) return undefined
    this.mediaCache.delete(key)
    this.mediaCache.set(key, existing)
    return existing
  }

  private setMediaCached(key: string, value: Uint8Array): void {
    if (value.byteLength > MAX_MEDIA_CACHE_BYTES) return
    const existing = this.mediaCache.get(key)
    if (existing) {
      this.mediaCache.delete(key)
      this.mediaCacheBytes = Math.max(0, this.mediaCacheBytes - existing.byteLength)
    }
    while (
      this.mediaCache.size >= MAX_MEDIA_CACHE_ENTRIES
      || this.mediaCacheBytes + value.byteLength > MAX_MEDIA_CACHE_BYTES
    ) {
      const oldestKey = this.mediaCache.keys().next().value
      if (!oldestKey) break
      const oldest = this.mediaCache.get(oldestKey)
      this.mediaCache.delete(oldestKey)
      if (oldest) this.mediaCacheBytes = Math.max(0, this.mediaCacheBytes - oldest.byteLength)
    }
    this.mediaCache.set(key, value)
    this.mediaCacheBytes += value.byteLength
  }

  private async transcodeWebpToPng(bytes: Uint8Array): Promise<Uint8Array> {
    const key = `webp:${sha256Hex(bytes)}`
    const cached = this.getMediaCached(key)
    if (cached) return cached
    this.webpTranscodes += 1
    const png = await sharp(bytes).png({ compressionLevel: 4 }).toBuffer()
    const out = new Uint8Array(png.buffer, png.byteOffset, png.byteLength)
    this.setMediaCached(key, out)
    return out
  }

  private async rasterizeSvgToPng(svgBytes: Uint8Array, size: { width: number; height: number }): Promise<Uint8Array> {
    validateSafeSvgSource(svgBytes)
    const width = Math.max(1, Math.min(2048, Math.round(size.width || 64)))
    const key = `svg:${width}:${sha256Hex(svgBytes)}`
    const cached = this.getMediaCached(key)
    if (cached) return cached
    this.svgRasterizations += 1
    const svgText = new TextDecoder("utf-8").decode(svgBytes)
    const resvg = new Resvg(svgText, {
      fitTo: { mode: "width", value: width },
    })
    const rendered = resvg.render().asPng()
    const out = new Uint8Array(rendered.buffer, rendered.byteOffset, rendered.byteLength)
    this.setMediaCached(key, out)
    return out
  }

  private async withDocumentLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.docLocks.get(lockKey) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current, () => current)
    this.docLocks.set(lockKey, tail)
    await previous.catch(() => undefined)
    try {
      return await task()
    } finally {
      release()
      if (this.docLocks.get(lockKey) === tail) {
        this.docLocks.delete(lockKey)
      }
    }
  }

  private async compileDocumentComponent(input: {
    cacheKey: string
    scopeKey: string
    revisionKey: string
    sourceRevision: string
    projectId: string
    packageId: string
    componentId: string
    document: Document
    readRawBytes: (req: PreviewSourceBytesRequest) => Promise<Uint8Array | null>
    startedAt: number
  }): Promise<SessionCompiledPreviewResult> {
    try {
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
          const bytes = await input.readRawBytes(req)
          if (!bytes) return null
          if (req.kind === "ImageResource" && (isWebpBytes(bytes) || /\.webp$/i.test(req.fileName))) {
            return await this.transcodeWebpToPng(bytes)
          }
          return bytes
        },
        svgRasterizer: (svgBytes, size) => this.rasterizeSvgToPng(svgBytes, size),
      })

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
      const source: ViewerCompiledPreviewSource = {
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

      const payload = encodeCompiledPreviewEnvelope(source)
      if (payload.byteLength > MAX_PREVIEW_PAYLOAD_BYTES) {
        return {
          ok: false,
          fallback: true,
          code: "compiled_preview_too_large",
          message: `Compiled preview exceeds ${MAX_PREVIEW_PAYLOAD_BYTES} bytes (${payload.byteLength}).`,
        }
      }

      const durationMs = Math.max(0, Date.now() - input.startedAt)
      this.setCached({
        key: input.cacheKey,
        scopeKey: input.scopeKey,
        revisionKey: input.revisionKey,
        payload,
        source,
        durationMs,
        byteLength: payload.byteLength,
      })

      return {
        ok: true,
        payload,
        source,
        cacheHit: false,
        durationMs,
      }
    } catch (error) {
      return {
        ok: false,
        fallback: true,
        code: "compiled_preview_failed",
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async compileSessionComponent(input: {
    sessionId: string
    expectedRevision: number
    sourceRevision: string
    projectId: string
    packageId: string
    componentId: string
  }): Promise<SessionCompiledPreviewResult> {
    const scopeKey = `session:${input.sessionId}`
    const cacheKey = `${scopeKey}:${input.expectedRevision}:${input.packageId}:${input.componentId}`
    const cached = this.getCached(cacheKey)
    if (cached && cached.source.sourceRevision === input.sourceRevision) {
      return {
        ok: true,
        payload: cached.payload,
        source: cached.source,
        cacheHit: true,
        durationMs: 0,
      }
    }

    const startedAt = Date.now()
    let doc: Document
    if (this.hostController) {
      const materialized = await this.hostController.materializeSessionDocument({
        sessionId: input.sessionId,
        expectedRevision: input.expectedRevision,
        allowDirty: true,
      })
      if (!materialized.ok) {
        const isStale = materialized.error.code === "stale_write" || materialized.error.code === "session_not_found"
        return {
          ok: false,
          stale: isStale,
          fallback: !isStale,
          code: isStale ? "session_preview_stale" : materialized.error.code,
          message: materialized.error.message,
        }
      }
      doc = materialized.data.document
    } else {
      const state = this.deps.runtime.readSessionState({
        sessionId: input.sessionId,
        expectedRevision: input.expectedRevision,
      })
      if (!state.ok) {
        const isStale = state.error.code === "stale_read" || state.error.code === "session_not_found"
        return {
          ok: false,
          stale: isStale,
          fallback: !isStale,
          code: isStale ? "session_preview_stale" : state.error.code,
          message: state.error.message,
        }
      }
      doc = materializeUamProject(state.data.project)
    }

    return await this.compileDocumentComponent({
      cacheKey,
      scopeKey,
      revisionKey: String(input.expectedRevision),
      sourceRevision: input.sourceRevision,
      projectId: input.projectId,
      packageId: input.packageId,
      componentId: input.componentId,
      document: doc,
      startedAt,
      readRawBytes: async (req) => {
        const read = this.deps.runtime.readResourceBytes({
          sessionId: input.sessionId,
          expectedRevision: input.expectedRevision,
          selector: { packageId: req.packageId, resourceId: req.resourceId },
        })
        return read.ok ? read.data.sourceBytes : null
      },
    })
  }

  async compileHostSnapshotComponent(input: {
    projectId: string
    fairyguiProjectId: string
    sourceRevision: string
    packageId: string
    componentId: string
    snapshot: HostProjectSnapshot
  }): Promise<SessionCompiledPreviewResult> {
    if (input.snapshot.sourceRevision !== input.sourceRevision) {
      return {
        ok: false,
        stale: true,
        code: "session_preview_stale",
        message: "Project source changed or was removed.",
      }
    }
    const scopeKey = `host:${input.projectId}`
    const cacheKey = `${scopeKey}:${input.sourceRevision}:${input.packageId}:${input.componentId}`
    const cached = this.getCached(cacheKey)
    if (cached && cached.source.sourceRevision === input.sourceRevision) {
      return {
        ok: true,
        payload: cached.payload,
        source: cached.source,
        cacheHit: true,
        durationMs: 0,
      }
    }

    // Serialize compilation against the shared immutable snapshot Document so temporary atlases/frames
    // created and rolled back by compileComponentPreview() never interleave across concurrent requests.
    return await this.withDocumentLock(scopeKey, async () => {
      const rechecked = this.getCached(cacheKey)
      if (rechecked && rechecked.source.sourceRevision === input.sourceRevision) {
        return {
          ok: true,
          payload: rechecked.payload,
          source: rechecked.source,
          cacheHit: true,
          durationMs: 0,
        }
      }
      const startedAt = Date.now()
      return await this.compileDocumentComponent({
        cacheKey,
        scopeKey,
        revisionKey: input.sourceRevision,
        sourceRevision: input.sourceRevision,
        projectId: input.fairyguiProjectId,
        packageId: input.packageId,
        componentId: input.componentId,
        document: input.snapshot.document,
        startedAt,
        readRawBytes: async (req) => {
          const candidatePath = resolveSnapshotResourcePath(input.snapshot.fairyPath, req)
          const direct = input.snapshot.readFile(candidatePath)
          if (direct) return direct
          // Fallback to hydrated raw bytes attached to the Document resource if present.
          const pkg = input.snapshot.document.getRoot().getPackageById(req.packageId)
          const res = pkg?.getResourceById(req.resourceId) as { getRawBytes?: () => Uint8Array | null } | null
          return res?.getRawBytes?.() ?? null
        },
      })
    })
  }
}
