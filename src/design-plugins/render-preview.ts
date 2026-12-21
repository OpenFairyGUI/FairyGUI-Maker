import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { Resvg } from "@resvg/resvg-js"
import sharp, { type OverlayOptions } from "sharp"

import {
  MAKER_IMPORT_BUNDLE_MANIFEST,
  serializeMakerImportBundleV1,
  type MakerImportBindingOverrideV1,
  type MakerImportSourceKindV1,
} from "../design-import/bundle"
import type {
  Diagnostic,
  ImportDocument,
  ImportFrame,
  ImportImage,
  ImportNode,
  ImportPage,
} from "../design-import/model"
import {
  HANDOFF_META_SCHEMA_VERSION,
  type DesignHandoffMetaV1,
  type DesignPluginDiagnostic,
  type DesignPluginExtractResult,
  type DesignPluginFidelityLevel,
  type DesignPluginReferenceSource,
  type DesignPluginTreeNode,
  type HandoffAssetMeta,
  type HandoffBoardMeta,
  type HandoffNodeMeta,
} from "./protocol"
import { inspectPngForHandoff } from "./scale9-detect"

const MAX_RENDER_EDGE = 2048

export function safeFileSlug(raw: string, fallback = "board"): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64)
  return cleaned || fallback
}

export function sanitizeSuggestedAssetName(nodeName: string, format: "png" | "svg", index: number): string {
  const base = nodeName
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80)
  const stem = base || `slice_${String(index + 1).padStart(3, "0")}`
  return stem.toLowerCase().endsWith(`.${format}`) ? stem : `${stem}.${format}`
}

export function classifyNodeFidelity(
  nodeId: string,
  diagnosticsByNode: Map<string, Diagnostic[]>,
): { fidelity: DesignPluginFidelityLevel; reasons: string[] } {
  const items = diagnosticsByNode.get(nodeId) ?? []
  if (items.length === 0) return { fidelity: "exact", reasons: [] }
  const codes = [...new Set(items.map((item) => item.code))]
  const degradedCodes = new Set([
    "PSD_EFFECTS_DROPPED",
    "PSD_MASK_DROPPED",
    "PSD_ADJUSTMENT_DROPPED",
    "PSD_CLIPPING_DROPPED",
    "PSD_LAYER_SKIPPED",
    "FIG_IMAGE_FORMAT_UNSUPPORTED",
    "FIG_FILE_NODE_SKIPPED",
  ])
  if (codes.some((code) => degradedCodes.has(code))) {
    return { fidelity: "degraded", reasons: codes }
  }
  const approximatedCodes = new Set([
    "PSD_BLEND_APPROXIMATED",
    "PSD_TEXT_STYLE_APPROXIMATED",
    "FIG_EFFECTS_IGNORED",
    "FIG_IMAGE_FILL_APPROXIMATED",
    "FIG_TRANSFORM_APPROXIMATED",
    "FRAME_STYLE_DROPPED",
    "INSTANCE_OVERRIDES_IGNORED",
    "INSTANCE_OVERRIDES_PARTIAL",
    "FONT_FALLBACK_ENVIRONMENT_UNVERIFIED",
  ])
  if (codes.some((code) => approximatedCodes.has(code))) {
    return { fidelity: "approximated", reasons: codes }
  }
  if (codes.includes("RASTERIZED_NODE")) {
    return { fidelity: "composited", reasons: codes }
  }
  return { fidelity: "exact", reasons: codes }
}

export function indexDiagnosticsByNode(diagnostics: Diagnostic[]): Map<string, Diagnostic[]> {
  const map = new Map<string, Diagnostic[]>()
  for (const item of diagnostics) {
    const existing = map.get(item.nodeId)
    if (existing) existing.push(item)
    else map.set(item.nodeId, [item])
  }
  return map
}

export function countSubtreeStats(
  node: ImportNode,
  diagnosticsByNode: Map<string, Diagnostic[]>,
): { nodeCount: number; textCount: number; sliceCount: number; warningsCount: number } {
  let nodeCount = 1
  let textCount = node.kind === "text" ? 1 : 0
  let sliceCount = node.kind === "image" ? 1 : 0
  let warningsCount = (diagnosticsByNode.get(node.id)?.length ?? 0) > 0 ? 1 : 0
  if (node.kind === "frame") {
    for (const child of node.children) {
      const sub = countSubtreeStats(child, diagnosticsByNode)
      nodeCount += sub.nodeCount
      textCount += sub.textCount
      sliceCount += sub.sliceCount
      warningsCount += sub.warningsCount
    }
  }
  return { nodeCount, textCount, sliceCount, warningsCount }
}

export function buildTreeSummaryNode(
  node: ImportNode,
  diagnosticsByNode: Map<string, Diagnostic[]>,
  depth = 0,
  maxDepth = 8,
): DesignPluginTreeNode {
  const { fidelity, reasons } = classifyNodeFidelity(node.id, diagnosticsByNode)
  const lowerName = node.name.toLowerCase()
  const suggestedAction: DesignPluginTreeNode["suggestedAction"] = !node.visible || lowerName.includes("@ignore")
    ? "ignore"
    : lowerName.includes("@merge")
      ? "merge"
      : "keep"
  return {
    id: node.id,
    name: node.name,
    kind: node.kind,
    bounds: { x: node.x, y: node.y, width: node.width, height: node.height },
    visible: node.visible,
    fidelity,
    fidelityReasons: reasons,
    suggestedAction,
    children: node.kind === "frame" && depth < maxDepth
      ? node.children.map((child) => buildTreeSummaryNode(child, diagnosticsByNode, depth + 1, maxDepth))
      : [],
  }
}

function collectReferencedComponents(node: ImportNode, out: Set<string>): void {
  if (node.kind === "instance") {
    out.add(node.componentId)
    for (const ov of node.overrides) {
      if (ov.componentId) out.add(ov.componentId)
    }
  }
  if (node.kind === "frame") {
    for (const child of node.children) collectReferencedComponents(child, out)
  }
}

function findComponentRootById(document: ImportDocument, componentId: string): { page: ImportPage; root: ImportFrame } | null {
  const containsComponent = (node: ImportNode): boolean => {
    if (node.id === componentId && node.kind === "frame" && node.sourceType === "component") return true
    if (node.kind === "frame") return node.children.some(containsComponent)
    return false
  }
  for (const page of document.pages) {
    for (const root of page.roots) {
      if (containsComponent(root)) return { page, root }
    }
  }
  return null
}

function pruneIgnoredChildren(
  node: ImportNode,
  ignoreIds: Set<string>,
  replaceMap: Map<string, ImportImage>,
  respectNamingTags: boolean,
): ImportNode | null {
  if (ignoreIds.has(node.id)) return null
  if (respectNamingTags && node.name.toLowerCase().includes("@ignore")) return null
  const replacement = replaceMap.get(node.id)
  if (replacement) return replacement
  if (node.kind !== "frame") return node
  const nextChildren: ImportNode[] = []
  for (const child of node.children) {
    const pruned = pruneIgnoredChildren(child, ignoreIds, replaceMap, respectNamingTags)
    if (pruned) nextChildren.push(pruned)
  }
  return { ...node, children: nextChildren }
}

/**
 * Filters an ImportDocument to selected board IDs while keeping transitive
 * component definitions required by ImportInstance references so Bundle v1 stays valid.
 */
export function filterDocumentForBoards(
  document: ImportDocument,
  options: {
    boardIds: string[]
    ignoreNodeIds: Set<string>
    replaceNodes?: Map<string, ImportImage>
    respectNamingTags: boolean
  },
): { filtered: ImportDocument; selectedBoards: ImportFrame[] } {
  const selectedBoardSet = new Set(options.boardIds)
  const replaceMap = options.replaceNodes ?? new Map<string, ImportImage>()
  const keptRootsByPage = new Map<string, Map<string, ImportFrame>>()
  const selectedBoards: ImportFrame[] = []
  const queue: ImportFrame[] = []

  const addRoot = (pageId: string, root: ImportFrame, applyPrune: boolean) => {
    let pageRoots = keptRootsByPage.get(pageId)
    if (!pageRoots) {
      pageRoots = new Map()
      keptRootsByPage.set(pageId, pageRoots)
    }
    if (pageRoots.has(root.id)) return
    const nextRoot = applyPrune
      ? (pruneIgnoredChildren(root, options.ignoreNodeIds, replaceMap, options.respectNamingTags) as ImportFrame | null) ?? { ...root, children: [] }
      : root
    pageRoots.set(root.id, nextRoot)
    queue.push(nextRoot)
  }

  for (const page of document.pages) {
    for (const root of page.roots) {
      if (selectedBoardSet.has(root.id)) {
        addRoot(page.id, root, true)
        const stored = keptRootsByPage.get(page.id)?.get(root.id)
        if (stored) selectedBoards.push(stored)
      }
    }
  }

  // Pull in transitive component roots referenced by instances inside selected boards.
  const seenComponents = new Set<string>()
  while (queue.length > 0) {
    const current = queue.shift()!
    const refs = new Set<string>()
    collectReferencedComponents(current, refs)
    for (const compId of refs) {
      if (seenComponents.has(compId)) continue
      seenComponents.add(compId)
      const found = findComponentRootById(document, compId)
      if (found) addRoot(found.page.id, found.root, false)
    }
  }

  const pages: ImportPage[] = []
  for (const page of document.pages) {
    const kept = keptRootsByPage.get(page.id)
    if (!kept || kept.size === 0) continue
    pages.push({
      id: page.id,
      name: page.name,
      roots: [...kept.values()],
    })
  }

  const keptIds = new Set<string>()
  const collectIds = (node: ImportNode) => {
    keptIds.add(node.id)
    if (node.kind === "frame") node.children.forEach(collectIds)
  }
  pages.forEach((p) => p.roots.forEach(collectIds))

  const diagnostics = document.diagnostics.filter(
    (item) => keptIds.has(item.nodeId) || item.nodeId === "psd:document" || item.nodeId === "fig:document",
  )

  return {
    filtered: { name: document.name, pages, diagnostics },
    selectedBoards,
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&apos;")
}

/**
 * Renders an offline visual reference PNG for an ImportFrame using Sharp compositing
 * (for real PNG slices) + SVG shapes/text rasterized via Resvg.
 */
export async function renderBoardReferencePng(board: ImportFrame): Promise<Uint8Array> {
  const width = Math.max(1, Math.min(MAX_RENDER_EDGE, Math.round(board.width || 1)))
  const height = Math.max(1, Math.min(MAX_RENDER_EDGE, Math.round(board.height || 1)))
  const scale = Math.min(width / Math.max(1, board.width || 1), height / Math.max(1, board.height || 1))

  const overlays: Array<{ input: Buffer; left: number; top: number }> = []

  const renderSvgOverlay = (svg: string, w: number, h: number): Buffer => {
    const resvg = new Resvg(svg, { fitTo: { mode: "width", value: Math.max(1, w) } })
    return Buffer.from(resvg.render().asPng())
  }

  const visit = async (node: ImportNode, offsetX: number, offsetY: number): Promise<void> => {
    if (!node.visible || node.opacity <= 0) return
    const absX = offsetX + node.x
    const absY = offsetY + node.y
    const px = Math.round(absX * scale)
    const py = Math.round(absY * scale)
    const pw = Math.max(1, Math.round(node.width * scale))
    const ph = Math.max(1, Math.round(node.height * scale))

    if (node.kind === "frame") {
      if (node.backgroundColor && pw > 0 && ph > 0) {
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pw}" height="${ph}"><rect width="${pw}" height="${ph}" fill="${escapeXml(node.backgroundColor)}" fill-opacity="${node.opacity}"/></svg>`
        overlays.push({ input: renderSvgOverlay(svg, pw, ph), left: px, top: py })
      }
      for (const child of node.children) {
        await visit(child, absX, absY)
      }
      return
    }

    if (node.kind === "image") {
      if (px >= width || py >= height || px + pw <= 0 || py + ph <= 0) return
      try {
        const buf = node.format === "svg"
          ? renderSvgOverlay(new TextDecoder().decode(node.bytes), pw, ph)
          : await sharp(node.bytes).resize(pw, ph, { fit: "fill" }).png().toBuffer()
        overlays.push({ input: buf, left: px, top: py })
      } catch {
        // Ignore single broken slice in fallback reference preview.
      }
      return
    }

    if (node.kind === "shape") {
      if (px >= width || py >= height || px + pw <= 0 || py + ph <= 0) return
      const rx = node.cornerRadius ? Math.max(0, Math.round(node.cornerRadius[0] * scale)) : 0
      const strokeAttr = node.strokeColor && node.strokeWidth > 0
        ? ` stroke="${escapeXml(node.strokeColor)}" stroke-width="${Math.max(1, node.strokeWidth * scale)}"`
        : ""
      const shapeEl = node.shape === "ellipse"
        ? `<ellipse cx="${pw / 2}" cy="${ph / 2}" rx="${pw / 2}" ry="${ph / 2}" fill="${escapeXml(node.fillColor)}" fill-opacity="${node.opacity}"${strokeAttr}/>`
        : node.shape === "polygon" && node.points && node.points.length >= 6
          ? `<polygon points="${node.points.map((v) => (v * scale).toFixed(1)).join(",")}" fill="${escapeXml(node.fillColor)}" fill-opacity="${node.opacity}"${strokeAttr}/>`
          : `<rect width="${pw}" height="${ph}" rx="${rx}" ry="${rx}" fill="${escapeXml(node.fillColor)}" fill-opacity="${node.opacity}"${strokeAttr}/>`
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pw}" height="${ph}">${shapeEl}</svg>`
      try {
        overlays.push({ input: renderSvgOverlay(svg, pw, ph), left: px, top: py })
      } catch {
        // Ignore non-renderable shape in preview.
      }
      return
    }

    if (node.kind === "text") {
      if (px >= width || py >= height || px + pw <= 0 || py + ph <= 0) return
      const fontSize = Math.max(8, Math.round(node.fontSize * scale))
      const anchor = node.align === "center" ? "middle" : node.align === "right" ? "end" : "start"
      const tx = node.align === "center" ? pw / 2 : node.align === "right" ? pw : 0
      const line = (node.text.split(/\r?\n/)[0] ?? "").slice(0, 120)
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pw}" height="${ph}"><text x="${tx}" y="${Math.min(ph, fontSize)}" font-size="${fontSize}" fill="${escapeXml(node.color)}" fill-opacity="${node.opacity}" text-anchor="${anchor}" font-family="sans-serif">${escapeXml(line)}</text></svg>`
      try {
        overlays.push({ input: renderSvgOverlay(svg, pw, ph), left: px, top: py })
      } catch {
        // Ignore non-renderable text preview.
      }
    }
  }

  await visit(board, -board.x, -board.y)

  // Clip overlays to canvas bounds before compositing with sharp.
  const bounded: OverlayOptions[] = []
  for (const ov of overlays) {
    if (ov.left >= width || ov.top >= height) continue
    const meta = await sharp(ov.input).metadata().catch(() => null)
    const ow = meta?.width ?? 0
    const oh = meta?.height ?? 0
    if (ow <= 0 || oh <= 0) continue
    const cropLeft = Math.max(0, -ov.left)
    const cropTop = Math.max(0, -ov.top)
    const destLeft = Math.max(0, ov.left)
    const destTop = Math.max(0, ov.top)
    const visibleW = Math.min(ow - cropLeft, width - destLeft)
    const visibleH = Math.min(oh - cropTop, height - destTop)
    if (visibleW <= 0 || visibleH <= 0) continue
    const cropped = (cropLeft > 0 || cropTop > 0 || visibleW < ow || visibleH < oh)
      ? await sharp(ov.input).extract({ left: cropLeft, top: cropTop, width: visibleW, height: visibleH }).png().toBuffer()
      : ov.input
    bounded.push({ input: cropped, left: destLeft, top: destTop })
  }

  const base = sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 24, g: 26, b: 32, alpha: 1 },
    },
  })

  const rendered = bounded.length > 0 ? await base.composite(bounded).png().toBuffer() : await base.png().toBuffer()
  return new Uint8Array(rendered)
}

export async function writeHandoffPack(input: {
  handoffId: string
  outDir: string
  pluginId: string
  pluginVersion: string
  sourceKind: MakerImportSourceKindV1
  sourceName: string
  sourceSha256: string
  document: ImportDocument
  selectedBoards: ImportFrame[]
  references: Map<string, { bytes: Uint8Array; source: DesignPluginReferenceSource }>
  detectScale9: boolean
  extraNodeMeta?: Map<string, Partial<HandoffNodeMeta>>
  assetBindings?: Record<string, MakerImportBindingOverrideV1>
}): Promise<DesignPluginExtractResult> {
  const bundleFiles = await serializeMakerImportBundleV1({
    source: {
      kind: input.sourceKind,
      name: input.sourceName,
      sha256: input.sourceSha256,
    },
    document: input.document,
    assetBindings: input.assetBindings,
  })

  const bundleDir = path.join(input.outDir, "bundle")
  const refsDir = path.join(input.outDir, "references")
  await mkdir(path.join(bundleDir, "assets"), { recursive: true })
  await mkdir(refsDir, { recursive: true })

  for (const [relPath, bytes] of Object.entries(bundleFiles)) {
    const dest = path.join(bundleDir, relPath)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, bytes)
  }

  const manifest = JSON.parse(new TextDecoder().decode(bundleFiles[MAKER_IMPORT_BUNDLE_MANIFEST]!)) as {
    assets: Array<{ path: string; format: "png" | "svg"; sha256: string; byteLength: number }>
    bindings: Array<{ sourceNodeId: string; assetPath: string }>
  }

  const boardsMeta: HandoffBoardMeta[] = []
  for (const board of input.selectedBoards) {
    const refEntry = input.references.get(board.id)
    let referencePath: string | null = null
    let referenceSource: DesignPluginReferenceSource | null = null
    if (refEntry) {
      const fileName = `${safeFileSlug(board.id, "board")}.png`
      await writeFile(path.join(refsDir, fileName), refEntry.bytes)
      referencePath = `references/${fileName}`
      referenceSource = refEntry.source
    }
    boardsMeta.push({
      boardId: board.id,
      name: board.name,
      width: board.width,
      height: board.height,
      referencePath,
      referenceSource,
    })
  }

  const nodeById = new Map<string, ImportNode>()
  const componentNameById = new Map<string, string>()
  let textCount = 0
  const visitNodes = (node: ImportNode) => {
    nodeById.set(node.id, node)
    if (node.kind === "text") textCount += 1
    if (node.kind === "frame" && node.sourceType === "component") {
      componentNameById.set(node.id, node.name)
    }
    if (node.kind === "frame") node.children.forEach(visitNodes)
  }
  input.document.pages.forEach((p) => p.roots.forEach(visitNodes))

  const usageByAssetPath = new Map<string, string[]>()
  for (const binding of manifest.bindings) {
    const list = usageByAssetPath.get(binding.assetPath) ?? []
    list.push(binding.sourceNodeId)
    usageByAssetPath.set(binding.assetPath, list)
  }

  const assetsMeta: Record<string, HandoffAssetMeta> = {}
  for (let index = 0; index < manifest.assets.length; index += 1) {
    const asset = manifest.assets[index]!
    const bytes = bundleFiles[asset.path]!
    const boundNodeIds = usageByAssetPath.get(asset.path) ?? []
    const primaryNode = boundNodeIds.length > 0 ? nodeById.get(boundNodeIds[0]!) : undefined
    const suggestedName = sanitizeSuggestedAssetName(primaryNode?.name ?? "", asset.format, index)
    const probed = asset.format === "png"
      ? await inspectPngForHandoff(bytes, input.detectScale9)
      : { width: primaryNode ? Math.max(1, Math.round(primaryNode.width)) : null, height: primaryNode ? Math.max(1, Math.round(primaryNode.height)) : null, hasAlpha: true, suggestedScale9Grid: null }

    const assetId = `a_${String(index + 1).padStart(6, "0")}`
    assetsMeta[asset.path] = {
      assetId,
      assetPath: asset.path,
      suggestedName,
      width: probed.width,
      height: probed.height,
      byteLength: asset.byteLength,
      sha256: asset.sha256,
      hasAlpha: probed.hasAlpha,
      suggestedScale9Grid: probed.suggestedScale9Grid,
      usageCountInHandoff: Math.max(1, boundNodeIds.length),
    }
  }

  const diagnosticsByNode = indexDiagnosticsByNode(input.document.diagnostics)
  const nodesMeta: Record<string, HandoffNodeMeta> = {}
  for (const [nodeId, node] of nodeById.entries()) {
    const { fidelity, reasons } = classifyNodeFidelity(nodeId, diagnosticsByNode)
    const extra = input.extraNodeMeta?.get(nodeId)
    const componentHint = node.kind === "instance"
      ? (componentNameById.get(node.componentId) ?? node.componentId)
      : (node.kind === "frame" && (node.sourceType === "component" || node.sourceType === "componentSet") ? node.name : null)
    nodesMeta[nodeId] = {
      sourceLayerName: node.name,
      fidelity: extra?.fidelity ?? fidelity,
      fidelityReasons: extra?.fidelityReasons ?? reasons,
      ...(node.kind === "text" ? { textMode: "editable" as const, originalText: node.text.slice(0, 4096) } : {}),
      ...(extra?.textMode ? { textMode: extra.textMode } : {}),
      ...(extra?.originalText ? { originalText: extra.originalText } : {}),
      ...(extra?.blendMode ? { blendMode: extra.blendMode } : {}),
      componentHint: extra?.componentHint ?? componentHint,
    }
  }

  const diagnostics: DesignPluginDiagnostic[] = input.document.diagnostics.slice(0, 2_000).map((d) => ({
    code: d.code,
    message: d.message.slice(0, 4096),
    nodeId: d.nodeId,
    severity: d.severity,
    ...(d.nodeName ? { nodeName: d.nodeName } : {}),
  }))

  const meta: DesignHandoffMetaV1 = {
    schemaVersion: HANDOFF_META_SCHEMA_VERSION,
    handoffId: input.handoffId,
    plugin: { id: input.pluginId, version: input.pluginVersion },
    createdAt: new Date().toISOString(),
    source: {
      kind: input.sourceKind,
      name: input.sourceName,
      sha256: input.sourceSha256,
    },
    boards: boardsMeta,
    assetsMeta,
    nodesMeta,
    diagnostics,
  }

  const handoffMetaPath = path.join(input.outDir, "handoff-meta.json")
  await writeFile(handoffMetaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf-8")

  return {
    handoffId: input.handoffId,
    bundleDir: "bundle",
    bundleManifestPath: `bundle/${MAKER_IMPORT_BUNDLE_MANIFEST}`,
    handoffMetaPath: "handoff-meta.json",
    summary: {
      boardCount: boardsMeta.length,
      assetCount: manifest.assets.length,
      textCount,
      warningCount: diagnostics.length,
    },
  }
}
