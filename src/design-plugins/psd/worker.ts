import { createHash } from "node:crypto"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { Resvg } from "@resvg/resvg-js"
import { getCompositeImageData, initializeCanvas, readPsd, type Layer, type PixelData } from "ag-psd"
import sharp from "sharp"

import type { Diagnostic, ImportImage, ImportNode } from "../../design-import/model"
import {
  DesignPluginError,
  type DesignPluginDiagnostic,
  type DesignPluginFidelityLevel,
  type DesignPluginInspectBoard,
  type DesignPluginReferenceSource,
  type DesignPluginTreeNode,
} from "../protocol"
import { safeFileSlug, writeHandoffPack } from "../render-preview"
import { runDesignPluginWorker } from "../worker-runtime"
import {
  compositePsdToImportDocument,
  computeLayerId,
  getLayerBox,
  isArtTextLayer,
  renderPsdBoardOfflineComposite,
  type Box,
} from "./compositor"
import { analyzeLayerEffects } from "./effects"
import { parseLayerNamingTags } from "./naming-tags"
import { SUPPORTED_BLEND_MODES } from "./pixel-ops"

const PLUGIN_ID = "maker.builtin.psd"
const PLUGIN_VERSION = "1.1.0"
const MAX_INPUT_BYTES = 512 * 1024 * 1024

initializeCanvas(
  () => { throw new Error("Canvas access is unavailable") },
  (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as ImageData,
)

function normalizeRgba(image: PixelData): Uint8Array {
  if (image.data instanceof Uint16Array) {
    return Uint8Array.from(image.data, (v) => Math.round(v / 257))
  }
  if (image.data instanceof Float32Array) {
    return Uint8Array.from(image.data, (v) => Math.round(Math.min(1, Math.max(0, v)) * 255))
  }
  return new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength)
}

async function encodeCompositePng(image: PixelData | undefined, cropBox?: Box): Promise<Uint8Array | null> {
  if (!image || image.width <= 0 || image.height <= 0) return null
  const rgba = normalizeRgba(image)
  let pipeline = sharp(rgba, { raw: { width: image.width, height: image.height, channels: 4 } }).toColorspace("srgb")
  if (cropBox) {
    const left = Math.max(0, Math.min(image.width - 1, Math.round(cropBox.left)))
    const top = Math.max(0, Math.min(image.height - 1, Math.round(cropBox.top)))
    const right = Math.max(left + 1, Math.min(image.width, Math.round(cropBox.right)))
    const bottom = Math.max(top + 1, Math.min(image.height, Math.round(cropBox.bottom)))
    const width = right - left
    const height = bottom - top
    if (width <= 0 || height <= 0) return null
    if (left > 0 || top > 0 || width < image.width || height < image.height) {
      pipeline = pipeline.extract({ left, top, width, height })
    }
  }
  const buf = await pipeline.png({ compressionLevel: 6 }).toBuffer()
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

function buildInspectTreeFromLayer(
  layer: Layer,
  parentBox: Box,
  pathIndices: number[],
  diagnostics: Diagnostic[],
  root = false,
  depth = 0,
): { node: DesignPluginTreeNode; nodeCount: number; textCount: number; sliceCount: number; warningsCount: number } {
  const id = computeLayerId(layer, pathIndices)
  const rawName = layer.name || `Layer ${pathIndices.join(".")}`
  const tags = parseLayerNamingTags(rawName, true)
  const box = getLayerBox(layer)

  const fxAnalysis = analyzeLayerEffects(layer, id)
  diagnostics.push(...fxAnalysis.diagnostics)

  const reasons: string[] = fxAnalysis.diagnostics.map((d) => d.code)
  let fidelity: DesignPluginFidelityLevel = "exact"

  const hasMask = Boolean((layer.mask && !layer.mask.disabled) || (layer.realMask && !layer.realMask.disabled))
  const hasVectorMask = Boolean(layer.vectorMask && !layer.vectorMask.disable && layer.vectorMask.paths?.length)
  const isClipped = layer.clipping === true
  const isArtText = Boolean(layer.text && isArtTextLayer(layer, tags, false))
  const isStandaloneAdjustment = Boolean(layer.adjustment && !isClipped)
  const isSpecialIsolatedBlend = Boolean(
    layer.blendMode
    && !["normal", "pass through"].includes(layer.blendMode.toLowerCase())
    && SUPPORTED_BLEND_MODES.has(layer.blendMode.toLowerCase()),
  )

  if (isStandaloneAdjustment) {
    diagnostics.push({
      code: "PSD_ADJUSTMENT_DROPPED",
      message: `独立调整图层 (${layer.adjustment!.type}) 未剪贴至单一图层，离线导入将跳过。`,
      nodeId: id,
      severity: "warning",
      nodeName: rawName,
    })
    reasons.push("PSD_ADJUSTMENT_DROPPED")
  }
  if (isSpecialIsolatedBlend && !isClipped) {
    reasons.push("PSD_BLEND_ISOLATED_APPROXIMATED")
  }
  if (hasMask) reasons.push("PSD_MASK_COMPOSITED")
  if (hasVectorMask) reasons.push("PSD_VECTOR_MASK_COMPOSITED")
  if (isClipped) reasons.push("PSD_CLIPPING_COMPOSITED")
  if (fxAnalysis.hasHandledEffects) reasons.push("PSD_EFFECTS_COMPOSITED")
  if (isArtText) reasons.push("PSD_ART_TEXT_RASTERIZED")

  if (fxAnalysis.hasTier3Degraded || isStandaloneAdjustment) {
    fidelity = "degraded"
  } else if (fxAnalysis.hasApproximated || (isSpecialIsolatedBlend && !isClipped)) {
    fidelity = "approximated"
  } else if (fxAnalysis.hasHandledEffects || hasMask || hasVectorMask || isClipped || isArtText || tags.merge) {
    fidelity = "composited"
  }

  const kind: DesignPluginTreeNode["kind"] = layer.children
    ? "frame"
    : layer.text && !isArtText
      ? "text"
      : "image"
  const visible = layer.hidden !== true
  const suggestedAction: DesignPluginTreeNode["suggestedAction"] = !visible || tags.ignore
    ? "ignore"
    : tags.merge
      ? "merge"
      : fidelity === "degraded" && kind !== "frame"
        ? "crop"
        : "keep"

  let nodeCount = 1
  let textCount = kind === "text" ? 1 : 0
  let sliceCount = kind === "image" ? 1 : 0
  let warningsCount = (fidelity === "degraded" || fidelity === "approximated") ? 1 : 0
  const children: DesignPluginTreeNode[] = []

  if (layer.children && depth < 8) {
    layer.children.forEach((child, idx) => {
      const sub = buildInspectTreeFromLayer(child, box, [...pathIndices, idx], diagnostics, false, depth + 1)
      children.push(sub.node)
      nodeCount += sub.nodeCount
      textCount += sub.textCount
      sliceCount += sub.sliceCount
      warningsCount += sub.warningsCount
    })
  }

  return {
    node: {
      id,
      name: rawName,
      kind,
      bounds: {
        x: root ? 0 : box.left - parentBox.left,
        y: root ? 0 : box.top - parentBox.top,
        width: Math.max(0, box.right - box.left),
        height: Math.max(0, box.bottom - box.top),
      },
      visible,
      fidelity,
      fidelityReasons: [...new Set(reasons)],
      suggestedAction,
      children,
    },
    nodeCount,
    textCount,
    sliceCount,
    warningsCount,
  }
}

async function readSourceBytes(filePath: string): Promise<{ bytes: Uint8Array; sha256: string; name: string }> {
  const info = await stat(filePath).catch(() => null)
  if (!info || !info.isFile()) {
    throw new DesignPluginError("UNSUPPORTED_SOURCE", `PSD 文件不存在或无法读取：${filePath}`)
  }
  if (info.size > MAX_INPUT_BYTES) {
    throw new DesignPluginError("SOURCE_TOO_LARGE", `PSD 文件超过 512 MiB 上限 (${info.size} bytes)`)
  }
  const buf = await readFile(filePath)
  const sha256 = createHash("sha256").update(buf).digest("hex")
  return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), sha256, name: path.basename(filePath) }
}

function collectAbsoluteBoxes(
  node: ImportNode,
  offsetX: number,
  offsetY: number,
  out: Map<string, { node: ImportNode; absX: number; absY: number; boardId: string }>,
  boardId: string,
) {
  const absX = offsetX + node.x
  const absY = offsetY + node.y
  out.set(node.id, { node, absX, absY, boardId })
  if (node.kind === "frame") {
    for (const child of node.children) {
      collectAbsoluteBoxes(child, absX, absY, out, boardId)
    }
  }
}

function replaceNodesInTree(node: ImportNode, replacements: Map<string, ImportImage>): ImportNode {
  const rep = replacements.get(node.id)
  if (rep) return rep
  if (node.kind !== "frame") return node
  return {
    ...node,
    children: node.children.map((child) => replaceNodesInTree(child, replacements)),
  }
}

runDesignPluginWorker({
  health() {
    // Verify @resvg/resvg-js (tiny-skia) native addon is functional inside this child process.
    const probe = new Resvg(
      '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="#ffffff"/></svg>',
      { font: { loadSystemFonts: false } },
    ).render().asPng()
    if (probe.byteLength === 0) throw new Error("resvg probe returned empty PNG")
    return {
      id: PLUGIN_ID,
      version: PLUGIN_VERSION,
      ready: true,
      details: "ag-psd + @resvg/resvg-js (tiny-skia) + sharp + Phase B offline PSD compositor",
    }
  },

  async inspect({ source, previewDir }, ctx) {
    if (source.kind !== "file") {
      throw new DesignPluginError("UNSUPPORTED_SOURCE", "PSD 插件仅支持本地 .psd 文件输入。")
    }
    ctx.reportProgress({ phase: "inspect", completed: 0, total: 3, message: "低内存扫描 PSD 图层元数据与 Composite 真图..." })
    const { bytes, sha256, name } = await readSourceBytes(source.path)
    ctx.signal.throwIfAborted()

    let psd
    try {
      psd = readPsd(bytes, {
        skipLayerImageData: true,
        skipCompositeImageData: false,
        skipThumbnail: true,
        skipLinkedFilesData: true,
        useImageData: true,
        totalMemoryLimit: 512 * 1024 * 1024,
      })
    } catch (error) {
      throw new DesignPluginError("DECODE_FAILED", `无法解析 PSD 文件：${error instanceof Error ? error.message : String(error)}`)
    }

    ctx.reportProgress({ phase: "inspect", completed: 1, total: 3, message: "生成画板结构与整页参考图预览..." })
    const previewsSubdir = path.join(previewDir, "previews")
    await mkdir(previewsSubdir, { recursive: true })

    const diagnostics: Diagnostic[] = []
    const documentBox: Box = { left: 0, top: 0, right: psd.width, bottom: psd.height }
    const layers = psd.children ?? []
    const artboards = layers.filter((layer) => layer.artboard)
    const boards: DesignPluginInspectBoard[] = []
    const treeSummary: DesignPluginTreeNode[] = []

    if (artboards.length > 0) {
      for (let idx = 0; idx < artboards.length; idx += 1) {
        const ab = artboards[idx]!
        const abBox = getLayerBox(ab)
        const sub = buildInspectTreeFromLayer(ab, abBox, [idx], diagnostics, true, 0)
        const previewBytes = await encodeCompositePng(psd.imageData, abBox)
        let previewPath: string | null = null
        let previewSource: DesignPluginReferenceSource | null = null
        if (previewBytes) {
          const slug = `${safeFileSlug(sub.node.id, `board_${idx}`)}.png`
          await writeFile(path.join(previewsSubdir, slug), previewBytes)
          previewPath = `previews/${slug}`
          previewSource = "psd-composite"
        }
        boards.push({
          boardId: sub.node.id,
          name: sub.node.name,
          width: sub.node.bounds.width,
          height: sub.node.bounds.height,
          previewPath,
          previewSource,
          nodeCount: sub.nodeCount,
          textCount: sub.textCount,
          estimatedSliceCount: sub.sliceCount,
          warningsCount: sub.warningsCount,
        })
        treeSummary.push(sub.node)
      }
    } else {
      const rootId = "psd:document"
      const rootName = name.replace(/\.psd$/i, "") || "PhotoshopDocument"
      const children: DesignPluginTreeNode[] = []
      let nodeCount = 1
      let textCount = 0
      let sliceCount = 0
      let warningsCount = 0
      layers.forEach((layer, idx) => {
        const sub = buildInspectTreeFromLayer(layer, documentBox, [idx], diagnostics, false, 1)
        children.push(sub.node)
        nodeCount += sub.nodeCount
        textCount += sub.textCount
        sliceCount += sub.sliceCount
        warningsCount += sub.warningsCount
      })
      const previewBytes = await encodeCompositePng(psd.imageData)
      let previewPath: string | null = null
      let previewSource: DesignPluginReferenceSource | null = null
      if (previewBytes) {
        const slug = `${safeFileSlug(rootId, "document")}.png`
        await writeFile(path.join(previewsSubdir, slug), previewBytes)
        previewPath = `previews/${slug}`
        previewSource = "psd-composite"
      }
      boards.push({
        boardId: rootId,
        name: rootName,
        width: psd.width,
        height: psd.height,
        previewPath,
        previewSource,
        nodeCount,
        textCount,
        estimatedSliceCount: sliceCount,
        warningsCount,
      })
      treeSummary.push({
        id: rootId,
        name: rootName,
        kind: "frame",
        bounds: { x: 0, y: 0, width: psd.width, height: psd.height },
        visible: true,
        fidelity: warningsCount > 0 ? "approximated" : "composited",
        fidelityReasons: [],
        suggestedAction: "keep",
        children,
      })
    }

    ctx.reportProgress({ phase: "inspect", completed: 3, total: 3, message: "PSD 预检完成" })

    const compactDiagnostics: DesignPluginDiagnostic[] = diagnostics.slice(0, 2_000).map((d) => ({
      code: d.code,
      message: d.message,
      nodeId: d.nodeId,
      severity: d.severity,
      ...(d.nodeName ? { nodeName: d.nodeName } : {}),
    }))

    return {
      documentName: name.replace(/\.psd$/i, "") || name,
      sourceKind: "psd",
      sourceSha256: sha256,
      boards,
      treeSummary,
      diagnostics: compactDiagnostics,
    }
  },

  async extract({ handoffId, source, outDir, selection, options }, ctx) {
    if (source.kind !== "file") {
      throw new DesignPluginError("UNSUPPORTED_SOURCE", "PSD 插件仅支持本地 .psd 文件输入。")
    }
    ctx.reportProgress({ phase: "decode", completed: 0, total: 4, message: "惰性加载 PSD 图层通道与合成真图..." })
    const { bytes, sha256, name } = await readSourceBytes(source.path)
    ctx.signal.throwIfAborted()

    let psd
    try {
      // Lazy decoding: `useRawData: true` avoids decompressing unselected artboards into RAM.
      psd = readPsd(bytes, {
        useRawData: true,
        skipLayerImageData: false,
        skipCompositeImageData: false,
        skipThumbnail: true,
        skipLinkedFilesData: true,
        totalMemoryLimit: 512 * 1024 * 1024,
      })
    } catch (error) {
      throw new DesignPluginError("DECODE_FAILED", `无法解析 PSD 文件：${error instanceof Error ? error.message : String(error)}`)
    }

    const docName = name.replace(/\.psd$/i, "") || "PhotoshopDocument"
    const layers = psd.children ?? []
    const artboards = layers.filter((layer) => layer.artboard)
    const artboardById = new Map<string, { layer: Layer; index: number; box: Box }>()
    artboards.forEach((ab, idx) => {
      artboardById.set(computeLayerId(ab, [idx]), { layer: ab, index: idx, box: getLayerBox(ab) })
    })

    ctx.reportProgress({ phase: "composite", completed: 1, total: 4, message: "执行蒙版、剪贴链、6 大图层样式与组级离屏合成..." })
    const compositeResult = await compositePsdToImportDocument(psd, {
      documentName: docName,
      boardIds: selection.boardIds,
      mergeNodeIds: new Set(selection.mergeNodeIds),
      ignoreNodeIds: new Set(selection.ignoreNodeIds),
      rasterizeNodeIds: new Set(selection.rasterizeNodeIds),
      respectNamingTags: options.respectNamingTags,
      autoTrim: options.autoTrim,
    })

    if (compositeResult.selectedBoards.length === 0) {
      throw new DesignPluginError("INVALID_REQUEST", `未在 PSD 中找到选定的画板：${selection.boardIds.join(", ")}`)
    }

    // Extract ground-truth Photoshop Composite reference image per selected board,
    // or fall back to full offline Phase B compositing when saved without Maximize Compatibility.
    let compositeImage: PixelData | undefined
    try {
      compositeImage = psd.imageData ?? getCompositeImageData(psd)
    } catch {
      compositeImage = undefined
    }

    const references = new Map<string, { bytes: Uint8Array; source: DesignPluginReferenceSource }>()
    for (const board of compositeResult.selectedBoards) {
      const abEntry = artboardById.get(board.id)
      const compositeBytes = await encodeCompositePng(compositeImage, abEntry?.box)
      if (compositeBytes) {
        references.set(board.id, { bytes: compositeBytes, source: "psd-composite" })
      } else {
        const renderedRef = await renderPsdBoardOfflineComposite(
          psd,
          abEntry?.layer ?? null,
          abEntry ? [abEntry.index] : [],
        )
        references.set(board.id, { bytes: renderedRef, source: "offline-rendered" })
      }
    }

    // Optional Tier 3 fallback: crop explicitly requested nodes directly from ground-truth reference PNG.
    let finalDocument = compositeResult.document
    if (selection.cropFromReferenceNodeIds.length > 0) {
      const cropSet = new Set(selection.cropFromReferenceNodeIds)
      const absMap = new Map<string, { node: ImportNode; absX: number; absY: number; boardId: string }>()
      for (const board of compositeResult.selectedBoards) {
        collectAbsoluteBoxes(board, -board.x, -board.y, absMap, board.id)
      }
      const replacements = new Map<string, ImportImage>()
      for (const nodeId of cropSet) {
        const entry = absMap.get(nodeId)
        if (!entry) continue
        const ref = references.get(entry.boardId)
        if (!ref) continue
        const refMeta = await sharp(ref.bytes).metadata().catch(() => null)
        if (!refMeta?.width || !refMeta?.height) continue
        const left = Math.max(0, Math.min(refMeta.width - 1, Math.round(entry.absX)))
        const top = Math.max(0, Math.min(refMeta.height - 1, Math.round(entry.absY)))
        const width = Math.max(1, Math.min(refMeta.width - left, Math.round(entry.node.width)))
        const height = Math.max(1, Math.min(refMeta.height - top, Math.round(entry.node.height)))
        const cropped = await sharp(ref.bytes).extract({ left, top, width, height }).png().toBuffer()
        replacements.set(nodeId, {
          kind: "image",
          id: entry.node.id,
          name: entry.node.name,
          x: entry.node.x,
          y: entry.node.y,
          width,
          height,
          visible: entry.node.visible,
          opacity: 1,
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          mask: false,
          constraints: entry.node.constraints,
          layoutChild: entry.node.layoutChild,
          format: "png",
          bytes: new Uint8Array(cropped),
        })
        compositeResult.assetBindings[nodeId] = { pixelRatio: 1, trimOffset: { x: 0, y: 0 }, scale9Grid: null }
        compositeResult.extraNodeMeta.set(nodeId, {
          sourceLayerName: entry.node.name,
          fidelity: "composited",
          fidelityReasons: ["PSD_CROPPED_FROM_COMPOSITE"],
        })
      }
      if (replacements.size > 0) {
        finalDocument = {
          ...finalDocument,
          pages: finalDocument.pages.map((page) => ({
            ...page,
            roots: page.roots.map((r) => replaceNodesInTree(r, replacements) as typeof r),
          })),
        }
      }
    }

    ctx.reportProgress({ phase: "encode", completed: 3, total: 4, message: "封装 Maker Import Bundle v1 与九宫格探测..." })
    const result = await writeHandoffPack({
      handoffId,
      outDir,
      pluginId: PLUGIN_ID,
      pluginVersion: PLUGIN_VERSION,
      sourceKind: "psd",
      sourceName: name,
      sourceSha256: sha256,
      document: finalDocument,
      selectedBoards: compositeResult.selectedBoards,
      references,
      detectScale9: options.detectScale9,
      extraNodeMeta: compositeResult.extraNodeMeta,
      assetBindings: compositeResult.assetBindings,
    })

    ctx.reportProgress({ phase: "encode", completed: 4, total: 4, message: "PSD 离线合成与提取完成" })
    return result
  },
})
