import { Resvg } from "@resvg/resvg-js"
import type {
  BezierPath,
  ColorStop,
  EffectSolidGradient,
  GradientStyle,
  Layer,
  LayerEffectGradientOverlay,
  LayerEffectInnerGlow,
  LayerEffectShadow,
  LayerEffectSolidFill,
  LayerEffectStroke,
  LayerEffectsInfo,
  LayerEffectsOuterGlow,
  LayerVectorMask,
  OpacityStop,
} from "ag-psd"

import type { Diagnostic } from "../../design-import/model"
import {
  clamp01,
  clampByte,
  colorToRgba,
  compositeSurface,
  createSurface,
  euclideanDistanceField,
  expandSurface,
  extractAlphaChannel,
  gaussianBlurAlpha,
  scaleSurfaceAlpha,
  SUPPORTED_BLEND_MODES,
  unitsToPx,
  type RgbColor,
  type RgbaSurface,
} from "./pixel-ops"

const MAX_EFFECT_PADDING = 256
const MAX_CANVAS_EDGE = 8192

export type LayerEffectsAnalysis = {
  hasHandledEffects: boolean
  hasTier3Degraded: boolean
  hasApproximated: boolean
  diagnostics: Diagnostic[]
}

function isEnabled(fx: { enabled?: boolean; present?: boolean } | undefined): boolean {
  if (!fx) return false
  if (fx.enabled === false) return false
  if (fx.present === false) return false
  return true
}

function normalizedStopLocation(loc: number): number {
  if (!Number.isFinite(loc)) return 0
  return clamp01(loc > 1 ? loc / 4096 : loc)
}

function sampleSolidGradient(
  gradient: EffectSolidGradient,
  tInput: number,
  reverse = false,
): RgbColor {
  const t = clamp01(reverse ? 1 - tInput : tInput)

  const colorStops: Array<{ loc: number; color: RgbColor }> = (gradient.colorStops ?? [])
    .map((s: ColorStop) => ({ loc: normalizedStopLocation(s.location), color: colorToRgba(s.color) }))
    .sort((a, b) => a.loc - b.loc)

  let r = 0
  let g = 0
  let b = 0
  if (colorStops.length === 1) {
    r = colorStops[0]!.color.r
    g = colorStops[0]!.color.g
    b = colorStops[0]!.color.b
  } else if (colorStops.length > 1) {
    if (t <= colorStops[0]!.loc) {
      r = colorStops[0]!.color.r
      g = colorStops[0]!.color.g
      b = colorStops[0]!.color.b
    } else if (t >= colorStops[colorStops.length - 1]!.loc) {
      const last = colorStops[colorStops.length - 1]!.color
      r = last.r
      g = last.g
      b = last.b
    } else {
      for (let i = 0; i < colorStops.length - 1; i += 1) {
        const left = colorStops[i]!
        const right = colorStops[i + 1]!
        if (t >= left.loc && t <= right.loc) {
          const span = Math.max(1e-6, right.loc - left.loc)
          const f = (t - left.loc) / span
          r = left.color.r + (right.color.r - left.color.r) * f
          g = left.color.g + (right.color.g - left.color.g) * f
          b = left.color.b + (right.color.b - left.color.b) * f
          break
        }
      }
    }
  }

  const opacityStops: Array<{ loc: number; opacity: number }> = (gradient.opacityStops ?? [])
    .map((s: OpacityStop) => ({
      loc: normalizedStopLocation(s.location),
      opacity: clamp01(s.opacity > 1 ? s.opacity / 100 : s.opacity),
    }))
    .sort((a, b) => a.loc - b.loc)

  let a = 1
  if (opacityStops.length === 1) {
    a = opacityStops[0]!.opacity
  } else if (opacityStops.length > 1) {
    if (t <= opacityStops[0]!.loc) a = opacityStops[0]!.opacity
    else if (t >= opacityStops[opacityStops.length - 1]!.loc) a = opacityStops[opacityStops.length - 1]!.opacity
    else {
      for (let i = 0; i < opacityStops.length - 1; i += 1) {
        const left = opacityStops[i]!
        const right = opacityStops[i + 1]!
        if (t >= left.loc && t <= right.loc) {
          const span = Math.max(1e-6, right.loc - left.loc)
          const f = (t - left.loc) / span
          a = left.opacity + (right.opacity - left.opacity) * f
          break
        }
      }
    }
  }

  return { r: clampByte(r), g: clampByte(g), b: clampByte(b), a: clampByte(a * 255) }
}

export function renderGradientSurface(
  left: number,
  top: number,
  width: number,
  height: number,
  options: {
    gradient: EffectSolidGradient
    style?: GradientStyle
    angle?: number
    scale?: number
    reverse?: boolean
    offset?: { x: number; y: number }
    referenceBounds?: { left: number; top: number; width: number; height: number }
  },
): RgbaSurface {
  const surface = createSurface(left, top, width, height)
  if (width <= 0 || height <= 0) return surface

  const ref = options.referenceBounds ?? { left, top, width, height }
  const refW = Math.max(1, ref.width)
  const refH = Math.max(1, ref.height)
  const offX = ((options.offset?.x ?? 0) / 100) * refW
  const offY = ((options.offset?.y ?? 0) / 100) * refH
  const cx = ref.left + refW / 2 + offX
  const cy = ref.top + refH / 2 + offY
  const scale = Math.max(0.05, options.scale ?? 1)
  // Photoshop gradient angle: 90 deg goes bottom -> top (y decreases); 0 deg goes left -> right.
  const rad = ((options.angle ?? 90) * Math.PI) / 180
  const ux = Math.cos(rad)
  const uy = -Math.sin(rad)
  const halfLen = (Math.abs(ux) * refW + Math.abs(uy) * refH) * 0.5 * scale
  const radius = Math.max(1, Math.hypot(refW, refH) * 0.5 * scale)
  const style = options.style ?? "linear"
  const reverse = options.reverse === true

  // Build 256-entry LUT for fast O(W*H) sampling.
  const lut = new Uint8ClampedArray(256 * 4)
  for (let i = 0; i < 256; i += 1) {
    const c = sampleSolidGradient(options.gradient, i / 255, reverse)
    lut[i * 4] = c.r
    lut[i * 4 + 1] = c.g
    lut[i * 4 + 2] = c.b
    lut[i * 4 + 3] = c.a
  }

  const d = surface.data
  for (let y = 0; y < height; y += 1) {
    const docY = top + y + 0.5
    const dy = docY - cy
    for (let x = 0; x < width; x += 1) {
      const docX = left + x + 0.5
      const dx = docX - cx
      let t = 0
      if (style === "linear") {
        const proj = dx * ux + dy * uy
        t = halfLen > 1e-6 ? (proj / (2 * halfLen)) + 0.5 : 0.5
      } else if (style === "reflected") {
        const proj = dx * ux + dy * uy
        t = halfLen > 1e-6 ? Math.abs(proj) / halfLen : 0
      } else if (style === "radial") {
        t = Math.hypot(dx, dy) / radius
      } else if (style === "diamond") {
        const rx = Math.abs(dx * ux + dy * uy)
        const ry = Math.abs(-dx * uy + dy * ux)
        t = (rx + ry) / Math.max(1, halfLen)
      } else {
        // angle gradient
        let theta = Math.atan2(-dy, dx) - rad
        theta = ((theta % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)
        t = theta / (2 * Math.PI)
      }
      const lutIdx = clampByte(clamp01(t) * 255) * 4
      const off = (y * width + x) * 4
      d[off] = lut[lutIdx]!
      d[off + 1] = lut[lutIdx + 1]!
      d[off + 2] = lut[lutIdx + 2]!
      d[off + 3] = lut[lutIdx + 3]!
    }
  }
  return surface
}

function snapCoord(v: number): number {
  if (!Number.isFinite(v)) return 0
  const rounded = Math.round(v)
  return Math.abs(v - rounded) < 1e-3 ? rounded : Number(v.toFixed(4))
}

function bezierPathToSvgD(subpath: BezierPath): string {
  const knots = subpath.knots
  if (!knots || knots.length < 2) return ""
  const first = knots[0]!.points
  const parts: string[] = [`M${snapCoord(first[2]!)} ${snapCoord(first[3]!)}`]
  for (let i = 1; i < knots.length; i += 1) {
    const prev = knots[i - 1]!.points
    const curr = knots[i]!.points
    parts.push(
      `C${snapCoord(prev[4]!)} ${snapCoord(prev[5]!)} ${snapCoord(curr[0]!)} ${snapCoord(curr[1]!)} ${snapCoord(curr[2]!)} ${snapCoord(curr[3]!)}`,
    )
  }
  if (!subpath.open) {
    const last = knots[knots.length - 1]!.points
    parts.push(
      `C${snapCoord(last[4]!)} ${snapCoord(last[5]!)} ${snapCoord(first[0]!)} ${snapCoord(first[1]!)} ${snapCoord(first[2]!)} ${snapCoord(first[3]!)}Z`,
    )
  }
  return parts.join("")
}

function renderSvgPixels(svg: string): Uint8Array {
  return new Resvg(svg, {
    fitTo: { mode: "original" },
    font: { loadSystemFonts: false },
  }).render().pixels
}

/**
 * Rasterizes a Photoshop `LayerVectorMask` via `@resvg/resvg-js` (tiny-skia) into a 0..255 alpha buffer
 * aligned to `[left, top, width, height]` in document coordinates.
 */
export function rasterizeVectorMaskAlpha(
  vectorMask: LayerVectorMask,
  left: number,
  top: number,
  width: number,
  height: number,
  options: { density?: number; feather?: number } = {},
): Uint8Array | null {
  if (vectorMask.disable || !vectorMask.paths?.length) return null
  const w = Math.min(MAX_CANVAS_EDGE, Math.max(0, Math.round(width)))
  const h = Math.min(MAX_CANVAS_EDGE, Math.max(0, Math.round(height)))
  if (w <= 0 || h <= 0) return null

  const validPaths: Array<{ d: string; op: string; fillRule: "evenodd" | "nonzero" }> = []
  for (const subpath of vectorMask.paths) {
    if (!subpath.knots || subpath.knots.length < 2) continue
    const d = bezierPathToSvgD(subpath)
    if (!d) continue
    validPaths.push({
      d,
      op: subpath.operation ?? "combine",
      fillRule: subpath.fillRule === "even-odd" ? "evenodd" : "nonzero",
    })
  }

  let alpha = new Uint8Array(w * h)
  if (vectorMask.fillStartsWithAllPixels) {
    alpha.fill(255)
  }

  const allCombine = !vectorMask.fillStartsWithAllPixels && validPaths.every((p) => p.op === "combine")
  if (allCombine && validPaths.length > 0) {
    const pathEls = validPaths
      .map((p) => `<path d="${p.d}" fill="#ffffff" fill-rule="${p.fillRule}"/>`)
      .join("")
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${left} ${top} ${w} ${h}">${pathEls}</svg>`
    const pixels = renderSvgPixels(svg)
    const count = Math.min(alpha.length, Math.floor(pixels.length / 4))
    for (let i = 0; i < count; i += 1) {
      alpha[i] = pixels[i * 4 + 3]!
    }
  } else {
    for (const p of validPaths) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${left} ${top} ${w} ${h}"><path d="${p.d}" fill="#ffffff" fill-rule="${p.fillRule}"/></svg>`
      const pixels = renderSvgPixels(svg)
      const count = Math.min(alpha.length, Math.floor(pixels.length / 4))
      if (p.op === "subtract") {
        for (let i = 0; i < count; i += 1) {
          const srcA = pixels[i * 4 + 3]! / 255
          if (srcA === 0) continue
          alpha[i] = clampByte(alpha[i]! * (1 - srcA))
        }
      } else if (p.op === "intersect") {
        for (let i = 0; i < count; i += 1) {
          const srcA = pixels[i * 4 + 3]! / 255
          alpha[i] = clampByte(alpha[i]! * srcA)
        }
      } else if (p.op === "exclude") {
        for (let i = 0; i < count; i += 1) {
          const srcA = pixels[i * 4 + 3]! / 255
          if (srcA === 0) continue
          const dstA = alpha[i]! / 255
          alpha[i] = clampByte((srcA * (1 - dstA) + dstA * (1 - srcA)) * 255)
        }
      } else {
        for (let i = 0; i < count; i += 1) {
          const srcA = pixels[i * 4 + 3]! / 255
          if (srcA === 0) continue
          const dstA = alpha[i]! / 255
          alpha[i] = clampByte((srcA + dstA * (1 - srcA)) * 255)
        }
      }
    }
  }

  if (vectorMask.invert === true) {
    for (let i = 0; i < alpha.length; i += 1) {
      alpha[i] = 255 - alpha[i]!
    }
  }

  const feather = Math.max(0, options.feather ?? 0)
  if (feather > 0.5) {
    alpha = gaussianBlurAlpha(alpha, w, h, feather)
  }
  const density = clamp01(options.density ?? 1)
  if (density < 0.999) {
    for (let i = 0; i < alpha.length; i += 1) {
      alpha[i] = clampByte((1 - density + density * (alpha[i]! / 255)) * 255)
    }
  }
  return alpha
}

export function applyVectorMaskToSurface(surface: RgbaSurface, layer: Layer): boolean {
  const vm = layer.vectorMask
  if (!vm || vm.disable || !vm.paths?.length) return false
  const alpha = rasterizeVectorMaskAlpha(vm, surface.left, surface.top, surface.width, surface.height, {
    density: layer.mask?.vectorMaskDensity ?? layer.realMask?.vectorMaskDensity,
    feather: layer.mask?.vectorMaskFeather ?? layer.realMask?.vectorMaskFeather,
  })
  if (!alpha) return false
  for (let i = 0; i < alpha.length; i += 1) {
    const off = i * 4 + 3
    surface.data[off] = clampByte((surface.data[off]! * alpha[i]!) / 255)
  }
  return true
}

/**
 * Rasterizes a Photoshop Vector Shape layer (vectorMask + vectorFill + optional vectorStroke)
 * when cached raster pixels are absent or unpopulated.
 */
export function rasterizeVectorShapeLayer(layer: Layer, docWidth: number, docHeight: number): RgbaSurface | null {
  const vm = layer.vectorMask
  if (!vm || vm.disable || !vm.paths?.length) return null

  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const subpath of vm.paths) {
    for (const knot of subpath.knots) {
      for (let i = 0; i < 6; i += 2) {
        const kx = knot.points[i]!
        const ky = knot.points[i + 1]!
        if (kx < minX) minX = kx
        if (kx > maxX) maxX = kx
        if (ky < minY) minY = ky
        if (ky > maxY) maxY = ky
      }
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null

  const strokeWidth = layer.vectorStroke?.strokeEnabled ? Math.ceil(unitsToPx(layer.vectorStroke.lineWidth, 1)) : 0
  const left = Math.max(0, Math.floor(minX) - strokeWidth - 2)
  const top = Math.max(0, Math.floor(minY) - strokeWidth - 2)
  const right = Math.min(docWidth, Math.ceil(maxX) + strokeWidth + 2)
  const bottom = Math.min(docHeight, Math.ceil(maxY) + strokeWidth + 2)
  const width = right - left
  const height = bottom - top
  if (width <= 0 || height <= 0 || width > MAX_CANVAS_EDGE || height > MAX_CANVAS_EDGE) return null

  const surface = createSurface(left, top, width, height)
  const fillEnabled = layer.vectorStroke?.fillEnabled !== false
  const fill = layer.vectorFill
  if (fillEnabled && fill) {
    const maskAlpha = rasterizeVectorMaskAlpha(vm, left, top, width, height)
    if (maskAlpha) {
      if (fill.type === "color") {
        const c = colorToRgba(fill.color, { r: 255, g: 255, b: 255, a: 255 })
        for (let i = 0; i < maskAlpha.length; i += 1) {
          const a = Math.round((maskAlpha[i]! * c.a) / 255)
          if (a === 0) continue
          surface.data[i * 4] = c.r
          surface.data[i * 4 + 1] = c.g
          surface.data[i * 4 + 2] = c.b
          surface.data[i * 4 + 3] = a
        }
      } else if (fill.type === "solid") {
        const grad = renderGradientSurface(left, top, width, height, {
          gradient: fill,
          style: fill.style,
          angle: fill.angle,
          scale: fill.scale,
          reverse: fill.reverse,
          offset: fill.offset,
        })
        for (let i = 0; i < maskAlpha.length; i += 1) {
          const a = Math.round((grad.data[i * 4 + 3]! * maskAlpha[i]!) / 255)
          if (a === 0) continue
          surface.data[i * 4] = grad.data[i * 4]!
          surface.data[i * 4 + 1] = grad.data[i * 4 + 1]!
          surface.data[i * 4 + 2] = grad.data[i * 4 + 2]!
          surface.data[i * 4 + 3] = a
        }
      }
    }
  }

  if (layer.vectorStroke?.strokeEnabled && strokeWidth > 0 && layer.vectorStroke.content?.type === "color") {
    const sc = colorToRgba(layer.vectorStroke.content.color)
    const strokeOpacity = clamp01(layer.vectorStroke.opacity ?? 1)
    const lineJoin = layer.vectorStroke.lineJoinType ?? "miter"
    const lineCap = layer.vectorStroke.lineCapType ?? "butt"
    const pathEls = vm.paths
      .map((subpath) => bezierPathToSvgD(subpath))
      .filter((d) => d.length > 0)
      .map((d) => `<path d="${d}" fill="none" stroke="#ffffff" stroke-width="${strokeWidth}" stroke-linejoin="${lineJoin}" stroke-linecap="${lineCap}"/>`)
      .join("")
    if (pathEls) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${left} ${top} ${width} ${height}">${pathEls}</svg>`
      const coveragePixels = renderSvgPixels(svg)
      const strokeData = new Uint8ClampedArray(width * height * 4)
      const count = Math.min(width * height, Math.floor(coveragePixels.length / 4))
      for (let i = 0; i < count; i += 1) {
        const cov = coveragePixels[i * 4 + 3]!
        if (cov === 0) continue
        const a = Math.round((cov * strokeOpacity * sc.a) / 255)
        if (a === 0) continue
        const off = i * 4
        strokeData[off] = sc.r
        strokeData[off + 1] = sc.g
        strokeData[off + 2] = sc.b
        strokeData[off + 3] = a
      }
      compositeSurface(
        surface,
        { left, top, width, height, data: strokeData },
        { blendMode: layer.vectorStroke.blendMode ?? "normal", opacity: 1 },
      )
    }
  }

  return surface
}

function shiftAlpha(src: Uint8Array, width: number, height: number, dx: number, dy: number): Uint8Array<ArrayBuffer> {
  const ox = Math.round(dx)
  const oy = Math.round(dy)
  if (ox === 0 && oy === 0) return Uint8Array.from(src)
  const out = new Uint8Array(width * height)
  for (let y = 0; y < height; y += 1) {
    const sy = y - oy
    if (sy < 0 || sy >= height) continue
    const dstRow = y * width
    const srcRow = sy * width
    for (let x = 0; x < width; x += 1) {
      const sx = x - ox
      if (sx < 0 || sx >= width) continue
      out[dstRow + x] = src[srcRow + sx]!
    }
  }
  return out
}

function applySpreadChoke(alpha: Uint8Array, width: number, height: number, sizePx: number, chokeRatio: number): Uint8Array<ArrayBuffer> {
  const spreadPx = clamp01(chokeRatio) * Math.max(0, sizePx) * 0.6
  if (spreadPx < 0.75) return Uint8Array.from(alpha)
  const dist = euclideanDistanceField(alpha, width, height, true)
  const out = new Uint8Array(alpha.length)
  for (let i = 0; i < alpha.length; i += 1) {
    const d = dist[i]!
    if (d <= spreadPx) out[i] = 255
    else if (d <= spreadPx + 1) out[i] = Math.max(alpha[i]!, clampByte((1 - (d - spreadPx)) * 255))
    else out[i] = alpha[i]!
  }
  return out
}

function makeSolidSurfaceFromAlpha(
  left: number,
  top: number,
  width: number,
  height: number,
  alpha: Uint8Array,
  color: RgbColor,
): RgbaSurface {
  const s = createSurface(left, top, width, height)
  const d = s.data
  for (let i = 0; i < alpha.length; i += 1) {
    const a = alpha[i]!
    if (a === 0) continue
    const off = i * 4
    d[off] = color.r
    d[off + 1] = color.g
    d[off + 2] = color.b
    d[off + 3] = Math.round((a * color.a) / 255)
  }
  return s
}

function computeEffectPadding(effects: LayerEffectsInfo | undefined): {
  left: number
  top: number
  right: number
  bottom: number
} {
  if (!effects || effects.disabled) return { left: 0, top: 0, right: 0, bottom: 0 }
  let left = 0
  let top = 0
  let right = 0
  let bottom = 0

  for (const stroke of effects.stroke ?? []) {
    if (!isEnabled(stroke)) continue
    const size = Math.max(0, unitsToPx(stroke.size, 0))
    // Keep at least 1px transparent exterior ring for inside strokes so EDT detects full-bleed layer edges.
    const extra = stroke.position === "outside" ? size + 2 : stroke.position === "center" ? size / 2 + 2 : 1
    left = Math.max(left, extra)
    top = Math.max(top, extra)
    right = Math.max(right, extra)
    bottom = Math.max(bottom, extra)
  }

  for (const inner of effects.innerShadow ?? []) {
    if (!isEnabled(inner)) continue
    const pad = Math.max(1, Math.ceil(unitsToPx(inner.size, 0)) + Math.ceil(unitsToPx(inner.distance, 0)) + 2)
    left = Math.max(left, pad)
    top = Math.max(top, pad)
    right = Math.max(right, pad)
    bottom = Math.max(bottom, pad)
  }

  if (isEnabled(effects.innerGlow)) {
    const pad = Math.max(1, Math.ceil(unitsToPx(effects.innerGlow!.size, 5)) + 2)
    left = Math.max(left, pad)
    top = Math.max(top, pad)
    right = Math.max(right, pad)
    bottom = Math.max(bottom, pad)
  }

  for (const shadow of effects.dropShadow ?? []) {
    if (!isEnabled(shadow)) continue
    const size = Math.max(0, unitsToPx(shadow.size, 0))
    const dist = Math.max(0, unitsToPx(shadow.distance, 0))
    const rad = ((shadow.angle ?? 120) * Math.PI) / 180
    const dx = -Math.cos(rad) * dist
    const dy = Math.sin(rad) * dist
    const blurPad = Math.ceil(size * 1.5) + 2
    left = Math.max(left, Math.max(0, -dx) + blurPad)
    right = Math.max(right, Math.max(0, dx) + blurPad)
    top = Math.max(top, Math.max(0, -dy) + blurPad)
    bottom = Math.max(bottom, Math.max(0, dy) + blurPad)
  }

  if (isEnabled(effects.outerGlow)) {
    const size = Math.max(0, unitsToPx(effects.outerGlow!.size, 0))
    const blurPad = Math.ceil(size * 1.5) + 2
    left = Math.max(left, blurPad)
    top = Math.max(top, blurPad)
    right = Math.max(right, blurPad)
    bottom = Math.max(bottom, blurPad)
  }

  return {
    left: Math.min(MAX_EFFECT_PADDING, Math.ceil(left)),
    top: Math.min(MAX_EFFECT_PADDING, Math.ceil(top)),
    right: Math.min(MAX_EFFECT_PADDING, Math.ceil(right)),
    bottom: Math.min(MAX_EFFECT_PADDING, Math.ceil(bottom)),
  }
}

export function analyzeLayerEffects(layer: Layer, nodeId: string): LayerEffectsAnalysis {
  const diagnostics: Diagnostic[] = []
  let hasHandledEffects = false
  let hasTier3Degraded = false
  let hasApproximated = false

  const effects = layer.effects
  if (effects && !effects.disabled) {
    const hasSolid = (effects.solidFill ?? []).some(isEnabled)
    const hasGrad = (effects.gradientOverlay ?? []).some(isEnabled)
    const hasStroke = (effects.stroke ?? []).some(isEnabled)
    const hasDrop = (effects.dropShadow ?? []).some(isEnabled)
    const hasInnerShadow = (effects.innerShadow ?? []).some(isEnabled)
    const hasOuterGlow = isEnabled(effects.outerGlow)
    const hasInnerGlow = isEnabled(effects.innerGlow)
    if (hasSolid || hasGrad || hasStroke || hasDrop || hasInnerShadow || hasOuterGlow || hasInnerGlow) {
      hasHandledEffects = true
    }

    if (isEnabled(effects.bevel)) {
      hasTier3Degraded = true
      diagnostics.push({
        code: "PSD_BEVEL_UNSUPPORTED",
        message: "斜面与浮雕 (Bevel & Emboss) 属于 Tier 3 高级样式，离线合成已跳过；建议复用通用组件或从整页真图反抠。",
        nodeId,
        severity: "warning",
        nodeName: layer.name,
      })
    }
    if (isEnabled(effects.patternOverlay)) {
      hasTier3Degraded = true
      diagnostics.push({
        code: "PSD_PATTERN_OVERLAY_UNSUPPORTED",
        message: "图案叠加 (Pattern Overlay) 属于 Tier 3 样式，离线合成已跳过。",
        nodeId,
        severity: "warning",
        nodeName: layer.name,
      })
    }
    if (isEnabled(effects.satin)) {
      hasTier3Degraded = true
      diagnostics.push({
        code: "PSD_SATIN_UNSUPPORTED",
        message: "光泽 (Satin) 属于 Tier 3 样式，离线合成已跳过。",
        nodeId,
        severity: "warning",
        nodeName: layer.name,
      })
    }
    if ((effects.stroke ?? []).some((s) => isEnabled(s) && s.fillType === "pattern")) {
      hasTier3Degraded = true
      diagnostics.push({
        code: "PSD_STROKE_PATTERN_UNSUPPORTED",
        message: "图案描边未在离线合成器中支持。",
        nodeId,
        severity: "warning",
        nodeName: layer.name,
      })
    }
  }

  if (layer.placedLayer?.filter?.enabled && (layer.placedLayer.filter.list?.some((f) => f.enabled))) {
    hasTier3Degraded = true
    diagnostics.push({
      code: "PSD_SMART_FILTER_UNSUPPORTED",
      message: "智能对象包含智能滤镜，当前使用 PS 缓存像素（未重跑智能滤镜管线）。",
      nodeId,
      severity: "warning",
      nodeName: layer.name,
    })
  }

  if (layer.blendMode && !SUPPORTED_BLEND_MODES.has(layer.blendMode.toLowerCase())) {
    hasApproximated = true
    diagnostics.push({
      code: "PSD_BLEND_APPROXIMATED",
      message: `混合模式 (${layer.blendMode}) 暂降级为 normal。`,
      nodeId,
      severity: "warning",
      nodeName: layer.name,
    })
  }

  return { hasHandledEffects, hasTier3Degraded, hasApproximated, diagnostics }
}

/**
 * Applies Photoshop's 6 Tier 1 Layer Effects with exact `fillOpacity` vs `opacity` separation
 * and automatic canvas expansion so drop shadows, outer glows, and outer strokes are never clipped.
 */
export function applyLayerEffects(
  baseSurface: RgbaSurface,
  layer: Layer,
  options: { applyGlobalOpacity?: boolean } = {},
): RgbaSurface {
  const fillOpacity = clamp01(layer.fillOpacity ?? 1)
  const layerOpacity = options.applyGlobalOpacity === false ? 1 : clamp01(layer.opacity ?? 1)
  const effects = layer.effects

  if (!effects || effects.disabled) {
    const out = expandSurface(baseSurface, 0, 0, 0, 0)
    scaleSurfaceAlpha(out, fillOpacity * layerOpacity)
    return out
  }

  const pad = computeEffectPadding(effects)
  const expanded = expandSurface(baseSurface, pad.left, pad.top, pad.right, pad.bottom)
  const w = expanded.width
  const h = expanded.height
  // Capture the original layer shape alpha BEFORE scaling by `fillOpacity` so hollow frames (`fillOpacity = 0`)
  // still cast strokes, outer glows, drop shadows, inner glows, and inner shadows!
  const shapeAlpha = extractAlphaChannel(expanded)
  const refBounds = {
    left: baseSurface.left,
    top: baseSurface.top,
    width: baseSurface.width,
    height: baseSurface.height,
  }

  const canvas = createSurface(expanded.left, expanded.top, w, h)

  // 1a. Drop Shadows (outer, beneath body)
  const dropShadows = (effects.dropShadow ?? []).filter(isEnabled)
  for (let i = dropShadows.length - 1; i >= 0; i -= 1) {
    const shadow: LayerEffectShadow = dropShadows[i]!
    const size = Math.max(0, unitsToPx(shadow.size, 0))
    const dist = Math.max(0, unitsToPx(shadow.distance, 0))
    const rad = ((shadow.angle ?? 120) * Math.PI) / 180
    const dx = -Math.cos(rad) * dist
    const dy = Math.sin(rad) * dist
    const choke = clamp01(unitsToPx(shadow.choke, 0) / 100)
    let alpha = shiftAlpha(shapeAlpha, w, h, dx, dy)
    if (choke > 0) alpha = applySpreadChoke(alpha, w, h, size, choke)
    if (size > 0.5) alpha = gaussianBlurAlpha(alpha, w, h, size * (1 - choke * 0.5))
    if (shadow.layerConceals !== false) {
      for (let p = 0; p < alpha.length; p += 1) {
        const maskOut = 1 - shapeAlpha[p]! / 255
        alpha[p] = clampByte(alpha[p]! * maskOut)
      }
    }
    const shadowColor = colorToRgba(shadow.color, { r: 0, g: 0, b: 0, a: 255 })
    const shadowSurf = makeSolidSurfaceFromAlpha(canvas.left, canvas.top, w, h, alpha, shadowColor)
    compositeSurface(canvas, shadowSurf, {
      blendMode: shadow.blendMode ?? "multiply",
      opacity: clamp01(shadow.opacity ?? 0.75),
    })
  }

  // 1b. Outer Glow (outer, beneath body)
  if (isEnabled(effects.outerGlow)) {
    const glow: LayerEffectsOuterGlow = effects.outerGlow!
    const size = Math.max(0, unitsToPx(glow.size, 5))
    const choke = clamp01(unitsToPx(glow.choke, 0) / 100)
    let alpha = new Uint8Array(shapeAlpha)
    if (choke > 0) alpha = applySpreadChoke(alpha, w, h, size, choke)
    if (size > 0.5) alpha = gaussianBlurAlpha(alpha, w, h, size * (1 - choke * 0.5))
    const range = clamp01(glow.range ?? 0.5)
    const boost = range < 0.5 ? 1 + (0.5 - range) * 2 : 1
    for (let p = 0; p < alpha.length; p += 1) {
      const outside = 1 - shapeAlpha[p]! / 255
      alpha[p] = clampByte(alpha[p]! * boost * outside)
    }
    const glowColor = colorToRgba(glow.color, { r: 255, g: 255, b: 190, a: 255 })
    const glowSurf = makeSolidSurfaceFromAlpha(canvas.left, canvas.top, w, h, alpha, glowColor)
    compositeSurface(canvas, glowSurf, {
      blendMode: glow.blendMode ?? "screen",
      opacity: clamp01(glow.opacity ?? 0.75),
    })
  }

  // 2. Layer Body (scaled by `fillOpacity`) + Interior Effects (clipped to original `shapeAlpha`)
  const bodyCanvas = expandSurface(expanded, 0, 0, 0, 0)
  scaleSurfaceAlpha(bodyCanvas, fillOpacity)

  // 2a. Gradient Overlay (clipped to shapeAlpha)
  const gradients = (effects.gradientOverlay ?? []).filter(isEnabled)
  for (let i = gradients.length - 1; i >= 0; i -= 1) {
    const gradFx: LayerEffectGradientOverlay = gradients[i]!
    if (!gradFx.gradient || gradFx.gradient.type !== "solid") continue
    const gradSurf = renderGradientSurface(canvas.left, canvas.top, w, h, {
      gradient: gradFx.gradient,
      style: gradFx.type,
      angle: gradFx.angle,
      scale: gradFx.scale,
      reverse: gradFx.reverse,
      offset: gradFx.offset,
      referenceBounds: gradFx.align !== false ? refBounds : undefined,
    })
    compositeSurface(bodyCanvas, gradSurf, {
      blendMode: gradFx.blendMode ?? "normal",
      opacity: clamp01(gradFx.opacity ?? 1),
      clipAlpha: shapeAlpha,
    })
  }

  // 2b. Color Overlay / Solid Fill (clipped to shapeAlpha)
  const solidFills = (effects.solidFill ?? []).filter(isEnabled)
  for (let i = solidFills.length - 1; i >= 0; i -= 1) {
    const fillFx: LayerEffectSolidFill = solidFills[i]!
    const color = colorToRgba(fillFx.color, { r: 255, g: 0, b: 0, a: 255 })
    const fillSurf = makeSolidSurfaceFromAlpha(canvas.left, canvas.top, w, h, shapeAlpha, color)
    compositeSurface(bodyCanvas, fillSurf, {
      blendMode: fillFx.blendMode ?? "normal",
      opacity: clamp01(fillFx.opacity ?? 1),
      clipAlpha: shapeAlpha,
    })
  }

  // 2c. Inner Shadow (clipped to shapeAlpha)
  const innerShadows = (effects.innerShadow ?? []).filter(isEnabled)
  if (innerShadows.length > 0) {
    const inverted = new Uint8Array(shapeAlpha.length)
    for (let p = 0; p < shapeAlpha.length; p += 1) inverted[p] = 255 - shapeAlpha[p]!
    for (let i = innerShadows.length - 1; i >= 0; i -= 1) {
      const shadow = innerShadows[i]!
      const size = Math.max(0, unitsToPx(shadow.size, 0))
      const dist = Math.max(0, unitsToPx(shadow.distance, 0))
      const rad = ((shadow.angle ?? 120) * Math.PI) / 180
      const dx = -Math.cos(rad) * dist
      const dy = Math.sin(rad) * dist
      const choke = clamp01(unitsToPx(shadow.choke, 0) / 100)
      let alpha = shiftAlpha(inverted, w, h, dx, dy)
      if (choke > 0) alpha = applySpreadChoke(alpha, w, h, size, choke)
      if (size > 0.5) alpha = gaussianBlurAlpha(alpha, w, h, size * (1 - choke * 0.5))
      const color = colorToRgba(shadow.color, { r: 0, g: 0, b: 0, a: 255 })
      const shadowSurf = makeSolidSurfaceFromAlpha(canvas.left, canvas.top, w, h, alpha, color)
      compositeSurface(bodyCanvas, shadowSurf, {
        blendMode: shadow.blendMode ?? "multiply",
        opacity: clamp01(shadow.opacity ?? 0.75),
        clipAlpha: shapeAlpha,
      })
    }
  }

  // 2d. Inner Glow (clipped to shapeAlpha)
  if (isEnabled(effects.innerGlow)) {
    const glow: LayerEffectInnerGlow = effects.innerGlow!
    const size = Math.max(0, unitsToPx(glow.size, 5))
    const choke = clamp01(unitsToPx(glow.choke, 0) / 100)
    let sourceAlpha = new Uint8Array(shapeAlpha.length)
    if (glow.source === "center") {
      sourceAlpha.set(shapeAlpha)
    } else {
      for (let p = 0; p < shapeAlpha.length; p += 1) sourceAlpha[p] = 255 - shapeAlpha[p]!
    }
    if (choke > 0) sourceAlpha = applySpreadChoke(sourceAlpha, w, h, size, choke)
    if (size > 0.5) sourceAlpha = gaussianBlurAlpha(sourceAlpha, w, h, size * (1 - choke * 0.5))
    const glowColor = colorToRgba(glow.color, { r: 255, g: 255, b: 190, a: 255 })
    const glowSurf = makeSolidSurfaceFromAlpha(canvas.left, canvas.top, w, h, sourceAlpha, glowColor)
    compositeSurface(bodyCanvas, glowSurf, {
      blendMode: glow.blendMode ?? "screen",
      opacity: clamp01(glow.opacity ?? 0.75),
      clipAlpha: shapeAlpha,
    })
  }

  // Composite bodyCanvas over outer effects
  compositeSurface(canvas, bodyCanvas, { blendMode: "normal", opacity: 1 })

  // 3. Strokes (outside / center / inside) via O(W*H) exact Euclidean distance fields
  const strokes = (effects.stroke ?? []).filter(isEnabled)
  if (strokes.length > 0) {
    let distOut: Float32Array | null = null
    let distIn: Float32Array | null = null

    for (let i = strokes.length - 1; i >= 0; i -= 1) {
      const stroke: LayerEffectStroke = strokes[i]!
      const size = Math.max(0, unitsToPx(stroke.size, 1))
      if (size <= 0) continue
      const pos = stroke.position ?? "outside"
      if ((pos === "outside" || pos === "center") && !distOut) {
        distOut = euclideanDistanceField(shapeAlpha, w, h, true)
      }
      if ((pos === "inside" || pos === "center") && !distIn) {
        distIn = euclideanDistanceField(shapeAlpha, w, h, false)
      }

      const strokeAlpha = new Uint8Array(w * h)
      if (pos === "outside" && distOut) {
        for (let p = 0; p < strokeAlpha.length; p += 1) {
          const d = distOut[p]!
          if (d <= 0 || d > size + 0.5) continue
          const outerEdge = d <= size - 0.5 ? 1 : clamp01(size + 0.5 - d)
          const innerMask = 1 - shapeAlpha[p]! / 255
          // Seam pixel where shapeAlpha is partial blends cleanly with outside distance.
          strokeAlpha[p] = clampByte(outerEdge * Math.max(innerMask, d >= 1 ? 1 : innerMask) * 255)
        }
      } else if (pos === "inside" && distIn) {
        for (let p = 0; p < strokeAlpha.length; p += 1) {
          const sa = shapeAlpha[p]!
          if (sa === 0) continue
          const d = distIn[p]!
          if (d > size + 0.5) continue
          const innerEdge = d <= size - 0.5 ? 1 : clamp01(size + 0.5 - d)
          strokeAlpha[p] = clampByte(innerEdge * sa)
        }
      } else if (pos === "center" && distOut && distIn) {
        const half = size / 2
        for (let p = 0; p < strokeAlpha.length; p += 1) {
          const dOut = distOut[p]!
          const dIn = distIn[p]!
          const aOut = dOut <= half - 0.5 ? 1 : dOut <= half + 0.5 ? clamp01(half + 0.5 - dOut) : 0
          const aIn = dIn <= half - 0.5 ? 1 : dIn <= half + 0.5 ? clamp01(half + 0.5 - dIn) : 0
          const cov = Math.max(dOut > 0 ? aOut : 0, shapeAlpha[p]! > 0 ? aIn : 0)
          if (cov > 0) strokeAlpha[p] = clampByte(cov * 255)
        }
      }

      let strokeSurf: RgbaSurface
      if (stroke.fillType === "gradient" && stroke.gradient && stroke.gradient.type === "solid") {
        strokeSurf = renderGradientSurface(canvas.left, canvas.top, w, h, {
          gradient: stroke.gradient,
          style: stroke.gradient.style,
          angle: stroke.gradient.angle,
          scale: stroke.gradient.scale,
          reverse: stroke.gradient.reverse,
          offset: stroke.gradient.offset,
          referenceBounds: refBounds,
        })
        for (let p = 0; p < strokeAlpha.length; p += 1) {
          strokeSurf.data[p * 4 + 3] = clampByte((strokeSurf.data[p * 4 + 3]! * strokeAlpha[p]!) / 255)
        }
      } else {
        const strokeColor = colorToRgba(stroke.color, { r: 0, g: 0, b: 0, a: 255 })
        strokeSurf = makeSolidSurfaceFromAlpha(canvas.left, canvas.top, w, h, strokeAlpha, strokeColor)
      }

      compositeSurface(canvas, strokeSurf, {
        blendMode: stroke.blendMode ?? "normal",
        opacity: clamp01(stroke.opacity ?? 1),
      })
    }
  }

  // 4. Global Layer Opacity
  scaleSurfaceAlpha(canvas, layerOpacity)
  return canvas
}
