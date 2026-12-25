import { createHash } from "node:crypto"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { Resvg } from "@resvg/resvg-js"
import { nodeId as figNodeId, parseFig, type FigDocument, type FigNode } from "openfig-core"
import sharp from "sharp"

import {
  collectFigmaPageRoots,
  compareFigmaPositions,
  importFigmaDocument,
} from "../../design-import/figma-file"
import type { Diagnostic, ImportFrame, ImportImage, ImportNode } from "../../design-import/model"
import {
  DesignPluginError,
  type DesignPluginDiagnostic,
  type DesignPluginExtractOptions,
  type DesignPluginExtractResult,
  type DesignPluginExtractSelection,
  type DesignPluginInspectBoard,
  type DesignPluginInspectResult,
  type DesignPluginReferenceSource,
  type DesignPluginTreeNode,
  type HandoffNodeMeta,
} from "../protocol"
import {
  buildTreeSummaryNode,
  countSubtreeStats,
  filterDocumentForBoards,
  indexDiagnosticsByNode,
  safeFileSlug,
  writeHandoffPack,
} from "../render-preview"
import { parseLayerNamingTags } from "../psd/naming-tags"

const MAX_INPUT_BYTES = 512 * 1024 * 1024
const MAX_RENDER_EDGE = 2048

async function readFigBytes(filePath: string): Promise<{ bytes: Uint8Array; sha256: string; name: string }> {
  const info = await stat(filePath).catch(() => null)
  if (!info || !info.isFile()) {
    throw new DesignPluginError("UNSUPPORTED_SOURCE", `Figma 文件不存在或无法读取：${filePath}`)
  }
  if (info.size > MAX_INPUT_BYTES) {
    throw new DesignPluginError("SOURCE_TOO_LARGE", `Figma 文件超过 512 MiB 上限 (${info.size} bytes)`)
  }
  const buf = await readFile(filePath)
  const sha256 = createHash("sha256").update(buf).digest("hex")
  return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), sha256, name: path.basename(filePath) }
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
}

function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return "0"
  return Math.abs(n - Math.round(n)) < 1e-4 ? String(Math.round(n)) : Number(n.toFixed(3)).toString()
}

function parseSvgColor(raw: string): { color: string; opacity?: number } {
  const s = raw.trim()
  const hex8 = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(s)
  if (hex8) {
    return { color: `#${hex8[1]}`, opacity: Number.parseInt(hex8[2]!, 16) / 255 }
  }
  const hex4 = /^#([0-9a-f])([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(s)
  if (hex4) {
    return {
      color: `#${hex4[1]}${hex4[1]}${hex4[2]}${hex4[2]}${hex4[3]}${hex4[3]}`,
      opacity: Number.parseInt(`${hex4[4]}${hex4[4]}`, 16) / 255,
    }
  }
  const rgba = /^rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/i.exec(s)
  if (rgba) {
    return {
      color: `rgb(${rgba[1]},${rgba[2]},${rgba[3]})`,
      opacity: Math.min(1, Math.max(0, Number.parseFloat(rgba[4]!))),
    }
  }
  return { color: s || "#000000" }
}

function svgColorAttrs(prefix: "fill" | "stroke" | "flood", raw: string): string {
  const parsed = parseSvgColor(raw)
  const opAttr = parsed.opacity !== undefined && parsed.opacity < 0.999
    ? ` ${prefix}-opacity="${fmtNum(parsed.opacity)}"`
    : ""
  return `${prefix}="${escapeXml(parsed.color)}"${opAttr}`
}

function roundedRectSvgPath(
  x: number,
  y: number,
  w: number,
  h: number,
  radii: [number, number, number, number] | null,
): string {
  if (!radii || radii.every((r) => r <= 0)) {
    return `M${fmtNum(x)} ${fmtNum(y)}H${fmtNum(x + w)}V${fmtNum(y + h)}H${fmtNum(x)}Z`
  }
  const maxR = Math.min(w, h) / 2
  const tl = Math.min(maxR, Math.max(0, radii[0]))
  const tr = Math.min(maxR, Math.max(0, radii[1]))
  const br = Math.min(maxR, Math.max(0, radii[2]))
  const bl = Math.min(maxR, Math.max(0, radii[3]))
  const parts: string[] = [
    `M${fmtNum(x + tl)} ${fmtNum(y)}`,
    `L${fmtNum(x + w - tr)} ${fmtNum(y)}`,
  ]
  if (tr > 0) parts.push(`Q${fmtNum(x + w)} ${fmtNum(y)} ${fmtNum(x + w)} ${fmtNum(y + tr)}`)
  parts.push(`L${fmtNum(x + w)} ${fmtNum(y + h - br)}`)
  if (br > 0) parts.push(`Q${fmtNum(x + w)} ${fmtNum(y + h)} ${fmtNum(x + w - br)} ${fmtNum(y + h)}`)
  parts.push(`L${fmtNum(x + bl)} ${fmtNum(y + h)}`)
  if (bl > 0) parts.push(`Q${fmtNum(x)} ${fmtNum(y + h)} ${fmtNum(x)} ${fmtNum(y + h - bl)}`)
  parts.push(`L${fmtNum(x)} ${fmtNum(y + tl)}`)
  if (tl > 0) parts.push(`Q${fmtNum(x)} ${fmtNum(y)} ${fmtNum(x + tl)} ${fmtNum(y)}`)
  parts.push("Z")
  return parts.join("")
}

async function toRasterDataUri(node: ImportImage): Promise<string | null> {
  try {
    if (node.format === "svg") {
      const pngBytes = new Resvg(new TextDecoder().decode(node.bytes), {
        fitTo: { mode: "width", value: Math.max(1, Math.round(node.width)) },
        font: { loadSystemFonts: false },
      }).render().asPng()
      return `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`
    }
    const raw = Buffer.from(node.bytes.buffer, node.bytes.byteOffset, node.bytes.byteLength)
    if (raw.byteLength >= 8 && raw[0] === 0x89 && raw[1] === 0x50 && raw[2] === 0x4e && raw[3] === 0x47) {
      return `data:image/png;base64,${raw.toString("base64")}`
    }
    if (raw.byteLength >= 3 && raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff) {
      return `data:image/jpeg;base64,${raw.toString("base64")}`
    }
    const pngBuf = await sharp(raw).png().toBuffer()
    return `data:image/png;base64,${pngBuf.toString("base64")}`
  } catch {
    return null
  }
}

/**
 * Renders a high-fidelity offline reference PNG for an ImportFrame using `@resvg/resvg-js` (tiny-skia) + `sharp`,
 * supporting rounded corners, strokes, drop shadows, clipContent, rotation, opacity, real PNG/SVG slices, and text.
 */
export async function renderFigmaBoardWithSkia(
  board: ImportFrame,
  componentById: Map<string, ImportFrame> = new Map(),
): Promise<Uint8Array> {
  const logicalW = Math.max(1, board.width || 1)
  const logicalH = Math.max(1, board.height || 1)
  const scale = Math.min(1, MAX_RENDER_EDGE / Math.max(logicalW, logicalH))
  const width = Math.max(1, Math.round(logicalW * scale))
  const height = Math.max(1, Math.round(logicalH * scale))

  const defs: string[] = []
  let defSeq = 0
  let hasText = false

  const addClipRect = (w: number, h: number): string => {
    const id = `c${++defSeq}`
    defs.push(`<clipPath id="${id}"><rect x="0" y="0" width="${fmtNum(w)}" height="${fmtNum(h)}"/></clipPath>`)
    return id
  }

  const addDropShadow = (offsetX: number, offsetY: number, stdDev: number, color: string): string => {
    const id = `s${++defSeq}`
    defs.push(
      `<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%">`
      + `<feDropShadow dx="${fmtNum(offsetX)}" dy="${fmtNum(offsetY)}" stdDeviation="${fmtNum(stdDev)}" ${svgColorAttrs("flood", color)}/>`
      + `</filter>`,
    )
    return id
  }

  const renderNode = async (node: ImportNode, isRoot = false, depth = 0): Promise<string> => {
    if (!node.visible || node.opacity <= 0 || depth > 40) return ""
    const transforms: string[] = []
    if (!isRoot && (Math.abs(node.x) > 1e-4 || Math.abs(node.y) > 1e-4)) {
      transforms.push(`translate(${fmtNum(node.x)} ${fmtNum(node.y)})`)
    }
    if (Math.abs(node.rotation) > 1e-4) {
      transforms.push(`rotate(${fmtNum(node.rotation)})`)
    }
    if (Math.abs(node.scaleX - 1) > 1e-4 || Math.abs(node.scaleY - 1) > 1e-4) {
      transforms.push(`scale(${fmtNum(node.scaleX)} ${fmtNum(node.scaleY)})`)
    }
    const op = Math.min(1, Math.max(0, node.opacity))
    const openGroup = () => {
      const attrs: string[] = []
      if (transforms.length > 0) attrs.push(`transform="${transforms.join(" ")}"`)
      if (op < 0.999) attrs.push(`opacity="${fmtNum(op)}"`)
      return attrs.length > 0 ? `<g ${attrs.join(" ")}>` : "<g>"
    }

    if (node.kind === "frame") {
      const parts: string[] = []
      if (node.backgroundColor && node.width > 0 && node.height > 0) {
        parts.push(`<rect x="0" y="0" width="${fmtNum(node.width)}" height="${fmtNum(node.height)}" ${svgColorAttrs("fill", node.backgroundColor)}/>`)
      }
      const childMarkup: string[] = []
      for (const child of node.children) {
        const rendered = await renderNode(child, false, depth + 1)
        if (rendered) childMarkup.push(rendered)
      }
      if (node.clipContent && node.width > 0 && node.height > 0) {
        const clipId = addClipRect(node.width, node.height)
        parts.push(`<g clip-path="url(#${clipId})">${childMarkup.join("")}</g>`)
      } else if (childMarkup.length > 0) {
        parts.push(childMarkup.join(""))
      }
      return `${openGroup()}${parts.join("")}</g>`
    }

    if (node.kind === "instance") {
      const master = componentById.get(node.componentId)
      if (master) {
        const sx = master.width > 0 ? node.width / master.width : 1
        const sy = master.height > 0 ? node.height / master.height : 1
        if (Math.abs(sx - 1) > 1e-4 || Math.abs(sy - 1) > 1e-4) {
          transforms.push(`scale(${fmtNum(sx)} ${fmtNum(sy)})`)
        }
        const inner = await renderNode(
          { ...master, x: 0, y: 0, visible: true, opacity: 1, rotation: 0, scaleX: 1, scaleY: 1 },
          true,
          depth + 1,
        )
        return `${openGroup()}${inner}</g>`
      }
      return `${openGroup()}<rect x="0" y="0" width="${fmtNum(node.width)}" height="${fmtNum(node.height)}" fill="rgb(120,140,220)" fill-opacity="0.25"/></g>`
    }

    if (node.kind === "shape") {
      const firstShadow = node.shadows[0]
      const filterAttr = firstShadow
        ? ` filter="url(#${addDropShadow(firstShadow.offsetX, firstShadow.offsetY, 2, firstShadow.color)})"`
        : ""
      const strokeAttr = node.strokeColor && node.strokeWidth > 0
        ? ` ${svgColorAttrs("stroke", node.strokeColor)} stroke-width="${fmtNum(node.strokeWidth)}"`
        : ""
      const fillAttr = svgColorAttrs("fill", node.fillColor)
      let geom: string
      if (node.shape === "ellipse") {
        const rx = Math.max(0, node.width / 2)
        const ry = Math.max(0, node.height / 2)
        geom = `<ellipse cx="${fmtNum(rx)}" cy="${fmtNum(ry)}" rx="${fmtNum(rx)}" ry="${fmtNum(ry)}" ${fillAttr}${strokeAttr}${filterAttr}/>`
      } else if (node.shape === "polygon" && node.points && node.points.length >= 6) {
        const pts: string[] = []
        for (let i = 0; i < node.points.length; i += 2) {
          pts.push(`${fmtNum(node.points[i]!)},${fmtNum(node.points[i + 1]!)}`)
        }
        geom = `<polygon points="${pts.join(" ")}" ${fillAttr}${strokeAttr}${filterAttr}/>`
      } else {
        const d = roundedRectSvgPath(0, 0, node.width, node.height, node.cornerRadius)
        geom = `<path d="${d}" ${fillAttr}${strokeAttr}${filterAttr}/>`
      }
      return `${openGroup()}${geom}</g>`
    }

    if (node.kind === "image") {
      if (node.width > 0 && node.height > 0) {
        const uri = await toRasterDataUri(node)
        if (uri) {
          return `${openGroup()}<image href="${uri}" x="0" y="0" width="${fmtNum(node.width)}" height="${fmtNum(node.height)}" preserveAspectRatio="none"/></g>`
        }
      }
      return ""
    }

    if (node.kind === "text") {
      hasText = true
      const fontSize = Math.max(6, node.fontSize)
      const weightAttr = node.bold ? ' font-weight="bold"' : ""
      const styleAttr = node.italic ? ' font-style="italic"' : ""
      const anchor = node.align === "center" ? "middle" : node.align === "right" ? "end" : "start"
      const tx = node.align === "center" ? node.width / 2 : node.align === "right" ? node.width : 0
      const lineStep = node.lineHeight && node.lineHeight > 0 ? node.lineHeight : fontSize * 1.25
      const filterAttr = node.shadow
        ? ` filter="url(#${addDropShadow(node.shadow.offsetX, node.shadow.offsetY, 1, node.shadow.color)})"`
        : ""
      const family = escapeXml(`${node.fontFamily}, sans-serif`)
      const lines = node.text.split(/\r?\n/)
      const tspans = lines
        .map((line, idx) => `<tspan x="${fmtNum(tx)}" y="${fmtNum(idx * lineStep + fontSize * 0.85)}">${escapeXml(line.slice(0, 200))}</tspan>`)
        .join("")
      return `${openGroup()}<text font-family="${family}" font-size="${fmtNum(fontSize)}"${weightAttr}${styleAttr} text-anchor="${anchor}" ${svgColorAttrs("fill", node.color)}${filterAttr}>${tspans}</text></g>`
    }

    return ""
  }

  const body = await renderNode(board, true, 0)
  const defsBlock = defs.length > 0 ? `<defs>${defs.join("")}</defs>` : ""
  const bgRect = `<rect x="0" y="0" width="${fmtNum(logicalW)}" height="${fmtNum(logicalH)}" ${svgColorAttrs("fill", board.backgroundColor ?? "#181a20")}/>`
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${fmtNum(logicalW)} ${fmtNum(logicalH)}">${defsBlock}${bgRect}${body}</svg>`

  const png = new Resvg(svg, {
    fitTo: { mode: "width", value: width },
    font: { loadSystemFonts: hasText, defaultFontFamily: "sans-serif" },
  }).render().asPng()
  return new Uint8Array(png.buffer, png.byteOffset, png.byteLength)
}

/**
 * Prunes a parsed `FigDocument` to only the selected board roots + transitive referenced
 * SYMBOL/COMPONENT_SET nodes so expensive Resvg vector rasterization only runs on selected frames!
 */
function pruneFigDocumentForSelection(figDoc: FigDocument, selectedBoardIds: Set<string>): FigDocument {
  const canvases = figDoc.nodes
    .filter((node) => node.phase !== "REMOVED" && node.type === "CANVAS")
    .sort((a, b) => compareFigmaPositions(a.parentIndex?.position ?? "", b.parentIndex?.position ?? ""))

  const allRootNodes = new Map<string, FigNode>()
  const dummyDiags: Diagnostic[] = []
  for (const page of canvases) {
    const pageChildren = [...(figDoc.childrenMap.get(figNodeId(page) ?? "") ?? [])]
      .filter((c) => c.phase !== "REMOVED")
      .sort((a, b) => compareFigmaPositions(a.parentIndex?.position ?? "", b.parentIndex?.position ?? ""))
    for (const child of pageChildren) {
      for (const root of collectFigmaPageRoots(figDoc, child, dummyDiags)) {
        const rid = figNodeId(root)
        if (rid) allRootNodes.set(rid, root)
      }
    }
  }

  // Map every SYMBOL ID -> top-level root containing it so transitive instances stay intact.
  const symbolToRootId = new Map<string, string>()
  const indexSymbols = (node: FigNode, rootId: string) => {
    const nid = figNodeId(node)
    if (nid && (node.type === "SYMBOL" || node.type === "COMPONENT_SET")) {
      symbolToRootId.set(nid, rootId)
    }
    for (const child of figDoc.childrenMap.get(nid ?? "") ?? []) {
      if (child.phase !== "REMOVED") indexSymbols(child, rootId)
    }
  }
  for (const [rid, root] of allRootNodes.entries()) {
    indexSymbols(root, rid)
  }

  const keptRootIds = new Set<string>()
  const queue: FigNode[] = []
  for (const boardId of selectedBoardIds) {
    const root = allRootNodes.get(boardId)
    if (root && !keptRootIds.has(boardId)) {
      keptRootIds.add(boardId)
      queue.push(root)
    }
  }
  if (queue.length === 0) return figDoc

  const collectDeps = (node: FigNode) => {
    const symIdObj = (node as { symbolData?: { symbolID?: { sessionID?: number; localID?: number } } }).symbolData?.symbolID
    if (symIdObj && Number.isInteger(symIdObj.sessionID) && Number.isInteger(symIdObj.localID)) {
      const targetSymId = `${symIdObj.sessionID}:${symIdObj.localID}`
      const ownerRootId = symbolToRootId.get(targetSymId)
      if (ownerRootId && !keptRootIds.has(ownerRootId)) {
        keptRootIds.add(ownerRootId)
        const ownerRoot = allRootNodes.get(ownerRootId)
        if (ownerRoot) queue.push(ownerRoot)
      }
    }
    const nid = figNodeId(node)
    for (const child of figDoc.childrenMap.get(nid ?? "") ?? []) {
      if (child.phase !== "REMOVED") collectDeps(child)
    }
  }
  while (queue.length > 0) {
    collectDeps(queue.shift()!)
  }

  // Build filtered childrenMap where each CANVAS only exposes kept roots (or sections containing kept roots).
  const nextChildrenMap = new Map(figDoc.childrenMap)
  const containsKeptRoot = (node: FigNode): boolean => {
    const nid = figNodeId(node)
    if (nid && keptRootIds.has(nid)) return true
    if (node.type === "SECTION") {
      return (figDoc.childrenMap.get(nid ?? "") ?? []).some((c) => c.phase !== "REMOVED" && containsKeptRoot(c))
    }
    return false
  }
  for (const page of canvases) {
    const pid = figNodeId(page)
    if (!pid) continue
    const filteredChildren = (figDoc.childrenMap.get(pid) ?? []).filter((c) => c.phase !== "REMOVED" && containsKeptRoot(c))
    nextChildrenMap.set(pid, filteredChildren)
  }

  return {
    ...figDoc,
    childrenMap: nextChildrenMap,
  }
}

function collectComponentIndex(document: { pages: Array<{ roots: ImportFrame[] }> }): {
  byId: Map<string, ImportFrame>
  hintById: Map<string, string>
} {
  const byId = new Map<string, ImportFrame>()
  const hintById = new Map<string, string>()
  const visit = (node: ImportNode, parentSetName?: string) => {
    if (node.kind !== "frame") return
    if (node.sourceType === "component") {
      byId.set(node.id, node)
      const variants = Object.entries(node.variantProperties)
      const variantSuffix = variants.length > 0 ? ` (${variants.map(([k, v]) => `${k}=${v}`).join(", ")})` : ""
      const baseLabel = parentSetName ? `${parentSetName}/${node.name}` : node.name
      hintById.set(node.id, `${baseLabel}${variantSuffix}`)
    }
    const nextSet = node.sourceType === "componentSet" ? node.name : parentSetName
    for (const child of node.children) visit(child, nextSet)
  }
  document.pages.forEach((p) => p.roots.forEach((r) => visit(r)))
  return { byId, hintById }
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

export async function inspectOfflineFigFile(
  filePath: string,
  previewDir: string,
  signal: AbortSignal,
  reportProgress: (phase: "inspect" | "decode" | "composite" | "encode", completed: number, total: number, message: string) => void,
): Promise<DesignPluginInspectResult> {
  reportProgress("inspect", 0, 3, "快速扫描 .fig 页面与顶层 Frame 目录（跳过未选画板矢量光栅化）...")
  const { bytes, sha256, name } = await readFigBytes(filePath)
  signal.throwIfAborted()

  const docName = name.replace(/\.fig$/i, "") || "FigmaDocument"
  let figDoc: FigDocument
  let document
  try {
    figDoc = parseFig(bytes)
    // Stage 1 uses vectorFallback="skip" so 100MB+ files enumerate all Pages/Frames without rasterizing everything.
    document = importFigmaDocument(figDoc, docName, "skip")
  } catch (error) {
    throw new DesignPluginError("DECODE_FAILED", `无法解析 .fig 文件：${error instanceof Error ? error.message : String(error)}`)
  }

  const diagnosticsByNode = indexDiagnosticsByNode(document.diagnostics)
  const { byId: componentById } = collectComponentIndex(document)
  const previewsSubdir = path.join(previewDir, "previews")
  await mkdir(previewsSubdir, { recursive: true })

  reportProgress("inspect", 1, 3, "使用 Skia 生成顶层 Frame 轻量预览...")
  const boards: DesignPluginInspectBoard[] = []
  const treeSummary: DesignPluginTreeNode[] = []

  const allEntries = document.pages.flatMap((page) =>
    page.roots.map((root) => ({ pageName: page.name, root })),
  )
  if (allEntries.length === 0) {
    throw new DesignPluginError("DECODE_FAILED", "该 .fig 文件不包含任何可提取的顶层 Frame/Component 画板。")
  }

  const multiPage = document.pages.length > 1
  for (let idx = 0; idx < allEntries.length && idx < 100; idx += 1) {
    signal.throwIfAborted()
    const { pageName, root } = allEntries[idx]!
    const displayName = multiPage ? `${pageName} / ${root.name}` : root.name
    const stats = countSubtreeStats(root, diagnosticsByNode)
    let previewPath: string | null = null
    let previewSource: DesignPluginReferenceSource | null = null
    if (idx < 24) {
      try {
        const previewBytes = await renderFigmaBoardWithSkia(root, componentById)
        const slug = `${safeFileSlug(root.id, `frame_${idx}`)}.png`
        await writeFile(path.join(previewsSubdir, slug), previewBytes)
        previewPath = `previews/${slug}`
        previewSource = "offline-rendered"
      } catch {
        previewPath = null
      }
    }
    boards.push({
      boardId: root.id,
      name: displayName,
      width: root.width,
      height: root.height,
      previewPath,
      previewSource,
      nodeCount: stats.nodeCount,
      textCount: stats.textCount,
      estimatedSliceCount: stats.sliceCount,
      warningsCount: stats.warningsCount,
    })
    treeSummary.push({
      ...buildTreeSummaryNode(root, diagnosticsByNode),
      name: displayName,
    })
  }

  reportProgress("inspect", 3, 3, "离线 .fig 预检完成")

  const compactDiagnostics: DesignPluginDiagnostic[] = document.diagnostics.slice(0, 2_000).map((d) => ({
    code: d.code,
    message: d.message,
    nodeId: d.nodeId,
    severity: d.severity,
    ...(d.nodeName ? { nodeName: d.nodeName } : {}),
  }))

  return {
    documentName: document.name,
    sourceKind: "fig",
    sourceSha256: sha256,
    boards,
    treeSummary,
    diagnostics: compactDiagnostics,
  }
}

export async function extractOfflineFigFile(
  input: {
    handoffId: string
    filePath: string
    outDir: string
    selection: DesignPluginExtractSelection
    options: DesignPluginExtractOptions
    pluginId: string
    pluginVersion: string
  },
  signal: AbortSignal,
  reportProgress: (phase: "inspect" | "decode" | "composite" | "encode", completed: number, total: number, message: string) => void,
): Promise<DesignPluginExtractResult> {
  reportProgress("decode", 0, 4, "仅针对勾选画板解码 .fig 节点与矢量切图...")
  const { bytes, sha256, name } = await readFigBytes(input.filePath)
  signal.throwIfAborted()

  const docName = name.replace(/\.fig$/i, "") || "FigmaDocument"
  let figDoc: FigDocument
  try {
    figDoc = parseFig(bytes)
  } catch (error) {
    throw new DesignPluginError("DECODE_FAILED", `无法解析 .fig 文件：${error instanceof Error ? error.message : String(error)}`)
  }

  // Prune unselected top-level boards BEFORE running vectorFallback="png" so huge .fig files stay fast & low-memory!
  const prunedFigDoc = pruneFigDocumentForSelection(figDoc, new Set(input.selection.boardIds))
  const document = importFigmaDocument(prunedFigDoc, docName, "png")

  const { byId: componentById, hintById: componentHintById } = collectComponentIndex(document)

  const prefiltered = filterDocumentForBoards(document, {
    boardIds: input.selection.boardIds,
    ignoreNodeIds: new Set(input.selection.ignoreNodeIds),
    respectNamingTags: input.options.respectNamingTags,
  })
  if (prefiltered.selectedBoards.length === 0) {
    throw new DesignPluginError("INVALID_REQUEST", `未在 .fig 中找到选定的画板：${input.selection.boardIds.join(", ")}`)
  }

  reportProgress("composite", 1, 4, "使用 Skia 渲染选定画板高清参考图与合并组...")
  const references = new Map<string, { bytes: Uint8Array; source: DesignPluginReferenceSource }>()
  for (const board of prefiltered.selectedBoards) {
    references.set(board.id, {
      bytes: await renderFigmaBoardWithSkia(board, componentById),
      source: "offline-rendered",
    })
  }

  // Optional group merge baking (`mergeNodeIds` or `@merge`) & `cropFromReferenceNodeIds`
  const replaceNodes = new Map<string, ImportImage>()
  const extraNodeMeta = new Map<string, Partial<HandoffNodeMeta>>()
  const mergeSet = new Set(input.selection.mergeNodeIds)
  const cropSet = new Set(input.selection.cropFromReferenceNodeIds)

  const absMap = new Map<string, { node: ImportNode; absX: number; absY: number; boardId: string }>()
  for (const board of prefiltered.selectedBoards) {
    collectAbsoluteBoxes(board, -board.x, -board.y, absMap, board.id)
  }

  // Collect `@merge` frames if respectNamingTags is enabled
  if (input.options.respectNamingTags) {
    for (const [nid, entry] of absMap.entries()) {
      if (entry.node.kind === "frame" && nid !== entry.boardId && parseLayerNamingTags(entry.node.name, true).merge) {
        mergeSet.add(nid)
      }
    }
  }

  for (const nid of mergeSet) {
    const entry = absMap.get(nid)
    if (!entry || entry.node.kind !== "frame" || nid === entry.boardId) continue
    const bakedBytes = await renderFigmaBoardWithSkia(entry.node, componentById)
    const tags = parseLayerNamingTags(entry.node.name, input.options.respectNamingTags)
    replaceNodes.set(nid, {
      kind: "image",
      id: entry.node.id,
      name: tags.cleanName,
      x: entry.node.x,
      y: entry.node.y,
      width: Math.max(1, Math.round(entry.node.width)),
      height: Math.max(1, Math.round(entry.node.height)),
      visible: entry.node.visible,
      opacity: 1,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      mask: false,
      constraints: entry.node.constraints,
      layoutChild: entry.node.layoutChild,
      format: "png",
      bytes: bakedBytes,
    })
    extraNodeMeta.set(nid, {
      sourceLayerName: entry.node.name,
      fidelity: "composited",
      fidelityReasons: ["FIG_GROUP_MERGED"],
    })
  }

  for (const nid of cropSet) {
    if (replaceNodes.has(nid)) continue
    const entry = absMap.get(nid)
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
    replaceNodes.set(nid, {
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
    extraNodeMeta.set(nid, {
      sourceLayerName: entry.node.name,
      fidelity: "composited",
      fidelityReasons: ["FIG_CROPPED_FROM_REFERENCE"],
    })
  }

  // Enrich all instances & components with rich `componentHint` (including Variant properties) for Common package matching!
  const enrichHints = (node: ImportNode) => {
    if (node.kind === "instance") {
      const hint = componentHintById.get(node.componentId)
      if (hint && !extraNodeMeta.has(node.id)) {
        extraNodeMeta.set(node.id, { componentHint: hint })
      }
    } else if (node.kind === "frame") {
      const hint = componentHintById.get(node.id)
      if (hint && !extraNodeMeta.has(node.id)) {
        extraNodeMeta.set(node.id, { componentHint: hint })
      }
      node.children.forEach(enrichHints)
    }
  }
  prefiltered.filtered.pages.forEach((p) => p.roots.forEach(enrichHints))

  const finalFiltered = replaceNodes.size > 0
    ? filterDocumentForBoards(document, {
      boardIds: input.selection.boardIds,
      ignoreNodeIds: new Set(input.selection.ignoreNodeIds),
      replaceNodes,
      respectNamingTags: input.options.respectNamingTags,
    })
    : prefiltered

  reportProgress("encode", 3, 4, "封装 Maker Import Bundle v1 与九宫格探测...")
  const result = await writeHandoffPack({
    handoffId: input.handoffId,
    outDir: input.outDir,
    pluginId: input.pluginId,
    pluginVersion: input.pluginVersion,
    sourceKind: "fig",
    sourceName: name,
    sourceSha256: sha256,
    document: finalFiltered.filtered,
    selectedBoards: finalFiltered.selectedBoards,
    references,
    detectScale9: input.options.detectScale9,
    extraNodeMeta,
  })

  reportProgress("encode", 4, 4, "离线 .fig 提取完成")
  return result
}
