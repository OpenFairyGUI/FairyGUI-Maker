import path from "node:path"
import {
  createNodeBackendHostController,
  type BackendRuntime,
  type NodeBackendHostController,
} from "@openfairygui/backend/node"
import { ProjectType, validateSafeSvgSource } from "@openfairygui/core"
import { compileComponentPreview } from "@openfairygui/functions"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import { Resvg } from "@resvg/resvg-js"
import sharp from "sharp"

import { encodeCompiledPreviewEnvelope } from "../compiled-preview-wire"
import type {
  ViewerCompiledPreviewFile,
  ViewerCompiledPreviewPackage,
  ViewerCompiledPreviewSource,
  ViewerDiagnostic,
} from "../viewer-protocol"
import { sanitizeDocumentIntegersForBinaryPublish } from "./publish-sanitize"

const MAX_CACHE_ENTRIES = 24
const MAX_CACHE_TOTAL_BYTES = 96 * 1024 * 1024
const MAX_PREVIEW_PAYLOAD_BYTES = 64 * 1024 * 1024

type CacheEntry = {
  key: string
  sessionId: string
  revision: number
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

function isWebpBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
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

/**
 * Host-owned in-memory single-component `.fui` preview compiler for Backend sessions.
 * Uses `@openfairygui/functions`'s `compileComponentPreview()` (zero Sharp atlas packing, zero disk I/O),
 * applies integer truncation parity until OpenFairyGUI#225 lands, transcodes WebP -> PNG, and rasterizes SVG via Resvg.
 */
export class SessionCompiledPreviewService {
  private readonly hostController?: NodeBackendHostController
  private readonly cache = new Map<string, CacheEntry>()
  private cacheBytes = 0

  constructor(private readonly deps: {
    runtime: Pick<OpenFairyGuiBackendRuntime, "readResourceBytes">
    backendRuntime?: BackendRuntime
  }) {
    this.hostController = deps.backendRuntime ? createNodeBackendHostController(deps.backendRuntime) : undefined
  }

  get available(): boolean {
    return Boolean(this.hostController)
  }

  invalidateSession(sessionId: string): void {
    for (const [key, entry] of [...this.cache.entries()]) {
      if (entry.sessionId !== sessionId) continue
      this.cache.delete(key)
      this.cacheBytes = Math.max(0, this.cacheBytes - entry.byteLength)
    }
  }

  clear(): void {
    this.cache.clear()
    this.cacheBytes = 0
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

  async compileSessionComponent(input: {
    sessionId: string
    expectedRevision: number
    sourceRevision: string
    projectId: string
    packageId: string
    componentId: string
  }): Promise<SessionCompiledPreviewResult> {
    if (!this.hostController) {
      return {
        ok: false,
        fallback: true,
        code: "compiled_preview_unavailable",
        message: "Native BackendRuntime is unavailable for compiled preview; fall back to UAM ViewerScene.",
      }
    }

    const cacheKey = `${input.sessionId}:${input.expectedRevision}:${input.packageId}:${input.componentId}`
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

    try {
      const doc = materialized.data.document
      // Match ProjectWriter.formatProjectInt32 truncation until OpenFairyGUI#225 aligns BinaryWriter natively.
      sanitizeDocumentIntegersForBinaryPublish(doc)

      const compiled = await compileComponentPreview(doc, {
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
          const read = this.deps.runtime.readResourceBytes({
            sessionId: input.sessionId,
            expectedRevision: input.expectedRevision,
            selector: { packageId: req.packageId, resourceId: req.resourceId },
          })
          if (!read.ok) return null
          const bytes = read.data.sourceBytes
          if (req.kind === "ImageResource" && (isWebpBytes(bytes) || /\.webp$/i.test(req.fileName))) {
            const png = await sharp(bytes).png({ compressionLevel: 4 }).toBuffer()
            return new Uint8Array(png.buffer, png.byteOffset, png.byteLength)
          }
          return bytes
        },
        svgRasterizer: async (svgBytes, size) => {
          validateSafeSvgSource(svgBytes)
          const svgText = new TextDecoder("utf-8").decode(svgBytes)
          const resvg = new Resvg(svgText, {
            fitTo: { mode: "width", value: Math.max(1, Math.min(2048, Math.round(size.width || 64))) },
          })
          const rendered = resvg.render().asPng()
          return new Uint8Array(rendered.buffer, rendered.byteOffset, rendered.byteLength)
        },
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

      const branches = doc.getRoot().listBranches?.() ?? []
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

      const durationMs = Math.max(0, Date.now() - startedAt)
      this.setCached({
        key: cacheKey,
        sessionId: input.sessionId,
        revision: input.expectedRevision,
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
}
