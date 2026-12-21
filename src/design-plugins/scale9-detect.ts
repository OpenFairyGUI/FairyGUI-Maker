import sharp from "sharp"

export type Scale9Rect = [x: number, y: number, width: number, height: number]

const MIN_DIMENSION = 24
const MIN_BORDER = 4
const MIN_STRETCH_SPAN = 6
const CHANNEL_TOLERANCE = 3

function pixelsClose(
  data: Uint8Array,
  offsetA: number,
  offsetB: number,
): boolean {
  const alphaA = data[offsetA + 3]!
  const alphaB = data[offsetB + 3]!
  if (Math.abs(alphaA - alphaB) > CHANNEL_TOLERANCE) return false
  if (alphaA <= CHANNEL_TOLERANCE && alphaB <= CHANNEL_TOLERANCE) return true
  return (
    Math.abs(data[offsetA]! - data[offsetB]!) <= CHANNEL_TOLERANCE
    && Math.abs(data[offsetA + 1]! - data[offsetB + 1]!) <= CHANNEL_TOLERANCE
    && Math.abs(data[offsetA + 2]! - data[offsetB + 2]!) <= CHANNEL_TOLERANCE
  )
}

function columnsMatch(
  data: Uint8Array,
  width: number,
  height: number,
  colA: number,
  colB: number,
  stride = 1,
): boolean {
  const rowStep = Math.max(1, stride)
  let checked = 0
  let mismatched = 0
  for (let y = 0; y < height; y += rowStep) {
    checked += 1
    const offsetA = (y * width + colA) * 4
    const offsetB = (y * width + colB) * 4
    if (!pixelsClose(data, offsetA, offsetB)) {
      mismatched += 1
      if (mismatched > Math.max(1, Math.floor(checked * 0.02))) return false
    }
  }
  return checked > 0
}

function rowsMatch(
  data: Uint8Array,
  width: number,
  rowA: number,
  rowB: number,
  stride = 1,
): boolean {
  const colStep = Math.max(1, stride)
  let checked = 0
  let mismatched = 0
  for (let x = 0; x < width; x += colStep) {
    checked += 1
    const offsetA = (rowA * width + x) * 4
    const offsetB = (rowB * width + x) * 4
    if (!pixelsClose(data, offsetA, offsetB)) {
      mismatched += 1
      if (mismatched > Math.max(1, Math.floor(checked * 0.02))) return false
    }
  }
  return checked > 0
}

function longestRepeatRun(length: number, compareAdjacent: (index: number) => boolean): { start: number; end: number } | null {
  let bestStart = -1
  let bestEnd = -1
  let runStart = -1
  for (let i = MIN_BORDER; i < length - MIN_BORDER; i += 1) {
    if (compareAdjacent(i)) {
      if (runStart === -1) runStart = i
      const runEnd = i + 1
      if (runEnd - runStart > bestEnd - bestStart) {
        bestStart = runStart
        bestEnd = runEnd
      }
    } else {
      runStart = -1
    }
  }
  if (bestStart === -1 || bestEnd - bestStart < MIN_STRETCH_SPAN) return null
  return { start: bestStart, end: bestEnd }
}

/**
 * Pure RGBA heuristic for rectangular UI panels/buttons with repeatable interior strips.
 * Returns FairyGUI `[x, y, width, height]` center slice or `null` when unsuitable for 9-slice.
 */
export function detectScale9GridFromRgba(
  data: Uint8Array,
  width: number,
  height: number,
): Scale9Rect | null {
  if (width < MIN_DIMENSION || height < MIN_DIMENSION) return null
  if (data.byteLength < width * height * 4) return null

  // Reject near-empty images where interior is completely transparent.
  let opaqueCount = 0
  const sampleStep = Math.max(1, Math.floor(Math.sqrt((width * height) / 4096)))
  let sampled = 0
  for (let y = 0; y < height; y += sampleStep) {
    for (let x = 0; x < width; x += sampleStep) {
      sampled += 1
      if (data[(y * width + x) * 4 + 3]! > 16) opaqueCount += 1
    }
  }
  if (sampled === 0 || opaqueCount / sampled < 0.25) return null

  const rowStride = height > 256 ? 2 : 1
  const colStride = width > 256 ? 2 : 1
  const hRun = longestRepeatRun(width, (x) => columnsMatch(data, width, height, x, x + 1, rowStride))
  const vRun = longestRepeatRun(height, (y) => rowsMatch(data, width, y, y + 1, colStride))
  if (!hRun || !vRun) return null

  // Require meaningful corners/edges on both axes (otherwise a solid color block needs no 9-slice).
  const isUniformHorizontal = hRun.start === MIN_BORDER && hRun.end === width - MIN_BORDER
  const isUniformVertical = vRun.start === MIN_BORDER && vRun.end === height - MIN_BORDER
  if (isUniformHorizontal && isUniformVertical) {
    const firstCorner = 0
    const center = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4
    if (pixelsClose(data, firstCorner, center)) return null
  }

  const gridX = Math.max(1, hRun.start)
  const gridY = Math.max(1, vRun.start)
  const gridW = Math.min(width - gridX - 1, hRun.end - gridX)
  const gridH = Math.min(height - gridY - 1, vRun.end - gridY)
  if (gridW < MIN_STRETCH_SPAN || gridH < MIN_STRETCH_SPAN) return null
  if (gridX + gridW >= width || gridY + gridH >= height) return null
  return [gridX, gridY, gridW, gridH]
}

export async function inspectPngForHandoff(bytes: Uint8Array, detectScale9: boolean): Promise<{
  width: number | null
  height: number | null
  hasAlpha: boolean
  suggestedScale9Grid: Scale9Rect | null
}> {
  try {
    const image = sharp(bytes)
    const meta = await image.metadata()
    const width = meta.width ?? null
    const height = meta.height ?? null
    const hasAlpha = meta.hasAlpha === true
    if (!detectScale9 || !width || !height || width < MIN_DIMENSION || height < MIN_DIMENSION || width > 2048 || height > 2048) {
      return { width, height, hasAlpha, suggestedScale9Grid: null }
    }
    const { data, info } = await image.ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    const suggestedScale9Grid = detectScale9GridFromRgba(data, info.width, info.height)
    return { width: info.width, height: info.height, hasAlpha, suggestedScale9Grid }
  } catch {
    return { width: null, height: null, hasAlpha: true, suggestedScale9Grid: null }
  }
}
