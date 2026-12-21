import type { AdjustmentLayer, BlendMode, Color, LayerMaskData, PixelData, UnitsValue } from "ag-psd"

export interface RgbaSurface {
  left: number
  top: number
  width: number
  height: number
  /** Unpremultiplied 8-bit sRGB RGBA bytes (length === width * height * 4). */
  data: Uint8ClampedArray
}

export interface RgbColor {
  r: number
  g: number
  b: number
  a: number
}

export const SUPPORTED_BLEND_MODES = new Set<string>([
  "pass through",
  "normal",
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
  "color dodge",
  "color burn",
  "linear dodge",
  "linear burn",
  "hard light",
  "soft light",
  "difference",
  "exclusion",
  "hue",
  "saturation",
  "color",
  "luminosity",
])

export function clampByte(v: number): number {
  if (v <= 0) return 0
  if (v >= 255) return 255
  return Math.round(v)
}

export function clamp01(v: number): number {
  if (v <= 0) return 0
  if (v >= 1) return 1
  return v
}

export function unitsToPx(value: UnitsValue | number | undefined, fallback = 0, dpi = 72): number {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (!value || typeof value !== "object" || !Number.isFinite(value.value)) return fallback
  switch (value.units) {
    case "Points":
      return (value.value * dpi) / 72
    case "Inches":
      return value.value * dpi
    case "Centimeters":
      return (value.value * dpi) / 2.54
    case "Millimeters":
      return (value.value * dpi) / 25.4
    case "Picas":
      return (value.value * dpi) / 6
    default:
      return value.value
  }
}

export function colorToRgba(color: Color | undefined, fallback: RgbColor = { r: 0, g: 0, b: 0, a: 255 }): RgbColor {
  if (!color || typeof color !== "object") return { ...fallback }
  if ("r" in color && "g" in color && "b" in color) {
    const a = "a" in color && typeof color.a === "number" ? clampByte(color.a <= 1 ? color.a * 255 : color.a) : 255
    return { r: clampByte(color.r), g: clampByte(color.g), b: clampByte(color.b), a }
  }
  if ("fr" in color && "fg" in color && "fb" in color) {
    return { r: clampByte(color.fr * 255), g: clampByte(color.fg * 255), b: clampByte(color.fb * 255), a: 255 }
  }
  if ("h" in color && "s" in color && "b" in color) {
    const h = (((color.h % 360) + 360) % 360) / 60
    const s = clamp01(color.s > 1 ? color.s / 100 : color.s)
    const v = clamp01(color.b > 1 ? color.b / 100 : color.b)
    const c = v * s
    const x = c * (1 - Math.abs((h % 2) - 1))
    const m = v - c
    let r = 0
    let g = 0
    let b = 0
    if (h < 1) { r = c; g = x }
    else if (h < 2) { r = x; g = c }
    else if (h < 3) { g = c; b = x }
    else if (h < 4) { g = x; b = c }
    else if (h < 5) { r = x; b = c }
    else { r = c; b = x }
    return { r: clampByte((r + m) * 255), g: clampByte((g + m) * 255), b: clampByte((b + m) * 255), a: 255 }
  }
  if ("c" in color && "m" in color && "y" in color && "k" in color) {
    const c = clamp01(color.c > 1 ? color.c / 255 : color.c)
    const m = clamp01(color.m > 1 ? color.m / 255 : color.m)
    const y = clamp01(color.y > 1 ? color.y / 255 : color.y)
    const k = clamp01(color.k > 1 ? color.k / 255 : color.k)
    return {
      r: clampByte(255 * (1 - c) * (1 - k)),
      g: clampByte(255 * (1 - m) * (1 - k)),
      b: clampByte(255 * (1 - y) * (1 - k)),
      a: 255,
    }
  }
  if ("k" in color) {
    const gray = clampByte(color.k > 1 ? color.k : color.k * 255)
    return { r: gray, g: gray, b: gray, a: 255 }
  }
  if ("l" in color && "a" in color && "b" in color) {
    // Approximate CIE Lab -> sRGB for spot colors.
    const y = (color.l + 16) / 116
    const x = color.a / 500 + y
    const z = y - color.b / 200
    const fn = (t: number) => (t * t * t > 0.008856 ? t * t * t : (t - 16 / 116) / 7.787)
    const X = 0.95047 * fn(x)
    const Y = 1.0 * fn(y)
    const Z = 1.08883 * fn(z)
    const lin = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(Math.max(0, v), 1 / 2.4) - 0.055)
    return {
      r: clampByte(lin(3.2406 * X - 1.5372 * Y - 0.4986 * Z) * 255),
      g: clampByte(lin(-0.9689 * X + 1.8758 * Y + 0.0415 * Z) * 255),
      b: clampByte(lin(0.0557 * X - 0.2040 * Y + 1.0570 * Z) * 255),
      a: 255,
    }
  }
  return { ...fallback }
}

export function rgbaToHex(c: RgbColor): string {
  return `#${[c.r, c.g, c.b].map((v) => clampByte(v).toString(16).padStart(2, "0")).join("")}`
}

export function createSurface(left: number, top: number, width: number, height: number): RgbaSurface {
  const w = Math.max(0, Math.round(width))
  const h = Math.max(0, Math.round(height))
  return {
    left: Math.round(left),
    top: Math.round(top),
    width: w,
    height: h,
    data: new Uint8ClampedArray(w * h * 4),
  }
}

export function cloneSurface(src: RgbaSurface): RgbaSurface {
  return {
    left: src.left,
    top: src.top,
    width: src.width,
    height: src.height,
    data: new Uint8ClampedArray(src.data),
  }
}

export function surfaceFromPixelData(pixelData: PixelData, left: number, top: number): RgbaSurface {
  const { width, height, data } = pixelData
  let rgba: Uint8ClampedArray
  if (data instanceof Uint16Array) {
    rgba = Uint8ClampedArray.from(data, (v) => Math.round(v / 257))
  } else if (data instanceof Float32Array) {
    rgba = Uint8ClampedArray.from(data, (v) => Math.round(clamp01(v) * 255))
  } else {
    rgba = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength)
    rgba = new Uint8ClampedArray(rgba)
  }
  return {
    left: Math.round(left),
    top: Math.round(top),
    width,
    height,
    data: rgba,
  }
}

export function expandSurface(src: RgbaSurface, padLeft: number, padTop: number, padRight: number, padBottom: number): RgbaSurface {
  const pl = Math.max(0, Math.ceil(padLeft))
  const pt = Math.max(0, Math.ceil(padTop))
  const pr = Math.max(0, Math.ceil(padRight))
  const pb = Math.max(0, Math.ceil(padBottom))
  if (pl === 0 && pt === 0 && pr === 0 && pb === 0) return cloneSurface(src)
  const dst = createSurface(src.left - pl, src.top - pt, src.width + pl + pr, src.height + pt + pb)
  const rowBytes = src.width * 4
  for (let y = 0; y < src.height; y += 1) {
    const srcOff = y * rowBytes
    const dstOff = ((y + pt) * dst.width + pl) * 4
    dst.data.set(src.data.subarray(srcOff, srcOff + rowBytes), dstOff)
  }
  return dst
}

// --- Photoshop non-separable HSL helpers (W3C Compositing & Blending spec) ---
function lum(r: number, g: number, b: number): number {
  return 0.3 * r + 0.59 * g + 0.11 * b
}

function sat(r: number, g: number, b: number): number {
  return Math.max(r, g, b) - Math.min(r, g, b)
}

function clipColor(r: number, g: number, b: number): [number, number, number] {
  const l = lum(r, g, b)
  const n = Math.min(r, g, b)
  const x = Math.max(r, g, b)
  if (n < 0) {
    const d = l - n
    if (d > 1e-6) {
      r = l + ((r - l) * l) / d
      g = l + ((g - l) * l) / d
      b = l + ((b - l) * l) / d
    }
  }
  if (x > 1) {
    const d = x - l
    if (d > 1e-6) {
      r = l + ((r - l) * (1 - l)) / d
      g = l + ((g - l) * (1 - l)) / d
      b = l + ((b - l) * (1 - l)) / d
    }
  }
  return [clamp01(r), clamp01(g), clamp01(b)]
}

function setLum(r: number, g: number, b: number, l: number): [number, number, number] {
  const d = l - lum(r, g, b)
  return clipColor(r + d, g + d, b + d)
}

function setSat(r: number, g: number, b: number, s: number): [number, number, number] {
  const channels: [number, number, number] = [r, g, b]
  const indices = [0, 1, 2].sort((a, bIdx) => channels[a]! - channels[bIdx]!)
  const minI = indices[0]!
  const midI = indices[1]!
  const maxI = indices[2]!
  const out: [number, number, number] = [0, 0, 0]
  if (channels[maxI]! > channels[minI]!) {
    out[midI] = ((channels[midI]! - channels[minI]!) * s) / (channels[maxI]! - channels[minI]!)
    out[maxI] = s
  } else {
    out[midI] = 0
    out[maxI] = 0
  }
  out[minI] = 0
  return out
}

function blendChannel(mode: string, cb: number, cs: number): number {
  switch (mode) {
    case "multiply":
      return cb * cs
    case "screen":
      return cb + cs - cb * cs
    case "overlay":
      return cb <= 0.5 ? 2 * cb * cs : 1 - 2 * (1 - cb) * (1 - cs)
    case "darken":
      return Math.min(cb, cs)
    case "lighten":
      return Math.max(cb, cs)
    case "color dodge":
      if (cb === 0) return 0
      if (cs >= 1) return 1
      return Math.min(1, cb / (1 - cs))
    case "color burn":
      if (cb >= 1) return 1
      if (cs <= 0) return 0
      return 1 - Math.min(1, (1 - cb) / cs)
    case "linear dodge":
      return Math.min(1, cb + cs)
    case "linear burn":
      return Math.max(0, cb + cs - 1)
    case "hard light":
      return cs <= 0.5 ? 2 * cb * cs : 1 - 2 * (1 - cb) * (1 - cs)
    case "soft light": {
      if (cs <= 0.5) {
        return cb - (1 - 2 * cs) * cb * (1 - cb)
      }
      const d = cb <= 0.25 ? ((16 * cb - 12) * cb + 4) * cb : Math.sqrt(cb)
      return cb + (2 * cs - 1) * (d - cb)
    }
    case "difference":
      return Math.abs(cb - cs)
    case "exclusion":
      return cb + cs - 2 * cb * cs
    default:
      return cs
  }
}

export function blendRgb(
  mode: BlendMode | string | undefined,
  br: number,
  bg: number,
  bb: number,
  sr: number,
  sg: number,
  sb: number,
): [number, number, number] {
  const m = (mode ?? "normal").toLowerCase()
  if (m === "normal" || m === "pass through") return [sr, sg, sb]
  if (m === "hue") {
    const [r, g, b] = setSat(sr, sg, sb, sat(br, bg, bb))
    return setLum(r, g, b, lum(br, bg, bb))
  }
  if (m === "saturation") {
    const [r, g, b] = setSat(br, bg, bb, sat(sr, sg, sb))
    return setLum(r, g, b, lum(br, bg, bb))
  }
  if (m === "color") {
    return setLum(sr, sg, sb, lum(br, bg, bb))
  }
  if (m === "luminosity") {
    return setLum(br, bg, bb, lum(sr, sg, sb))
  }
  return [
    blendChannel(m, br, sr),
    blendChannel(m, bg, sg),
    blendChannel(m, bb, sb),
  ]
}

/**
 * Composites `src` onto `dst` in document coordinates using exact Photoshop blend modes.
 * `atop: true` clips `src` to `dst`'s existing alpha (used for Clipping Mask chains and interior effects).
 */
export function compositeSurface(
  dst: RgbaSurface,
  src: RgbaSurface,
  options: {
    blendMode?: BlendMode | string
    opacity?: number
    atop?: boolean
    clipAlpha?: Uint8Array
  } = {},
): void {
  const opacity = clamp01(options.opacity ?? 1)
  if (opacity <= 0 || src.width <= 0 || src.height <= 0 || dst.width <= 0 || dst.height <= 0) return

  const x0 = Math.max(dst.left, src.left)
  const y0 = Math.max(dst.top, src.top)
  const x1 = Math.min(dst.left + dst.width, src.left + src.width)
  const y1 = Math.min(dst.top + dst.height, src.top + src.height)
  if (x1 <= x0 || y1 <= y0) return

  const mode = (options.blendMode ?? "normal").toLowerCase()
  const isNormal = mode === "normal" || mode === "pass through"
  const atop = options.atop === true
  const clipAlpha = options.clipAlpha

  for (let y = y0; y < y1; y += 1) {
    const dy = y - dst.top
    const sy = y - src.top
    for (let x = x0; x < x1; x += 1) {
      const dx = x - dst.left
      const sx = x - src.left
      const sOff = (sy * src.width + sx) * 4
      const dPix = dy * dst.width + dx
      const dOff = dPix * 4

      let sa = (src.data[sOff + 3]! / 255) * opacity
      if (clipAlpha) {
        sa *= clipAlpha[dPix]! / 255
      }
      if (sa <= 0) continue

      const ba = dst.data[dOff + 3]! / 255
      if (atop && ba <= 0) continue

      const sr = src.data[sOff]! / 255
      const sg = src.data[sOff + 1]! / 255
      const sb = src.data[sOff + 2]! / 255

      if (ba <= 0) {
        dst.data[dOff] = clampByte(sr * 255)
        dst.data[dOff + 1] = clampByte(sg * 255)
        dst.data[dOff + 2] = clampByte(sb * 255)
        dst.data[dOff + 3] = clampByte(sa * 255)
        continue
      }

      const br = dst.data[dOff]! / 255
      const bg = dst.data[dOff + 1]! / 255
      const bb = dst.data[dOff + 2]! / 255

      const [blendedR, blendedG, blendedB] = isNormal ? [sr, sg, sb] : blendRgb(mode, br, bg, bb, sr, sg, sb)

      if (atop) {
        // Source-atop keeps destination alpha `ba` unchanged and blends within it.
        const outR = (1 - sa) * br + sa * blendedR
        const outG = (1 - sa) * bg + sa * blendedG
        const outB = (1 - sa) * bb + sa * blendedB
        dst.data[dOff] = clampByte(outR * 255)
        dst.data[dOff + 1] = clampByte(outG * 255)
        dst.data[dOff + 2] = clampByte(outB * 255)
      } else {
        const outA = sa + ba * (1 - sa)
        if (outA <= 1e-6) continue
        const csR = (1 - ba) * sr + ba * blendedR
        const csG = (1 - ba) * sg + ba * blendedG
        const csB = (1 - ba) * sb + ba * blendedB
        const outR = (sa * csR + ba * (1 - sa) * br) / outA
        const outG = (sa * csG + ba * (1 - sa) * bg) / outA
        const outB = (sa * csB + ba * (1 - sa) * bb) / outA
        dst.data[dOff] = clampByte(outR * 255)
        dst.data[dOff + 1] = clampByte(outG * 255)
        dst.data[dOff + 2] = clampByte(outB * 255)
        dst.data[dOff + 3] = clampByte(outA * 255)
      }
    }
  }
}

export function scaleSurfaceAlpha(surface: RgbaSurface, factor: number): void {
  const f = clamp01(factor)
  if (f >= 0.9999) return
  const d = surface.data
  if (f <= 0) {
    for (let i = 3; i < d.length; i += 4) d[i] = 0
    return
  }
  for (let i = 3; i < d.length; i += 4) {
    d[i] = Math.round(d[i]! * f)
  }
}

export function extractAlphaChannel(surface: RgbaSurface): Uint8Array {
  const out = new Uint8Array(surface.width * surface.height)
  for (let i = 0; i < out.length; i += 1) {
    out[i] = surface.data[i * 4 + 3]!
  }
  return out
}

/**
 * Separable 1D Gaussian blur on a single-channel alpha map (0..255).
 * Deterministic across platforms and fast for radii up to ~128px.
 */
export function gaussianBlurAlpha(src: Uint8Array, width: number, height: number, radiusPx: number): Uint8Array<ArrayBuffer> {
  const r = Math.min(128, Math.max(0, Math.round(radiusPx)))
  if (r <= 0 || width <= 0 || height <= 0) return Uint8Array.from(src)
  const sigma = Math.max(0.5, r / 2.2)
  const kernelSize = r * 2 + 1
  const kernel = new Float32Array(kernelSize)
  let sum = 0
  for (let i = -r; i <= r; i += 1) {
    const val = Math.exp(-(i * i) / (2 * sigma * sigma))
    kernel[i + r] = val
    sum += val
  }
  for (let i = 0; i < kernelSize; i += 1) kernel[i] = kernel[i]! / sum

  const horiz = new Float32Array(width * height)
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width
    for (let x = 0; x < width; x += 1) {
      let acc = 0
      for (let k = -r; k <= r; k += 1) {
        const sx = x + k
        if (sx >= 0 && sx < width) {
          acc += src[rowOff + sx]! * kernel[k + r]!
        }
      }
      horiz[rowOff + x] = acc
    }
  }

  const out = new Uint8Array(width * height)
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width
    for (let x = 0; x < width; x += 1) {
      let acc = 0
      for (let k = -r; k <= r; k += 1) {
        const sy = y + k
        if (sy >= 0 && sy < height) {
          acc += horiz[sy * width + x]! * kernel[k + r]!
        }
      }
      out[rowOff + x] = clampByte(acc)
    }
  }
  return out
}

// --- O(W*H) Exact 2D Euclidean Distance Transform (Felzenszwalb & Huttenlocher) ---
const INF_DIST = 1e20

function edt1d(f: Float32Array, n: number, d: Float32Array, v: Int32Array, z: Float32Array): void {
  let k = 0
  v[0] = 0
  z[0] = -INF_DIST
  z[1] = INF_DIST
  for (let q = 1; q < n; q += 1) {
    let s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!)
    while (s <= z[k]!) {
      k -= 1
      s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!)
    }
    k += 1
    v[k] = q
    z[k] = s
    z[k + 1] = INF_DIST
  }
  k = 0
  for (let q = 0; q < n; q += 1) {
    while (z[k + 1]! < q) k += 1
    const diff = q - v[k]!
    d[q] = diff * diff + f[v[k]!]!
  }
}

/**
 * Computes exact Euclidean distance from every pixel to the nearest pixel matching `predicate`.
 * Runs in O(W*H) regardless of stroke/choke radius.
 */
export function euclideanDistanceField(
  alpha: Uint8Array,
  width: number,
  height: number,
  targetInside: boolean,
): Float32Array {
  const size = width * height
  const grid = new Float32Array(size)
  for (let i = 0; i < size; i += 1) {
    const isOpaque = alpha[i]! >= 128
    grid[i] = (targetInside ? isOpaque : !isOpaque) ? 0 : INF_DIST
  }

  const maxDim = Math.max(width, height)
  const f = new Float32Array(maxDim)
  const d = new Float32Array(maxDim)
  const v = new Int32Array(maxDim)
  const z = new Float32Array(maxDim + 1)

  // Columns
  for (let x = 0; x < width; x += 1) {
    for (let y = 0; y < height; y += 1) f[y] = grid[y * width + x]!
    edt1d(f, height, d, v, z)
    for (let y = 0; y < height; y += 1) grid[y * width + x] = d[y]!
  }
  // Rows
  for (let y = 0; y < height; y += 1) {
    const off = y * width
    for (let x = 0; x < width; x += 1) f[x] = grid[off + x]!
    edt1d(f, width, d, v, z)
    for (let x = 0; x < width; x += 1) grid[off + x] = Math.sqrt(Math.max(0, d[x]!))
  }
  return grid
}

/**
 * Applies a PSD raster layer mask (`layer.mask` or `layer.realMask`) directly onto `surface`.
 */
export function applyLayerMask(surface: RgbaSurface, mask: LayerMaskData | undefined): boolean {
  if (!mask || mask.disabled) return false
  const maskImage = mask.imageData
  const defaultColor = mask.defaultColor ?? 255
  const density = clamp01(mask.userMaskDensity ?? 1)
  const feather = Math.max(0, mask.userMaskFeather ?? 0)
  const maskLeft = Math.round(mask.left ?? 0)
  const maskTop = Math.round(mask.top ?? 0)
  const maskW = maskImage?.width ?? 0
  const maskH = maskImage?.height ?? 0

  // Build mask alpha aligned to `surface` bounds so feathering works across mask boundaries too.
  let alignedMask = new Uint8Array(surface.width * surface.height)
  alignedMask.fill(clampByte(defaultColor))

  if (maskImage && maskW > 0 && maskH > 0) {
    const raw = maskImage.data
    const isRgba = raw.length === maskW * maskH * 4
    const isGray = raw.length === maskW * maskH
    if (isRgba || isGray) {
      const x0 = Math.max(surface.left, maskLeft)
      const y0 = Math.max(surface.top, maskTop)
      const x1 = Math.min(surface.left + surface.width, maskLeft + maskW)
      const y1 = Math.min(surface.top + surface.height, maskTop + maskH)
      for (let y = y0; y < y1; y += 1) {
        const sy = y - surface.top
        const my = y - maskTop
        for (let x = x0; x < x1; x += 1) {
          const sx = x - surface.left
          const mx = x - maskLeft
          const rawVal = isRgba ? raw[(my * maskW + mx) * 4]! : raw[my * maskW + mx]!
          const byteVal = raw instanceof Uint16Array
            ? Math.round(rawVal / 257)
            : raw instanceof Float32Array
              ? Math.round(clamp01(rawVal) * 255)
              : rawVal
          alignedMask[sy * surface.width + sx] = clampByte(byteVal)
        }
      }
    }
  }

  if (feather > 0.5) {
    alignedMask = gaussianBlurAlpha(alignedMask, surface.width, surface.height, feather)
  }

  for (let i = 0; i < alignedMask.length; i += 1) {
    const m = alignedMask[i]! / 255
    // Photoshop mask density blends between full visibility (1) and mask value `m`.
    const effective = 1 - density + density * m
    const aOff = i * 4 + 3
    surface.data[aOff] = clampByte(surface.data[aOff]! * effective)
  }
  return true
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0)
  else if (max === g) h = (b - r) / d + 2
  else h = (r - g) / d + 4
  return [h / 6, s, l]
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  h = ((h % 1) + 1) % 1
  if (s === 0) return [l, l, l]
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  const hue2rgb = (t: number) => {
    t = ((t % 1) + 1) % 1
    if (t < 1 / 6) return p + (q - p) * 6 * t
    if (t < 1 / 2) return q
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
    return p
  }
  return [hue2rgb(h + 1 / 3), hue2rgb(h), hue2rgb(h - 1 / 3)]
}

/**
 * Tier 2 support for common clipped adjustment layers acting on a single composited base.
 * Returns `true` when applied accurately, `false` when unsupported (caller emits diagnostic).
 */
export function applyAdjustmentToSurface(surface: RgbaSurface, adjustment: AdjustmentLayer, opacity = 1): boolean {
  const alpha = clamp01(opacity)
  if (alpha <= 0) return true
  const d = surface.data

  const blendInto = (idx: number, nr: number, ng: number, nb: number) => {
    d[idx] = clampByte(d[idx]! * (1 - alpha) + nr * alpha)
    d[idx + 1] = clampByte(d[idx + 1]! * (1 - alpha) + ng * alpha)
    d[idx + 2] = clampByte(d[idx + 2]! * (1 - alpha) + nb * alpha)
  }

  switch (adjustment.type) {
    case "invert": {
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3]! === 0) continue
        blendInto(i, 255 - d[i]!, 255 - d[i + 1]!, 255 - d[i + 2]!)
      }
      return true
    }
    case "brightness/contrast": {
      const bShift = ((adjustment.brightness ?? 0) / 100) * 128
      const cFactor = Math.pow((100 + (adjustment.contrast ?? 0)) / 100, 2)
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3]! === 0) continue
        const nr = clampByte(((d[i]! - 128) * cFactor + 128) + bShift)
        const ng = clampByte(((d[i + 1]! - 128) * cFactor + 128) + bShift)
        const nb = clampByte(((d[i + 2]! - 128) * cFactor + 128) + bShift)
        blendInto(i, nr, ng, nb)
      }
      return true
    }
    case "hue/saturation": {
      const master = adjustment.master
      if (!master) return true
      const dh = (master.hue ?? 0) / 360
      const ds = (master.saturation ?? 0) / 100
      const dl = (master.lightness ?? 0) / 100
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3]! === 0) continue
        const [h, s, l] = rgbToHsl(d[i]! / 255, d[i + 1]! / 255, d[i + 2]! / 255)
        const ns = clamp01(s + ds)
        const nl = clamp01(l + dl)
        const [nr, ng, nb] = hslToRgb(h + dh, ns, nl)
        blendInto(i, nr * 255, ng * 255, nb * 255)
      }
      return true
    }
    case "levels": {
      const mapChannel = (val: number, ch?: { shadowInput: number; highlightInput: number; shadowOutput: number; highlightOutput: number; midtoneInput: number }) => {
        if (!ch) return val
        const span = Math.max(1, ch.highlightInput - ch.shadowInput)
        const norm = clamp01((val - ch.shadowInput) / span)
        const gamma = Math.max(0.1, Math.min(10, ch.midtoneInput || 1))
        const mid = Math.pow(norm, 1 / gamma)
        return clampByte(ch.shadowOutput + mid * (ch.highlightOutput - ch.shadowOutput))
      }
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3]! === 0) continue
        let r = mapChannel(d[i]!, adjustment.red)
        let g = mapChannel(d[i + 1]!, adjustment.green)
        let b = mapChannel(d[i + 2]!, adjustment.blue)
        r = mapChannel(r, adjustment.rgb)
        g = mapChannel(g, adjustment.rgb)
        b = mapChannel(b, adjustment.rgb)
        blendInto(i, r, g, b)
      }
      return true
    }
    case "black & white": {
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3]! === 0) continue
        const gray = clampByte(0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!)
        blendInto(i, gray, gray, gray)
      }
      return true
    }
    case "color balance": {
      const mid = adjustment.midtones
      const dr = (mid?.cyanRed ?? 0) * 1.2
      const dg = (mid?.magentaGreen ?? 0) * 1.2
      const db = (mid?.yellowBlue ?? 0) * 1.2
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3]! === 0) continue
        blendInto(i, clampByte(d[i]! + dr), clampByte(d[i + 1]! + dg), clampByte(d[i + 2]! + db))
      }
      return true
    }
    case "posterize": {
      const levels = Math.max(2, Math.round(adjustment.levels ?? 4))
      const step = 255 / (levels - 1)
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3]! === 0) continue
        blendInto(
          i,
          clampByte(Math.round(d[i]! / step) * step),
          clampByte(Math.round(d[i + 1]! / step) * step),
          clampByte(Math.round(d[i + 2]! / step) * step),
        )
      }
      return true
    }
    case "threshold": {
      const level = adjustment.level ?? 128
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3]! === 0) continue
        const gray = 0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!
        const v = gray >= level ? 255 : 0
        blendInto(i, v, v, v)
      }
      return true
    }
    default:
      return false
  }
}

/**
 * Trims fully transparent outer rows/columns from a composited RGBA surface
 * and returns exact document bounds + trimOffset relative to `originalBox`.
 */
export function trimSurface(
  surface: RgbaSurface,
  originalLeft = surface.left,
  originalTop = surface.top,
): { surface: RgbaSurface; trimOffset: { x: number; y: number } } | null {
  const { width, height, data } = surface
  if (width <= 0 || height <= 0) return null

  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width * 4
    for (let x = 0; x < width; x += 1) {
      if (data[rowOff + x * 4 + 3]! > 0) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }

  if (maxX < minX || maxY < minY) return null

  const trimmedW = maxX - minX + 1
  const trimmedH = maxY - minY + 1
  const trimmed = createSurface(surface.left + minX, surface.top + minY, trimmedW, trimmedH)
  for (let y = 0; y < trimmedH; y += 1) {
    const srcStart = ((minY + y) * width + minX) * 4
    trimmed.data.set(data.subarray(srcStart, srcStart + trimmedW * 4), y * trimmedW * 4)
  }

  return {
    surface: trimmed,
    trimOffset: {
      x: trimmed.left - Math.round(originalLeft),
      y: trimmed.top - Math.round(originalTop),
    },
  }
}
