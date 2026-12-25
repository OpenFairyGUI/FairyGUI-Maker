import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import {
  createDefaultUamImageResourceProperties,
  generateId,
  probeRasterImage,
  type UamFontResource,
  type UamImageResource,
  type UamTransactionOperation,
} from "@openfairygui/core"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import sharp from "sharp"
import { z } from "zod"

import { assertNotPrivateMakerPath } from "./backend-files"
import { rasterizeSvgAsset } from "./generated-assets"
import { postProcessGeneratedBitmap } from "./image-providers"

const MAX_FONT_GLYPHS = 256
const MAX_ATLAS_EDGE = 2048
const MAX_FONT_FILE_BYTES = 2 * 1024 * 1024
const MAX_GLYPH_IMAGE_BYTES = 16 * 1024 * 1024
const GLYPH_PADDING = 3

export const bitmapFontConflictPolicySchema = z.enum(["replace", "rename"])
export type BitmapFontConflictPolicy = z.infer<typeof bitmapFontConflictPolicySchema>

export type ParsedFntGlyph = {
  charId: number
  img: string | null
  x: number
  y: number
  width: number
  height: number
  xoffset: number
  yoffset: number
  xadvance: number
  channel: number
}

export type ParsedFntDocument = {
  face: string | null
  hasFace: boolean
  colored: boolean
  resizable: boolean
  fontSize: number
  lineHeight: number
  xadvance: number
  pages: Array<{ id: number; file: string }>
  glyphs: ParsedFntGlyph[]
}

const NAMED_GLYPH_STEMS: Record<string, string> = {
  plus: "+",
  add: "+",
  minus: "-",
  dash: "-",
  sub: "-",
  dot: ".",
  point: ".",
  period: ".",
  comma: ",",
  colon: ":",
  slash: "/",
  percent: "%",
  pct: "%",
  times: "x",
  mul: "x",
  star: "*",
  dollar: "$",
  yuan: "¥",
  space: " ",
  lparen: "(",
  rparen: ")",
  excl: "!",
  question: "?",
}

/**
 * Infers a single character from a glyph filename like `0.png`, `char_9.png`, `num_plus.png`, `u002B.png`.
 */
export function inferCharFromGlyphFileName(fileName: string): string | null {
  const stem = path.posix.basename(fileName.replaceAll("\\", "/"), path.posix.extname(fileName)).trim()
  if (!stem) return null
  const chars = [...stem]
  if (chars.length === 1) return chars[0]!

  const lower = stem.toLowerCase()
  if (NAMED_GLYPH_STEMS[lower]) return NAMED_GLYPH_STEMS[lower]!

  // Unicode hex pattern e.g. u002b / U+002B
  const uniMatch = /^u\+?([0-9a-f]{4,6})$/i.exec(stem)
  if (uniMatch) {
    const code = Number.parseInt(uniMatch[1]!, 16)
    if (Number.isInteger(code) && code > 0 && code <= 0x10ffff) return String.fromCodePoint(code)
  }

  // Trailing suffix after `_` or `-`, e.g. `num_0`, `gold_plus`, `font-9`
  const parts = stem.split(/[_-]+/).filter(Boolean)
  const tail = parts[parts.length - 1]
  if (tail) {
    const tailChars = [...tail]
    if (tailChars.length === 1) return tailChars[0]!
    const tailLower = tail.toLowerCase()
    if (NAMED_GLYPH_STEMS[tailLower]) return NAMED_GLYPH_STEMS[tailLower]!
  }
  return null
}

/**
 * Parses AngelCode BMFont or FairyGUI `.fnt` text format.
 */
export function parseBitmapFontFnt(text: string): ParsedFntDocument {
  const lines = text.split(/\r?\n/)
  let face: string | null = null
  let hasFace = false
  let colored = false
  let resizable = false
  let fontSize = 0
  let lineHeight = 0
  let xadvance = 0
  const pages: Array<{ id: number; file: string }> = []
  const glyphs: ParsedFntGlyph[] = []

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    const tag = /^(\S+)/.exec(line)?.[1] ?? ""
    const attrs: Record<string, string> = {}
    const rest = line.slice(tag.length)
    for (const match of rest.matchAll(/([A-Za-z_][\w-]*)=("([^"]*)"|\S+)/gu)) {
      const key = match[1]
      if (!key) continue
      attrs[key] = match[3] !== undefined ? match[3] : (match[2] ?? "")
    }

    if (tag === "info") {
      if (attrs.face !== undefined) {
        face = attrs.face
        hasFace = true
        colored = true
      }
      if (attrs.colored !== undefined) colored = attrs.colored === "true"
      fontSize = Math.abs(Number.parseInt(attrs.size ?? "", 10) || 0)
      resizable = attrs.resizable === "true"
    } else if (tag === "common") {
      lineHeight = Number.parseInt(attrs.lineHeight ?? "", 10) || 0
      xadvance = Number.parseInt(attrs.xadvance ?? "", 10) || 0
      if (fontSize === 0) fontSize = lineHeight
      else if (lineHeight === 0) lineHeight = fontSize
    } else if (tag === "page") {
      const id = Number.parseInt(attrs.id ?? "0", 10) || 0
      const file = attrs.file ?? ""
      if (file) pages.push({ id, file })
    } else if (tag === "char") {
      const charId = Number.parseInt(attrs.id ?? "", 10) || 0
      if (charId <= 0) continue
      const img = attrs.img || null
      if (!hasFace && !img) continue
      glyphs.push({
        charId,
        img,
        x: Number.parseInt(attrs.x ?? "0", 10) || 0,
        y: Number.parseInt(attrs.y ?? "0", 10) || 0,
        width: Number.parseInt(attrs.width ?? "0", 10) || 0,
        height: Number.parseInt(attrs.height ?? "0", 10) || 0,
        xoffset: Number.parseInt(attrs.xoffset ?? "0", 10) || 0,
        yoffset: Number.parseInt(attrs.yoffset ?? "0", 10) || 0,
        xadvance: Number.parseInt(attrs.xadvance ?? "0", 10) || 0,
        channel: Number.parseInt(attrs.chnl ?? "15", 10) || 15,
      })
    }
  }

  return { face, hasFace, colored, resizable, fontSize, lineHeight, xadvance, pages, glyphs }
}

/**
 * Formats a standard AngelCode / FairyGUI compatible `.fnt` descriptor referencing a single atlas texture.
 */
export function formatAtlasFnt(input: {
  face: string
  fontSize: number
  lineHeight: number
  atlasFileName: string
  atlasWidth: number
  atlasHeight: number
  tint: boolean
  autoScale: boolean
  glyphs: Array<{
    charId: number
    x: number
    y: number
    width: number
    height: number
    xoffset: number
    yoffset: number
    xadvance: number
  }>
}): string {
  const safeFace = input.face.replaceAll('"', "")
  const safeAtlas = input.atlasFileName.replaceAll('"', "")
  const lines: string[] = [
    `info face="${safeFace}" size=${input.fontSize} bold=0 italic=0 charset="" unicode=1 stretchH=100 smooth=1 aa=1 padding=0,0,0,0 spacing=${GLYPH_PADDING},${GLYPH_PADDING} resizable=${input.autoScale ? "true" : "false"} colored=${input.tint ? "true" : "false"}`,
    `common lineHeight=${input.lineHeight} base=${input.lineHeight} scaleW=${input.atlasWidth} scaleH=${input.atlasHeight} pages=1 packed=0`,
    `page id=0 file="${safeAtlas}"`,
    `chars count=${input.glyphs.length}`,
  ]
  for (const glyph of input.glyphs) {
    lines.push(
      `char id=${glyph.charId} x=${glyph.x} y=${glyph.y} width=${glyph.width} height=${glyph.height} xoffset=${glyph.xoffset} yoffset=${glyph.yoffset} xadvance=${glyph.xadvance} page=0 chnl=15`,
    )
  }
  return `${lines.join("\n")}\n`
}

function normalizeFolderPath(folderPath?: string, fallback = "/fonts/"): string {
  const cleaned = (folderPath ?? fallback).trim().replaceAll("\\", "/")
  if (!cleaned || cleaned === "/") return "/"
  const segments = cleaned.split("/").filter((part) => part && part !== "." && part !== "..")
  return segments.length ? `/${segments.join("/")}/` : "/"
}

function sanitizeFontStem(rawName: string): string | null {
  const base = path.posix.basename(rawName.replaceAll("\\", "/")).trim()
  if (!base || base === "." || base === ".." || base.includes("/") || base.includes("\\") || base.includes(":")) return null
  const stem = base.replace(/\.fnt$/i, "").trim()
  return stem || null
}

function nextUniqueId(usedIds: Set<string>): string {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const candidate = generateId()
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate)
      return candidate
    }
  }
  throw new Error("bitmap_font_id_exhausted")
}

export type BitmapFontImportResult =
  | {
    ok: true
    action: "added" | "replaced"
    packageId: string
    revision: number
    fontResourceId: string
    atlasResourceId: string | null
    glyphResourceIds: string[]
    uiUrl: string
    name: string
    fileName: string
    path: string
    fontSize: number
    lineHeight: number
    tint: boolean
    autoScale: boolean
    glyphCount: number
    characters: string
    atlasWidth: number | null
    atlasHeight: number | null
    warnings?: string[]
    previewPngBytes?: Uint8Array<ArrayBuffer>
  }
  | { ok: false; error: { code: string; message: string } }

async function readLocalBytesSafe(filePath: string, maxBytes: number, label: string, dataDir?: string): Promise<
  | { ok: true; bytes: Uint8Array<ArrayBuffer>; resolvedPath: string }
  | { ok: false; error: { code: string; message: string } }
> {
  const resolvedPath = path.resolve(filePath)
  if (dataDir) {
    try {
      await assertNotPrivateMakerPath(resolvedPath, dataDir)
    } catch (error) {
      return { ok: false, error: { code: "font_path_forbidden", message: error instanceof Error ? error.message : String(error) } }
    }
  }
  let fileStat
  try {
    fileStat = await stat(resolvedPath)
  } catch {
    return { ok: false, error: { code: "font_file_not_found", message: `${label}不存在：${filePath}` } }
  }
  if (!fileStat.isFile() || fileStat.size === 0 || fileStat.size > maxBytes) {
    return { ok: false, error: { code: "font_file_size_invalid", message: `${label}为空或超过体积限制：${filePath}` } }
  }
  return { ok: true, bytes: Uint8Array.from(await readFile(resolvedPath)), resolvedPath }
}

/**
 * Imports an existing AngelCode BMFont `.fnt` + atlas `.png` (or FairyGUI loose-image `.fnt` + glyph PNGs)
 * into an unsaved FairyGUI Backend session.
 */
export async function importBitmapFont(input: {
  runtime: OpenFairyGuiBackendRuntime
  sessionId: string
  expectedRevision: number
  packageId: string
  name?: string
  folderPath?: string
  fntPath?: string
  fntContent?: string
  atlasPath?: string
  atlasBytes?: Uint8Array
  atlasFileName?: string
  glyphImages?: Array<{ fileName: string; filePath?: string; bytes?: Uint8Array }>
  tint?: boolean
  autoScale?: boolean
  conflictPolicy?: BitmapFontConflictPolicy
  dataDir?: string
}): Promise<BitmapFontImportResult> {
  let fntText: string
  let fntDir = ""
  let inferredStem = input.name?.trim() || ""

  if (typeof input.fntContent === "string" && input.fntContent.trim()) {
    fntText = input.fntContent
    if (!inferredStem) inferredStem = "bitmap_font"
  } else if (input.fntPath) {
    const read = await readLocalBytesSafe(input.fntPath, MAX_FONT_FILE_BYTES, "位图字体 .fnt 文件", input.dataDir)
    if (!read.ok) return read
    fntText = new TextDecoder("utf-8").decode(read.bytes)
    fntDir = path.dirname(read.resolvedPath)
    if (!inferredStem) inferredStem = path.basename(read.resolvedPath, path.extname(read.resolvedPath))
  } else {
    return { ok: false, error: { code: "font_source_missing", message: "请提供 fntPath 或 fntContent。" } }
  }

  const parsed = parseBitmapFontFnt(fntText)
  if (parsed.glyphs.length === 0) {
    return { ok: false, error: { code: "font_no_glyphs", message: ".fnt 文件中未解析到任何有效字符定义（char id=...）。" } }
  }
  if (parsed.glyphs.length > MAX_FONT_GLYPHS) {
    return { ok: false, error: { code: "font_too_many_glyphs", message: `位图字体最多支持 ${MAX_FONT_GLYPHS} 个字符。` } }
  }

  const stem = sanitizeFontStem(inferredStem)
  if (!stem) {
    return { ok: false, error: { code: "font_invalid_name", message: `字体名称非法：${inferredStem}` } }
  }

  const stateResult = input.runtime.readSessionState({
    sessionId: input.sessionId,
    expectedRevision: input.expectedRevision,
  })
  if (!stateResult.ok) return { ok: false, error: stateResult.error }
  const { project, revision } = stateResult.data
  const targetPkg = project.packages.find((pkg) => pkg.id === input.packageId)
  if (!targetPkg) {
    return { ok: false, error: { code: "font_package_not_found", message: `目标包不存在：${input.packageId}` } }
  }

  const folderPath = normalizeFolderPath(input.folderPath, "/fonts/")
  const usedIds = new Set(targetPkg.resources.map((res) => res.id))
  const operations: UamTransactionOperation[] = []

  // Distinguish atlas-mode BMFont vs loose-image FairyGUI `.fnt`.
  const usesLooseImages = parsed.glyphs.some((glyph) => Boolean(glyph.img)) && !parsed.hasFace
  let atlasResourceId: string | null = null
  let atlasWidth: number | null = null
  let atlasHeight: number | null = null
  let previewPngBytes: Uint8Array<ArrayBuffer> | undefined
  const glyphResourceIds: string[] = []
  let finalFntText = fntText

  if (!usesLooseImages) {
    let atlasBytes: Uint8Array<ArrayBuffer>
    let atlasName: string

    if (input.atlasBytes) {
      atlasBytes = Uint8Array.from(input.atlasBytes)
      atlasName = input.atlasFileName?.trim() || `${stem}_atlas.png`
    } else {
      const candidateAtlasPath = input.atlasPath
        ? path.resolve(input.atlasPath)
        : (parsed.pages[0]?.file && fntDir ? path.resolve(fntDir, parsed.pages[0].file) : "")
      if (!candidateAtlasPath) {
        return {
          ok: false,
          error: { code: "font_atlas_missing", message: "未找到 BMFont 配套图集 PNG，请通过 atlasPath 显式指定。" },
        }
      }
      const read = await readLocalBytesSafe(candidateAtlasPath, MAX_GLYPH_IMAGE_BYTES, "位图字体图集 PNG", input.dataDir)
      if (!read.ok) return read
      atlasBytes = read.bytes
      atlasName = input.atlasFileName?.trim() || path.basename(read.resolvedPath)
    }

    const probed = probeRasterImage(atlasBytes)
    if (!probed) {
      return { ok: false, error: { code: "font_atlas_invalid", message: `字体图集不是有效的图片文件：${atlasName}` } }
    }
    atlasWidth = probed.width
    atlasHeight = probed.height
    previewPngBytes = atlasBytes

    const existingAtlas = targetPkg.resources.find(
      (res): res is UamImageResource =>
        res.kind === "image"
        && normalizeFolderPath(res.path, "/") === folderPath
        && (res.fileName ?? res.name).toLowerCase() === atlasName.toLowerCase(),
    )
    if (existingAtlas && (input.conflictPolicy ?? "replace") === "replace") {
      atlasResourceId = existingAtlas.id
      operations.push({
        kind: "replaceResourceBytes",
        selector: { packageId: input.packageId, resourceId: atlasResourceId },
        sourceBytes: Uint8Array.from(atlasBytes),
      })
      if (existingAtlas.image?.disableTrim !== true) {
        operations.push({
          kind: "setImageResourceProps",
          selector: { packageId: input.packageId, resourceId: atlasResourceId },
          props: { disableTrim: true },
        })
      }
    } else {
      atlasResourceId = nextUniqueId(usedIds)
      const atlasRes: UamImageResource = {
        kind: "image",
        id: atlasResourceId,
        name: atlasName,
        path: folderPath,
        exported: false,
        favorite: false,
        branch: "",
        branchItemIds: [],
        fileName: atlasName,
        dimensions: { width: probed.width, height: probed.height },
        sourceBytes: Uint8Array.from(atlasBytes),
        image: { ...createDefaultUamImageResourceProperties(), disableTrim: true },
      }
      operations.push({ kind: "addResource", selector: { packageId: input.packageId }, resource: atlasRes })
    }
  } else {
    // Loose-glyph FairyGUI `.fnt`: ensure referenced glyph images exist in the same package.
    const existingImagesById = new Set(targetPkg.resources.filter((res) => res.kind === "image").map((res) => res.id))
    const providedByFile = new Map(
      (input.glyphImages ?? []).map((entry) => [path.posix.basename(entry.fileName.replaceAll("\\", "/")).toLowerCase(), entry]),
    )
    const imgIdMap = new Map<string, string>()

    for (const glyph of parsed.glyphs) {
      const ref = glyph.img
      if (!ref || imgIdMap.has(ref)) continue
      if (existingImagesById.has(ref)) {
        imgIdMap.set(ref, ref)
        continue
      }
      const provided = providedByFile.get(ref.toLowerCase())
      let imgBytes: Uint8Array<ArrayBuffer>
      let imgName = ref
      if (provided?.bytes) {
        imgBytes = Uint8Array.from(provided.bytes)
        imgName = path.posix.basename(provided.fileName.replaceAll("\\", "/"))
      } else if (provided?.filePath) {
        const read = await readLocalBytesSafe(provided.filePath, MAX_GLYPH_IMAGE_BYTES, `字符图片 ${ref}`, input.dataDir)
        if (!read.ok) return read
        imgBytes = read.bytes
        imgName = path.basename(read.resolvedPath)
      } else if (fntDir) {
        const read = await readLocalBytesSafe(path.resolve(fntDir, ref), MAX_GLYPH_IMAGE_BYTES, `字符图片 ${ref}`, input.dataDir)
        if (!read.ok) return read
        imgBytes = read.bytes
        imgName = path.basename(read.resolvedPath)
      } else {
        return { ok: false, error: { code: "font_glyph_image_missing", message: `.fnt 引用的字符图片缺失：${ref}` } }
      }
      const probed = probeRasterImage(imgBytes)
      if (!probed) {
        return { ok: false, error: { code: "font_glyph_image_invalid", message: `字符图片无效：${imgName}` } }
      }
      const imgId = nextUniqueId(usedIds)
      imgIdMap.set(ref, imgId)
      glyphResourceIds.push(imgId)
      if (!previewPngBytes) previewPngBytes = imgBytes
      const imgRes: UamImageResource = {
        kind: "image",
        id: imgId,
        name: imgName,
        path: folderPath,
        exported: false,
        favorite: false,
        branch: "",
        branchItemIds: [],
        fileName: imgName,
        dimensions: { width: probed.width, height: probed.height },
        sourceBytes: Uint8Array.from(imgBytes),
        image: createDefaultUamImageResourceProperties(),
      }
      operations.push({ kind: "addResource", selector: { packageId: input.packageId }, resource: imgRes })
    }

    // Rewrite `img=<ref>` to the imported resourceId if any ref was remapped.
    let rewritten = fntText
    for (const [oldRef, newId] of imgIdMap.entries()) {
      if (oldRef !== newId) {
        rewritten = rewritten.replaceAll(`img=${oldRef}`, `img=${newId}`)
      }
    }
    finalFntText = rewritten
  }

  const fontSize = Math.max(1, parsed.fontSize || parsed.lineHeight || 32)
  const lineHeight = Math.max(fontSize, parsed.lineHeight || fontSize)
  const tint = input.tint ?? parsed.colored
  const autoScale = input.autoScale ?? parsed.resizable
  const fntBytes = Uint8Array.from(new TextEncoder().encode(finalFntText))

  let finalStem = stem
  let fontFileName = `${finalStem}.fnt`
  const policy: BitmapFontConflictPolicy = input.conflictPolicy ?? "replace"
  const existingFont = targetPkg.resources.find(
    (res): res is Omit<UamFontResource, "sourceBytes"> =>
      res.kind === "font"
      && normalizeFolderPath(res.path, "/") === folderPath
      && (res.fileName ?? `${res.name}.fnt`).toLowerCase() === fontFileName.toLowerCase(),
  )

  let fontResourceId: string
  let action: "added" | "replaced"

  if (existingFont && policy === "replace") {
    fontResourceId = existingFont.id
    action = "replaced"
    finalStem = existingFont.name
    fontFileName = existingFont.fileName ?? fontFileName
    operations.push({
      kind: "replaceResourceBytes",
      selector: { packageId: input.packageId, resourceId: fontResourceId },
      sourceBytes: fntBytes,
    })
    if (atlasResourceId) {
      operations.push({
        kind: "setFontResourceProps",
        selector: { packageId: input.packageId, resourceId: fontResourceId },
        props: { textureId: atlasResourceId },
      })
    }
  } else {
    const takenSlots = new Set(
      targetPkg.resources
        .filter((res): res is Omit<UamFontResource, "sourceBytes"> => res.kind === "font")
        .map((res) => `${normalizeFolderPath(res.path, "/")}::${(res.fileName ?? `${res.name}.fnt`).toLowerCase()}`),
    )
    if (takenSlots.has(`${folderPath}::${fontFileName.toLowerCase()}`)) {
      for (let suffix = 2; suffix < 1000; suffix += 1) {
        const candidateStem = `${stem}_${suffix}`
        const candidateFile = `${candidateStem}.fnt`
        if (!takenSlots.has(`${folderPath}::${candidateFile.toLowerCase()}`)) {
          finalStem = candidateStem
          fontFileName = candidateFile
          break
        }
      }
    }
    fontResourceId = nextUniqueId(usedIds)
    action = "added"
    const fontRes: UamFontResource = {
      kind: "font",
      id: fontResourceId,
      name: finalStem,
      path: folderPath,
      exported: true,
      favorite: false,
      branch: "",
      branchItemIds: [],
      fileName: fontFileName,
      font: {
        textureId: atlasResourceId ?? "",
        renderMode: "",
        samplePointSize: 0,
        ttf: !usesLooseImages,
        tint,
        autoScale,
        hasChannel: false,
        fontSize,
        xAdvance: parsed.xadvance,
        lineHeight,
      },
      sourceBytes: fntBytes,
    }
    operations.push({ kind: "addResource", selector: { packageId: input.packageId }, resource: fontRes })
  }

  const applied = await input.runtime.applyTransaction({
    sessionId: input.sessionId,
    expectedRevision: revision,
    operations,
  })
  if (!applied.ok) return { ok: false, error: applied.error }

  const characters = parsed.glyphs.map((g) => String.fromCodePoint(g.charId)).join("")
  return {
    ok: true,
    action,
    packageId: input.packageId,
    revision: applied.data.revision,
    fontResourceId,
    atlasResourceId,
    glyphResourceIds,
    uiUrl: `ui://${input.packageId}${fontResourceId}`,
    name: finalStem,
    fileName: fontFileName,
    path: folderPath,
    fontSize,
    lineHeight,
    tint,
    autoScale,
    glyphCount: parsed.glyphs.length,
    characters,
    atlasWidth,
    atlasHeight,
    previewPngBytes,
  }
}

export type BuildGlyphInput = {
  char: string
  filePath?: string
  svg?: string
  bytes?: Uint8Array
  xoffset?: number
  yoffset?: number
  xadvance?: number
}

type PreparedGlyphBitmap = {
  char: string
  charId: number
  pngBytes: Uint8Array<ArrayBuffer>
  width: number
  height: number
  xoffset?: number
  yoffset?: number
  xadvance?: number
}

async function trimAndDecodeGlyph(
  rawBytes: Uint8Array,
  trimTransparent: boolean,
  targetHeight?: number,
): Promise<{ pngBytes: Uint8Array<ArrayBuffer>; width: number; height: number; edgeClipped: boolean }> {
  let pipeline = sharp(rawBytes).ensureAlpha()
  let w = 1
  let h = 1
  let edgeClipped = false
  if (trimTransparent) {
    // Trim strictly by alpha channel (`alpha > 4`) rather than `sharp.trim()`, which uses pixel
    // `(0, 0)` as the background color and slices opaque rows off tightly cropped glyphs.
    const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true })
    w = info.width
    h = info.height
    const channels = info.channels || 4
    let minX = w
    let minY = h
    let maxX = -1
    let maxY = -1
    for (let y = 0; y < h; y += 1) {
      const rowOffset = y * w * channels
      for (let x = 0; x < w; x += 1) {
        const a = data[rowOffset + x * channels + 3] ?? 0
        if (a > 4) {
          if (x < minX) minX = x
          if (y < minY) minY = y
          if (x > maxX) maxX = x
          if (y > maxY) maxY = y
          if (a >= 128 && (x === 0 || y === 0 || x === w - 1 || y === h - 1)) {
            edgeClipped = true
          }
        }
      }
    }
    const rawPipeline = sharp(data, { raw: { width: info.width, height: info.height, channels } })
    if (maxX >= minX && maxY >= minY) {
      const trimmedW = maxX - minX + 1
      const trimmedH = maxY - minY + 1
      pipeline = rawPipeline.extract({
        left: minX,
        top: minY,
        width: trimmedW,
        height: trimmedH,
      })
      w = trimmedW
      h = trimmedH
    } else {
      pipeline = rawPipeline
    }
  } else {
    const meta = await pipeline.metadata()
    w = meta.width ?? 1
    h = meta.height ?? 1
  }
  if (targetHeight && targetHeight > 0 && h > targetHeight) {
    pipeline = pipeline.resize({ height: targetHeight, fit: "inside", withoutEnlargement: true })
    const resized = await pipeline.png().toBuffer()
    const resizedMeta = await sharp(resized).metadata()
    w = resizedMeta.width ?? w
    h = resizedMeta.height ?? h
    return { pngBytes: Uint8Array.from(resized), width: w, height: h, edgeClipped }
  }
  const buf = await pipeline.png().toBuffer()
  return { pngBytes: Uint8Array.from(buf), width: w, height: h, edgeClipped }
}

/**
 * Packs prepared glyph PNGs into a single compact RGBA atlas PNG using simple shelf packing.
 *
 * Padding is applied strictly between adjacent glyphs/rows (zero outer transparent margin) so
 * publishers with `trimImage: true` cannot trim outer edges and shift glyph coordinates relative
 * to `mainSprite.rect` in standard FairyGUI runtimes (`UIPackage.loadFont`).
 */
export async function packGlyphAtlas(glyphs: PreparedGlyphBitmap[], padding = GLYPH_PADDING): Promise<{
  atlasPng: Uint8Array<ArrayBuffer>
  atlasWidth: number
  atlasHeight: number
  placements: Array<PreparedGlyphBitmap & { x: number; y: number }>
}> {
  if (glyphs.length === 0) throw new Error("没有可打包的字形。")

  const totalArea = glyphs.reduce((acc, g) => acc + (g.width + padding) * (g.height + padding), 0)
  const maxGlyphW = Math.max(...glyphs.map((g) => g.width))
  const targetRowWidth = Math.min(
    MAX_ATLAS_EDGE,
    Math.max(maxGlyphW, Math.ceil(Math.sqrt(totalArea * 1.25))),
  )

  const sorted = [...glyphs].sort((a, b) => b.height - a.height || b.width - a.width)
  let cursorX = 0
  let cursorY = 0
  let rowHeight = 0
  let usedW = 0
  const placements: Array<PreparedGlyphBitmap & { x: number; y: number }> = []

  for (const glyph of sorted) {
    if (cursorX > 0 && cursorX + glyph.width > targetRowWidth) {
      cursorX = 0
      cursorY += rowHeight + padding
      rowHeight = 0
    }
    if (cursorX + glyph.width > MAX_ATLAS_EDGE || cursorY + glyph.height > MAX_ATLAS_EDGE) {
      throw new Error(`位图字体图集尺寸超过 ${MAX_ATLAS_EDGE}×${MAX_ATLAS_EDGE} 上限，请缩小字形尺寸或减少字符数。`)
    }
    placements.push({ ...glyph, x: cursorX, y: cursorY })
    usedW = Math.max(usedW, cursorX + glyph.width)
    rowHeight = Math.max(rowHeight, glyph.height)
    cursorX += glyph.width + padding
  }

  const atlasWidth = Math.max(1, usedW)
  const atlasHeight = Math.max(1, cursorY + rowHeight)
  const atlasPng = Uint8Array.from(
    await sharp({
      create: {
        width: atlasWidth,
        height: atlasHeight,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .composite(
        placements.map((item) => ({
          input: Buffer.from(item.pngBytes),
          left: item.x,
          top: item.y,
        })),
      )
      .png({ compressionLevel: 9 })
      .toBuffer(),
  )

  // Restore deterministic codepoint order for `.fnt` output.
  placements.sort((a, b) => a.charId - b.charId)
  return { atlasPng, atlasWidth, atlasHeight, placements }
}

const DESCENDER_PUNCTUATION = new Set([",", "，", "、", "‚", "„"])
const BOTTOM_ALIGNED_PUNCTUATION = new Set([".", "_", "。", "…", "．"])
const TOP_ALIGNED_PUNCTUATION = new Set(["'", '"', "`", "°", "^", "‘", "’", "“", "”", "′", "″"])

export function computeDefaultGlyphYOffset(
  char: string,
  glyphHeight: number,
  lineHeight: number,
  vAlign: "bottom" | "middle" | "top",
): number {
  if (vAlign === "bottom") return Math.max(0, lineHeight - glyphHeight)
  if (vAlign === "top") return 0
  if (DESCENDER_PUNCTUATION.has(char)) {
    return Math.max(0, lineHeight - glyphHeight)
  }
  if (BOTTOM_ALIGNED_PUNCTUATION.has(char)) {
    return Math.max(0, lineHeight - glyphHeight - Math.round(lineHeight * 0.04))
  }
  if (TOP_ALIGNED_PUNCTUATION.has(char)) {
    return Math.max(0, Math.round(lineHeight * 0.08))
  }
  return Math.round((lineHeight - glyphHeight) / 2)
}

/**
 * Builds a complete FairyGUI BitmapFont (atlas PNG + `.fnt` descriptor) from:
 * - explicit glyph entries (`filePath`, `svg`, or `bytes`),
 * - a list of character-named PNG files (`0.png..9.png`, `plus.png`, ...), or
 * - a Sprite Sheet character grid (`characters: "0123456789+-"`, `columns`, `rows`, optional background removal).
 */
export async function buildBitmapFont(input: {
  runtime: OpenFairyGuiBackendRuntime
  sessionId: string
  expectedRevision: number
  packageId: string
  name: string
  folderPath?: string
  glyphs?: BuildGlyphInput[]
  filePaths?: string[]
  fileBuffers?: Array<{ name: string; bytes: Uint8Array }>
  spriteSheet?: {
    filePath?: string
    bytes?: Uint8Array
    characters: string
    columns: number
    rows: number
    removeBackground?: boolean
  }
  glyphSize?: number
  fontSize?: number
  lineHeight?: number
  letterSpacing?: number
  verticalAlign?: "bottom" | "middle" | "top"
  trimTransparent?: boolean
  tint?: boolean
  autoScale?: boolean
  conflictPolicy?: BitmapFontConflictPolicy
  dataDir?: string
}): Promise<BitmapFontImportResult> {
  const stem = sanitizeFontStem(input.name)
  if (!stem) {
    return { ok: false, error: { code: "font_invalid_name", message: `位图字体名称非法：${input.name}` } }
  }

  const trimTransparent = input.trimTransparent ?? true
  const rasterSize = Math.max(16, Math.min(256, Math.round(input.glyphSize ?? input.fontSize ?? 64)))
  const preparedByCode = new Map<number, PreparedGlyphBitmap>()
  const edgeClippedChars: string[] = []

  const registerGlyph = (glyph: PreparedGlyphBitmap) => {
    preparedByCode.set(glyph.charId, glyph)
  }

  // 1. Explicit glyph entries (PNG / SVG / Buffer)
  if (input.glyphs && input.glyphs.length > 0) {
    for (const [index, entry] of input.glyphs.entries()) {
      const chars = [...entry.char]
      if (chars.length !== 1) {
        return { ok: false, error: { code: "font_invalid_char", message: `第 ${index + 1} 项字符必须为单个 Unicode 字符：${entry.char}` } }
      }
      const ch = chars[0]!
      const charId = ch.codePointAt(0)!
      let rawBytes: Uint8Array
      if (entry.svg) {
        const rasterized = await rasterizeSvgAsset({
          svg: entry.svg,
          width: rasterSize,
          height: rasterSize,
          category: "icon",
          scale9: "none",
          trimTransparent: false,
          loadSystemFonts: true,
        })
        if (!rasterized.ok) {
          return {
            ok: false,
            error: { code: rasterized.error.code, message: `字符 "${ch}" SVG 光栅化失败：${rasterized.error.message}` },
          }
        }
        rawBytes = rasterized.pngBytes
      } else if (entry.bytes) {
        rawBytes = Uint8Array.from(entry.bytes)
      } else if (entry.filePath) {
        const read = await readLocalBytesSafe(entry.filePath, MAX_GLYPH_IMAGE_BYTES, `字符 "${ch}" 图片`, input.dataDir)
        if (!read.ok) return read
        rawBytes = read.bytes
      } else {
        return { ok: false, error: { code: "font_glyph_source_missing", message: `字符 "${ch}" 缺少 svg、filePath 或图片字节。` } }
      }
      const processed = await trimAndDecodeGlyph(rawBytes, trimTransparent, input.glyphSize)
      if (processed.edgeClipped) edgeClippedChars.push(ch)
      registerGlyph({
        char: ch,
        charId,
        pngBytes: processed.pngBytes,
        width: processed.width,
        height: processed.height,
        xoffset: entry.xoffset,
        yoffset: entry.yoffset,
        xadvance: entry.xadvance,
      })
    }
  }

  // 2. Loose files / buffers with character names inferred from filename
  const looseEntries: Array<{ name: string; filePath?: string; bytes?: Uint8Array }> = [
    ...(input.filePaths ?? []).map((fp) => ({ name: path.basename(fp), filePath: fp })),
    ...(input.fileBuffers ?? []).map((buf) => ({ name: buf.name, bytes: buf.bytes })),
  ]
  for (const item of looseEntries) {
    const inferred = inferCharFromGlyphFileName(item.name)
    if (!inferred) {
      return {
        ok: false,
        error: {
          code: "font_char_infer_failed",
          message: `无法从文件名 "${item.name}" 推导对应字符（请命名为 0.png..9.png / plus.png 或使用 glyphs 显式映射）。`,
        },
      }
    }
    let rawBytes: Uint8Array
    if (item.bytes) {
      rawBytes = Uint8Array.from(item.bytes)
    } else {
      const read = await readLocalBytesSafe(item.filePath!, MAX_GLYPH_IMAGE_BYTES, `字符图片 ${item.name}`, input.dataDir)
      if (!read.ok) return read
      rawBytes = read.bytes
    }
    const processed = await trimAndDecodeGlyph(rawBytes, trimTransparent, input.glyphSize)
    if (processed.edgeClipped) edgeClippedChars.push(inferred)
    registerGlyph({
      char: inferred,
      charId: inferred.codePointAt(0)!,
      pngBytes: processed.pngBytes,
      width: processed.width,
      height: processed.height,
    })
  }

  // 3. Sprite Sheet grid splitting (ideal for AI-generated art digit sheets)
  if (input.spriteSheet) {
    const sheet = input.spriteSheet
    const charList = [...sheet.characters]
    if (charList.length === 0) {
      return { ok: false, error: { code: "font_sheet_chars_empty", message: "spriteSheet.characters 不能为空。" } }
    }
    if (sheet.columns < 1 || sheet.columns > 32 || sheet.rows < 1 || sheet.rows > 32) {
      return { ok: false, error: { code: "font_sheet_grid_invalid", message: "spriteSheet 行列数必须在 1–32 之间。" } }
    }
    if (charList.length > sheet.columns * sheet.rows) {
      return {
        ok: false,
        error: {
          code: "font_sheet_overflow",
          message: `characters 数量 (${charList.length}) 超过网格总格数 (${sheet.columns}×${sheet.rows})。`,
        },
      }
    }

    let sheetBytes: Uint8Array
    if (sheet.bytes) {
      sheetBytes = Uint8Array.from(sheet.bytes)
    } else if (sheet.filePath) {
      const read = await readLocalBytesSafe(sheet.filePath, MAX_GLYPH_IMAGE_BYTES, "字符网格图", input.dataDir)
      if (!read.ok) return read
      sheetBytes = read.bytes
    } else {
      return { ok: false, error: { code: "font_sheet_source_missing", message: "spriteSheet 必须提供 filePath 或图片字节。" } }
    }

    const meta = await sharp(sheetBytes).metadata()
    const sheetW = meta.width ?? 0
    const sheetH = meta.height ?? 0
    if (sheetW < sheet.columns || sheetH < sheet.rows) {
      return { ok: false, error: { code: "font_sheet_too_small", message: `字符网格图尺寸 (${sheetW}×${sheetH}) 小于网格数。` } }
    }
    const cellW = Math.floor(sheetW / sheet.columns)
    const cellH = Math.floor(sheetH / sheet.rows)

    for (let i = 0; i < charList.length; i += 1) {
      const ch = charList[i]!
      const col = i % sheet.columns
      const row = Math.floor(i / sheet.columns)
      let cellPng: Uint8Array = Uint8Array.from(
        await sharp(sheetBytes)
          .ensureAlpha()
          .extract({ left: col * cellW, top: row * cellH, width: cellW, height: cellH })
          .png()
          .toBuffer(),
      )
      if (sheet.removeBackground) {
        const cleaned = await postProcessGeneratedBitmap({
          rawBytes: cellPng,
          width: cellW,
          height: cellH,
          category: "icon",
          transparent: true,
          scale9: "none",
          trimTransparent: false,
        })
        if (cleaned.ok) cellPng = cleaned.result.pngBytes
      }
      const processed = await trimAndDecodeGlyph(cellPng, trimTransparent, input.glyphSize)
      if (processed.edgeClipped) edgeClippedChars.push(ch)
      registerGlyph({
        char: ch,
        charId: ch.codePointAt(0)!,
        pngBytes: processed.pngBytes,
        width: processed.width,
        height: processed.height,
      })
    }
  }

  const preparedGlyphs = [...preparedByCode.values()]
  if (preparedGlyphs.length === 0) {
    return { ok: false, error: { code: "font_no_glyphs", message: "请至少通过 glyphs、filePaths 或 spriteSheet 提供 1 个字符。" } }
  }
  if (preparedGlyphs.length > MAX_FONT_GLYPHS) {
    return { ok: false, error: { code: "font_too_many_glyphs", message: `位图字体最多支持 ${MAX_FONT_GLYPHS} 个字符。` } }
  }

  const maxGlyphHeight = Math.max(...preparedGlyphs.map((g) => g.height))
  const fontSize = Math.max(8, Math.round(input.fontSize ?? maxGlyphHeight))
  const lineHeight = Math.max(fontSize, Math.round(input.lineHeight ?? maxGlyphHeight))
  const letterSpacing = Math.round(input.letterSpacing ?? 2)
  const vAlign = input.verticalAlign ?? "middle"
  // Default tint=false so colorful artistic game numbers preserve their painted colors.
  const tint = input.tint ?? false
  const autoScale = input.autoScale ?? true

  let packed
  try {
    packed = await packGlyphAtlas(preparedGlyphs)
  } catch (error) {
    return {
      ok: false,
      error: { code: "font_pack_failed", message: error instanceof Error ? error.message : String(error) },
    }
  }

  const atlasFileName = `${stem}_atlas.png`
  const fntContent = formatAtlasFnt({
    face: stem,
    fontSize,
    lineHeight,
    atlasFileName,
    atlasWidth: packed.atlasWidth,
    atlasHeight: packed.atlasHeight,
    tint,
    autoScale,
    glyphs: packed.placements.map((item) => {
      const xoffset = item.xoffset ?? 0
      const defaultYOffset = computeDefaultGlyphYOffset(item.char, item.height, lineHeight, vAlign)
      const defaultXAdvance = Math.max(1, xoffset + item.width + letterSpacing)
      return {
        charId: item.charId,
        x: item.x,
        y: item.y,
        width: item.width,
        height: item.height,
        xoffset,
        yoffset: item.yoffset ?? defaultYOffset,
        xadvance: item.xadvance ?? defaultXAdvance,
      }
    }),
  })

  const imported = await importBitmapFont({
    runtime: input.runtime,
    sessionId: input.sessionId,
    expectedRevision: input.expectedRevision,
    packageId: input.packageId,
    name: stem,
    folderPath: input.folderPath ?? "/ai_generated/fonts/",
    fntContent,
    atlasBytes: packed.atlasPng,
    atlasFileName,
    tint,
    autoScale,
    conflictPolicy: input.conflictPolicy ?? "replace",
    dataDir: input.dataDir,
  })
  if (!imported.ok) return imported

  const warnings: string[] = []
  if (edgeClippedChars.length > 0) {
    warnings.push(
      `字形 [${[...new Set(edgeClippedChars)].join(" ")}] 的不透明描边顶到了输入画布边缘，可能导致外描边被切平；建议在 SVG viewBox 或字符格四周预留 >=4px 留白。`,
    )
  }
  const charSet = new Set(preparedGlyphs.map((g) => g.char))
  const hasAllDigits = "0123456789".split("").every((d) => charSet.has(d))
  if (hasAllDigits) {
    const missingCommon = [",", "-", ".", "/", "%", ":"].filter((sym) => !charSet.has(sym))
    if (missingCommon.length >= 4) {
      warnings.push(
        `数字位图字体缺少常见格式符号 [${missingCommon.join(" ")}]，若用于千分位战力（128,640）、血量比（8650/9200）、倒计时（04:38）或负伤害建议一并补充。`,
      )
    }
  }
  return warnings.length > 0 ? { ...imported, warnings } : imported
}
