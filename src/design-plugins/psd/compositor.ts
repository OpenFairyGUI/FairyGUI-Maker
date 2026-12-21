import { getLayerImageData, getLayerMaskImageData, getLayerRealMaskImageData, type Layer, type LayerMaskData, type Psd } from "ag-psd"
import sharp from "sharp"

import type { MakerImportBindingOverrideV1 } from "../../design-import/bundle"
import type {
  Diagnostic,
  ImportDocument,
  ImportFrame,
  ImportImage,
  ImportNode,
  ImportShadow,
  ImportText,
} from "../../design-import/model"
import type { DesignPluginFidelityLevel, HandoffNodeMeta } from "../protocol"
import {
  analyzeLayerEffects,
  applyLayerEffects,
  applyVectorMaskToSurface,
  rasterizeVectorShapeLayer,
} from "./effects"
import { parseLayerNamingTags } from "./naming-tags"
import {
  applyAdjustmentToSurface,
  applyLayerMask,
  clamp01,
  colorToRgba,
  compositeSurface,
  createSurface,
  rgbaToHex,
  scaleSurfaceAlpha,
  surfaceFromPixelData,
  trimSurface,
  unitsToPx,
  type RgbaSurface,
} from "./pixel-ops"

export type Box = { left: number; top: number; right: number; bottom: number }

export interface PsdCompositeOptions {
  documentName: string
  boardIds?: string[]
  mergeNodeIds?: Set<string>
  ignoreNodeIds?: Set<string>
  rasterizeNodeIds?: Set<string>
  respectNamingTags?: boolean
  autoTrim?: boolean
}

export interface PsdCompositeResult {
  document: ImportDocument
  selectedBoards: ImportFrame[]
  extraNodeMeta: Map<string, Partial<HandoffNodeMeta>>
  assetBindings: Record<string, MakerImportBindingOverrideV1>
  forceScale9NodeIds: Set<string>
}

const MAX_SURFACE_PIXELS = 32 * 1024 * 1024

function finiteNum(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

export function getLayerOwnBox(layer: Layer): Box {
  const artboard = layer.artboard?.rect
  if (artboard && artboard.right > artboard.left && artboard.bottom > artboard.top) return artboard
  return {
    left: finiteNum(layer.left),
    top: finiteNum(layer.top),
    right: finiteNum(layer.right),
    bottom: finiteNum(layer.bottom),
  }
}

export function getLayerBox(layer: Layer): Box {
  const direct = getLayerOwnBox(layer)
  if (direct.right > direct.left || direct.bottom > direct.top) return direct
  const children = layer.children?.map(getLayerBox).filter((b) => b.right > b.left || b.bottom > b.top) ?? []
  return children.length === 0 ? direct : {
    left: Math.min(...children.map((b) => b.left)),
    top: Math.min(...children.map((b) => b.top)),
    right: Math.max(...children.map((b) => b.right)),
    bottom: Math.max(...children.map((b) => b.bottom)),
  }
}

export function computeLayerId(layer: Layer, pathIndices: number[]): string {
  return `psd:${layer.id ?? pathIndices.join(".")}`
}

function isEnabledFx(fx: { enabled?: boolean; present?: boolean } | undefined): boolean {
  return Boolean(fx && fx.enabled !== false && fx.present !== false)
}

/**
 * Determines whether a PSD text layer should be kept as editable UI text
 * or rasterized as Art Text using Photoshop's pre-rendered pixels + Layer Effects.
 */
export function isArtTextLayer(layer: Layer, tags: { raster: boolean; merge: boolean }, forceRaster: boolean): boolean {
  if (!layer.text) return false
  if (forceRaster || tags.raster || tags.merge) return true
  if (layer.text.warp?.style && layer.text.warp.style !== "none") return true
  if (layer.text.orientation === "vertical") return true
  const fx = layer.effects
  if (fx && !fx.disabled) {
    if ((fx.gradientOverlay ?? []).some(isEnabledFx)) return true
    if (isEnabledFx(fx.outerGlow) || isEnabledFx(fx.innerGlow) || isEnabledFx(fx.bevel) || isEnabledFx(fx.patternOverlay) || isEnabledFx(fx.satin)) {
      return true
    }
    if ((fx.stroke ?? []).filter(isEnabledFx).length > 1) return true
    if ((fx.stroke ?? []).some((s) => isEnabledFx(s) && s.fillType !== "color")) return true
  }
  return false
}

function extractRawLayerSurface(layer: Layer, docWidth: number, docHeight: number): RgbaSurface | null {
  const imageData = layer.imageData ?? getLayerImageData(layer)
  if (imageData && imageData.width > 0 && imageData.height > 0) {
    if (imageData.width * imageData.height > MAX_SURFACE_PIXELS) {
      throw new Error(`PSD layer pixels exceed single-layer budget (${imageData.width}x${imageData.height})`)
    }
    return surfaceFromPixelData(imageData, finiteNum(layer.left), finiteNum(layer.top))
  }
  // Fallback: rasterize pure vector shape layers using Skia (@napi-rs/canvas).
  if (layer.vectorMask && !layer.vectorMask.disable && layer.vectorMask.paths?.length) {
    return rasterizeVectorShapeLayer(layer, docWidth, docHeight)
  }
  return null
}

async function encodeSurfacePng(surface: RgbaSurface): Promise<Uint8Array> {
  const buf = await sharp(Buffer.from(surface.data.buffer, surface.data.byteOffset, surface.data.byteLength), {
    raw: { width: surface.width, height: surface.height, channels: 4 },
  })
    .toColorspace("srgb")
    .png({ compressionLevel: 6 })
    .toBuffer()
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

function unionSurfaceBounds(surfaces: RgbaSurface[]): Box | null {
  if (surfaces.length === 0) return null
  let left = Number.POSITIVE_INFINITY
  let top = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY
  for (const s of surfaces) {
    if (s.width <= 0 || s.height <= 0) continue
    if (s.left < left) left = s.left
    if (s.top < top) top = s.top
    if (s.left + s.width > right) right = s.left + s.width
    if (s.top + s.height > bottom) bottom = s.top + s.height
  }
  if (!Number.isFinite(left) || right <= left || bottom <= top) return null
  return { left, top, right, bottom }
}

type ClipChainEntry = {
  base: Layer
  basePath: number[]
  clipped: Array<{ layer: Layer; path: number[] }>
}

/**
 * Groups bottom-to-top sibling layers into clipping chains: `[base, ...clipped]`.
 * Adjustment layers without clipping are kept standalone so diagnostics remain honest.
 */
function groupSiblingClippingChains(children: Layer[], parentPath: number[]): ClipChainEntry[] {
  const groups: ClipChainEntry[] = []
  let i = 0
  while (i < children.length) {
    const base = children[i]!
    const basePath = [...parentPath, i]
    const clipped: Array<{ layer: Layer; path: number[] }> = []
    let j = i + 1
    while (j < children.length && children[j]!.clipping === true) {
      clipped.push({ layer: children[j]!, path: [...parentPath, j] })
      j += 1
    }
    groups.push({ base, basePath, clipped })
    i = j
  }
  return groups
}

/**
 * Composites a single layer (or clipping chain `[base, ...clipped]`, or merged folder subtree)
 * into a unified RGBA surface in document pixel coordinates.
 */
function compositeChainToSurface(
  entry: ClipChainEntry,
  docWidth: number,
  docHeight: number,
  diagnostics: Diagnostic[],
  options: {
    ignoreNodeIds: Set<string>
    respectNamingTags: boolean
    applyGlobalOpacity?: boolean
  },
): {
  surface: RgbaSurface | null
  usedCompositing: boolean
  hasDegraded: boolean
  hasApproximated: boolean
  reasons: string[]
} {
  const baseId = computeLayerId(entry.base, entry.basePath)
  const reasons: string[] = []
  let usedCompositing = false
  let hasDegraded = false
  let hasApproximated = false

  // 1. Render base content (folder subtree vs single layer)
  let baseSurface: RgbaSurface | null = null
  if (entry.base.children) {
    const childSurfaces: Array<{ surface: RgbaSurface; blendMode?: Layer["blendMode"]; opacity: number }> = []
    const childGroups = groupSiblingClippingChains(entry.base.children, entry.basePath)
    for (const sub of childGroups) {
      if (sub.base.hidden) continue
      const subId = computeLayerId(sub.base, sub.basePath)
      const subTags = parseLayerNamingTags(sub.base.name ?? "", options.respectNamingTags)
      if (options.ignoreNodeIds.has(subId) || subTags.ignore) continue
      if (sub.base.adjustment) {
        hasDegraded = true
        reasons.push("PSD_ADJUSTMENT_DROPPED")
        diagnostics.push({
          code: "PSD_ADJUSTMENT_DROPPED",
          message: `独立调整图层 (${sub.base.adjustment.type}) 未剪贴至单一图层，离线合并组已跳过。`,
          nodeId: subId,
          severity: "warning",
          nodeName: sub.base.name,
        })
        continue
      }
      const rendered = compositeChainToSurface(sub, docWidth, docHeight, diagnostics, {
        ...options,
        applyGlobalOpacity: true,
      })
      if (rendered.usedCompositing) usedCompositing = true
      if (rendered.hasDegraded) hasDegraded = true
      if (rendered.hasApproximated) hasApproximated = true
      reasons.push(...rendered.reasons)
      if (rendered.surface) {
        childSurfaces.push({
          surface: rendered.surface,
          blendMode: sub.base.blendMode,
          opacity: 1,
        })
      }
    }
    const union = unionSurfaceBounds(childSurfaces.map((c) => c.surface))
    if (union) {
      const w = union.right - union.left
      const h = union.bottom - union.top
      if (w * h <= MAX_SURFACE_PIXELS) {
        const merged = createSurface(union.left, union.top, w, h)
        for (const item of childSurfaces) {
          compositeSurface(merged, item.surface, {
            blendMode: item.blendMode ?? "normal",
            opacity: item.opacity,
          })
        }
        baseSurface = merged
        usedCompositing = true
      }
    }
  } else {
    baseSurface = extractRawLayerSurface(entry.base, docWidth, docHeight)
  }

  if (!baseSurface) {
    return { surface: null, usedCompositing, hasDegraded, hasApproximated, reasons: [...new Set(reasons)] }
  }

  // 2. Apply base layer masks (raster + vector) with lazy on-demand ag-psd decoding
  if (entry.base.mask && !entry.base.mask.disabled) {
    const maskImg = entry.base.mask.imageData ?? getLayerMaskImageData(entry.base)
    const resolvedMask: LayerMaskData = maskImg ? { ...entry.base.mask, imageData: maskImg } : entry.base.mask
    if (applyLayerMask(baseSurface, resolvedMask)) {
      usedCompositing = true
      reasons.push("PSD_MASK_APPLIED")
    }
  }
  if (entry.base.realMask && !entry.base.realMask.disabled) {
    const realMaskImg = entry.base.realMask.imageData ?? getLayerRealMaskImageData(entry.base)
    const resolvedRealMask: LayerMaskData = realMaskImg ? { ...entry.base.realMask, imageData: realMaskImg } : entry.base.realMask
    if (applyLayerMask(baseSurface, resolvedRealMask)) {
      usedCompositing = true
      reasons.push("PSD_MASK_APPLIED")
    }
  }
  if (applyVectorMaskToSurface(baseSurface, entry.base)) {
    usedCompositing = true
    reasons.push("PSD_VECTOR_MASK_APPLIED")
  }

  // 3. Apply clipped layers (`clipping: true`) strictly clipped to `baseSurface` alpha!
  for (const item of entry.clipped) {
    if (item.layer.hidden) continue
    const clipId = computeLayerId(item.layer, item.path)
    const clipTags = parseLayerNamingTags(item.layer.name ?? "", options.respectNamingTags)
    if (options.ignoreNodeIds.has(clipId) || clipTags.ignore) continue

    if (item.layer.adjustment) {
      const applied = applyAdjustmentToSurface(baseSurface, item.layer.adjustment, clamp01(item.layer.opacity ?? 1))
      if (applied) {
        usedCompositing = true
        reasons.push("PSD_CLIPPED_ADJUSTMENT_APPLIED")
      } else {
        hasDegraded = true
        reasons.push("PSD_ADJUSTMENT_DROPPED")
        diagnostics.push({
          code: "PSD_ADJUSTMENT_DROPPED",
          message: `调整图层 (${item.layer.adjustment.type}) 暂不支持离线合成。`,
          nodeId: clipId,
          severity: "warning",
          nodeName: item.layer.name,
        })
      }
      continue
    }

    const clipRendered = compositeChainToSurface(
      { base: item.layer, basePath: item.path, clipped: [] },
      docWidth,
      docHeight,
      diagnostics,
      { ...options, applyGlobalOpacity: true },
    )
    if (clipRendered.hasDegraded) hasDegraded = true
    if (clipRendered.hasApproximated) hasApproximated = true
    reasons.push(...clipRendered.reasons)
    if (clipRendered.surface) {
      compositeSurface(baseSurface, clipRendered.surface, {
        blendMode: item.layer.blendMode ?? "normal",
        opacity: 1,
        atop: true,
      })
      usedCompositing = true
      reasons.push("PSD_CLIPPING_APPLIED")
    }
  }

  // 4. Analyze & apply base Layer Effects (`fillOpacity` vs `opacity` separated)
  const fxAnalysis = analyzeLayerEffects(entry.base, baseId)
  diagnostics.push(...fxAnalysis.diagnostics)
  if (fxAnalysis.hasHandledEffects) {
    usedCompositing = true
    reasons.push("PSD_EFFECTS_COMPOSITED")
  }
  if (fxAnalysis.hasTier3Degraded) {
    hasDegraded = true
    reasons.push(...fxAnalysis.diagnostics.map((d) => d.code))
  }
  if (fxAnalysis.hasApproximated) {
    hasApproximated = true
    reasons.push(...fxAnalysis.diagnostics.map((d) => d.code))
  }

  const finalSurface = applyLayerEffects(baseSurface, entry.base, {
    applyGlobalOpacity: options.applyGlobalOpacity ?? true,
  })
  if ((entry.base.fillOpacity ?? 1) < 0.999) {
    usedCompositing = true
  }

  return {
    surface: finalSurface,
    usedCompositing,
    hasDegraded,
    hasApproximated,
    reasons: [...new Set(reasons)],
  }
}

function buildEditableTextNode(
  layer: Layer,
  nodeId: string,
  cleanName: string,
  parentBox: Box,
  diagnostics: Diagnostic[],
): { node: ImportText; hasApproximated: boolean; reasons: string[] } {
  const text = layer.text!
  const style = text.style ?? text.styleRuns?.[0]?.style ?? {}
  const paragraph = text.paragraphStyle ?? text.paragraphStyleRuns?.[0]?.style
  const fontSize = Math.max(1, finiteNum(style.fontSize, 12))
  const justification = paragraph?.justification ?? "left"
  const box = getLayerBox(layer)
  const reasons: string[] = []
  let hasApproximated = false

  if ((text.styleRuns?.length ?? 0) > 1 || (text.paragraphStyleRuns?.length ?? 0) > 1) {
    hasApproximated = true
    reasons.push("PSD_TEXT_STYLE_APPROXIMATED")
    diagnostics.push({
      code: "PSD_TEXT_STYLE_APPROXIMATED",
      message: "PSD 文本包含多段样式，当前以主样式保留为可编辑文本。",
      nodeId,
      severity: "warning",
      nodeName: layer.name,
    })
  }

  // Map simple single Drop Shadow directly onto FairyGUI ImportText.shadow.
  let shadow: ImportShadow | null = null
  const firstShadow = (layer.effects?.disabled ? [] : (layer.effects?.dropShadow ?? [])).find(isEnabledFx)
  if (firstShadow) {
    const dist = Math.max(0, unitsToPx(firstShadow.distance, 0))
    const rad = ((firstShadow.angle ?? 120) * Math.PI) / 180
    shadow = {
      color: rgbaToHex(colorToRgba(firstShadow.color, { r: 0, g: 0, b: 0, a: 255 })),
      offsetX: Math.round(-Math.cos(rad) * dist),
      offsetY: Math.round(Math.sin(rad) * dist),
    }
  }

  const node: ImportText = {
    kind: "text",
    id: nodeId,
    name: cleanName,
    x: box.left - parentBox.left,
    y: box.top - parentBox.top,
    width: Math.max(1, box.right - box.left),
    height: Math.max(1, box.bottom - box.top),
    visible: layer.hidden !== true,
    opacity: clamp01(finiteNum(layer.opacity, 1)),
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    mask: false,
    constraints: null,
    layoutChild: true,
    text: text.text.replace(/\r/g, "\n"),
    fontFamily: style.font?.name || "Arial",
    ...(style.font?.name ? { fontPostScriptName: style.font.name } : {}),
    fontSize,
    color: rgbaToHex(colorToRgba(style.fillColor, { r: 255, g: 255, b: 255, a: 255 })),
    align: justification === "center" || justification === "justify-center"
      ? "center"
      : justification === "right" || justification === "justify-right" ? "right" : "left",
    verticalAlign: "top",
    lineHeight: finiteNum(style.leading) || null,
    letterSpacing: (finiteNum(style.tracking) * fontSize) / 1000,
    autoSize: "none",
    singleLine: false,
    bold: style.fauxBold === true,
    italic: style.fauxItalic === true,
    underline: style.underline === true,
    strikethrough: style.strikethrough === true,
    runs: [],
    shadow,
  }
  return { node, hasApproximated, reasons }
}

/**
 * Full Phase B PSD Offline Compositor.
 * Converts selected artboards/document into an `ImportDocument` with composited masks,
 * clipping chains, 6 Tier 1 Layer Effects, dual-track text/art-text, group merge baking,
 * Auto Trim offsets, and honest fidelity diagnostics.
 */
export async function compositePsdToImportDocument(
  psd: Psd,
  options: PsdCompositeOptions,
): Promise<PsdCompositeResult> {
  const diagnostics: Diagnostic[] = []
  const extraNodeMeta = new Map<string, Partial<HandoffNodeMeta>>()
  const assetBindings: Record<string, MakerImportBindingOverrideV1> = {}
  const forceScale9NodeIds = new Set<string>()

  const mergeNodeIds = options.mergeNodeIds ?? new Set<string>()
  const ignoreNodeIds = options.ignoreNodeIds ?? new Set<string>()
  const rasterizeNodeIds = options.rasterizeNodeIds ?? new Set<string>()
  const respectNamingTags = options.respectNamingTags !== false
  const autoTrim = options.autoTrim !== false

  if ((psd.bitsPerChannel ?? 8) > 8) {
    diagnostics.push({
      code: "PSD_PRECISION_REDUCED",
      nodeId: "psd:document",
      severity: "warning",
      message: `${psd.bitsPerChannel}-bit 通道已通过 sharp 归一化为 8-bit sRGB PNG。`,
    })
  }
  if (psd.colorMode !== undefined && psd.colorMode !== 3) {
    diagnostics.push({
      code: "PSD_COLOR_MANAGEMENT_UNVERIFIED",
      nodeId: "psd:document",
      severity: "warning",
      message: `源颜色模式 ${psd.colorMode} 已归一化为 sRGB，复杂 ICC 色彩配置请与整页真图对照。`,
    })
  }

  const convertChildren = async (children: Layer[], parentBox: Box, parentPath: number[]): Promise<ImportNode[]> => {
    const chains = groupSiblingClippingChains(children, parentPath)
    const out: ImportNode[] = []

    for (const chain of chains) {
      const base = chain.base
      const nodeId = computeLayerId(base, chain.basePath)
      const tags = parseLayerNamingTags(base.name ?? `Layer ${chain.basePath.join(".")}`, respectNamingTags)
      if (ignoreNodeIds.has(nodeId) || tags.ignore) continue

      // Standalone non-clipped adjustment layer: emit honest warning and skip.
      if (base.adjustment && !base.children) {
        diagnostics.push({
          code: "PSD_ADJUSTMENT_DROPPED",
          message: `独立调整图层 (${base.adjustment.type}) 跨越全局多层，离线导入已跳过。`,
          nodeId,
          severity: "warning",
          nodeName: base.name,
        })
        continue
      }

      const shouldMergeGroup = Boolean(base.children) && (
        tags.merge
        || mergeNodeIds.has(nodeId)
        || chain.clipped.length > 0
        || Boolean(base.effects && !base.effects.disabled)
        || Boolean(base.mask && !base.mask.disabled)
        || Boolean(base.vectorMask && !base.vectorMask.disable && base.vectorMask.paths?.length)
      )

      // 1. Unmerged folder -> ImportFrame preserving hierarchy
      if (base.children && !shouldMergeGroup) {
        const box = getLayerBox(base)
        const childNodes = await convertChildren(base.children, box, chain.basePath)
        const frame: ImportFrame = {
          kind: "frame",
          id: nodeId,
          name: tags.cleanName,
          x: box.left - parentBox.left,
          y: box.top - parentBox.top,
          width: Math.max(0, box.right - box.left),
          height: Math.max(0, box.bottom - box.top),
          visible: base.hidden !== true,
          opacity: clamp01(finiteNum(base.opacity, 1)),
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          mask: false,
          constraints: null,
          layoutChild: true,
          sourceType: "frame",
          variantProperties: {},
          layout: null,
          clipContent: false,
          backgroundColor: null,
          children: childNodes,
        }
        extraNodeMeta.set(nodeId, {
          sourceLayerName: base.name ?? tags.cleanName,
          fidelity: "exact",
          fidelityReasons: [],
          blendMode: base.blendMode ?? "pass through",
        })
        out.push(frame)
        continue
      }

      // 2. Editable UI Text (no clipping chain, not art text, no masks)
      const hasMask = Boolean((base.mask && !base.mask.disabled) || (base.vectorMask && !base.vectorMask.disable && base.vectorMask.paths?.length))
      if (base.text && chain.clipped.length === 0 && !hasMask && !isArtTextLayer(base, tags, rasterizeNodeIds.has(nodeId))) {
        const built = buildEditableTextNode(base, nodeId, tags.cleanName, parentBox, diagnostics)
        extraNodeMeta.set(nodeId, {
          sourceLayerName: base.name ?? tags.cleanName,
          fidelity: built.hasApproximated ? "approximated" : "exact",
          fidelityReasons: built.reasons,
          textMode: "editable",
          originalText: base.text.text.replace(/\r/g, "\n").slice(0, 4096),
          blendMode: base.blendMode ?? "normal",
        })
        out.push(built.node)
        continue
      }

      // 3. Composited Image (single raster/vector layer, art text, clipping chain, or merged group)
      const isArtText = Boolean(base.text)
      const rendered = compositeChainToSurface(chain, psd.width, psd.height, diagnostics, {
        ignoreNodeIds,
        respectNamingTags,
        // Keep layer opacity baked into PNG pixels so FairyGUI GImage opacity stays 1 unless hidden.
        applyGlobalOpacity: true,
      })

      // Warn if an isolated non-normal blend mode is exported as a standalone slice.
      const blendMode = base.blendMode ?? "normal"
      const isIsolatedSpecialBlend = blendMode !== "normal" && blendMode !== "pass through"
      if (isIsolatedSpecialBlend) {
        diagnostics.push({
          code: "PSD_BLEND_ISOLATED_APPROXIMATED",
          message: `图层使用混合模式 (${blendMode})，独立切图在透明底上无法与下方背景产生叠色；如需精确叠色请将其与底板所在组勾选「合并烘焙」。`,
          nodeId,
          severity: "warning",
          nodeName: base.name,
        })
      }

      if (!rendered.surface) {
        // Fallback: if art text had no cached raster pixels, preserve it as editable text instead of losing it.
        if (base.text) {
          const built = buildEditableTextNode(base, nodeId, tags.cleanName, parentBox, diagnostics)
          extraNodeMeta.set(nodeId, {
            sourceLayerName: base.name ?? tags.cleanName,
            fidelity: "approximated",
            fidelityReasons: [...built.reasons, "PSD_ART_TEXT_NO_CACHED_PIXELS"],
            textMode: "editable",
            originalText: base.text.text.replace(/\r/g, "\n").slice(0, 4096),
            blendMode,
          })
          out.push(built.node)
        } else {
          diagnostics.push({
            code: "PSD_LAYER_SKIPPED",
            message: "PSD 图层无可见像素或有效矢量内容，已跳过。",
            nodeId,
            severity: "warning",
            nodeName: base.name,
          })
        }
        continue
      }

      const rawBox = getLayerBox(base)
      const trimmed = autoTrim
        ? trimSurface(rendered.surface, rawBox.left, rawBox.top)
        : { surface: rendered.surface, trimOffset: { x: rendered.surface.left - rawBox.left, y: rendered.surface.top - rawBox.top } }
      if (!trimmed) continue

      const pngBytes = await encodeSurfacePng(trimmed.surface)
      const imgNode: ImportImage = {
        kind: "image",
        id: nodeId,
        name: tags.cleanName,
        x: trimmed.surface.left - parentBox.left,
        y: trimmed.surface.top - parentBox.top,
        width: trimmed.surface.width,
        height: trimmed.surface.height,
        visible: base.hidden !== true,
        opacity: 1,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        mask: false,
        constraints: null,
        layoutChild: true,
        format: "png",
        bytes: pngBytes,
      }

      assetBindings[nodeId] = {
        pixelRatio: 1,
        trimOffset: trimmed.trimOffset,
        scale9Grid: null,
      }
      if (tags.scale9) forceScale9NodeIds.add(nodeId)

      const reasons = [...rendered.reasons]
      if (isArtText) reasons.push("PSD_ART_TEXT_RASTERIZED")
      if (shouldMergeGroup) reasons.push("PSD_GROUP_MERGED")
      if (isIsolatedSpecialBlend) reasons.push("PSD_BLEND_ISOLATED_APPROXIMATED")

      let fidelity: DesignPluginFidelityLevel = "exact"
      if (rendered.hasDegraded) fidelity = "degraded"
      else if (rendered.hasApproximated || isIsolatedSpecialBlend) fidelity = "approximated"
      else if (rendered.usedCompositing || isArtText || shouldMergeGroup) fidelity = "composited"

      extraNodeMeta.set(nodeId, {
        sourceLayerName: base.name ?? tags.cleanName,
        fidelity,
        fidelityReasons: [...new Set(reasons)],
        ...(isArtText ? {
          textMode: "rasterized-art-text" as const,
          originalText: base.text!.text.replace(/\r/g, "\n").slice(0, 4096),
        } : {}),
        blendMode,
      })
      out.push(imgNode)
    }
    return out
  }

  const layers = psd.children ?? []
  const artboards = layers.filter((layer) => layer.artboard)
  const selectedSet = options.boardIds && options.boardIds.length > 0 ? new Set(options.boardIds) : null
  const roots: ImportFrame[] = []

  if (artboards.length > 0) {
    for (let idx = 0; idx < artboards.length; idx += 1) {
      const ab = artboards[idx]!
      const boardId = computeLayerId(ab, [idx])
      if (selectedSet && !selectedSet.has(boardId)) continue
      const abBox = getLayerBox(ab)
      const childNodes = await convertChildren(ab.children ?? [], abBox, [idx])
      roots.push({
        kind: "frame",
        id: boardId,
        name: ab.name || `Artboard ${idx + 1}`,
        x: 0,
        y: 0,
        width: Math.max(1, abBox.right - abBox.left),
        height: Math.max(1, abBox.bottom - abBox.top),
        visible: ab.hidden !== true,
        opacity: 1,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        mask: false,
        constraints: null,
        layoutChild: true,
        sourceType: "frame",
        variantProperties: {},
        layout: null,
        clipContent: true,
        backgroundColor: null,
        children: childNodes,
      })
    }
  } else {
    const docId = "psd:document"
    if (!selectedSet || selectedSet.has(docId)) {
      const docBox: Box = { left: 0, top: 0, right: psd.width, bottom: psd.height }
      const childNodes = await convertChildren(layers, docBox, [])
      roots.push({
        kind: "frame",
        id: docId,
        name: options.documentName,
        x: 0,
        y: 0,
        width: psd.width,
        height: psd.height,
        visible: true,
        opacity: 1,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        mask: false,
        constraints: null,
        layoutChild: true,
        sourceType: "frame",
        variantProperties: {},
        layout: null,
        clipContent: true,
        backgroundColor: null,
        children: childNodes,
      })
    }
  }

  return {
    document: {
      name: options.documentName,
      pages: [{ id: "psd:page", name: "Photoshop", roots }],
      diagnostics,
    },
    selectedBoards: roots,
    extraNodeMeta,
    assetBindings,
    forceScale9NodeIds,
  }
}

/**
 * Offline full-board composite renderer for PSDs saved without Maximize Compatibility (`compositeImageData`).
 */
export async function renderPsdBoardOfflineComposite(
  psd: Psd,
  boardLayer: Layer | null,
  boardPath: number[],
): Promise<Uint8Array> {
  const box: Box = boardLayer
    ? getLayerBox(boardLayer)
    : { left: 0, top: 0, right: psd.width, bottom: psd.height }
  const width = Math.max(1, Math.min(4096, Math.round(box.right - box.left)))
  const height = Math.max(1, Math.min(4096, Math.round(box.bottom - box.top)))
  const canvas = createSurface(box.left, box.top, width, height)
  const layers = boardLayer ? (boardLayer.children ?? []) : (psd.children ?? [])
  const diagnostics: Diagnostic[] = []

  const chains = groupSiblingClippingChains(layers, boardPath)
  for (const chain of chains) {
    if (chain.base.hidden) continue
    if (chain.base.adjustment) {
      applyAdjustmentToSurface(canvas, chain.base.adjustment, clamp01(chain.base.opacity ?? 1))
      continue
    }
    const rendered = compositeChainToSurface(chain, psd.width, psd.height, diagnostics, {
      ignoreNodeIds: new Set(),
      respectNamingTags: false,
      applyGlobalOpacity: true,
    })
    if (rendered.surface) {
      compositeSurface(canvas, rendered.surface, {
        blendMode: chain.base.blendMode ?? "normal",
        opacity: 1,
      })
    }
  }
  // Ensure clean opaque alpha background only where needed? Keep transparent PNG so UI over dark canvas looks accurate!
  return encodeSurfacePng(canvas)
}
