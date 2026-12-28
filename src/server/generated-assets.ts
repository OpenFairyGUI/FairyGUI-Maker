import { createHash, randomBytes, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import type { BackendRuntime } from "@openfairygui/backend/node"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { validateSafeSvgSource } from "@openfairygui/core"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import { Resvg, type ResvgRenderOptions } from "@resvg/resvg-js"
import sharp from "sharp"
import { z } from "zod"

import { scale9TupleSchema } from "../design-plugins/protocol"
import { detectScale9GridFromRgba, type Scale9Rect } from "../design-plugins/scale9-detect"
import { assertNotPrivateMakerPath } from "./backend-files"
import {
  generateImageViaProvider,
  postProcessGeneratedBitmap,
  type ImageGeneratorFn,
  type ImageGenRuntimeConfig,
} from "./image-providers"
import { applySliceImport, previewSliceImport, type SliceDuplicateMatch, type SliceInputFile } from "./slice-import"

const MAX_STORED_ASSETS = 200
const MAX_SVG_BYTES = 128 * 1024
const MAX_LOCAL_IMAGE_BYTES = 16 * 1024 * 1024
const MAX_LOCAL_IMPORT_BATCH = 10
const MAX_IMPORT_BATCH = 64
const MAX_SPRITE_SHEET_CELLS = 64
const MIN_DIMENSION = 16
const MAX_DIMENSION = 2048
const DEFAULT_FOLDER_PATH = "/ai_generated/"
const DEFAULT_SPRITE_SHEET_FOLDER_PATH = "/ai_generated/icons/"
const ASSET_ID_PATTERN = /^gen_[a-f0-9]{12,32}$/
const SUPPORTED_LOCAL_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"])

export const generatedAssetSourceKindSchema = z.enum(["svg-raster", "ai-bitmap"])
export type GeneratedAssetSourceKind = z.infer<typeof generatedAssetSourceKindSchema>

export const generatedAssetCategorySchema = z.enum([
  "panel",
  "button",
  "icon",
  "banner",
  "background",
  "decoration",
  "other",
])
export type GeneratedAssetCategory = z.infer<typeof generatedAssetCategorySchema>

export const generatedAssetStatusSchema = z.enum(["staged", "imported", "discarded"])
export type GeneratedAssetStatus = z.infer<typeof generatedAssetStatusSchema>

export const generatedAssetConflictPolicySchema = z.enum(["replace", "reuse-exact", "rename"])
export type GeneratedAssetConflictPolicy = z.infer<typeof generatedAssetConflictPolicySchema>

export const generatedAssetScale9OptionSchema = z
  .union([
    z.literal("auto"),
    z.literal("none"),
    z.boolean(),
    z.null(),
    scale9TupleSchema,
  ])
  .describe('9-slice mode: "auto" (or true) to auto-detect, "none" (or false/null) to disable, or [x, y, width, height] integer rect')
export type GeneratedAssetScale9Option = z.infer<typeof generatedAssetScale9OptionSchema>

const importedTargetSchema = z.object({
  packageId: z.string().min(1).max(128),
  resourceId: z.string().min(1).max(128),
  name: z.string().min(1).max(255),
  path: z.string().max(512),
  action: z.enum(["added", "replaced", "reused"]),
})

export const generatedAssetMetaSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  assetId: z.string().regex(ASSET_ID_PATTERN),
  batchId: z.string().min(1).max(128).optional(),
  sourceKind: generatedAssetSourceKindSchema,
  category: generatedAssetCategorySchema,
  name: z.string().min(1).max(255),
  folderPath: z.string().min(1).max(256),
  width: z.number().int().min(1).max(MAX_DIMENSION),
  height: z.number().int().min(1).max(MAX_DIMENSION),
  byteLength: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  hasAlpha: z.boolean(),
  suggestedScale9Grid: scale9TupleSchema.nullable(),
  appliedScale9Grid: scale9TupleSchema.nullable(),
  description: z.string().max(1_000).optional(),
  prompt: z.string().max(4_000).optional(),
  provider: z.string().max(64).optional(),
  model: z.string().max(128).optional(),
  status: generatedAssetStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  importedTarget: importedTargetSchema.optional(),
})

export type GeneratedAssetMeta = z.infer<typeof generatedAssetMetaSchema>

export type GenerateSvgAssetInput = {
  sessionId?: string
  expectedRevision?: number
  packageId?: string
  name: string
  svg: string
  width: number
  height: number
  category?: GeneratedAssetCategory
  folderPath?: string
  description?: string
  scale9?: GeneratedAssetScale9Option
  trimTransparent?: boolean
  conflictPolicy?: GeneratedAssetConflictPolicy
  stageOnly?: boolean
  batchId?: string
}

export type GenerateSvgAssetResult =
  | {
    ok: true
    asset: GeneratedAssetMeta
    action: "added" | "replaced" | "reused" | "staged"
    revision?: number
    packageId?: string
    resourceId?: string
    reusedFrom?: SliceDuplicateMatch
    pngBytes: Uint8Array
  }
  | {
    ok: false
    error: { code: string; message: string }
  }

export type ImportGeneratedAssetItemInput = {
  assetId: string
  targetName?: string
  folderPath?: string
  scale9Grid?: Scale9Rect | null
  conflictPolicy?: GeneratedAssetConflictPolicy
}

export type ImportGeneratedAssetResultItem =
  | {
    assetId: string
    status: "added" | "replaced" | "reused"
    packageId: string
    packageName?: string
    resourceId: string
    name: string
    path: string
    scale9Grid: Scale9Rect | null
    reason?: string
  }
  | {
    assetId: string
    status: "skipped"
    reason: string
  }

export type ImportGeneratedAssetsResult =
  | {
    ok: true
    packageId: string
    revision: number
    summary: { added: number; replaced: number; reused: number; skipped: number }
    results: ImportGeneratedAssetResultItem[]
  }
  | {
    ok: false
    error: { code: string; message: string }
  }

export type StageGeneratedAssetInput = {
  sourceKind: GeneratedAssetSourceKind
  category: GeneratedAssetCategory
  name: string
  folderPath?: string
  pngBytes: Uint8Array
  width: number
  height: number
  hasAlpha: boolean
  suggestedScale9Grid: Scale9Rect | null
  appliedScale9Grid: Scale9Rect | null
  description?: string
  prompt?: string
  svgSource?: string
  provider?: string
  model?: string
  batchId?: string
}

export type GenerateImageAssetItemInput = {
  name: string
  prompt: string
  category?: GeneratedAssetCategory
  width: number
  height: number
  folderPath?: string
  transparent?: boolean
  scale9?: GeneratedAssetScale9Option
  trimTransparent?: boolean
  conflictPolicy?: GeneratedAssetConflictPolicy
}

export type StagedImageBatchItem = {
  asset: GeneratedAssetMeta
  pngBytes: Uint8Array<ArrayBuffer>
  previewDataUrl: string
  transparent: boolean
  backgroundRemoved: boolean
  conflictPolicy: GeneratedAssetConflictPolicy
}

export type GenerateImageBatchResult =
  | {
    ok: true
    batchId: string
    items: StagedImageBatchItem[]
    errors: Array<{ name: string; error: string }>
  }
  | {
    ok: false
    error: { code: string; message: string }
  }

export type RegenerateImportedResourceResult =
  | {
    ok: true
    asset: GeneratedAssetMeta
    revision: number
    packageId: string
    resourceId: string
    previewDataUrl: string
  }
  | {
    ok: false
    error: { code: string; message: string }
  }

export type ImportLocalImageItemInput = {
  filePath: string
  name?: string
  category?: GeneratedAssetCategory
  width?: number
  height?: number
  folderPath?: string
  transparent?: boolean
  removeInteriorHoles?: boolean
  scale9?: GeneratedAssetScale9Option
  trimTransparent?: boolean
  conflictPolicy?: GeneratedAssetConflictPolicy
  prompt?: string
  description?: string
}

export type SliceSpriteSheetAssetsInput = {
  sessionId: string
  expectedRevision: number
  packageId: string
  filePath: string
  columns: number
  rows: number
  names?: Array<string | null>
  insetPx?: number
  width?: number
  height?: number
  category?: GeneratedAssetCategory
  folderPath?: string
  transparent?: boolean
  removeInteriorHoles?: boolean
  trimTransparent?: boolean
  conflictPolicy?: GeneratedAssetConflictPolicy
  prompt?: string
}

export type SliceSpriteSheetAssetsResult =
  | {
    ok: true
    packageId: string
    revision: number
    sourceSize: { width: number; height: number }
    grid: { columns: number; rows: number; insetPx: number }
    summary: { added: number; replaced: number; reused: number; skipped: number }
    imported: Array<{
      assetId: string
      row: number
      col: number
      name: string
      path: string
      resourceId: string
      uiUrl: string
      status: "added" | "replaced" | "reused"
      width: number
      height: number
      backgroundRemoved: boolean
    }>
    skipped: Array<{ row: number; col: number; name?: string; reason: string }>
    errors: Array<{ row: number; col: number; name?: string; error: string }>
    hint: string
    previewPngBytes?: Uint8Array<ArrayBuffer>
  }
  | {
    ok: false
    error: { code: string; message: string }
  }

export type ImportLocalImageAssetsResult =
  | {
    ok: true
    packageId: string
    revision: number
    summary: { added: number; replaced: number; reused: number; skipped: number }
    results: ImportGeneratedAssetResultItem[]
    errors: Array<{ filePath: string; error: string }>
    warnings?: string[]
    previewPngBytes?: Uint8Array<ArrayBuffer>
  }
  | {
    ok: false
    error: { code: string; message: string }
  }

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function normalizeGeneratedFolderPath(folderPath?: string): string {
  const cleaned = (folderPath ?? DEFAULT_FOLDER_PATH).trim().replaceAll("\\", "/")
  if (!cleaned || cleaned === "/") return "/"
  const segments = cleaned.split("/").filter((part) => part && part !== "." && part !== "..")
  return segments.length ? `/${segments.join("/")}/` : DEFAULT_FOLDER_PATH
}

export function sanitizeGeneratedPngName(rawName: string): string | null {
  const base = path.posix.basename(rawName.replaceAll("\\", "/")).trim()
  if (!base || base === "." || base === "..") return null
  const withoutExt = base.replace(/\.(png|svg|jpe?g|webp)$/i, "")
  const safeStem = withoutExt
    .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120)
  if (!safeStem) return null
  return `${safeStem}.png`
}

function isValidScale9ForDimensions(grid: Scale9Rect, width: number, height: number): boolean {
  const [x, y, w, h] = grid
  return (
    Number.isInteger(x)
    && Number.isInteger(y)
    && Number.isInteger(w)
    && Number.isInteger(h)
    && x >= 0
    && y >= 0
    && w >= 1
    && h >= 1
    && x + w <= width
    && y + h <= height
  )
}

function classifyCoreSvgValidationError(error: unknown, source: string): { code: string; message: string } {
  const detail = error instanceof Error ? error.message : String(error)
  if (/DTD, entities, and stylesheets|entity reference|character reference/i.test(detail)) {
    return { code: "svg_unsafe_dtd", message: `SVG 包含不允许的 DTD、实体或样式表声明：${detail}` }
  }
  if (/event attribute/i.test(detail)) {
    return { code: "svg_unsafe_event", message: `SVG 禁止包含内联事件处理器属性（on*）：${detail}` }
  }
  if (/style property|style value|unsafe syntax in "style"|malformed declaration in "style"/i.test(detail)) {
    return { code: "svg_unsafe_style", message: `SVG 内联 style 包含不安全的属性或语法：${detail}` }
  }
  if (/external (?:reference|URL|url\(\))/i.test(detail)) {
    if (/(?:javascript|vbscript)\s*:/i.test(source)) {
      return { code: "svg_unsafe_protocol", message: `SVG 禁止包含脚本协议：${detail}` }
    }
    return { code: "svg_unsafe_external_ref", message: `SVG 仅允许指向内部 #id 引用，禁止外链或本地路径：${detail}` }
  }
  if (/element <[^>]+> is not allowed/i.test(detail)) {
    return { code: "svg_unsafe_element", message: `SVG 包含不允许的嵌入式或脚本标签：${detail}` }
  }
  if (/not well-formed XML|single unqualified <svg> root|SVG namespace|default namespace must be SVG|xlink namespace/i.test(detail)) {
    return { code: "svg_invalid_root", message: `SVG 源码必须是良构且包含单个 <svg> 根节点的文档：${detail}` }
  }
  return { code: "svg_unsafe_content", message: `SVG 未通过安全校验：${detail}` }
}

export function validateAndNormalizeSvg(
  rawSvg: string,
  targetWidth: number,
  targetHeight: number,
): { ok: true; svg: string } | { ok: false; error: { code: string; message: string } } {
  const trimmed = rawSvg.trim()
  if (!trimmed) {
    return { ok: false, error: { code: "svg_empty", message: "SVG 源码不能为空。" } }
  }
  const byteLength = Buffer.byteLength(trimmed, "utf-8")
  if (byteLength > MAX_SVG_BYTES) {
    return {
      ok: false,
      error: {
        code: "svg_too_large",
        message: `SVG 源码超过上限（${byteLength} bytes > ${MAX_SVG_BYTES} bytes）。`,
      },
    }
  }

  // Normalize missing xmlns/width/height/viewBox on the root <svg> tag before running
  // @openfairygui/core's authoritative XML/entity/CSS-escape/style-allowlist sanitizer.
  let candidate = trimmed
  const openTagMatch = /<svg\b([^>]*?)(\/?)>/i.exec(trimmed)
  if (openTagMatch) {
    let attrs = openTagMatch[1] ?? ""
    const selfClosing = openTagMatch[2] ?? ""
    const additions: string[] = []
    if (!/\bxmlns\s*=/i.test(attrs)) {
      additions.push('xmlns="http://www.w3.org/2000/svg"')
    }
    const hasWidth = /\bwidth\s*=/i.test(attrs)
    const hasHeight = /\bheight\s*=/i.test(attrs)
    const hasViewBox = /\bviewBox\s*=/i.test(attrs)
    if (!hasWidth && !hasHeight && !hasViewBox) {
      additions.push(`width="${targetWidth}"`, `height="${targetHeight}"`, `viewBox="0 0 ${targetWidth} ${targetHeight}"`)
    } else {
      if (!hasWidth) additions.push(`width="${targetWidth}"`)
      if (!hasHeight) additions.push(`height="${targetHeight}"`)
    }
    if (additions.length > 0) {
      attrs = `${attrs} ${additions.join(" ")}`
      candidate = `${trimmed.slice(0, openTagMatch.index)}<svg${attrs}${selfClosing}>${trimmed.slice(openTagMatch.index + openTagMatch[0].length)}`
    }
  }

  try {
    const sanitized = validateSafeSvgSource(new TextEncoder().encode(candidate))
    return { ok: true, svg: sanitized }
  } catch (error) {
    return { ok: false, error: classifyCoreSvgValidationError(error, candidate) }
  }
}

const LINUX_FALLBACK_SANS_FAMILIES: ReadonlyArray<{ family: string; files: readonly string[] }> = [
  {
    family: "DejaVu Sans",
    files: [
      "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
      "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ],
  },
  {
    family: "Liberation Sans",
    files: [
      "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
      "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
      "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
      "/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf",
    ],
  },
  {
    family: "Ubuntu",
    files: [
      "/usr/share/fonts/truetype/ubuntu/Ubuntu-R.ttf",
      "/usr/share/fonts/truetype/ubuntu/Ubuntu-B.ttf",
      "/usr/share/fonts/truetype/ubuntu/Ubuntu[wdth,wght].ttf",
    ],
  },
  {
    family: "Noto Sans",
    files: [
      "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
      "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
    ],
  },
  {
    family: "FreeSans",
    files: [
      "/usr/share/fonts/truetype/freefont/FreeSans.ttf",
      "/usr/share/fonts/truetype/freefont/FreeSansBold.ttf",
    ],
  },
]

let cachedLinuxFallbackFont: { family: string; files: string[] } | null | undefined

function resolveResvgFontOptions(loadSystemFonts: boolean): ResvgRenderOptions["font"] {
  if (!loadSystemFonts) return { loadSystemFonts: false }
  if (process.platform === "linux") {
    if (cachedLinuxFallbackFont === undefined) {
      cachedLinuxFallbackFont = null
      for (const candidate of LINUX_FALLBACK_SANS_FAMILIES) {
        const present = candidate.files.filter((filePath) => existsSync(filePath))
        if (present.length > 0) {
          cachedLinuxFallbackFont = { family: candidate.family, files: present }
          break
        }
      }
    }
    if (cachedLinuxFallbackFont) {
      return {
        loadSystemFonts: true,
        fontFiles: cachedLinuxFallbackFont.files,
        defaultFontFamily: cachedLinuxFallbackFont.family,
        sansSerifFamily: cachedLinuxFallbackFont.family,
      }
    }
  }
  return { loadSystemFonts: true }
}

export async function rasterizeSvgAsset(input: {
  svg: string
  width: number
  height: number
  category: GeneratedAssetCategory
  scale9?: GeneratedAssetScale9Option
  trimTransparent?: boolean
  loadSystemFonts?: boolean
}): Promise<
  | {
    ok: true
    normalizedSvg: string
    pngBytes: Uint8Array
    width: number
    height: number
    hasAlpha: boolean
    suggestedScale9Grid: Scale9Rect | null
    appliedScale9Grid: Scale9Rect | null
  }
  | { ok: false; error: { code: string; message: string } }
> {
  if (
    !Number.isInteger(input.width)
    || !Number.isInteger(input.height)
    || input.width < MIN_DIMENSION
    || input.height < MIN_DIMENSION
    || input.width > MAX_DIMENSION
    || input.height > MAX_DIMENSION
  ) {
    return {
      ok: false,
      error: {
        code: "svg_invalid_dimensions",
        message: `输出尺寸必须为 ${MIN_DIMENSION}–${MAX_DIMENSION} 之间的整数像素。`,
      },
    }
  }

  const validated = validateAndNormalizeSvg(input.svg, input.width, input.height)
  if (!validated.ok) return validated

  let rawPng: Uint8Array
  try {
    const renderer = new Resvg(validated.svg, {
      fitTo: { mode: "width", value: input.width },
      font: resolveResvgFontOptions(input.loadSystemFonts ?? false),
    })
    rawPng = new Uint8Array(renderer.render().asPng())
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "svg_render_failed",
        message: `SVG 光栅化失败：${error instanceof Error ? error.message : String(error)}`,
      },
    }
  }

  let pipeline = sharp(rawPng).ensureAlpha()
  if (input.trimTransparent) {
    try {
      const trimmedBuf = await pipeline.trim({ threshold: 1 }).png().toBuffer()
      pipeline = sharp(trimmedBuf).ensureAlpha()
      const trimmedMeta = await pipeline.metadata()
      if ((trimmedMeta.width ?? 0) > input.width || (trimmedMeta.height ?? 0) > input.height) {
        pipeline = pipeline.resize(input.width, input.height, {
          fit: "inside",
          withoutEnlargement: true,
        })
      }
    } catch {
      return {
        ok: false,
        error: { code: "svg_rendered_empty", message: "SVG 渲染结果全透明为空图像，请检查坐标、viewBox 与填充色。" },
      }
    }
  } else {
    const renderedMeta = await pipeline.metadata()
    if (renderedMeta.width !== input.width || renderedMeta.height !== input.height) {
      pipeline = pipeline.resize(input.width, input.height, {
        fit: "contain",
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
    }
  }

  const finalPngBuffer = await pipeline.png({ compressionLevel: 9 }).toBuffer()
  const { data: rgbaData, info: rgbaInfo } = await sharp(finalPngBuffer)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  let hasNonTransparentPixel = false
  let hasAnyTransparentPixel = false
  for (let offset = 3; offset < rgbaData.byteLength; offset += 4) {
    const alpha = rgbaData[offset]!
    if (alpha > 0) hasNonTransparentPixel = true
    if (alpha < 255) hasAnyTransparentPixel = true
    if (hasNonTransparentPixel && hasAnyTransparentPixel) break
  }
  if (!hasNonTransparentPixel) {
    return {
      ok: false,
      error: { code: "svg_rendered_empty", message: "SVG 渲染结果全透明为空图像，请检查坐标、viewBox 与填充色。" },
    }
  }

  const finalWidth = rgbaInfo.width
  const finalHeight = rgbaInfo.height
  const suggestedScale9Grid = detectScale9GridFromRgba(rgbaData, finalWidth, finalHeight)

  let appliedScale9Grid: Scale9Rect | null = null
  if (Array.isArray(input.scale9)) {
    if (!isValidScale9ForDimensions(input.scale9, finalWidth, finalHeight)) {
      return {
        ok: false,
        error: {
          code: "invalid_scale9_grid",
          message: `指定的 scale9Grid [${input.scale9.join(", ")}] 超出最终图像尺寸 ${finalWidth}×${finalHeight}。`,
        },
      }
    }
    appliedScale9Grid = input.scale9
  } else if (input.scale9 === "none" || input.scale9 === false || input.scale9 === null) {
    appliedScale9Grid = null
  } else if (
    input.scale9 === "auto"
    || input.scale9 === true
    || (input.scale9 === undefined && (input.category === "panel" || input.category === "button"))
  ) {
    appliedScale9Grid = suggestedScale9Grid
  }

  return {
    ok: true,
    normalizedSvg: validated.svg,
    pngBytes: Uint8Array.from(finalPngBuffer),
    width: finalWidth,
    height: finalHeight,
    hasAlpha: hasAnyTransparentPixel,
    suggestedScale9Grid,
    appliedScale9Grid,
  }
}

async function atomicWriteFile(filePath: string, data: Uint8Array | string): Promise<void> {
  const tempPath = `${filePath}.${randomUUID()}.tmp`
  await writeFile(tempPath, data)
  await rename(tempPath, filePath)
}

function allocateUniqueName(
  desiredName: string,
  folderPath: string,
  occupiedKeys: Set<string>,
): string {
  const keyOf = (name: string) => `${folderPath}::${name.toLowerCase()}`
  if (!occupiedKeys.has(keyOf(desiredName))) {
    occupiedKeys.add(keyOf(desiredName))
    return desiredName
  }
  const stem = desiredName.replace(/\.png$/i, "")
  for (let index = 2; index < 10_000; index += 1) {
    const candidate = `${stem}_${index}.png`
    if (!occupiedKeys.has(keyOf(candidate))) {
      occupiedKeys.add(keyOf(candidate))
      return candidate
    }
  }
  const fallback = `${stem}_${randomBytes(3).toString("hex")}.png`
  occupiedKeys.add(keyOf(fallback))
  return fallback
}

export class GeneratedAssetStore {
  private readonly dataDir: string
  private readonly rootDir: string
  private readonly records = new Map<string, GeneratedAssetMeta>()

  constructor(dataDir: string, private readonly backendRuntime?: BackendRuntime) {
    this.dataDir = path.resolve(dataDir)
    this.rootDir = path.join(this.dataDir, "generated-assets")
  }

  async init(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true })
    await this.syncFromDisk()
  }

  private assetDir(assetId: string): string {
    if (!ASSET_ID_PATTERN.test(assetId)) {
      throw new Error(`invalid_generated_asset_id:${assetId}`)
    }
    return path.join(this.rootDir, assetId)
  }

  async syncFromDisk(): Promise<void> {
    this.records.clear()
    let entries
    try {
      entries = await readdir(this.rootDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !ASSET_ID_PATTERN.test(entry.name)) continue
      try {
        const metaPath = path.join(this.rootDir, entry.name, "meta.json")
        const raw = JSON.parse(await readFile(metaPath, "utf-8"))
        const parsed = generatedAssetMetaSchema.safeParse(raw)
        if (parsed.success && parsed.data.assetId === entry.name) {
          this.records.set(parsed.data.assetId, parsed.data)
        }
      } catch {
        // Ignore corrupted or partially written directories.
      }
    }
    await this.pruneOverflow()
  }

  private async pruneOverflow(): Promise<void> {
    if (this.records.size <= MAX_STORED_ASSETS) return
    const sorted = [...this.records.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    for (const stale of sorted.slice(MAX_STORED_ASSETS)) {
      this.records.delete(stale.assetId)
      await rm(path.join(this.rootDir, stale.assetId), { recursive: true, force: true }).catch(() => undefined)
    }
  }

  list(limit = 50): GeneratedAssetMeta[] {
    const capped = Math.max(1, Math.min(200, limit))
    return [...this.records.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, capped)
  }

  get(assetId: string): GeneratedAssetMeta | null {
    return this.records.get(assetId) ?? null
  }

  findByImportedResource(packageId: string, resourceId: string): GeneratedAssetMeta | null {
    let latest: GeneratedAssetMeta | null = null
    for (const meta of this.records.values()) {
      if (meta.importedTarget?.packageId === packageId && meta.importedTarget.resourceId === resourceId) {
        if (!latest || meta.updatedAt > latest.updatedAt) {
          latest = meta
        }
      }
    }
    return latest
  }

  async getImageBytes(assetId: string): Promise<Uint8Array<ArrayBuffer> | null> {
    if (!ASSET_ID_PATTERN.test(assetId) || !this.records.has(assetId)) return null
    try {
      const bytes = await readFile(path.join(this.assetDir(assetId), "asset.png"))
      return Uint8Array.from(bytes)
    } catch {
      return null
    }
  }

  async getSvgSource(assetId: string): Promise<string | null> {
    if (!ASSET_ID_PATTERN.test(assetId) || !this.records.has(assetId)) return null
    try {
      return await readFile(path.join(this.assetDir(assetId), "source.svg"), "utf-8")
    } catch {
      return null
    }
  }

  async delete(assetId: string): Promise<boolean> {
    if (!ASSET_ID_PATTERN.test(assetId)) return false
    const existed = this.records.delete(assetId)
    await rm(path.join(this.rootDir, assetId), { recursive: true, force: true }).catch(() => undefined)
    return existed
  }

  async markDiscarded(assetIds: string[]): Promise<number> {
    let updated = 0
    const now = new Date().toISOString()
    for (const assetId of assetIds) {
      const existing = this.records.get(assetId)
      if (!existing || existing.status === "imported") continue
      const next: GeneratedAssetMeta = { ...existing, status: "discarded", updatedAt: now }
      this.records.set(assetId, next)
      await atomicWriteFile(path.join(this.assetDir(assetId), "meta.json"), `${JSON.stringify(next, null, 2)}\n`)
      updated += 1
    }
    return updated
  }

  async stageAsset(input: StageGeneratedAssetInput): Promise<GeneratedAssetMeta> {
    const cleanName = sanitizeGeneratedPngName(input.name) ?? `asset_${randomBytes(3).toString("hex")}.png`
    const folderPath = normalizeGeneratedFolderPath(input.folderPath)
    const assetId = `gen_${randomBytes(8).toString("hex")}`
    const dir = this.assetDir(assetId)
    await mkdir(dir, { recursive: true })
    const now = new Date().toISOString()
    const meta: GeneratedAssetMeta = generatedAssetMetaSchema.parse({
      schemaVersion: 1,
      assetId,
      batchId: input.batchId,
      sourceKind: input.sourceKind,
      category: input.category,
      name: cleanName,
      folderPath,
      width: input.width,
      height: input.height,
      byteLength: input.pngBytes.byteLength,
      sha256: sha256Hex(input.pngBytes),
      hasAlpha: input.hasAlpha,
      suggestedScale9Grid: input.suggestedScale9Grid,
      appliedScale9Grid: input.appliedScale9Grid,
      description: input.description?.trim() || undefined,
      prompt: input.prompt?.trim() || undefined,
      provider: input.provider?.trim() || undefined,
      model: input.model?.trim() || undefined,
      status: "staged",
      createdAt: now,
      updatedAt: now,
    })
    await atomicWriteFile(path.join(dir, "asset.png"), input.pngBytes)
    if (input.svgSource) {
      await atomicWriteFile(path.join(dir, "source.svg"), input.svgSource)
    }
    await atomicWriteFile(path.join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`)
    this.records.set(assetId, meta)
    await this.pruneOverflow()
    return meta
  }

  async generateSvgAsset(
    input: GenerateSvgAssetInput,
    runtime?: OpenFairyGuiBackendRuntime,
  ): Promise<GenerateSvgAssetResult> {
    const cleanName = sanitizeGeneratedPngName(input.name)
    if (!cleanName) {
      return {
        ok: false,
        error: { code: "invalid_asset_name", message: `无效的素材文件名：${input.name}` },
      }
    }
    const category = input.category ?? "other"
    const folderPath = normalizeGeneratedFolderPath(input.folderPath)
    const stageOnly = input.stageOnly === true

    if (!stageOnly) {
      if (!runtime || !input.sessionId || input.expectedRevision === undefined || !input.packageId) {
        return {
          ok: false,
          error: {
            code: "missing_session_target",
            message: "直接入包时必须提供 sessionId、expectedRevision 与 packageId（或设置 stageOnly: true 仅暂存）。",
          },
        }
      }
      // Fail fast on stale revision / invalid package before doing raster work.
      const stateCheck = runtime.readSessionState({
        sessionId: input.sessionId,
        expectedRevision: input.expectedRevision,
      })
      if (!stateCheck.ok) return { ok: false, error: stateCheck.error }
      if (!stateCheck.data.project.packages.some((pkg) => pkg.id === input.packageId)) {
        return {
          ok: false,
          error: { code: "package_not_found", message: `目标包不存在：${input.packageId}` },
        }
      }
    }

    const rasterized = await rasterizeSvgAsset({
      svg: input.svg,
      width: input.width,
      height: input.height,
      category,
      scale9: input.scale9,
      trimTransparent: input.trimTransparent,
    })
    if (!rasterized.ok) return rasterized

    const staged = await this.stageAsset({
      sourceKind: "svg-raster",
      category,
      name: cleanName,
      folderPath,
      pngBytes: rasterized.pngBytes,
      width: rasterized.width,
      height: rasterized.height,
      hasAlpha: rasterized.hasAlpha,
      suggestedScale9Grid: rasterized.suggestedScale9Grid,
      appliedScale9Grid: rasterized.appliedScale9Grid,
      description: input.description,
      svgSource: rasterized.normalizedSvg,
      batchId: input.batchId,
    })

    if (stageOnly || !runtime) {
      return {
        ok: true,
        asset: staged,
        action: "staged",
        pngBytes: rasterized.pngBytes,
      }
    }

    const imported = await this.importAssetsToSession(
      {
        sessionId: input.sessionId!,
        expectedRevision: input.expectedRevision!,
        packageId: input.packageId!,
        folderPath,
        items: [
          {
            assetId: staged.assetId,
            targetName: staged.name,
            folderPath,
            scale9Grid: staged.appliedScale9Grid,
            conflictPolicy: input.conflictPolicy ?? "replace",
          },
        ],
      },
      runtime,
    )
    if (!imported.ok) return imported

    const itemResult = imported.results[0]
    if (!itemResult || itemResult.status === "skipped") {
      return {
        ok: false,
        error: {
          code: "generated_asset_import_skipped",
          message: itemResult?.status === "skipped" ? itemResult.reason : "生成素材未能写入工程草稿。",
        },
      }
    }

    const updatedMeta = this.records.get(staged.assetId) ?? staged
    return {
      ok: true,
      asset: updatedMeta,
      action: itemResult.status,
      revision: imported.revision,
      packageId: itemResult.packageId,
      resourceId: itemResult.resourceId,
      ...(itemResult.status === "reused"
        ? {
          reusedFrom: {
            packageId: itemResult.packageId,
            packageName: itemResult.packageName ?? "",
            resourceId: itemResult.resourceId,
            name: itemResult.name,
            path: itemResult.path,
          },
        }
        : {}),
      pngBytes: rasterized.pngBytes,
    }
  }

  async importAssetsToSession(
    input: {
      sessionId: string
      expectedRevision: number
      packageId: string
      folderPath?: string
      items: ImportGeneratedAssetItemInput[]
    },
    runtime: OpenFairyGuiBackendRuntime,
  ): Promise<ImportGeneratedAssetsResult> {
    if (input.items.length === 0 || input.items.length > MAX_IMPORT_BATCH) {
      return {
        ok: false,
        error: { code: "invalid_import_batch", message: `单次最多导入 1–${MAX_IMPORT_BATCH} 个生成素材。` },
      }
    }

    const stateResult = runtime.readSessionState({
      sessionId: input.sessionId,
      expectedRevision: input.expectedRevision,
    })
    if (!stateResult.ok) return { ok: false, error: stateResult.error }
    const targetPkg = stateResult.data.project.packages.find((pkg) => pkg.id === input.packageId)
    if (!targetPkg) {
      return {
        ok: false,
        error: { code: "package_not_found", message: `目标包不存在：${input.packageId}` },
      }
    }

    const occupiedSlotKeys = new Set<string>()
    for (const resource of targetPkg.resources) {
      if (resource.kind !== "image") continue
      occupiedSlotKeys.add(`${normalizeGeneratedFolderPath(resource.path)}::${resource.name.toLowerCase()}`)
    }

    const results: ImportGeneratedAssetResultItem[] = []
    const groupedBatches = new Map<string, Array<{
      item: ImportGeneratedAssetItemInput
      meta: GeneratedAssetMeta
      finalName: string
      folderPath: string
      scale9Grid: Scale9Rect | null
      replaceExisting: boolean
      file: SliceInputFile
    }>>()

    for (const item of input.items) {
      const meta = this.records.get(item.assetId)
      if (!meta) {
        results.push({ assetId: item.assetId, status: "skipped", reason: `未找到暂存素材：${item.assetId}` })
        continue
      }
      const bytes = await this.getImageBytes(item.assetId)
      if (!bytes) {
        results.push({ assetId: item.assetId, status: "skipped", reason: `暂存素材图像文件缺失：${item.assetId}` })
        continue
      }

      const folderPath = normalizeGeneratedFolderPath(item.folderPath ?? input.folderPath ?? meta.folderPath)
      const desiredName = sanitizeGeneratedPngName(item.targetName ?? meta.name) ?? meta.name
      const scale9Grid = item.scale9Grid !== undefined ? item.scale9Grid : meta.appliedScale9Grid
      if (scale9Grid && !isValidScale9ForDimensions(scale9Grid, meta.width, meta.height)) {
        results.push({
          assetId: item.assetId,
          status: "skipped",
          reason: `scale9Grid [${scale9Grid.join(", ")}] 超出图像尺寸 ${meta.width}×${meta.height}。`,
        })
        continue
      }

      const policy: GeneratedAssetConflictPolicy = item.conflictPolicy ?? "replace"
      if (policy === "reuse-exact") {
        const preview = await previewSliceImport({
          runtime,
          backendRuntime: this.backendRuntime,
          sessionId: input.sessionId,
          expectedRevision: stateResult.data.revision,
          packageId: input.packageId,
          folderPath,
          files: [{ name: desiredName, bytes, scale9Grid }],
        })
        if (preview.ok && preview.items[0]?.duplicateOf) {
          const dup = preview.items[0].duplicateOf
          await this.updateImportedMeta(meta, {
            packageId: dup.packageId,
            resourceId: dup.resourceId,
            name: dup.name,
            path: dup.path,
            action: "reused",
            appliedScale9Grid: scale9Grid,
          })
          results.push({
            assetId: item.assetId,
            status: "reused",
            packageId: dup.packageId,
            packageName: dup.packageName,
            resourceId: dup.resourceId,
            name: dup.name,
            path: dup.path,
            scale9Grid,
            reason: `复用工程内完全一致的图像资源 ${dup.packageName}/${dup.name}`,
          })
          continue
        }
      }

      const finalName = policy === "rename"
        ? allocateUniqueName(desiredName, folderPath, occupiedSlotKeys)
        : desiredName
      const batchKey = `${folderPath}::${policy === "replace" ? "replace" : "noreplace"}`
      const group = groupedBatches.get(batchKey) ?? []
      group.push({
        item,
        meta,
        finalName,
        folderPath,
        scale9Grid,
        replaceExisting: policy !== "rename",
        file: { name: finalName, bytes, scale9Grid },
      })
      groupedBatches.set(batchKey, group)
    }

    let currentRevision = stateResult.data.revision
    for (const entries of groupedBatches.values()) {
      const folderPath = entries[0]!.folderPath
      const replaceExisting = entries[0]!.replaceExisting
      const applied = await applySliceImport({
        runtime,
        backendRuntime: this.backendRuntime,
        sessionId: input.sessionId,
        expectedRevision: currentRevision,
        packageId: input.packageId,
        folderPath,
        files: entries.map((entry) => entry.file),
        replaceExisting,
        skipDuplicates: false,
      })
      if (!applied.ok) return applied
      currentRevision = applied.revision

      const addedByName = new Map(applied.added.map((entry) => [entry.name.toLowerCase(), entry]))
      const replacedByName = new Map(applied.replaced.map((entry) => [entry.name.toLowerCase(), entry]))
      const skippedByName = new Map(applied.skipped.map((entry) => [entry.name.toLowerCase(), entry]))

      for (const entry of entries) {
        const key = entry.finalName.toLowerCase()
        const added = addedByName.get(key)
        if (added) {
          await this.updateImportedMeta(entry.meta, {
            packageId: input.packageId,
            resourceId: added.resourceId,
            name: added.name,
            path: added.path,
            action: "added",
            appliedScale9Grid: entry.scale9Grid,
          })
          results.push({
            assetId: entry.item.assetId,
            status: "added",
            packageId: input.packageId,
            resourceId: added.resourceId,
            name: added.name,
            path: added.path,
            scale9Grid: entry.scale9Grid,
          })
          continue
        }
        const replaced = replacedByName.get(key)
        if (replaced) {
          await this.updateImportedMeta(entry.meta, {
            packageId: input.packageId,
            resourceId: replaced.resourceId,
            name: replaced.name,
            path: replaced.path,
            action: "replaced",
            appliedScale9Grid: entry.scale9Grid,
          })
          results.push({
            assetId: entry.item.assetId,
            status: "replaced",
            packageId: input.packageId,
            resourceId: replaced.resourceId,
            name: replaced.name,
            path: replaced.path,
            scale9Grid: entry.scale9Grid,
          })
          continue
        }
        const skipped = skippedByName.get(key)
        results.push({
          assetId: entry.item.assetId,
          status: "skipped",
          reason: skipped?.reason ?? "未能写入切图资源。",
        })
      }
    }

    const summary = {
      added: results.filter((r) => r.status === "added").length,
      replaced: results.filter((r) => r.status === "replaced").length,
      reused: results.filter((r) => r.status === "reused").length,
      skipped: results.filter((r) => r.status === "skipped").length,
    }

    return {
      ok: true,
      packageId: input.packageId,
      revision: currentRevision,
      summary,
      results,
    }
  }

  private async updateImportedMeta(
    meta: GeneratedAssetMeta,
    update: {
      packageId: string
      resourceId: string
      name: string
      path: string
      action: "added" | "replaced" | "reused"
      appliedScale9Grid: Scale9Rect | null
    },
  ): Promise<void> {
    const next: GeneratedAssetMeta = {
      ...meta,
      status: "imported",
      appliedScale9Grid: update.appliedScale9Grid,
      updatedAt: new Date().toISOString(),
      importedTarget: {
        packageId: update.packageId,
        resourceId: update.resourceId,
        name: update.name,
        path: update.path,
        action: update.action,
      },
    }
    this.records.set(meta.assetId, next)
    await atomicWriteFile(path.join(this.assetDir(meta.assetId), "meta.json"), `${JSON.stringify(next, null, 2)}\n`)
  }

  async generateImageAssetsBatch(input: {
    items: GenerateImageAssetItemInput[]
    config: ImageGenRuntimeConfig
    folderPath?: string
    batchId?: string
    signal?: AbortSignal
    generator?: ImageGeneratorFn
  }): Promise<GenerateImageBatchResult> {
    if (!input.config.enabled) {
      return {
        ok: false,
        error: { code: "image_gen_disabled", message: "尚未启用 AI 图像生成功能，请在「设置 → 图像生成」中配置并启用。" },
      }
    }
    if (input.items.length === 0 || input.items.length > 6) {
      return {
        ok: false,
        error: { code: "invalid_image_batch", message: "单次批量生图支持 1–6 张图像。" },
      }
    }
    const batchId = input.batchId || `batch_${randomBytes(6).toString("hex")}`
    const generateFn = input.generator ?? generateImageViaProvider
    const stagedItems: StagedImageBatchItem[] = []
    const errors: Array<{ name: string; error: string }> = []

    const runOne = async (item: GenerateImageAssetItemInput): Promise<void> => {
      const cleanName = sanitizeGeneratedPngName(item.name)
      if (!cleanName) {
        errors.push({ name: item.name, error: `无效的素材文件名：${item.name}` })
        return
      }
      if (
        !Number.isInteger(item.width)
        || !Number.isInteger(item.height)
        || item.width < MIN_DIMENSION
        || item.height < MIN_DIMENSION
        || item.width > MAX_DIMENSION
        || item.height > MAX_DIMENSION
      ) {
        errors.push({ name: cleanName, error: `目标尺寸须为 ${MIN_DIMENSION}–${MAX_DIMENSION} 像素整数。` })
        return
      }
      const prompt = item.prompt.trim()
      if (!prompt) {
        errors.push({ name: cleanName, error: "生图提示词不能为空。" })
        return
      }
      const category: GeneratedAssetCategory = item.category ?? "icon"
      const folderPath = normalizeGeneratedFolderPath(item.folderPath ?? input.folderPath)
      const transparent = item.transparent ?? (category !== "banner" && category !== "background")
      const conflictPolicy: GeneratedAssetConflictPolicy = item.conflictPolicy ?? "replace"

      try {
        const raw = await generateFn(
          { prompt, category, width: item.width, height: item.height, transparent },
          input.config,
          input.signal,
        )
        const processed = await postProcessGeneratedBitmap({
          rawBytes: raw.bytes,
          width: item.width,
          height: item.height,
          category,
          transparent,
          trimTransparent: item.trimTransparent,
          scale9: item.scale9,
        })
        if (!processed.ok) {
          errors.push({ name: cleanName, error: processed.error.message })
          return
        }
        const meta = await this.stageAsset({
          sourceKind: "ai-bitmap",
          category,
          name: cleanName,
          folderPath,
          pngBytes: processed.result.pngBytes,
          width: processed.result.width,
          height: processed.result.height,
          hasAlpha: processed.result.hasAlpha,
          suggestedScale9Grid: processed.result.suggestedScale9Grid,
          appliedScale9Grid: processed.result.appliedScale9Grid,
          prompt,
          provider: raw.provider,
          model: raw.model,
          batchId,
        })
        stagedItems.push({
          asset: meta,
          pngBytes: processed.result.pngBytes,
          previewDataUrl: `data:image/png;base64,${Buffer.from(processed.result.pngBytes).toString("base64")}`,
          transparent,
          backgroundRemoved: processed.result.backgroundRemoved,
          conflictPolicy,
        })
      } catch (error) {
        errors.push({
          name: cleanName,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    // Bounded concurrency of 2 to speed up batch generation without hitting rate limits.
    const queue = [...input.items]
    const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
      while (queue.length > 0) {
        const next = queue.shift()
        if (!next) break
        await runOne(next)
      }
    })
    await Promise.all(workers)

    if (stagedItems.length === 0) {
      return {
        ok: false,
        error: {
          code: "image_generation_failed",
          message: errors.map((e) => `${e.name}: ${e.error}`).join("；") || "所有生图任务均失败。",
        },
      }
    }
    return { ok: true, batchId, items: stagedItems, errors }
  }

  async regenerateStagedAsset(input: {
    assetId: string
    prompt?: string
    transparent?: boolean
    scale9?: GeneratedAssetScale9Option
    config: ImageGenRuntimeConfig
    signal?: AbortSignal
    generator?: ImageGeneratorFn
  }): Promise<{ ok: true; item: StagedImageBatchItem } | { ok: false; error: { code: string; message: string } }> {
    const existing = this.records.get(input.assetId)
    if (!existing) {
      return { ok: false, error: { code: "generated_asset_not_found", message: `未找到暂存素材：${input.assetId}` } }
    }
    const prompt = (input.prompt ?? existing.prompt ?? existing.description ?? existing.name).trim()
    const transparent = input.transparent ?? (existing.category !== "banner" && existing.category !== "background")
    const batch = await this.generateImageAssetsBatch({
      items: [
        {
          name: existing.name,
          prompt,
          category: existing.category,
          width: existing.width,
          height: existing.height,
          folderPath: existing.folderPath,
          transparent,
          scale9: input.scale9 !== undefined ? input.scale9 : (existing.appliedScale9Grid ?? "none"),
        },
      ],
      config: input.config,
      folderPath: existing.folderPath,
      batchId: existing.batchId,
      signal: input.signal,
      generator: input.generator,
    })
    if (!batch.ok) return batch
    await this.markDiscarded([existing.assetId])
    return { ok: true, item: batch.items[0]! }
  }

  async regenerateImportedResource(
    input: {
      sessionId: string
      expectedRevision: number
      packageId: string
      resourceId: string
      prompt: string
      transparent?: boolean
      scale9?: GeneratedAssetScale9Option
      category?: GeneratedAssetCategory
      config: ImageGenRuntimeConfig
      signal?: AbortSignal
      generator?: ImageGeneratorFn
    },
    runtime: OpenFairyGuiBackendRuntime,
  ): Promise<RegenerateImportedResourceResult> {
    const stateResult = runtime.readSessionState({
      sessionId: input.sessionId,
      expectedRevision: input.expectedRevision,
    })
    if (!stateResult.ok) return { ok: false, error: stateResult.error }
    const pkg = stateResult.data.project.packages.find((item) => item.id === input.packageId)
    if (!pkg) {
      return { ok: false, error: { code: "package_not_found", message: `目标包不存在：${input.packageId}` } }
    }
    const imageResource = pkg.resources.find((item) => item.id === input.resourceId && item.kind === "image")
    if (!imageResource || imageResource.kind !== "image") {
      return { ok: false, error: { code: "resource_not_found", message: `目标图像资源不存在：${input.resourceId}` } }
    }

    const previousMeta = this.findByImportedResource(input.packageId, input.resourceId)
    let width = imageResource.dimensions?.width ?? previousMeta?.width ?? 256
    let height = imageResource.dimensions?.height ?? previousMeta?.height ?? 256
    if (!imageResource.dimensions) {
      const readBytes = runtime.readResourceBytes({
        sessionId: input.sessionId,
        expectedRevision: stateResult.data.revision,
        selector: { packageId: input.packageId, resourceId: input.resourceId },
      })
      if (readBytes.ok) {
        const meta = await sharp(readBytes.data.sourceBytes).metadata().catch(() => null)
        if (meta?.width && meta.height) {
          width = meta.width
          height = meta.height
        }
      }
    }
    width = Math.max(MIN_DIMENSION, Math.min(MAX_DIMENSION, Math.round(width)))
    height = Math.max(MIN_DIMENSION, Math.min(MAX_DIMENSION, Math.round(height)))

    const category: GeneratedAssetCategory = input.category ?? previousMeta?.category ?? "other"
    const folderPath = normalizeGeneratedFolderPath(imageResource.path || previousMeta?.folderPath || "/")
    const existingGrid = imageResource.image.scaleOption === 1 && imageResource.image.scale9Grid
      ? ([...imageResource.image.scale9Grid] as Scale9Rect)
      : null
    const scale9Option: GeneratedAssetScale9Option = input.scale9 !== undefined ? input.scale9 : (existingGrid ?? "none")
    const transparent = input.transparent ?? (previousMeta ? previousMeta.hasAlpha : (category !== "banner" && category !== "background"))

    const batch = await this.generateImageAssetsBatch({
      items: [
        {
          name: imageResource.name,
          prompt: input.prompt,
          category,
          width,
          height,
          folderPath,
          transparent,
          scale9: scale9Option,
          conflictPolicy: "replace",
        },
      ],
      config: input.config,
      folderPath,
      signal: input.signal,
      generator: input.generator,
    })
    if (!batch.ok) return batch

    const generated = batch.items[0]!
    const existingFileName = imageResource.fileName || imageResource.name
    const targetFileName = /\.(?:jpe?g)$/i.test(existingFileName)
      ? existingFileName.replace(/\.(?:jpe?g)$/i, ".png")
      : imageResource.name
    const applied = await applySliceImport({
      runtime,
      backendRuntime: this.backendRuntime,
      sessionId: input.sessionId,
      expectedRevision: stateResult.data.revision,
      packageId: input.packageId,
      folderPath,
      files: [
        {
          name: targetFileName,
          bytes: generated.pngBytes,
          scale9Grid: generated.asset.appliedScale9Grid,
          targetResourceId: input.resourceId,
        },
      ],
      replaceExisting: true,
      skipDuplicates: false,
    })
    if (!applied.ok) return applied

    const targetRecord = applied.replaced[0] ?? applied.added[0]
    const finalResourceId = targetRecord?.resourceId ?? input.resourceId
    const finalName = targetRecord?.name ?? targetFileName
    await this.updateImportedMeta(generated.asset, {
      packageId: input.packageId,
      resourceId: finalResourceId,
      name: finalName,
      path: folderPath,
      action: applied.replaced.length > 0 ? "replaced" : "added",
      appliedScale9Grid: generated.asset.appliedScale9Grid,
    })
    const updatedMeta = this.records.get(generated.asset.assetId) ?? generated.asset
    return {
      ok: true,
      asset: updatedMeta,
      revision: applied.revision,
      packageId: input.packageId,
      resourceId: finalResourceId,
      previewDataUrl: generated.previewDataUrl,
    }
  }

  async importLocalImageAssets(
    input: {
      sessionId: string
      expectedRevision: number
      packageId: string
      folderPath?: string
      items: ImportLocalImageItemInput[]
    },
    runtime: OpenFairyGuiBackendRuntime,
  ): Promise<ImportLocalImageAssetsResult> {
    if (input.items.length === 0 || input.items.length > MAX_LOCAL_IMPORT_BATCH) {
      return {
        ok: false,
        error: { code: "invalid_local_import_batch", message: `单次最多导入 1–${MAX_LOCAL_IMPORT_BATCH} 张本地图像文件。` },
      }
    }

    const stateCheck = runtime.readSessionState({
      sessionId: input.sessionId,
      expectedRevision: input.expectedRevision,
    })
    if (!stateCheck.ok) return { ok: false, error: stateCheck.error }
    const targetPkg = stateCheck.data.project.packages.find((pkg) => pkg.id === input.packageId)
    if (!targetPkg) {
      return {
        ok: false,
        error: { code: "package_not_found", message: `目标包不存在：${input.packageId}` },
      }
    }
    const isSharedPackage = /^(?:common|shared|basic|basics|base|public|global|ui[_-]?common|comm)$/i.test(targetPkg.name.trim())

    const stagedInputs: ImportGeneratedAssetItemInput[] = []
    const errors: Array<{ filePath: string; error: string }> = []
    const warnings: string[] = []
    let firstPreviewBytes: Uint8Array<ArrayBuffer> | undefined

    for (const item of input.items) {
      const rawPath = item.filePath.trim()
      if (!rawPath) {
        errors.push({ filePath: item.filePath, error: "文件路径不能为空。" })
        continue
      }
      const ext = path.extname(rawPath).toLowerCase()
      if (!SUPPORTED_LOCAL_IMAGE_EXTS.has(ext)) {
        errors.push({ filePath: rawPath, error: "仅支持导入本地 PNG / JPG / WebP 图像文件。" })
        continue
      }

      let canonicalFile: string
      try {
        const resolved = path.resolve(rawPath)
        const info = await stat(resolved)
        if (!info.isFile()) {
          errors.push({ filePath: rawPath, error: "指定路径不是普通文件。" })
          continue
        }
        if (info.size <= 0 || info.size > MAX_LOCAL_IMAGE_BYTES) {
          errors.push({ filePath: rawPath, error: "图像文件不能为空且不能超过 16 MiB。" })
          continue
        }
        canonicalFile = await realpath(resolved)
        await assertNotPrivateMakerPath(canonicalFile, this.dataDir)
      } catch (error) {
        errors.push({
          filePath: rawPath,
          error: error instanceof Error ? error.message : String(error),
        })
        continue
      }

      let rawBytes: Uint8Array<ArrayBuffer>
      let sourceWidth: number
      let sourceHeight: number
      try {
        const buf = await readFile(canonicalFile)
        rawBytes = Uint8Array.from(buf)
        const meta = await sharp(rawBytes).metadata()
        if (!meta.width || !meta.height) {
          errors.push({ filePath: rawPath, error: "无法解码为有效的光栅图像。" })
          continue
        }
        sourceWidth = meta.width
        sourceHeight = meta.height
      } catch (error) {
        errors.push({
          filePath: rawPath,
          error: `读取或解码图像失败：${error instanceof Error ? error.message : String(error)}`,
        })
        continue
      }

      let targetWidth = item.width ?? sourceWidth
      let targetHeight = item.height ?? sourceHeight
      if (!item.width && !item.height && (sourceWidth > MAX_DIMENSION || sourceHeight > MAX_DIMENSION)) {
        const ratio = Math.min(MAX_DIMENSION / sourceWidth, MAX_DIMENSION / sourceHeight)
        targetWidth = Math.max(MIN_DIMENSION, Math.round(sourceWidth * ratio))
        targetHeight = Math.max(MIN_DIMENSION, Math.round(sourceHeight * ratio))
      }
      if (
        !Number.isInteger(targetWidth)
        || !Number.isInteger(targetHeight)
        || targetWidth < MIN_DIMENSION
        || targetHeight < MIN_DIMENSION
        || targetWidth > MAX_DIMENSION
        || targetHeight > MAX_DIMENSION
      ) {
        errors.push({ filePath: rawPath, error: `目标尺寸必须为 ${MIN_DIMENSION}–${MAX_DIMENSION} 之间的整数像素。` })
        continue
      }

      const category: GeneratedAssetCategory = item.category ?? "other"
      const transparent = item.transparent ?? (category === "icon" || category === "decoration")
      const cleanName = sanitizeGeneratedPngName(item.name || path.basename(canonicalFile))
      if (!cleanName) {
        errors.push({ filePath: rawPath, error: `无效的目标文件名：${item.name || path.basename(canonicalFile)}` })
        continue
      }
      const folderPath = normalizeGeneratedFolderPath(item.folderPath ?? input.folderPath)

      const processed = await postProcessGeneratedBitmap({
        rawBytes,
        width: targetWidth,
        height: targetHeight,
        category,
        transparent,
        removeInteriorHoles: item.removeInteriorHoles,
        trimTransparent: item.trimTransparent,
        scale9: item.scale9,
      })
      if (!processed.ok) {
        errors.push({ filePath: rawPath, error: processed.error.message })
        continue
      }

      const staged = await this.stageAsset({
        sourceKind: "ai-bitmap",
        category,
        name: cleanName,
        folderPath,
        pngBytes: processed.result.pngBytes,
        width: processed.result.width,
        height: processed.result.height,
        hasAlpha: processed.result.hasAlpha,
        suggestedScale9Grid: processed.result.suggestedScale9Grid,
        appliedScale9Grid: processed.result.appliedScale9Grid,
        prompt: item.prompt,
        description: item.description,
        provider: "external-agent",
      })
      if (!firstPreviewBytes) firstPreviewBytes = processed.result.pngBytes

      const maxEdge = Math.max(processed.result.width, processed.result.height)
      const isLargeSquare = processed.result.width === processed.result.height && maxEdge >= 768
      if (isLargeSquare && (category === "icon" || category === "other")) {
        warnings.push(
          `已导入大尺寸方形图「${staged.name}」（${processed.result.width}×${processed.result.height}）：若这是多图标网格雪碧图，强烈建议改用 slice_sprite_sheet_assets 切分为独立小散图，切勿在组件里用 mask 遮罩裁切整张大图。`,
        )
      } else if (isSharedPackage && maxEdge >= 1024) {
        warnings.push(
          `已将大图「${staged.name}」（${processed.result.width}×${processed.result.height}）导入常驻通用包「${targetPkg.name}」：场景/立绘大图建议放入按需加载的业务分包，以控制常驻图集显存。`,
        )
      }

      stagedInputs.push({
        assetId: staged.assetId,
        targetName: staged.name,
        folderPath,
        scale9Grid: staged.appliedScale9Grid,
        conflictPolicy: item.conflictPolicy ?? "replace",
      })
    }

    if (stagedInputs.length === 0) {
      return {
        ok: false,
        error: {
          code: "local_image_import_failed",
          message: errors.map((e) => `${e.filePath}: ${e.error}`).join("；") || "没有可导入的有效图像文件。",
        },
      }
    }

    const imported = await this.importAssetsToSession(
      {
        sessionId: input.sessionId,
        expectedRevision: stateCheck.data.revision,
        packageId: input.packageId,
        folderPath: input.folderPath,
        items: stagedInputs,
      },
      runtime,
    )
    if (!imported.ok) return imported
    return {
      ...imported,
      errors,
      ...(warnings.length > 0 ? { warnings } : {}),
      previewPngBytes: firstPreviewBytes,
    }
  }

  async sliceSpriteSheetAssets(
    input: SliceSpriteSheetAssetsInput,
    runtime: OpenFairyGuiBackendRuntime,
  ): Promise<SliceSpriteSheetAssetsResult> {
    const columns = Math.round(input.columns)
    const rows = Math.round(input.rows)
    if (!Number.isInteger(columns) || !Number.isInteger(rows) || columns < 1 || columns > 16 || rows < 1 || rows > 16) {
      return {
        ok: false,
        error: { code: "invalid_sprite_sheet_grid", message: "columns 与 rows 必须为 1–16 之间的整数。" },
      }
    }
    const totalCells = columns * rows
    if (totalCells > MAX_SPRITE_SHEET_CELLS) {
      return {
        ok: false,
        error: { code: "sprite_sheet_too_many_cells", message: `单次网格切分最多支持 ${MAX_SPRITE_SHEET_CELLS} 个格（当前 ${columns}×${rows}=${totalCells}）。` },
      }
    }
    if (input.names && input.names.length > totalCells) {
      return {
        ok: false,
        error: { code: "sprite_sheet_names_overflow", message: `names 数量 (${input.names.length}) 超过网格总格数 (${totalCells})。` },
      }
    }
    const insetPx = Math.max(0, Math.min(32, Math.round(input.insetPx ?? 0)))

    const stateCheck = runtime.readSessionState({
      sessionId: input.sessionId,
      expectedRevision: input.expectedRevision,
    })
    if (!stateCheck.ok) return { ok: false, error: stateCheck.error }
    if (!stateCheck.data.project.packages.some((pkg) => pkg.id === input.packageId)) {
      return {
        ok: false,
        error: { code: "package_not_found", message: `目标包不存在：${input.packageId}` },
      }
    }

    const rawPath = input.filePath.trim()
    const ext = path.extname(rawPath).toLowerCase()
    if (!rawPath || !SUPPORTED_LOCAL_IMAGE_EXTS.has(ext)) {
      return {
        ok: false,
        error: { code: "unsupported_image_format", message: "仅支持切分本地 PNG / JPG / WebP 图像文件。" },
      }
    }

    let canonicalFile: string
    try {
      const resolved = path.resolve(rawPath)
      const info = await stat(resolved)
      if (!info.isFile() || info.size <= 0 || info.size > MAX_LOCAL_IMAGE_BYTES) {
        return {
          ok: false,
          error: { code: "invalid_image_file", message: "网格图文件不存在、为空或超过 16 MiB 限制。" },
        }
      }
      canonicalFile = await realpath(resolved)
      await assertNotPrivateMakerPath(canonicalFile, this.dataDir)
    } catch (error) {
      return {
        ok: false,
        error: { code: "image_read_failed", message: error instanceof Error ? error.message : String(error) },
      }
    }

    let rawBytes: Uint8Array<ArrayBuffer>
    let sourceWidth: number
    let sourceHeight: number
    try {
      rawBytes = Uint8Array.from(await readFile(canonicalFile))
      const meta = await sharp(rawBytes).metadata()
      if (!meta.width || !meta.height) {
        return { ok: false, error: { code: "invalid_image_data", message: "无法解码为有效的光栅图像。" } }
      }
      sourceWidth = meta.width
      sourceHeight = meta.height
    } catch (error) {
      return {
        ok: false,
        error: { code: "image_decode_failed", message: `读取或解码图像失败：${error instanceof Error ? error.message : String(error)}` },
      }
    }

    const baseCellW = Math.floor(sourceWidth / columns) - insetPx * 2
    const baseCellH = Math.floor(sourceHeight / rows) - insetPx * 2
    if (baseCellW < 4 || baseCellH < 4) {
      return {
        ok: false,
        error: {
          code: "sprite_sheet_cell_too_small",
          message: `切分后单元格过小（${baseCellW}×${baseCellH}px），请检查 columns/rows 或减小 insetPx。`,
        },
      }
    }

    const defaultW = Math.max(MIN_DIMENSION, Math.min(512, baseCellW))
    const defaultH = Math.max(MIN_DIMENSION, Math.min(512, baseCellH))
    const targetWidth = input.width ?? defaultW
    const targetHeight = input.height ?? defaultH
    if (
      !Number.isInteger(targetWidth)
      || !Number.isInteger(targetHeight)
      || targetWidth < MIN_DIMENSION
      || targetHeight < MIN_DIMENSION
      || targetWidth > MAX_DIMENSION
      || targetHeight > MAX_DIMENSION
    ) {
      return {
        ok: false,
        error: { code: "invalid_target_dimensions", message: `目标尺寸必须为 ${MIN_DIMENSION}–${MAX_DIMENSION} 之间的整数像素。` },
      }
    }

    const category: GeneratedAssetCategory = input.category ?? "icon"
    const transparent = input.transparent ?? (category === "icon" || category === "decoration")
    const trimTransparent = input.trimTransparent ?? transparent
    const folderPath = normalizeGeneratedFolderPath(input.folderPath ?? DEFAULT_SPRITE_SHEET_FOLDER_PATH)
    const conflictPolicy: GeneratedAssetConflictPolicy = input.conflictPolicy ?? "replace"
    const sheetStem = path.basename(canonicalFile, ext).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, "_") || "sheet"
    const batchId = `sheet_${randomBytes(6).toString("hex")}`

    const stagedInputs: ImportGeneratedAssetItemInput[] = []
    const stagedMetaByAssetId = new Map<string, { row: number; col: number; width: number; height: number; backgroundRemoved: boolean }>()
    const skipped: Array<{ row: number; col: number; name?: string; reason: string }> = []
    const errors: Array<{ row: number; col: number; name?: string; error: string }> = []
    let firstPreviewBytes: Uint8Array<ArrayBuffer> | undefined

    const maxCellsToProcess = input.names ? input.names.length : totalCells
    for (let idx = 0; idx < maxCellsToProcess; idx += 1) {
      const row = Math.floor(idx / columns)
      const col = idx % columns
      const rawName = input.names ? input.names[idx] : `${sheetStem}_r${row}_c${col}`
      if (rawName === null || (typeof rawName === "string" && rawName.trim() === "")) {
        skipped.push({ row, col, reason: "调用方显式留空跳过该格" })
        continue
      }
      const cleanName = sanitizeGeneratedPngName(String(rawName))
      if (!cleanName) {
        errors.push({ row, col, name: String(rawName), error: `无效的图标文件名：${rawName}` })
        continue
      }

      const x0 = Math.round((col * sourceWidth) / columns) + insetPx
      const x1 = Math.round(((col + 1) * sourceWidth) / columns) - insetPx
      const y0 = Math.round((row * sourceHeight) / rows) + insetPx
      const y1 = Math.round(((row + 1) * sourceHeight) / rows) - insetPx
      const extractW = Math.max(1, Math.min(sourceWidth - x0, x1 - x0))
      const extractH = Math.max(1, Math.min(sourceHeight - y0, y1 - y0))

      try {
        const cellExtracted = await sharp(rawBytes)
          .extract({ left: x0, top: y0, width: extractW, height: extractH })
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true })

        // Detect completely blank (fully transparent or uniform flat-color) grid cells before post-processing.
        const rawCellData = cellExtracted.data
        const cellPixelCount = cellExtracted.info.width * cellExtracted.info.height
        let nonTransparentCount = 0
        let nonUniformCount = 0
        const refR = rawCellData[0] ?? 255
        const refG = rawCellData[1] ?? 255
        const refB = rawCellData[2] ?? 255
        for (let i = 0; i < rawCellData.byteLength; i += 4) {
          const a = rawCellData[i + 3]!
          if (a > 8) {
            nonTransparentCount += 1
            const dr = Math.abs(rawCellData[i]! - refR)
            const dg = Math.abs(rawCellData[i + 1]! - refG)
            const db = Math.abs(rawCellData[i + 2]! - refB)
            if (dr + dg + db > 36) nonUniformCount += 1
          }
        }
        if (nonTransparentCount === 0 || (transparent && nonUniformCount / Math.max(1, cellPixelCount) < 0.005)) {
          skipped.push({ row, col, name: cleanName, reason: "该格为空白纯色或全透明格（无前景主体）" })
          continue
        }

        const cellBytes = Uint8Array.from(
          await sharp(rawCellData, {
            raw: { width: cellExtracted.info.width, height: cellExtracted.info.height, channels: 4 },
          })
            .png()
            .toBuffer(),
        )

        const processed = await postProcessGeneratedBitmap({
          rawBytes: cellBytes,
          width: targetWidth,
          height: targetHeight,
          category,
          transparent,
          removeInteriorHoles: input.removeInteriorHoles,
          trimTransparent,
          scale9: "none",
        })
        if (!processed.ok) {
          errors.push({ row, col, name: cleanName, error: processed.error.message })
          continue
        }

        // Skip cells that ended up fully transparent (empty grid slot).
        const alphaCheck = await sharp(processed.result.pngBytes).ensureAlpha().raw().toBuffer()
        let hasOpaquePixel = false
        for (let i = 3; i < alphaCheck.byteLength; i += 4) {
          if (alphaCheck[i]! > 8) {
            hasOpaquePixel = true
            break
          }
        }
        if (!hasOpaquePixel) {
          skipped.push({ row, col, name: cleanName, reason: "去背后该格完全透明（空白格）" })
          continue
        }

        const staged = await this.stageAsset({
          batchId,
          sourceKind: "ai-bitmap",
          category,
          name: cleanName,
          folderPath,
          pngBytes: processed.result.pngBytes,
          width: processed.result.width,
          height: processed.result.height,
          hasAlpha: processed.result.hasAlpha,
          suggestedScale9Grid: null,
          appliedScale9Grid: null,
          prompt: input.prompt,
          description: `Sliced from ${path.basename(canonicalFile)} [${row},${col}] (${columns}x${rows})`,
          provider: "external-agent",
        })
        if (!firstPreviewBytes) firstPreviewBytes = processed.result.pngBytes

        stagedMetaByAssetId.set(staged.assetId, {
          row,
          col,
          width: processed.result.width,
          height: processed.result.height,
          backgroundRemoved: processed.result.backgroundRemoved,
        })
        stagedInputs.push({
          assetId: staged.assetId,
          targetName: staged.name,
          folderPath,
          scale9Grid: null,
          conflictPolicy,
        })
      } catch (error) {
        errors.push({
          row,
          col,
          name: cleanName,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    if (stagedInputs.length === 0) {
      return {
        ok: false,
        error: {
          code: "sprite_sheet_no_valid_cells",
          message: errors.map((e) => `[${e.row},${e.col}] ${e.error}`).join("；") || "网格中未切出任何非空有效图标。",
        },
      }
    }

    const batchImport = await this.importAssetsToSession(
      {
        sessionId: input.sessionId,
        expectedRevision: stateCheck.data.revision,
        packageId: input.packageId,
        folderPath,
        items: stagedInputs,
      },
      runtime,
    )
    if (!batchImport.ok) return batchImport

    const imported: Extract<SliceSpriteSheetAssetsResult, { ok: true }>["imported"] = []
    for (const item of batchImport.results) {
      const meta = stagedMetaByAssetId.get(item.assetId)
      if (item.status === "skipped") {
        skipped.push({ row: meta?.row ?? -1, col: meta?.col ?? -1, reason: item.reason })
        continue
      }
      imported.push({
        assetId: item.assetId,
        row: meta?.row ?? -1,
        col: meta?.col ?? -1,
        name: item.name,
        path: item.path,
        resourceId: item.resourceId,
        uiUrl: `ui://${item.packageId}${item.resourceId}`,
        status: item.status,
        width: meta?.width ?? targetWidth,
        height: meta?.height ?? targetHeight,
        backgroundRemoved: meta?.backgroundRemoved ?? false,
      })
    }

    return {
      ok: true,
      packageId: batchImport.packageId,
      revision: batchImport.revision,
      sourceSize: { width: sourceWidth, height: sourceHeight },
      grid: { columns, rows, insetPx },
      summary: {
        added: batchImport.summary.added,
        replaced: batchImport.summary.replaced,
        reused: batchImport.summary.reused,
        skipped: skipped.length,
      },
      imported,
      skipped,
      errors,
      hint: `已将 ${imported.length} 张独立散图原子导入至 ${folderPath}（revision=${batchImport.revision}）。请直接将返回的 uiUrl 绑定到 GButton.icon、GearIcon、GList item.icon 或 GImage，严禁再用遮罩组件裁切整张雪碧图。`,
      previewPngBytes: firstPreviewBytes,
    }
  }
}

export function registerGeneratedAssetTools(
  server: McpServer,
  store: GeneratedAssetStore,
  runtime: OpenFairyGuiBackendRuntime,
  viewOnly: boolean,
  options?: {
    getImageGenConfig?: () => ImageGenRuntimeConfig | null
    generateImage?: ImageGeneratorFn
  },
): void {
  if (viewOnly) return

  server.registerTool("generate_svg_asset", {
    title: "Rasterize constrained SVG into a FairyGUI PNG UI asset",
    description: "Render a self-contained SVG (no external links or scripts) into a crisp transparent PNG with optional automatic 9-slice detection and import it into an unsaved Backend session (default folder /ai_generated/, never writes directly to disk). Ideal for panels, buttons, cards, progress bars, dividers, badges, and clean vector icons when the project lacks existing reusable Common assets.",
    inputSchema: {
      sessionId: z.string().min(1).max(128).optional().describe("Open Backend sessionId (required unless stageOnly is true)"),
      expectedRevision: z.number().int().nonnegative().optional().describe("Current observed session revision (required unless stageOnly is true)"),
      packageId: z.string().min(1).max(128).optional().describe("Target FairyGUI packageId (required unless stageOnly is true)"),
      name: z.string().min(1).max(200).describe("Target asset filename (auto .png), e.g. btn_primary.png"),
      svg: z.string().min(1).max(MAX_SVG_BYTES).describe("Self-contained SVG markup (<svg ...>...</svg>), no external links or scripts"),
      width: z.number().int().min(MIN_DIMENSION).max(MAX_DIMENSION).describe("Output PNG width in pixels (16–2048)"),
      height: z.number().int().min(MIN_DIMENSION).max(MAX_DIMENSION).describe("Output PNG height in pixels (16–2048)"),
      category: generatedAssetCategorySchema.optional(),
      folderPath: z.string().max(256).optional().describe("Target package folder path, defaults to /ai_generated/"),
      description: z.string().max(1_000).optional(),
      scale9: generatedAssetScale9OptionSchema.optional(),
      trimTransparent: z.boolean().optional(),
      conflictPolicy: generatedAssetConflictPolicySchema.optional(),
      stageOnly: z.boolean().optional().describe("Stage asset without importing into a session"),
    },
  }, async (input) => {
    const result = await store.generateSvgAsset(input, runtime)
    if (!result.ok) {
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
        isError: true,
      }
    }
    const payload = {
      ok: true as const,
      assetId: result.asset.assetId,
      status: result.asset.status,
      action: result.action,
      revision: result.revision,
      packageId: result.packageId,
      resourceId: result.resourceId,
      name: result.asset.importedTarget?.name ?? result.asset.name,
      path: result.asset.importedTarget?.path ?? result.asset.folderPath,
      width: result.asset.width,
      height: result.asset.height,
      byteLength: result.asset.byteLength,
      sha256: result.asset.sha256,
      hasAlpha: result.asset.hasAlpha,
      suggestedScale9Grid: result.asset.suggestedScale9Grid,
      appliedScale9Grid: result.asset.appliedScale9Grid,
      ...(result.reusedFrom ? { reusedFrom: result.reusedFrom } : {}),
    }
    const pngBase64 = Buffer.from(result.pngBytes).toString("base64")
    return {
      content: [
        { type: "text", text: JSON.stringify(payload) },
        { type: "image", data: pngBase64, mimeType: "image/png" },
      ],
      structuredContent: payload,
    }
  })

  server.registerTool("import_generated_assets", {
    title: "Import staged generated assets into an unsaved Backend session",
    description: "Import one or more previously staged generated assets (by assetId) into the target FairyGUI package of an open Backend session (unsaved draft only; never writes to disk).",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      expectedRevision: z.number().int().nonnegative(),
      packageId: z.string().min(1).max(128),
      folderPath: z.string().max(256).optional(),
      items: z.array(z.object({
        assetId: z.string().regex(ASSET_ID_PATTERN),
        targetName: z.string().min(1).max(200).optional(),
        folderPath: z.string().max(256).optional(),
        scale9Grid: scale9TupleSchema.nullable().optional().describe("Optional 9-slice rect [x, y, width, height] in pixels, or null to disable"),
        conflictPolicy: generatedAssetConflictPolicySchema.optional(),
      })).min(1).max(MAX_IMPORT_BATCH),
    },
  }, async (input) => {
    const result = await store.importAssetsToSession(input, runtime)
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
      ...(result.ok ? {} : { isError: true }),
    }
  })

  server.registerTool("import_image_assets", {
    title: "Import local generated PNG/JPG/WebP images into an unsaved session with game UI post-processing",
    description: "Import 1–10 local raster image files (e.g. artwork created by the host Agent's native image generator such as Antigravity image-generator) into an unsaved FairyGUI Backend session (default folder /ai_generated/; never writes directly to project disk). Automatically runs resizing/cropping, optional solid-background flood-fill removal for transparent icons (transparent: true), 9-slice detection for panels/buttons, and provenance tracking.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      expectedRevision: z.number().int().nonnegative(),
      packageId: z.string().min(1).max(128),
      folderPath: z.string().max(256).optional(),
      items: z.array(z.object({
        filePath: z.string().min(1).max(4_096).describe("Absolute local path to a PNG/JPG/WebP image file"),
        name: z.string().min(1).max(200).optional().describe("Target asset filename (auto .png), e.g. bg_lobby.png / icon_chest.png"),
        category: generatedAssetCategorySchema.optional().describe("banner / background / icon / decoration / panel / button"),
        width: z.number().int().min(MIN_DIMENSION).max(MAX_DIMENSION).optional(),
        height: z.number().int().min(MIN_DIMENSION).max(MAX_DIMENSION).optional(),
        folderPath: z.string().max(256).optional(),
        transparent: z.boolean().optional().describe("Set true for isolated icons/decorations (enables automatic solid-background removal + edge RGB defringing when needed); false for full-bleed banners/backgrounds"),
        removeInteriorHoles: z.boolean().optional().describe("When transparent is true, also remove enclosed background-colored interior holes (such as ring centers, compass hanging rings, or bag strap loops)"),
        scale9: generatedAssetScale9OptionSchema.optional(),
        trimTransparent: z.boolean().optional(),
        conflictPolicy: generatedAssetConflictPolicySchema.optional(),
        prompt: z.string().max(4_000).optional().describe("Original image generation prompt for provenance and later in-place regeneration"),
        description: z.string().max(1_000).optional(),
      })).min(1).max(MAX_LOCAL_IMPORT_BATCH),
    },
  }, async (input) => {
    const result = await store.importLocalImageAssets(input, runtime)
    if (!result.ok) {
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
        isError: true,
      }
    }
    const { previewPngBytes, ...payload } = result
    const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
      { type: "text", text: JSON.stringify(payload) },
    ]
    if (previewPngBytes) {
      content.push({
        type: "image",
        data: Buffer.from(previewPngBytes).toString("base64"),
        mimeType: "image/png",
      })
    }
    return {
      content,
      structuredContent: payload,
    }
  })

  server.registerTool("slice_sprite_sheet_assets", {
    title: "Slice a grid sprite sheet into individual FairyGUI ImageResources in one atomic transaction",
    description: "Slice a local PNG/JPG/WebP icon/thumbnail grid sprite sheet (e.g. an AI-generated 4x4 item icon sheet or 3x3 skill icon sheet) into individual trimmed, background-removed ImageResources and import them all into the unsaved Backend session in a single atomic transaction. ALWAYS use this instead of importing the whole 1536x1536 sprite sheet and wrapping masked crop components around it — returns direct ui:// URLs ready for GButton.icon, GearIcon, GList item.icon, and optimal atlas packing.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      expectedRevision: z.number().int().nonnegative(),
      packageId: z.string().min(1).max(128),
      filePath: z.string().min(1).max(4_096).describe("Absolute local path to the grid sprite sheet PNG/JPG/WebP file"),
      columns: z.number().int().min(1).max(16).describe("Number of columns in the sprite sheet grid (1–16)"),
      rows: z.number().int().min(1).max(16).describe("Number of rows in the sprite sheet grid (1–16)"),
      names: z.array(z.string().max(200).nullable()).max(MAX_SPRITE_SHEET_CELLS).optional().describe("Ordered output names left-to-right, top-to-bottom (auto .png); pass null or '' to skip a cell"),
      insetPx: z.number().int().min(0).max(32).optional().describe("Pixels to trim from each side of every cell before post-processing to prevent neighbor seam bleed (default 0; use 2–6 for tight AI grids)"),
      width: z.number().int().min(MIN_DIMENSION).max(MAX_DIMENSION).optional().describe("Target output width per icon in pixels (e.g. 128 or 256; defaults to cell width capped at 512)"),
      height: z.number().int().min(MIN_DIMENSION).max(MAX_DIMENSION).optional().describe("Target output height per icon in pixels (e.g. 128 or 256; defaults to cell height capped at 512)"),
      category: generatedAssetCategorySchema.optional().describe("Asset category, defaults to 'icon'"),
      folderPath: z.string().max(256).optional().describe("Target package folder path, defaults to /ai_generated/icons/"),
      transparent: z.boolean().optional().describe("Run solid-background removal + RGB edge defringing per cell (default true for icon/decoration)"),
      removeInteriorHoles: z.boolean().optional().describe("Also remove enclosed background-colored interior holes (e.g. rings, handles, loops; default false)"),
      trimTransparent: z.boolean().optional().describe("Trim outer transparent margin before fitting into target width×height (default true when transparent)"),
      conflictPolicy: generatedAssetConflictPolicySchema.optional(),
      prompt: z.string().max(4_090).optional().describe("Optional source prompt for provenance"),
    },
  }, async (input) => {
    const result = await store.sliceSpriteSheetAssets(input, runtime)
    if (!result.ok) {
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
        isError: true,
      }
    }
    const { previewPngBytes, ...payload } = result
    const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
      { type: "text", text: JSON.stringify(payload) },
    ]
    if (previewPngBytes) {
      content.push({
        type: "image",
        data: Buffer.from(previewPngBytes).toString("base64"),
        mimeType: "image/png",
      })
    }
    return {
      content,
      structuredContent: payload,
    }
  })

  server.registerTool("generate_image_asset", {
    title: "Generate AI bitmap UI artwork using Maker's configured image provider",
    description: "Generate 1–6 game UI raster images (lobby backgrounds, key-art banners, fantasy/stylized item or entry icons) via the image provider configured in FairyGUI Maker Settings and import them into /ai_generated/ of an unsaved Backend session. If the host Agent already has its own native image generator (e.g. Antigravity image-generator), prefer generating locally and calling import_image_assets instead. Use generate_svg_asset only for clean geometric frames, buttons, cards, progress bars, dividers, and simple vector icons.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      expectedRevision: z.number().int().nonnegative(),
      packageId: z.string().min(1).max(128),
      folderPath: z.string().max(256).optional(),
      items: z.array(z.object({
        name: z.string().min(1).max(160),
        prompt: z.string().min(4).max(2_000),
        category: generatedAssetCategorySchema.optional(),
        width: z.number().int().min(MIN_DIMENSION).max(MAX_DIMENSION),
        height: z.number().int().min(MIN_DIMENSION).max(MAX_DIMENSION),
        transparent: z.boolean().optional(),
        scale9: generatedAssetScale9OptionSchema.optional(),
        trimTransparent: z.boolean().optional(),
        conflictPolicy: generatedAssetConflictPolicySchema.optional(),
      })).min(1).max(6),
    },
  }, async (input) => {
    const config = options?.getImageGenConfig?.() ?? null
    if (!config?.enabled) {
      const err = {
        ok: false as const,
        error: {
          code: "image_gen_not_configured",
          message: "FairyGUI Maker 尚未配置或启用 AI 图像生成模型。若当前 Agent 宿主自带生图能力（如 Antigravity image-generator），请直接用宿主生图到临时 PNG 后调用 import_image_assets 导入；否则请在 Maker 桌面端「设置 → 图像生成」中启用。",
        },
      }
      return {
        content: [{ type: "text", text: JSON.stringify(err) }],
        structuredContent: err,
        isError: true,
      }
    }

    const maxAllowed = Math.max(1, Math.min(6, config.maxImagesPerTurn ?? 6))
    if (input.items.length > maxAllowed) {
      const err = {
        ok: false as const,
        error: {
          code: "ai_image_batch_limit_exceeded",
          message: `单次调用最多生成 ${maxAllowed} 张 AI 位图，请精简本批数量或把几何控件交由 generate_svg_asset 生成。`,
        },
      }
      return {
        content: [{ type: "text", text: JSON.stringify(err) }],
        structuredContent: err,
        isError: true,
      }
    }

    // Fail fast on stale revision / missing package before invoking image provider.
    const stateCheck = runtime.readSessionState({
      sessionId: input.sessionId,
      expectedRevision: input.expectedRevision,
    })
    if (!stateCheck.ok) {
      const err = { ok: false as const, error: stateCheck.error }
      return {
        content: [{ type: "text", text: JSON.stringify(err) }],
        structuredContent: err,
        isError: true,
      }
    }
    if (!stateCheck.data.project.packages.some((pkg) => pkg.id === input.packageId)) {
      const err = {
        ok: false as const,
        error: { code: "package_not_found", message: `目标包不存在：${input.packageId}` },
      }
      return {
        content: [{ type: "text", text: JSON.stringify(err) }],
        structuredContent: err,
        isError: true,
      }
    }

    const batch = await store.generateImageAssetsBatch({
      items: input.items,
      config,
      folderPath: input.folderPath,
      generator: options?.generateImage,
    })
    if (!batch.ok) {
      return {
        content: [{ type: "text", text: JSON.stringify(batch) }],
        structuredContent: batch,
        isError: true,
      }
    }

    const imported = await store.importAssetsToSession(
      {
        sessionId: input.sessionId,
        expectedRevision: stateCheck.data.revision,
        packageId: input.packageId,
        folderPath: input.folderPath ?? DEFAULT_FOLDER_PATH,
        items: batch.items.map((entry) => ({
          assetId: entry.asset.assetId,
          targetName: entry.asset.name,
          folderPath: entry.asset.folderPath,
          scale9Grid: entry.asset.appliedScale9Grid,
          conflictPolicy: entry.conflictPolicy,
        })),
      },
      runtime,
    )
    if (!imported.ok) {
      return {
        content: [{ type: "text", text: JSON.stringify(imported) }],
        structuredContent: imported,
        isError: true,
      }
    }

    const payload = {
      ok: true as const,
      batchId: batch.batchId,
      packageId: imported.packageId,
      revision: imported.revision,
      summary: imported.summary,
      results: imported.results,
      ...(batch.errors.length > 0 ? { generationErrors: batch.errors } : {}),
    }
    const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
      { type: "text", text: JSON.stringify(payload) },
    ]
    const firstBytes = batch.items[0]?.pngBytes
    if (firstBytes) {
      content.push({
        type: "image",
        data: Buffer.from(firstBytes).toString("base64"),
        mimeType: "image/png",
      })
    }
    return {
      content,
      structuredContent: payload,
    }
  })
}
