import { createHash } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import {
  deriveMovieClipModelFromJta,
  generateId,
  parseJta,
  type UamMovieClipResource,
  type UamTransactionOperation,
} from "@openfairygui/core"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import sharp from "sharp"
import { z } from "zod"

import { assertNotPrivateMakerPath } from "./backend-files"
import { rasterizeSvgAsset } from "./generated-assets"
import { postProcessGeneratedBitmap } from "./image-providers"

const JTA_FILE_MARK = "yytou"
const JTA_VERSION_102 = 102
const MAX_JTA_BYTES = 16 * 1024 * 1024
const MAX_MOVIECLIP_FRAMES = 64
const MAX_FRAME_DIMENSION = 1024
const MIN_FRAME_DIMENSION = 8
const SUPPORTED_FRAME_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"])

export const movieClipConflictPolicySchema = z.enum(["replace", "rename"])
export type MovieClipConflictPolicy = z.infer<typeof movieClipConflictPolicySchema>

export type JtaEncodeFrame = {
  /** Additional per-frame delay in frame ticks (0 = default frame duration). */
  delay?: number
  rectX: number
  rectY: number
  rectWidth: number
  rectHeight: number
  /** PNG-encoded frame pixels, or null for an empty transparent frame. */
  pngBytes: Uint8Array | null
}

export type JtaEncodeSpec = {
  fps: number
  boundsWidth: number
  boundsHeight: number
  speed?: number
  repeatDelay?: number
  swing?: boolean
  frames: JtaEncodeFrame[]
}

/**
 * Encodes a FairyGUI `.jta` v102 binary buffer that round-trips cleanly through
 * `@openfairygui/core`'s `parseJta` and `deriveMovieClipModelFromJta`.
 */
export function encodeJta(spec: JtaEncodeSpec): {
  jtaBytes: Uint8Array<ArrayBuffer>
  uniqueTextureCount: number
} {
  const fps = Math.max(1, Math.min(60, Math.round(spec.fps || 24)))
  const boundsWidth = Math.max(1, Math.min(65535, Math.round(spec.boundsWidth)))
  const boundsHeight = Math.max(1, Math.min(65535, Math.round(spec.boundsHeight)))
  const speed = Math.max(1, Math.min(255, Math.round(spec.speed ?? 1)))
  const repeatDelay = Math.max(0, Math.min(255, Math.round(spec.repeatDelay ?? 0)))
  const swing = Boolean(spec.swing)

  if (spec.frames.length === 0 || spec.frames.length > 1000) {
    throw new Error(`MovieClip 帧数无效（需 1–1000 帧）：${spec.frames.length}`)
  }

  // Deduplicate identical PNG textures by SHA-256 to keep `.jta` compact.
  const textures: Uint8Array[] = []
  const textureIndexByHash = new Map<string, number>()
  const encodedFrames: Array<{
    delay: number
    rectX: number
    rectY: number
    rectWidth: number
    rectHeight: number
    textureIndex: number
  }> = []

  for (const frame of spec.frames) {
    let textureIndex = -1
    let rectWidth = Math.max(0, Math.min(32767, Math.round(frame.rectWidth)))
    let rectHeight = Math.max(0, Math.min(32767, Math.round(frame.rectHeight)))
    if (frame.pngBytes && frame.pngBytes.byteLength > 0 && rectWidth > 0 && rectHeight > 0) {
      const hash = createHash("sha256").update(frame.pngBytes).digest("hex")
      const existing = textureIndexByHash.get(hash)
      if (existing !== undefined) {
        textureIndex = existing
      } else {
        textureIndex = textures.length
        textureIndexByHash.set(hash, textureIndex)
        textures.push(frame.pngBytes)
      }
    } else {
      rectWidth = 0
      rectHeight = 0
    }
    encodedFrames.push({
      delay: Math.max(0, Math.min(32767, Math.round(frame.delay ?? 0))),
      rectX: Math.max(-32768, Math.min(32767, Math.round(frame.rectX))),
      rectY: Math.max(-32768, Math.min(32767, Math.round(frame.rectY))),
      rectWidth,
      rectHeight,
      textureIndex,
    })
  }

  const markBytes = new TextEncoder().encode(JTA_FILE_MARK)
  let totalBytes =
    2 + markBytes.byteLength // markLen + mark
    + 4 // version
    + 1 // fps
    + 3 // reserved
    + 4 // bounds origin (x, y)
    + 2 + 2 // boundsWidth, boundsHeight
    + 1 + 1 + 1 // speed, repeatDelay, swing
    + 2 // frameCount
    + encodedFrames.length * 12 // 6 * int16 per frame
    + 2 // textureCount
  for (const tex of textures) {
    totalBytes += 4 + tex.byteLength
  }

  const buffer = new ArrayBuffer(totalBytes)
  const view = new DataView(buffer)
  const out = new Uint8Array(buffer)
  let offset = 0

  view.setUint16(offset, markBytes.byteLength, false); offset += 2
  out.set(markBytes, offset); offset += markBytes.byteLength
  view.setInt32(offset, JTA_VERSION_102, false); offset += 4
  view.setInt8(offset, fps); offset += 1
  offset += 3 // reserved zeros
  view.setInt16(offset, 0, false); offset += 2
  view.setInt16(offset, 0, false); offset += 2
  view.setUint16(offset, boundsWidth, false); offset += 2
  view.setUint16(offset, boundsHeight, false); offset += 2
  view.setUint8(offset, speed); offset += 1
  view.setUint8(offset, repeatDelay); offset += 1
  view.setInt8(offset, swing ? 1 : 0); offset += 1
  view.setInt16(offset, encodedFrames.length, false); offset += 2

  for (const frame of encodedFrames) {
    view.setInt16(offset, frame.delay, false); offset += 2
    view.setInt16(offset, frame.rectX, false); offset += 2
    view.setInt16(offset, frame.rectY, false); offset += 2
    view.setInt16(offset, frame.rectWidth, false); offset += 2
    view.setInt16(offset, frame.rectHeight, false); offset += 2
    view.setInt16(offset, frame.textureIndex, false); offset += 2
  }

  view.setInt16(offset, textures.length, false); offset += 2
  for (const tex of textures) {
    view.setInt32(offset, tex.byteLength, false); offset += 4
    out.set(tex, offset); offset += tex.byteLength
  }

  // Self-verify round-trip with OpenFairyGUI core parser.
  parseJta(out)

  return {
    jtaBytes: out,
    uniqueTextureCount: textures.length,
  }
}

function normalizeFolderPath(folderPath?: string, fallback = "/fx/"): string {
  const cleaned = (folderPath ?? fallback).trim().replaceAll("\\", "/")
  if (!cleaned || cleaned === "/") return "/"
  const segments = cleaned.split("/").filter((part) => part && part !== "." && part !== "..")
  return segments.length ? `/${segments.join("/")}/` : "/"
}

function sanitizeBaseName(rawName: string): string | null {
  const base = path.posix.basename(rawName.replaceAll("\\", "/")).trim()
  if (!base || base === "." || base === ".." || base.includes("/") || base.includes("\\") || base.includes(":")) return null
  const stem = base.replace(/\.jta$/i, "").trim()
  return stem || null
}

function naturalCompare(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" })
}

async function trimFrameToJtaEntry(
  rgbaOrImageBytes: Uint8Array,
  canvasWidth: number,
  canvasHeight: number,
  trimTransparent: boolean,
  delayTicks: number,
): Promise<{ frame: JtaEncodeFrame; previewPng: Uint8Array<ArrayBuffer> }> {
  // Normalize every frame into the common bounds canvas first.
  const normalized = await sharp(rgbaOrImageBytes)
    .ensureAlpha()
    .resize(canvasWidth, canvasHeight, {
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .raw()
    .toBuffer({ resolveWithObject: true })

  const { data, info } = normalized
  const w = info.width
  const h = info.height

  const previewPng = Uint8Array.from(
    await sharp(data, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer(),
  )

  if (!trimTransparent) {
    return {
      frame: {
        delay: delayTicks,
        rectX: 0,
        rectY: 0,
        rectWidth: w,
        rectHeight: h,
        pngBytes: previewPng,
      },
      previewPng,
    }
  }

  let minX = w
  let minY = h
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const alpha = data[(y * w + x) * 4 + 3]!
      if (alpha > 1) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return {
      frame: {
        delay: delayTicks,
        rectX: 0,
        rectY: 0,
        rectWidth: 0,
        rectHeight: 0,
        pngBytes: null,
      },
      previewPng,
    }
  }

  const cropW = maxX - minX + 1
  const cropH = maxY - minY + 1
  const croppedPng = Uint8Array.from(
    await sharp(data, { raw: { width: w, height: h, channels: 4 } })
      .extract({ left: minX, top: minY, width: cropW, height: cropH })
      .png()
      .toBuffer(),
  )

  return {
    frame: {
      delay: delayTicks,
      rectX: minX,
      rectY: minY,
      rectWidth: cropW,
      rectHeight: cropH,
      pngBytes: croppedPng,
    },
    previewPng,
  }
}

async function sliceSpriteSheetFrames(input: {
  imageBytes: Uint8Array
  columns: number
  rows: number
  frameCount?: number
  removeBackground?: boolean
}): Promise<{ cells: Uint8Array[]; cellWidth: number; cellHeight: number }> {
  const meta = await sharp(input.imageBytes).metadata()
  const sheetW = meta.width ?? 0
  const sheetH = meta.height ?? 0
  if (sheetW < input.columns || sheetH < input.rows) {
    throw new Error(`Sprite Sheet 尺寸 (${sheetW}×${sheetH}) 小于行列数 (${input.columns}×${input.rows})。`)
  }
  const cellWidth = Math.floor(sheetW / input.columns)
  const cellHeight = Math.floor(sheetH / input.rows)
  const totalSlots = input.columns * input.rows
  const count = Math.min(totalSlots, Math.max(1, input.frameCount ?? totalSlots))

  const cells: Uint8Array[] = []
  for (let i = 0; i < count; i += 1) {
    const col = i % input.columns
    const row = Math.floor(i / input.columns)
    let cellPng: Uint8Array = Uint8Array.from(
      await sharp(input.imageBytes)
        .ensureAlpha()
        .extract({ left: col * cellWidth, top: row * cellHeight, width: cellWidth, height: cellHeight })
        .png()
        .toBuffer(),
    )
    if (input.removeBackground) {
      const processed = await postProcessGeneratedBitmap({
        rawBytes: cellPng,
        width: cellWidth,
        height: cellHeight,
        category: "decoration",
        transparent: true,
        scale9: "none",
        trimTransparent: false,
      })
      if (processed.ok) {
        cellPng = processed.result.pngBytes
      }
    }
    cells.push(cellPng)
  }
  return { cells, cellWidth, cellHeight }
}

export type MovieClipImportResult =
  | {
    ok: true
    action: "added" | "replaced"
    packageId: string
    revision: number
    resourceId: string
    uiUrl: string
    name: string
    fileName: string
    path: string
    width: number
    height: number
    frameCount: number
    uniqueTextureCount: number
    fps: number
    interval: number
    repeatDelay: number
    swing: boolean
    byteLength: number
    previewPngBytes?: Uint8Array<ArrayBuffer>
  }
  | { ok: false; error: { code: string; message: string } }

async function commitMovieClipJta(input: {
  runtime: OpenFairyGuiBackendRuntime
  sessionId: string
  expectedRevision: number
  packageId: string
  folderPath: string
  baseName: string
  jtaBytes: Uint8Array<ArrayBuffer>
  smoothing?: boolean
  conflictPolicy?: MovieClipConflictPolicy
  uniqueTextureCount?: number
  previewPngBytes?: Uint8Array<ArrayBuffer>
}): Promise<MovieClipImportResult> {
  const stateResult = input.runtime.readSessionState({
    sessionId: input.sessionId,
    expectedRevision: input.expectedRevision,
  })
  if (!stateResult.ok) return { ok: false, error: stateResult.error }
  const { project, revision } = stateResult.data
  const targetPkg = project.packages.find((pkg) => pkg.id === input.packageId)
  if (!targetPkg) {
    return { ok: false, error: { code: "movieclip_package_not_found", message: `目标包不存在：${input.packageId}` } }
  }

  let parsed
  let derived
  try {
    parsed = parseJta(input.jtaBytes)
    derived = deriveMovieClipModelFromJta(input.jtaBytes)
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "movieclip_invalid_jta",
        message: `无效的 .jta 文件：${error instanceof Error ? error.message : String(error)}`,
      },
    }
  }

  let fileName = `${input.baseName}.jta`
  const folderPath = normalizeFolderPath(input.folderPath, "/fx/")
  const existing = targetPkg.resources.find(
    (res): res is UamMovieClipResource =>
      res.kind === "movieClip"
      && normalizeFolderPath(res.path, "/") === folderPath
      && (res.fileName ?? `${res.name}.jta`).toLowerCase() === fileName.toLowerCase(),
  )

  const policy: MovieClipConflictPolicy = input.conflictPolicy ?? "replace"
  const operations: UamTransactionOperation[] = []
  let resourceId: string
  let action: "added" | "replaced"
  let finalName = input.baseName

  if (existing && policy === "replace") {
    resourceId = existing.id
    action = "replaced"
    finalName = existing.name
    fileName = existing.fileName ?? fileName
    operations.push({
      kind: "replaceResourceBytes",
      selector: { packageId: input.packageId, resourceId },
      sourceBytes: Uint8Array.from(input.jtaBytes),
    })
    if (input.smoothing !== undefined) {
      operations.push({
        kind: "setMovieClipResourceProps",
        selector: { packageId: input.packageId, resourceId },
        props: { smoothing: input.smoothing },
      })
    }
  } else {
    const usedIds = new Set(targetPkg.resources.map((res) => res.id))
    const takenSlots = new Set(
      targetPkg.resources
        .filter((res) => res.kind === "movieClip")
        .map((res) => `${normalizeFolderPath(res.path, "/")}::${(res.fileName ?? `${res.name}.jta`).toLowerCase()}`),
    )
    if (takenSlots.has(`${folderPath}::${fileName.toLowerCase()}`)) {
      for (let suffix = 2; suffix < 1000; suffix += 1) {
        const candidateName = `${input.baseName}_${suffix}`
        const candidateFile = `${candidateName}.jta`
        if (!takenSlots.has(`${folderPath}::${candidateFile.toLowerCase()}`)) {
          finalName = candidateName
          fileName = candidateFile
          break
        }
      }
    }
    let nextId = ""
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const candidate = generateId()
      if (!usedIds.has(candidate)) {
        nextId = candidate
        break
      }
    }
    if (!nextId) {
      return { ok: false, error: { code: "movieclip_id_exhausted", message: "无法生成唯一 MovieClip 资源 ID。" } }
    }
    resourceId = nextId
    action = "added"
    const resource: UamMovieClipResource = {
      kind: "movieClip",
      id: resourceId,
      name: finalName,
      path: folderPath,
      exported: true,
      favorite: false,
      branch: "",
      branchItemIds: [],
      fileName,
      dimensions: {
        width: derived.dimensions.width,
        height: derived.dimensions.height,
      },
      sourceBytes: Uint8Array.from(input.jtaBytes),
      movieClip: {
        interval: derived.interval,
        repeatDelay: derived.repeatDelay,
        swing: derived.swing,
        smoothing: input.smoothing ?? true,
        frames: derived.frames.map((frame) => ({
          rectX: frame.rectX,
          rectY: frame.rectY,
          rectWidth: frame.rectWidth,
          rectHeight: frame.rectHeight,
          addDelay: frame.addDelay,
          spriteId: "",
        })),
      },
    }
    operations.push({
      kind: "addResource",
      selector: { packageId: input.packageId },
      resource,
    })
  }

  const applied = await input.runtime.applyTransaction({
    sessionId: input.sessionId,
    expectedRevision: revision,
    operations,
  })
  if (!applied.ok) return { ok: false, error: applied.error }

  const previewPngBytes = input.previewPngBytes ?? (parsed.textures[0]?.raw ? Uint8Array.from(parsed.textures[0].raw) : undefined)
  return {
    ok: true,
    action,
    packageId: input.packageId,
    revision: applied.data.revision,
    resourceId,
    uiUrl: `ui://${input.packageId}${resourceId}`,
    name: finalName,
    fileName,
    path: folderPath,
    width: derived.dimensions.width,
    height: derived.dimensions.height,
    frameCount: derived.frames.length,
    uniqueTextureCount: input.uniqueTextureCount ?? parsed.textures.length,
    fps: parsed.fps,
    interval: derived.interval,
    repeatDelay: derived.repeatDelay,
    swing: derived.swing,
    byteLength: input.jtaBytes.byteLength,
    previewPngBytes,
  }
}

/**
 * Imports an existing `.jta`, a sequence of local frame images (`fx_01..08.png`),
 * or a grid Sprite Sheet into an unsaved FairyGUI Backend session as a `MovieClipResource`.
 */
export async function importMovieClipAsset(input: {
  runtime: OpenFairyGuiBackendRuntime
  sessionId: string
  expectedRevision: number
  packageId: string
  name?: string
  folderPath?: string
  jtaPath?: string
  jtaBytes?: Uint8Array
  framePaths?: string[]
  frameBuffers?: Array<{ name: string; bytes: Uint8Array }>
  spriteSheet?: {
    filePath?: string
    bytes?: Uint8Array
    columns: number
    rows: number
    frameCount?: number
    removeBackground?: boolean
  }
  width?: number
  height?: number
  fps?: number
  swing?: boolean
  repeatDelayMs?: number
  frameDelaysMs?: number[]
  trimTransparent?: boolean
  smoothing?: boolean
  sortByName?: boolean
  conflictPolicy?: MovieClipConflictPolicy
  dataDir?: string
}): Promise<MovieClipImportResult> {
  const folderPath = normalizeFolderPath(input.folderPath, "/fx/")

  // Mode A: Existing `.jta` binary file or buffer.
  if (input.jtaPath || input.jtaBytes) {
    let bytes: Uint8Array<ArrayBuffer>
    let inferredName: string
    if (input.jtaBytes) {
      bytes = Uint8Array.from(input.jtaBytes)
      inferredName = input.name?.trim() || "movieclip"
    } else {
      const resolved = path.resolve(input.jtaPath!)
      if (input.dataDir) {
        try {
          await assertNotPrivateMakerPath(resolved, input.dataDir)
        } catch (error) {
          return { ok: false, error: { code: "movieclip_path_forbidden", message: error instanceof Error ? error.message : String(error) } }
        }
      }
      let fileStat
      try {
        fileStat = await stat(resolved)
      } catch {
        return { ok: false, error: { code: "movieclip_file_not_found", message: `JTA 文件不存在：${input.jtaPath}` } }
      }
      if (!fileStat.isFile() || fileStat.size === 0 || fileStat.size > MAX_JTA_BYTES) {
        return { ok: false, error: { code: "movieclip_file_size_invalid", message: `JTA 文件为空或超过 16 MiB 上限：${input.jtaPath}` } }
      }
      bytes = Uint8Array.from(await readFile(resolved))
      inferredName = input.name?.trim() || path.basename(resolved, path.extname(resolved))
    }
    const baseName = sanitizeBaseName(inferredName)
    if (!baseName) {
      return { ok: false, error: { code: "movieclip_invalid_name", message: `MovieClip 名称非法：${inferredName}` } }
    }
    return commitMovieClipJta({
      runtime: input.runtime,
      sessionId: input.sessionId,
      expectedRevision: input.expectedRevision,
      packageId: input.packageId,
      folderPath,
      baseName,
      jtaBytes: bytes,
      smoothing: input.smoothing,
      conflictPolicy: input.conflictPolicy,
    })
  }

  // Mode B & C: Pack from sequence frames or sprite sheet.
  const rawFrames: Uint8Array[] = []
  let inferredBaseName = input.name?.trim() || ""
  let defaultWidth = input.width ?? 0
  let defaultHeight = input.height ?? 0

  if (input.spriteSheet) {
    const sheet = input.spriteSheet
    if (sheet.columns < 1 || sheet.columns > 32 || sheet.rows < 1 || sheet.rows > 32) {
      return { ok: false, error: { code: "movieclip_grid_invalid", message: "Sprite Sheet 行列数必须在 1–32 之间。" } }
    }
    let sheetBytes: Uint8Array
    if (sheet.bytes) {
      sheetBytes = Uint8Array.from(sheet.bytes)
      if (!inferredBaseName) inferredBaseName = "fx_sheet"
    } else if (sheet.filePath) {
      const resolved = path.resolve(sheet.filePath)
      if (input.dataDir) {
        try {
          await assertNotPrivateMakerPath(resolved, input.dataDir)
        } catch (error) {
          return { ok: false, error: { code: "movieclip_path_forbidden", message: error instanceof Error ? error.message : String(error) } }
        }
      }
      try {
        sheetBytes = Uint8Array.from(await readFile(resolved))
      } catch {
        return { ok: false, error: { code: "movieclip_file_not_found", message: `Sprite Sheet 图片不存在：${sheet.filePath}` } }
      }
      if (!inferredBaseName) inferredBaseName = path.basename(resolved, path.extname(resolved))
    } else {
      return { ok: false, error: { code: "movieclip_source_missing", message: "spriteSheet 必须提供 filePath 或图片字节。" } }
    }

    try {
      const sliced = await sliceSpriteSheetFrames({
        imageBytes: sheetBytes,
        columns: sheet.columns,
        rows: sheet.rows,
        frameCount: sheet.frameCount,
        removeBackground: sheet.removeBackground,
      })
      rawFrames.push(...sliced.cells)
      if (!defaultWidth) defaultWidth = sliced.cellWidth
      if (!defaultHeight) defaultHeight = sliced.cellHeight
    } catch (error) {
      return { ok: false, error: { code: "movieclip_slice_failed", message: error instanceof Error ? error.message : String(error) } }
    }
  } else if (input.frameBuffers && input.frameBuffers.length > 0) {
    const list = input.sortByName === false
      ? [...input.frameBuffers]
      : [...input.frameBuffers].sort((a, b) => naturalCompare(a.name, b.name))
    for (const item of list) rawFrames.push(Uint8Array.from(item.bytes))
    if (!inferredBaseName) {
      inferredBaseName = path.posix.basename(list[0]!.name, path.posix.extname(list[0]!.name)).replace(/[_-]?\d+$/, "") || "fx_sequence"
    }
  } else if (input.framePaths && input.framePaths.length > 0) {
    const sortedPaths = input.sortByName === false
      ? [...input.framePaths]
      : [...input.framePaths].sort((a, b) => naturalCompare(path.basename(a), path.basename(b)))
    for (const fp of sortedPaths) {
      const resolved = path.resolve(fp)
      const ext = path.extname(resolved).toLowerCase()
      if (!SUPPORTED_FRAME_IMAGE_EXTS.has(ext)) {
        return { ok: false, error: { code: "movieclip_frame_format_unsupported", message: `序列帧仅支持 PNG/JPG/WebP：${fp}` } }
      }
      if (input.dataDir) {
        try {
          await assertNotPrivateMakerPath(resolved, input.dataDir)
        } catch (error) {
          return { ok: false, error: { code: "movieclip_path_forbidden", message: error instanceof Error ? error.message : String(error) } }
        }
      }
      try {
        rawFrames.push(Uint8Array.from(await readFile(resolved)))
      } catch {
        return { ok: false, error: { code: "movieclip_file_not_found", message: `序列帧图片不存在：${fp}` } }
      }
    }
    if (!inferredBaseName) {
      const firstBase = path.basename(sortedPaths[0]!, path.extname(sortedPaths[0]!))
      inferredBaseName = firstBase.replace(/[_-]?\d+$/, "") || firstBase
    }
  } else {
    return { ok: false, error: { code: "movieclip_source_missing", message: "请提供 jtaPath、framePaths 或 spriteSheet。" } }
  }

  if (rawFrames.length === 0 || rawFrames.length > MAX_MOVIECLIP_FRAMES) {
    return { ok: false, error: { code: "movieclip_frame_count_invalid", message: `序列帧数量必须在 1–${MAX_MOVIECLIP_FRAMES} 帧之间。` } }
  }

  const baseName = sanitizeBaseName(inferredBaseName || "movieclip")
  if (!baseName) {
    return { ok: false, error: { code: "movieclip_invalid_name", message: `MovieClip 名称非法：${inferredBaseName}` } }
  }

  // Infer unified canvas bounds from max width/height across frames if not explicitly set.
  if (!defaultWidth || !defaultHeight) {
    let maxW = 0
    let maxH = 0
    for (const frameBytes of rawFrames) {
      const meta = await sharp(frameBytes).metadata()
      maxW = Math.max(maxW, meta.width ?? 0)
      maxH = Math.max(maxH, meta.height ?? 0)
    }
    defaultWidth = defaultWidth || maxW
    defaultHeight = defaultHeight || maxH
  }
  const boundsWidth = Math.max(MIN_FRAME_DIMENSION, Math.min(MAX_FRAME_DIMENSION, Math.round(defaultWidth)))
  const boundsHeight = Math.max(MIN_FRAME_DIMENSION, Math.min(MAX_FRAME_DIMENSION, Math.round(defaultHeight)))

  const fps = Math.max(1, Math.min(60, Math.round(input.fps ?? 12)))
  const msPerFrame = 1000 / fps
  const repeatDelayTicks = Math.max(0, Math.min(255, Math.round((input.repeatDelayMs ?? 0) / msPerFrame)))
  const trimTransparent = input.trimTransparent ?? true

  const jtaFrames: JtaEncodeFrame[] = []
  let firstPreview: Uint8Array<ArrayBuffer> | undefined
  for (let i = 0; i < rawFrames.length; i += 1) {
    const extraMs = input.frameDelaysMs?.[i] ?? 0
    const delayTicks = Math.max(0, Math.round(extraMs / msPerFrame))
    const packed = await trimFrameToJtaEntry(rawFrames[i]!, boundsWidth, boundsHeight, trimTransparent, delayTicks)
    jtaFrames.push(packed.frame)
    if (!firstPreview) firstPreview = packed.previewPng
  }

  const { jtaBytes, uniqueTextureCount } = encodeJta({
    fps,
    boundsWidth,
    boundsHeight,
    speed: 1,
    repeatDelay: repeatDelayTicks,
    swing: Boolean(input.swing),
    frames: jtaFrames,
  })

  return commitMovieClipJta({
    runtime: input.runtime,
    sessionId: input.sessionId,
    expectedRevision: input.expectedRevision,
    packageId: input.packageId,
    folderPath,
    baseName,
    jtaBytes,
    smoothing: input.smoothing,
    conflictPolicy: input.conflictPolicy,
    uniqueTextureCount,
    previewPngBytes: firstPreview,
  })
}

/**
 * Builds a FairyGUI `.jta` `MovieClipResource` directly from multi-frame constrained SVGs
 * (ideal for agent-authored UI effects: sheen sweeps, sparkles, pulsing rings, coin spins).
 */
export async function buildMovieClipAsset(input: {
  runtime: OpenFairyGuiBackendRuntime
  sessionId: string
  expectedRevision: number
  packageId: string
  name: string
  folderPath?: string
  svgFrames: string[]
  width: number
  height: number
  fps?: number
  swing?: boolean
  repeatDelayMs?: number
  frameDelaysMs?: number[]
  trimTransparent?: boolean
  smoothing?: boolean
  conflictPolicy?: MovieClipConflictPolicy
}): Promise<MovieClipImportResult> {
  if (input.svgFrames.length === 0 || input.svgFrames.length > MAX_MOVIECLIP_FRAMES) {
    return {
      ok: false,
      error: { code: "movieclip_frame_count_invalid", message: `SVG 序列帧数量必须在 1–${MAX_MOVIECLIP_FRAMES} 帧之间。` },
    }
  }
  if (
    !Number.isInteger(input.width)
    || !Number.isInteger(input.height)
    || input.width < MIN_FRAME_DIMENSION
    || input.height < MIN_FRAME_DIMENSION
    || input.width > MAX_FRAME_DIMENSION
    || input.height > MAX_FRAME_DIMENSION
  ) {
    return {
      ok: false,
      error: { code: "movieclip_invalid_dimensions", message: `序列帧尺寸必须在 ${MIN_FRAME_DIMENSION}–${MAX_FRAME_DIMENSION} 像素之间。` },
    }
  }
  const baseName = sanitizeBaseName(input.name)
  if (!baseName) {
    return { ok: false, error: { code: "movieclip_invalid_name", message: `MovieClip 名称非法：${input.name}` } }
  }

  const rasterWidth = Math.max(16, input.width)
  const rasterHeight = Math.max(16, input.height)
  const frameBuffers: Array<{ name: string; bytes: Uint8Array }> = []

  for (let i = 0; i < input.svgFrames.length; i += 1) {
    const rasterized = await rasterizeSvgAsset({
      svg: input.svgFrames[i]!,
      width: rasterWidth,
      height: rasterHeight,
      category: "decoration",
      scale9: "none",
      trimTransparent: false,
    })
    if (!rasterized.ok) {
      return {
        ok: false,
        error: {
          code: rasterized.error.code,
          message: `第 ${i + 1} 帧 SVG 光栅化失败：${rasterized.error.message}`,
        },
      }
    }
    frameBuffers.push({
      name: `frame_${String(i + 1).padStart(3, "0")}.png`,
      bytes: rasterized.pngBytes,
    })
  }

  return importMovieClipAsset({
    runtime: input.runtime,
    sessionId: input.sessionId,
    expectedRevision: input.expectedRevision,
    packageId: input.packageId,
    name: baseName,
    folderPath: input.folderPath ?? "/ai_generated/fx/",
    frameBuffers,
    width: input.width,
    height: input.height,
    fps: input.fps ?? 12,
    swing: input.swing,
    repeatDelayMs: input.repeatDelayMs,
    frameDelaysMs: input.frameDelaysMs,
    trimTransparent: input.trimTransparent ?? true,
    smoothing: input.smoothing,
    sortByName: false,
    conflictPolicy: input.conflictPolicy,
  })
}
