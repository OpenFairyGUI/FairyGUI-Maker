import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import sharp from "sharp"

import type {
  Diagnostic,
  ImportDocument,
  ImportFrame,
  ImportImage,
  ImportNode,
  ImportShadow,
  ImportShape,
  ImportText,
} from "../../design-import/model"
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
import { safeFileSlug, writeHandoffPack } from "../render-preview"
import { parseLayerNamingTags } from "../psd/naming-tags"

const FIGMA_API_ORIGIN = "https://api.figma.com"
const MAX_CLOUD_IMAGE_BYTES = 32 * 1024 * 1024
const IMAGE_BATCH_SIZE = 40

export type ParsedFigmaUrl = {
  fileKey: string
  nodeId: string | null
  canonicalUrl: string
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

interface FigmaRestColor {
  r: number
  g: number
  b: number
  a?: number
}

interface FigmaRestPaint {
  type: string
  visible?: boolean
  opacity?: number
  color?: FigmaRestColor
}

interface FigmaRestEffect {
  type: string
  visible?: boolean
  color?: FigmaRestColor
  offset?: { x: number; y: number }
  radius?: number
}

interface FigmaRestNode {
  id: string
  name: string
  type: string
  visible?: boolean
  opacity?: number
  rotation?: number
  clipsContent?: boolean
  absoluteBoundingBox?: { x: number; y: number; width: number; height: number } | null
  backgroundColor?: FigmaRestColor
  fills?: FigmaRestPaint[]
  strokes?: FigmaRestPaint[]
  strokeWeight?: number
  cornerRadius?: number
  rectangleCornerRadii?: [number, number, number, number]
  effects?: FigmaRestEffect[]
  characters?: string
  style?: {
    fontFamily?: string
    fontPostScriptName?: string
    fontWeight?: number
    italic?: boolean
    fontSize?: number
    textAlignHorizontal?: string
    textAlignVertical?: string
    letterSpacing?: number
    lineHeightPx?: number
    textDecoration?: string
  }
  componentId?: string
  layoutMode?: string
  itemSpacing?: number
  children?: FigmaRestNode[]
}

interface FigmaRestComponentMeta {
  key?: string
  name?: string
  description?: string
  componentSetId?: string
}

interface FigmaRestFileNodesResponse {
  name?: string
  lastModified?: string
  nodes?: Record<string, {
    document?: FigmaRestNode
    components?: Record<string, FigmaRestComponentMeta>
    componentSets?: Record<string, { name?: string }>
  }>
}

interface FigmaRestFileResponse {
  name?: string
  lastModified?: string
  document?: FigmaRestNode
  components?: Record<string, FigmaRestComponentMeta>
  componentSets?: Record<string, { name?: string }>
}

interface FigmaRestImagesResponse {
  err?: string | null
  images?: Record<string, string | null>
}

const ALLOWED_FIGMA_PAGE_HOSTS = new Set(["www.figma.com", "figma.com"])

export function redactFigmaToken(message: string, token: string): string {
  if (!token || token.length < 4) return message
  return message.split(token).join("[REDACTED_FIGMA_PAT]")
}

/**
 * Validates and parses a Figma share URL (`file`, `design`, `proto`, including `/branch/<key>`).
 * Strictly enforces official `https://(www.)figma.com` origins.
 */
export function parseFigmaShareUrl(rawUrl: string): ParsedFigmaUrl {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new DesignPluginError("UNSUPPORTED_SOURCE", "无效的 Figma 链接格式。")
  }
  if (parsed.protocol !== "https:" || !ALLOWED_FIGMA_PAGE_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new DesignPluginError("UNSUPPORTED_SOURCE", "仅支持官方 https://www.figma.com 分享链接。")
  }
  const segments = parsed.pathname.split("/").filter(Boolean)
  if (segments.length < 2 || !["file", "design", "proto"].includes(segments[0]!)) {
    throw new DesignPluginError("UNSUPPORTED_SOURCE", "Figma 链接必须为 /design/、/file/ 或 /proto/ 路径。")
  }
  let fileKey = segments[1]!
  if (segments[2] === "branch" && segments[3]) {
    fileKey = segments[3]!
  }
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(fileKey)) {
    throw new DesignPluginError("UNSUPPORTED_SOURCE", "无法从 Figma 链接中解析有效的 File Key。")
  }
  const rawNodeId = parsed.searchParams.get("node-id")?.trim() ?? ""
  const nodeId = rawNodeId ? decodeURIComponent(rawNodeId).replace(/-/g, ":") : null
  if (nodeId && !/^[a-zA-Z0-9:_;-]{1,128}$/.test(nodeId)) {
    throw new DesignPluginError("UNSUPPORTED_SOURCE", "Figma 链接中的 node-id 格式非法。")
  }
  const canonicalUrl = nodeId
    ? `https://www.figma.com/design/${fileKey}?node-id=${encodeURIComponent(nodeId)}`
    : `https://www.figma.com/design/${fileKey}`
  return { fileKey, nodeId, canonicalUrl }
}

/**
 * SSRF guard for Figma cloud image downloads returned by `GET /v1/images/:key`.
 * Only allows HTTPS requests to official Figma CDN and Figma-owned AWS S3 buckets.
 */
export function isAllowedFigmaImageUrl(rawUrl: string, allowCustomOrigin?: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (allowCustomOrigin && parsed.origin === allowCustomOrigin) {
    return true
  }
  if (parsed.protocol !== "https:") return false
  const host = parsed.hostname.toLowerCase()
  if (host === "figma.com" || host.endsWith(".figma.com")) return true
  if (/^figma-[a-z0-9-]+\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(host)) return true
  return false
}

function rgbaHex(c: FigmaRestColor | undefined, fallback = "#ffffff"): string {
  if (!c) return fallback
  const toHex = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0")
  return `#${toHex(c.r)}${toHex(c.g)}${toHex(c.b)}`
}

function firstVisibleSolidPaint(paints: FigmaRestPaint[] | undefined): FigmaRestPaint | null {
  if (!Array.isArray(paints)) return null
  return paints.find((p) => p.visible !== false && p.type === "SOLID" && p.color) ?? null
}

function hasComplexVisuals(node: FigmaRestNode): boolean {
  const fills = (node.fills ?? []).filter((f) => f.visible !== false)
  if (fills.some((f) => f.type === "IMAGE" || f.type.startsWith("GRADIENT"))) return true
  if (fills.length > 1) return true
  const effects = (node.effects ?? []).filter((e) => e.visible !== false)
  if (effects.some((e) => e.type === "LAYER_BLUR" || e.type === "BACKGROUND_BLUR" || e.type === "INNER_SHADOW")) return true
  return false
}

function shouldBakeAsCloudPng(node: FigmaRestNode, mergeSet: Set<string>, rasterSet: Set<string>, respectTags: boolean): boolean {
  if (mergeSet.has(node.id) || rasterSet.has(node.id)) return true
  if (respectTags && parseLayerNamingTags(node.name, true).merge) return true
  if (["VECTOR", "BOOLEAN_OPERATION", "STAR", "REGULAR_POLYGON", "LINE"].includes(node.type)) return true
  if (node.type === "TEXT") {
    return hasComplexVisuals(node)
  }
  if (["RECTANGLE", "ELLIPSE"].includes(node.type)) {
    return hasComplexVisuals(node)
  }
  if (["FRAME", "GROUP", "COMPONENT", "INSTANCE"].includes(node.type)) {
    // Leaf containers with image/gradient fill and no children should be baked as slices.
    if ((!node.children || node.children.length === 0) && hasComplexVisuals(node)) return true
  }
  return false
}

function nodeRectRelative(node: FigmaRestNode, originX: number, originY: number) {
  const box = node.absoluteBoundingBox
  if (!box) return { x: 0, y: 0, width: 0, height: 0 }
  return {
    x: box.x - originX,
    y: box.y - originY,
    width: Math.max(0, box.width),
    height: Math.max(0, box.height),
  }
}

function collectInspectBoardsFromDocument(doc: FigmaRestNode): Array<{ pageName: string; node: FigmaRestNode }> {
  const results: Array<{ pageName: string; node: FigmaRestNode }> = []
  const pages = (doc.children ?? []).filter((c) => c.type === "CANVAS")
  const rootTypes = new Set(["FRAME", "COMPONENT", "COMPONENT_SET", "INSTANCE"])
  const collectRoots = (pageName: string, node: FigmaRestNode) => {
    if (rootTypes.has(node.type)) {
      results.push({ pageName, node })
      return
    }
    if (node.type === "SECTION") {
      for (const child of node.children ?? []) collectRoots(pageName, child)
    }
  }
  for (const page of pages) {
    for (const child of page.children ?? []) collectRoots(page.name || "Page", child)
  }
  return results
}

function buildRestInspectTree(
  node: FigmaRestNode,
  parentOriginX: number,
  parentOriginY: number,
  depth = 0,
): { tree: DesignPluginTreeNode; nodeCount: number; textCount: number; sliceCount: number } {
  const box = node.absoluteBoundingBox ?? { x: parentOriginX, y: parentOriginY, width: 0, height: 0 }
  const relX = depth === 0 ? 0 : box.x - parentOriginX
  const relY = depth === 0 ? 0 : box.y - parentOriginY
  const tags = parseLayerNamingTags(node.name || node.type, true)
  const visible = node.visible !== false
  const isContainer = ["FRAME", "GROUP", "COMPONENT", "COMPONENT_SET", "SECTION"].includes(node.type)
  const kind: DesignPluginTreeNode["kind"] = isContainer
    ? "frame"
    : node.type === "INSTANCE"
      ? "instance"
      : node.type === "TEXT"
        ? "text"
        : ["RECTANGLE", "ELLIPSE"].includes(node.type) && !hasComplexVisuals(node)
          ? "shape"
          : "image"

  const suggestedAction: DesignPluginTreeNode["suggestedAction"] = !visible || tags.ignore
    ? "ignore"
    : tags.merge
      ? "merge"
      : "keep"

  let nodeCount = 1
  let textCount = kind === "text" ? 1 : 0
  let sliceCount = kind === "image" ? 1 : 0
  const children: DesignPluginTreeNode[] = []

  if (Array.isArray(node.children) && depth < 8) {
    for (const child of node.children) {
      const sub = buildRestInspectTree(child, box.x, box.y, depth + 1)
      children.push(sub.tree)
      nodeCount += sub.nodeCount
      textCount += sub.textCount
      sliceCount += sub.sliceCount
    }
  }

  return {
    tree: {
      id: node.id,
      name: node.name || node.type,
      kind,
      bounds: { x: relX, y: relY, width: Math.max(0, box.width), height: Math.max(0, box.height) },
      visible,
      fidelity: "exact",
      fidelityReasons: [],
      suggestedAction,
      children,
    },
    nodeCount,
    textCount,
    sliceCount,
  }
}

async function fetchFigmaJson<T>(
  url: string,
  pat: string,
  fetchImpl: FetchLike,
  signal: AbortSignal,
): Promise<T> {
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        "X-Figma-Token": pat,
        Accept: "application/json",
      },
      redirect: "error",
      signal,
    })
  } catch (error) {
    const safeMsg = redactFigmaToken(error instanceof Error ? error.message : String(error), pat)
    throw new DesignPluginError(
      "NETWORK_UNAVAILABLE",
      `无法连接 Figma API（内网或网络不可达，可改用离线 .fig 拖入导入）：${safeMsg}`,
    )
  }

  if (response.status === 401 || response.status === 403) {
    throw new DesignPluginError(
      "AUTH_REQUIRED",
      "Figma Personal Access Token 无效或无权访问该文件，请在「设置 → 设计源插件」检查 Token，或改用离线 .fig 文件导入。",
    )
  }
  if (!response.ok) {
    const bodySnippet = redactFigmaToken((await response.text().catch(() => "")).slice(0, 240), pat)
    throw new DesignPluginError(
      "DECODE_FAILED",
      `Figma API 返回错误 (HTTP ${response.status})：${bodySnippet || response.statusText}`,
    )
  }
  return (await response.json()) as T
}

async function fetchFigmaCloudImages(
  apiOrigin: string,
  fileKey: string,
  nodeIds: string[],
  scale: number,
  pat: string,
  fetchImpl: FetchLike,
  signal: AbortSignal,
  allowCustomImageOrigin?: string,
): Promise<Map<string, Uint8Array>> {
  const uniqueIds = [...new Set(nodeIds)].filter(Boolean)
  const out = new Map<string, Uint8Array>()
  if (uniqueIds.length === 0) return out

  for (let i = 0; i < uniqueIds.length; i += IMAGE_BATCH_SIZE) {
    signal.throwIfAborted()
    const batch = uniqueIds.slice(i, i + IMAGE_BATCH_SIZE)
    const idsParam = encodeURIComponent(batch.join(","))
    const url = `${apiOrigin}/v1/images/${encodeURIComponent(fileKey)}?ids=${idsParam}&format=png&scale=${scale}&use_absolute_bounds=true`
    const res = await fetchFigmaJson<FigmaRestImagesResponse>(url, pat, fetchImpl, signal)
    if (res.err) {
      throw new DesignPluginError("DECODE_FAILED", `Figma 云端渲染返回错误：${redactFigmaToken(res.err, pat)}`)
    }
    const imageMap = res.images ?? {}
    for (const [nid, imgUrl] of Object.entries(imageMap)) {
      if (!imgUrl) continue
      if (!isAllowedFigmaImageUrl(imgUrl, allowCustomImageOrigin)) {
        throw new DesignPluginError("NETWORK_UNAVAILABLE", `拒绝下载非 Figma 官方白名单域名的图片地址。`)
      }
      signal.throwIfAborted()
      let imgResp: Response
      try {
        imgResp = await fetchImpl(imgUrl, { method: "GET", redirect: "error", signal })
      } catch (error) {
        const safeMsg = redactFigmaToken(error instanceof Error ? error.message : String(error), pat)
        throw new DesignPluginError("NETWORK_UNAVAILABLE", `下载 Figma 云端切图失败：${safeMsg}`)
      }
      if (!imgResp.ok) continue
      const arrBuf = await imgResp.arrayBuffer()
      if (arrBuf.byteLength === 0 || arrBuf.byteLength > MAX_CLOUD_IMAGE_BYTES) continue
      out.set(nid, new Uint8Array(arrBuf))
    }
  }
  return out
}

export async function inspectFigmaRestUrl(
  input: {
    url: string
    previewDir: string
    pat: string
    fetchImpl?: FetchLike
    apiOrigin?: string
  },
  signal: AbortSignal,
  reportProgress: (phase: "inspect" | "decode" | "composite" | "encode", completed: number, total: number, message: string) => void,
): Promise<DesignPluginInspectResult> {
  const pat = input.pat.trim()
  if (!pat) {
    throw new DesignPluginError(
      "AUTH_REQUIRED",
      "尚未配置 Figma Personal Access Token（plugin.figma.pat）。请在「设置 → 设计源插件」填入 Token，或直接拖入离线 .fig 文件。",
    )
  }
  const fetchImpl = input.fetchImpl ?? fetch
  const apiOrigin = input.apiOrigin ?? FIGMA_API_ORIGIN
  const allowCustomImageOrigin = input.apiOrigin
  const parsed = parseFigmaShareUrl(input.url)

  reportProgress("inspect", 0, 3, "连接 Figma API 读取节点结构...")
  let documentName = parsed.fileKey
  let boardEntries: Array<{ pageName: string; node: FigmaRestNode }> = []
  let rawJsonForHash = ""

  if (parsed.nodeId) {
    const endpoint = `${apiOrigin}/v1/files/${encodeURIComponent(parsed.fileKey)}/nodes?ids=${encodeURIComponent(parsed.nodeId)}`
    const payload = await fetchFigmaJson<FigmaRestFileNodesResponse>(endpoint, pat, fetchImpl, signal)
    documentName = payload.name || parsed.fileKey
    rawJsonForHash = JSON.stringify(payload)
    const entry = payload.nodes?.[parsed.nodeId] ?? Object.values(payload.nodes ?? {})[0]
    if (!entry?.document) {
      throw new DesignPluginError("DECODE_FAILED", `未在 Figma 文件中找到指定节点：${parsed.nodeId}`)
    }
    if (entry.document.type === "CANVAS") {
      boardEntries = collectInspectBoardsFromDocument({ id: "0:0", name: "Document", type: "DOCUMENT", children: [entry.document] })
    } else {
      boardEntries = [{ pageName: "", node: entry.document }]
    }
  } else {
    const endpoint = `${apiOrigin}/v1/files/${encodeURIComponent(parsed.fileKey)}?depth=2`
    const payload = await fetchFigmaJson<FigmaRestFileResponse>(endpoint, pat, fetchImpl, signal)
    documentName = payload.name || parsed.fileKey
    rawJsonForHash = JSON.stringify(payload)
    if (!payload.document) {
      throw new DesignPluginError("DECODE_FAILED", "Figma 文件响应缺少 document 节点。")
    }
    boardEntries = collectInspectBoardsFromDocument(payload.document)
  }

  if (boardEntries.length === 0) {
    throw new DesignPluginError("DECODE_FAILED", "该 Figma 链接下未找到可提取的 Frame / Component 画板。")
  }

  reportProgress("inspect", 1, 3, "拉取 Figma 云端官方渲染预览图...")
  const cappedBoards = boardEntries.slice(0, 50)
  const previewIds = cappedBoards.slice(0, 12).map((b) => b.node.id)
  const cloudPreviews = await fetchFigmaCloudImages(
    apiOrigin,
    parsed.fileKey,
    previewIds,
    1,
    pat,
    fetchImpl,
    signal,
    allowCustomImageOrigin,
  )

  const previewsSubdir = path.join(input.previewDir, "previews")
  await mkdir(previewsSubdir, { recursive: true })

  const boards: DesignPluginInspectBoard[] = []
  const treeSummary: DesignPluginTreeNode[] = []
  for (let idx = 0; idx < cappedBoards.length; idx += 1) {
    const { pageName, node } = cappedBoards[idx]!
    const displayName = pageName ? `${pageName} / ${node.name}` : node.name
    const built = buildRestInspectTree(node, node.absoluteBoundingBox?.x ?? 0, node.absoluteBoundingBox?.y ?? 0, 0)
    const previewBytes = cloudPreviews.get(node.id)
    let previewPath: string | null = null
    let previewSource: DesignPluginReferenceSource | null = null
    if (previewBytes) {
      const slug = `${safeFileSlug(node.id, `figma_${idx}`)}.png`
      await writeFile(path.join(previewsSubdir, slug), previewBytes)
      previewPath = `previews/${slug}`
      previewSource = "figma-cloud"
    }
    boards.push({
      boardId: node.id,
      name: displayName,
      width: built.tree.bounds.width,
      height: built.tree.bounds.height,
      previewPath,
      previewSource,
      nodeCount: built.nodeCount,
      textCount: built.textCount,
      estimatedSliceCount: built.sliceCount,
      warningsCount: 0,
    })
    treeSummary.push({ ...built.tree, name: displayName })
  }

  reportProgress("inspect", 3, 3, "Figma 云端预检完成")

  const sourceSha256 = createHash("sha256").update(rawJsonForHash).digest("hex")
  return {
    documentName,
    sourceKind: "figma-rest",
    sourceSha256,
    boards,
    treeSummary,
    diagnostics: [],
  }
}

export async function extractFigmaRestUrl(
  input: {
    handoffId: string
    url: string
    outDir: string
    selection: DesignPluginExtractSelection
    options: DesignPluginExtractOptions
    pat: string
    pluginId: string
    pluginVersion: string
    fetchImpl?: FetchLike
    apiOrigin?: string
  },
  signal: AbortSignal,
  reportProgress: (phase: "inspect" | "decode" | "composite" | "encode", completed: number, total: number, message: string) => void,
): Promise<DesignPluginExtractResult> {
  const pat = input.pat.trim()
  if (!pat) {
    throw new DesignPluginError(
      "AUTH_REQUIRED",
      "尚未配置 Figma Personal Access Token（plugin.figma.pat）。请在「设置 → 设计源插件」填入 Token，或直接拖入离线 .fig 文件。",
    )
  }
  const fetchImpl = input.fetchImpl ?? fetch
  const apiOrigin = input.apiOrigin ?? FIGMA_API_ORIGIN
  const allowCustomImageOrigin = input.apiOrigin
  const parsed = parseFigmaShareUrl(input.url)

  reportProgress("decode", 0, 4, "拉取选中画板的 Figma 完整节点树与组件库元数据...")
  const idsQuery = encodeURIComponent(input.selection.boardIds.join(","))
  const nodesUrl = `${apiOrigin}/v1/files/${encodeURIComponent(parsed.fileKey)}/nodes?ids=${idsQuery}`
  const payload = await fetchFigmaJson<FigmaRestFileNodesResponse>(nodesUrl, pat, fetchImpl, signal)
  const documentName = payload.name || parsed.fileKey
  const sourceSha256 = createHash("sha256").update(JSON.stringify(payload)).digest("hex")

  const mergeSet = new Set(input.selection.mergeNodeIds)
  const ignoreSet = new Set(input.selection.ignoreNodeIds)
  const rasterSet = new Set(input.selection.rasterizeNodeIds)
  const cropSet = new Set(input.selection.cropFromReferenceNodeIds)
  const respectTags = input.options.respectNamingTags

  const boardDocs: Array<{
    doc: FigmaRestNode
    components: Record<string, FigmaRestComponentMeta>
    componentSets: Record<string, { name?: string }>
  }> = []

  for (const boardId of input.selection.boardIds) {
    const entry = payload.nodes?.[boardId]
    if (entry?.document) {
      boardDocs.push({
        doc: entry.document,
        components: entry.components ?? {},
        componentSets: entry.componentSets ?? {},
      })
    }
  }
  if (boardDocs.length === 0) {
    throw new DesignPluginError("INVALID_REQUEST", `未在 Figma 文件中找到所选画板：${input.selection.boardIds.join(", ")}`)
  }

  // Gather all node IDs needing official Figma cloud PNG renders (boards + slices).
  const sliceIdsToBake = new Set<string>()
  const collectBakeTargets = (node: FigmaRestNode, isRoot: boolean) => {
    if (!isRoot && (ignoreSet.has(node.id) || (respectTags && parseLayerNamingTags(node.name, true).ignore))) {
      return
    }
    if (!isRoot && (cropSet.has(node.id) || shouldBakeAsCloudPng(node, mergeSet, rasterSet, respectTags))) {
      sliceIdsToBake.add(node.id)
      return
    }
    for (const child of node.children ?? []) {
      collectBakeTargets(child, false)
    }
  }
  const boardIds = boardDocs.map((b) => b.doc.id)
  for (const b of boardDocs) collectBakeTargets(b.doc, true)

  reportProgress("composite", 1, 4, `从 Figma 云端渲染 ${boardIds.length} 张整页真图与 ${sliceIdsToBake.size} 张高保真切图...`)
  const scale = Math.min(4, Math.max(1, input.options.pixelRatio || 1))
  const cloudImages = await fetchFigmaCloudImages(
    apiOrigin,
    parsed.fileKey,
    [...boardIds, ...sliceIdsToBake],
    scale,
    pat,
    fetchImpl,
    signal,
    allowCustomImageOrigin,
  )

  const diagnostics: Diagnostic[] = []
  const extraNodeMeta = new Map<string, Partial<HandoffNodeMeta>>()
  const references = new Map<string, { bytes: Uint8Array; source: DesignPluginReferenceSource }>()

  const convertNode = async (
    node: FigmaRestNode,
    parentOriginX: number,
    parentOriginY: number,
    components: Record<string, FigmaRestComponentMeta>,
    componentSets: Record<string, { name?: string }>,
    isRoot: boolean,
  ): Promise<ImportNode | null> => {
    if (!isRoot && (ignoreSet.has(node.id) || (respectTags && parseLayerNamingTags(node.name, true).ignore))) {
      return null
    }
    const tags = parseLayerNamingTags(node.name || node.type, respectTags)
    const rect = nodeRectRelative(node, parentOriginX, parentOriginY)
    const originX = node.absoluteBoundingBox?.x ?? parentOriginX
    const originY = node.absoluteBoundingBox?.y ?? parentOriginY

    // Component / Remote Team Library hint (especially valuable for matching Common components!).
    let componentHint: string | null = null
    if (node.componentId && components[node.componentId]) {
      const compMeta = components[node.componentId]!
      const setName = compMeta.componentSetId ? componentSets[compMeta.componentSetId]?.name : undefined
      componentHint = setName ? `${setName}/${compMeta.name ?? node.name}` : (compMeta.name ?? node.name)
    } else if (node.type === "COMPONENT" || node.type === "COMPONENT_SET") {
      componentHint = node.name
    }

    // Cloud-baked PNG slice
    if (!isRoot && sliceIdsToBake.has(node.id)) {
      const pngBytes = cloudImages.get(node.id)
      if (pngBytes && pngBytes.byteLength > 0) {
        const meta = await sharp(pngBytes).metadata().catch(() => null)
        const imgNode: ImportImage = {
          kind: "image",
          id: node.id,
          name: tags.cleanName,
          x: rect.x,
          y: rect.y,
          width: Math.max(1, Math.round(rect.width || meta?.width || 1)),
          height: Math.max(1, Math.round(rect.height || meta?.height || 1)),
          visible: node.visible !== false,
          opacity: Math.min(1, Math.max(0, node.opacity ?? 1)),
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          mask: false,
          constraints: null,
          layoutChild: true,
          format: "png",
          bytes: pngBytes,
        }
        extraNodeMeta.set(node.id, {
          sourceLayerName: node.name,
          fidelity: "composited",
          fidelityReasons: ["FIGMA_CLOUD_RENDERED"],
          ...(node.type === "TEXT" && node.characters ? { textMode: "rasterized-art-text" as const, originalText: node.characters.slice(0, 4096) } : {}),
          componentHint,
        })
        return imgNode
      }
      diagnostics.push({
        code: "FIGMA_CLOUD_SLICE_MISSING",
        message: `Figma 云端未返回节点 ${node.name} 的切图 PNG，已跳过。`,
        nodeId: node.id,
        severity: "warning",
        nodeName: node.name,
      })
      return null
    }

    // Editable Text
    if (node.type === "TEXT") {
      const fill = firstVisibleSolidPaint(node.fills)
      const dropShadow = (node.effects ?? []).find((e) => e.visible !== false && e.type === "DROP_SHADOW")
      const shadow: ImportShadow | null = dropShadow
        ? {
          color: rgbaHex(dropShadow.color, "#000000"),
          offsetX: Math.round(dropShadow.offset?.x ?? 0),
          offsetY: Math.round(dropShadow.offset?.y ?? 2),
        }
        : null
      const style = node.style ?? {}
      const textNode: ImportText = {
        kind: "text",
        id: node.id,
        name: tags.cleanName,
        x: rect.x,
        y: rect.y,
        width: Math.max(1, rect.width),
        height: Math.max(1, rect.height),
        visible: node.visible !== false,
        opacity: Math.min(1, Math.max(0, node.opacity ?? 1)),
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        mask: false,
        constraints: null,
        layoutChild: true,
        text: node.characters ?? "",
        fontFamily: style.fontFamily || "Arial",
        ...(style.fontPostScriptName ? { fontPostScriptName: style.fontPostScriptName } : {}),
        fontSize: Math.max(1, style.fontSize ?? 14),
        color: rgbaHex(fill?.color, "#ffffff"),
        align: style.textAlignHorizontal === "CENTER" ? "center" : style.textAlignHorizontal === "RIGHT" ? "right" : "left",
        verticalAlign: style.textAlignVertical === "CENTER" ? "middle" : style.textAlignVertical === "BOTTOM" ? "bottom" : "top",
        lineHeight: style.lineHeightPx ?? null,
        letterSpacing: style.letterSpacing ?? 0,
        autoSize: "none",
        singleLine: false,
        bold: (style.fontWeight ?? 400) >= 600,
        italic: style.italic === true,
        underline: style.textDecoration === "UNDERLINE",
        strikethrough: style.textDecoration === "STRIKETHROUGH",
        runs: [],
        shadow,
      }
      extraNodeMeta.set(node.id, {
        sourceLayerName: node.name,
        fidelity: "exact",
        fidelityReasons: [],
        textMode: "editable",
        originalText: (node.characters ?? "").slice(0, 4096),
      })
      return textNode
    }

    // Simple Rectangle / Ellipse Shape
    if (node.type === "RECTANGLE" || node.type === "ELLIPSE") {
      const fill = firstVisibleSolidPaint(node.fills)
      const stroke = firstVisibleSolidPaint(node.strokes)
      const shadows: ImportShadow[] = (node.effects ?? [])
        .filter((e) => e.visible !== false && e.type === "DROP_SHADOW")
        .slice(0, 8)
        .map((e) => ({
          color: rgbaHex(e.color, "#000000"),
          offsetX: Math.round(e.offset?.x ?? 0),
          offsetY: Math.round(e.offset?.y ?? 2),
        }))
      const radii: [number, number, number, number] | null = node.type === "RECTANGLE"
        ? (node.rectangleCornerRadii
          ? node.rectangleCornerRadii
          : typeof node.cornerRadius === "number" && node.cornerRadius > 0
            ? [node.cornerRadius, node.cornerRadius, node.cornerRadius, node.cornerRadius]
            : null)
        : null
      const shapeNode: ImportShape = {
        kind: "shape",
        id: node.id,
        name: tags.cleanName,
        x: rect.x,
        y: rect.y,
        width: Math.max(1, rect.width),
        height: Math.max(1, rect.height),
        visible: node.visible !== false,
        opacity: Math.min(1, Math.max(0, node.opacity ?? 1)),
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        mask: false,
        constraints: null,
        layoutChild: true,
        shape: node.type === "ELLIPSE" ? "ellipse" : "rectangle",
        fillColor: rgbaHex(fill?.color, "#cccccc"),
        strokeColor: stroke ? rgbaHex(stroke.color, "#000000") : null,
        strokeWidth: stroke ? Math.max(0, node.strokeWeight ?? 1) : 0,
        cornerRadius: radii,
        points: null,
        shadows,
      }
      extraNodeMeta.set(node.id, {
        sourceLayerName: node.name,
        fidelity: "exact",
        fidelityReasons: [],
      })
      return shapeNode
    }

    // Container (FRAME / GROUP / COMPONENT / COMPONENT_SET / INSTANCE flattened to frame with componentHint)
    // Note: Figma REST `/nodes` does not embed external Team Library master definitions, so INSTANCE nodes
    // are represented as Frame trees preserving their exact resolved children + `componentHint` for Agent Common reuse!
    const children: ImportNode[] = []
    for (const child of node.children ?? []) {
      const converted = await convertNode(child, originX, originY, components, componentSets, false)
      if (converted) children.push(converted)
    }

    const bgFill = firstVisibleSolidPaint(node.fills)
    const sourceType: ImportFrame["sourceType"] = node.type === "GROUP"
      ? "group"
      : node.type === "COMPONENT"
        ? "component"
        : node.type === "COMPONENT_SET"
          ? "componentSet"
          : "frame"

    const frameNode: ImportFrame = {
      kind: "frame",
      id: node.id,
      name: tags.cleanName,
      x: isRoot ? 0 : rect.x,
      y: isRoot ? 0 : rect.y,
      width: Math.max(1, rect.width),
      height: Math.max(1, rect.height),
      visible: node.visible !== false,
      opacity: Math.min(1, Math.max(0, node.opacity ?? 1)),
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      mask: false,
      constraints: null,
      layoutChild: true,
      sourceType,
      ...(sourceType === "group" ? { flattenable: false } : {}),
      variantProperties: {},
      layout: node.layoutMode === "HORIZONTAL"
        ? { mode: "horizontal", gap: node.itemSpacing ?? 0 }
        : node.layoutMode === "VERTICAL"
          ? { mode: "vertical", gap: node.itemSpacing ?? 0 }
          : null,
      clipContent: node.clipsContent === true,
      backgroundColor: bgFill ? rgbaHex(bgFill.color) : (node.backgroundColor ? rgbaHex(node.backgroundColor) : null),
      children,
    }
    extraNodeMeta.set(node.id, {
      sourceLayerName: node.name,
      fidelity: "exact",
      fidelityReasons: [],
      componentHint,
    })
    return frameNode
  }

  const roots: ImportFrame[] = []
  for (const b of boardDocs) {
    const converted = await convertNode(
      b.doc,
      b.doc.absoluteBoundingBox?.x ?? 0,
      b.doc.absoluteBoundingBox?.y ?? 0,
      b.components,
      b.componentSets,
      true,
    )
    if (converted && converted.kind === "frame") {
      roots.push(converted)
      const cloudRef = cloudImages.get(b.doc.id)
      if (cloudRef) {
        references.set(b.doc.id, { bytes: cloudRef, source: "figma-cloud" })
      }
    }
  }

  const document: ImportDocument = {
    name: documentName,
    pages: [{ id: "figma-rest:page", name: documentName, roots }],
    diagnostics,
  }

  reportProgress("encode", 3, 4, "封装 Maker Import Bundle v1 (figma-rest) 与九宫格探测...")
  const result = await writeHandoffPack({
    handoffId: input.handoffId,
    outDir: input.outDir,
    pluginId: input.pluginId,
    pluginVersion: input.pluginVersion,
    sourceKind: "figma-rest",
    sourceName: `${documentName}.figma`,
    sourceSha256,
    document,
    selectedBoards: roots,
    references,
    detectScale9: input.options.detectScale9,
    extraNodeMeta,
  })

  reportProgress("encode", 4, 4, "Figma 云端直拉提取完成")
  return result
}
