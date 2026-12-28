import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises"
import path from "node:path"
import { BackendRuntime, listBackendResourceDigests } from "@openfairygui/backend/node"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import { Resvg } from "@resvg/resvg-js"
import sharp from "sharp"
import { z } from "zod"

import {
  MAKER_IMPORT_BUNDLE_MANIFEST,
  parseMakerImportBundleV1,
  type MakerImportBundleManifestV1,
} from "../design-import/bundle"
import { ImportDraftStore } from "../design-import/draft-store"
import type { ImportDocument, ImportFrame, ImportNode } from "../design-import/model"
import { DesignPluginHost } from "../design-plugins/host"
import {
  DesignPluginError,
  designHandoffMetaV1Schema,
  scale9TupleSchema,
  type DesignHandoffMetaV1,
  type DesignPluginExtractOptions,
  type DesignPluginExtractSelection,
  type DesignPluginInspectResult,
  type DesignPluginManifest,
  type DesignPluginSource,
  type HandoffAssetMeta,
  type HandoffBoardMeta,
} from "../design-plugins/protocol"
import type { DesignPluginPublicInfo, DesignPluginRegistry } from "../design-plugins/registry"
import { assertNotPrivateMakerPath } from "./backend-files"
import { applySliceImport, previewSliceImport, type SliceDuplicateMatch, type SliceInputFile } from "./slice-import"

const MAX_HANDOFFS = 20
const MAX_IMPORT_ITEMS = 50
const MAX_LLM_NODES = 400
const ASSETS_PAGE_SIZE = 50
const SAFE_REF_PATH = /^references\/[a-zA-Z0-9._-]+\.png$/
const SAFE_PREVIEW_PATH = /^previews\/[a-zA-Z0-9._-]+\.png$/

export type DesignInspectSessionResult = {
  inspectId: string
  pluginId: string
  pluginName: string
  pluginVersion: string
  capabilities: DesignPluginManifest["capabilities"]
  source: DesignPluginSource
  result: DesignPluginInspectResult
  boardPreviews: Record<string, string>
}

export type DesignHandoffSummary = {
  handoffId: string
  name: string
  sourceKind: DesignHandoffMetaV1["source"]["kind"]
  sourceSha256: string
  pluginId: string
  pluginVersion: string
  createdAt: string
  boards: HandoffBoardMeta[]
  assetCount: number
  textCount: number
  warningCount: number
  degradedCount: number
}

export type DesignHandoffRecord = {
  summary: DesignHandoffSummary
  dir: string
  meta: DesignHandoffMetaV1
}

export type CompactAgentNode = {
  id: string
  name: string
  kind: ImportNode["kind"]
  rect: [number, number, number, number]
  visible?: false
  opacity?: number
  text?: string
  font?: {
    family: string
    size: number
    color: string
    align: string
    bold?: true
    italic?: true
    shadow?: string
  }
  shape?: {
    type: string
    fillColor: string
    strokeColor?: string
    strokeWidth?: number
    cornerRadius?: [number, number, number, number]
  }
  componentId?: string
  componentHint?: string | null
  assetId?: string
  suggestedName?: string
  suggestedScale9Grid?: [number, number, number, number] | null
  usageCountInHandoff?: number
  exactMatchInProject?: SliceDuplicateMatch | null
  fidelity?: DesignHandoffMetaV1["nodesMeta"][string]["fidelity"]
  fidelityReasons?: string[]
  children?: CompactAgentNode[]
  truncatedChildrenCount?: number
}

export type InspectHandoffForAgentResult = {
  ok: true
  handoffId: string
  source: DesignHandoffMetaV1["source"]
  board: HandoffBoardMeta
  boards: Array<{ boardId: string; name: string; width: number; height: number }>
  tree: CompactAgentNode | null
  assets: Array<HandoffAssetMeta & { exactMatchInProject: SliceDuplicateMatch | null }>
  assetsSummary: {
    total: number
    exactMatchesInProject: number
    degradedNodes: number
  }
  diagnostics: DesignHandoffMetaV1["diagnostics"]
  nextAssetCursor: string | null
  referenceImageIncluded: boolean
}

export type ImportHandoffAssetResultItem =
  | { assetId: string; status: "added" | "replaced"; packageId: string; resourceId: string; name: string; path: string }
  | { assetId: string; status: "reused"; packageId: string; resourceId: string; name: string; path: string; reason: string }
  | { assetId: string; status: "skipped"; reason: string }

export type ImportHandoffAssetsResult =
  | {
    ok: true
    handoffId: string
    packageId: string
    revision: number
    results: ImportHandoffAssetResultItem[]
    summary: { added: number; reused: number; replaced: number; skipped: number }
  }
  | { ok: false; error: { code: string; message: string } }

async function readBundleFilesStrict(bundleDir: string): Promise<Record<string, Uint8Array>> {
  const files: Record<string, Uint8Array> = {}
  const visit = async (dir: string, prefix: string) => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const lst = await lstat(full)
      if (lst.isSymbolicLink()) {
        throw new DesignPluginError("INVALID_OUTPUT", `Bundle 中禁止符号链接：${rel}`)
      }
      if (lst.isDirectory()) {
        await visit(full, rel)
      } else if (lst.isFile()) {
        const buf = await readFile(full)
        files[rel] = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      }
    }
  }
  await visit(bundleDir, "")
  return files
}

async function resizePngToDataUrl(pngBytes: Uint8Array, maxEdge = 960): Promise<{ bytes: Uint8Array; base64: string; dataUrl: string }> {
  const resized = await sharp(pngBytes)
    .resize(maxEdge, maxEdge, { fit: "inside", withoutEnlargement: true })
    .png({ compressionLevel: 7 })
    .toBuffer()
  const base64 = resized.toString("base64")
  return {
    bytes: new Uint8Array(resized.buffer, resized.byteOffset, resized.byteLength),
    base64,
    dataUrl: `data:image/png;base64,${base64}`,
  }
}

function summarizeHandoffMeta(meta: DesignHandoffMetaV1): DesignHandoffSummary {
  let textCount = 0
  let degradedCount = 0
  for (const node of Object.values(meta.nodesMeta)) {
    if (node.textMode === "editable" || node.textMode === "rasterized-art-text") textCount += 1
    if (node.fidelity === "degraded") degradedCount += 1
  }
  return {
    handoffId: meta.handoffId,
    name: meta.source.name,
    sourceKind: meta.source.kind,
    sourceSha256: meta.source.sha256,
    pluginId: meta.plugin.id,
    pluginVersion: meta.plugin.version,
    createdAt: meta.createdAt,
    boards: meta.boards,
    assetCount: Object.keys(meta.assetsMeta).length,
    textCount,
    warningCount: meta.diagnostics.length,
    degradedCount,
  }
}

async function collectSessionImageHashes(
  runtime: OpenFairyGuiBackendRuntime,
  sessionId: string,
  backendRuntime?: BackendRuntime,
): Promise<Map<string, SliceDuplicateMatch>> {
  const map = new Map<string, SliceDuplicateMatch>()
  const session = runtime.getSession({ sessionId })
  if (!session.ok) return map
  const state = runtime.readSessionState({ sessionId, expectedRevision: session.data.revision })
  if (!state.ok) return map
  const resolvedBackend = backendRuntime ?? (runtime instanceof BackendRuntime ? runtime : undefined)
  if (resolvedBackend) {
    try {
      const digests = await listBackendResourceDigests(resolvedBackend, {
        sessionId,
        expectedRevision: state.data.revision,
        includeSha256: true,
      })
      if (digests.ok) {
        const metaByKey = new Map<string, { packageName: string; name: string; path: string }>()
        for (const pkg of state.data.project.packages) {
          for (const resource of pkg.resources) {
            if (resource.kind !== "image") continue
            metaByKey.set(`${pkg.id}/${resource.id}`, {
              packageName: pkg.name,
              name: resource.name,
              path: resource.path,
            })
          }
        }
        for (const entry of digests.data.resources) {
          if (entry.kind !== "image" || !entry.sha256) continue
          const meta = metaByKey.get(`${entry.packageId}/${entry.resourceId}`)
          if (!meta || map.has(entry.sha256)) continue
          map.set(entry.sha256, {
            packageId: entry.packageId,
            packageName: meta.packageName,
            resourceId: entry.resourceId,
            name: meta.name,
            path: meta.path,
          })
        }
        return map
      }
    } catch {
      // Fall through to legacy readResourceBytes loop.
    }
  }
  for (const pkg of state.data.project.packages) {
    for (const resource of pkg.resources) {
      if (resource.kind !== "image") continue
      const read = runtime.readResourceBytes({
        sessionId,
        expectedRevision: state.data.revision,
        selector: { packageId: pkg.id, resourceId: resource.id },
      })
      if (!read.ok) continue
      const digest = createHash("sha256").update(read.data.sourceBytes).digest("hex")
      if (!map.has(digest)) {
        map.set(digest, {
          packageId: pkg.id,
          packageName: pkg.name,
          resourceId: resource.id,
          name: resource.name,
          path: resource.path,
        })
      }
    }
  }
  return map
}

function findNodeById(roots: ImportFrame[], nodeId: string): ImportNode | null {
  const visit = (node: ImportNode): ImportNode | null => {
    if (node.id === nodeId) return node
    if (node.kind === "frame") {
      for (const child of node.children) {
        const found = visit(child)
        if (found) return found
      }
    }
    return null
  }
  for (const root of roots) {
    const found = visit(root)
    if (found) return found
  }
  return null
}

function makeUniqueFileName(rawName: string, usedLower: Set<string>): string {
  const parsed = path.posix.parse(rawName)
  const ext = parsed.ext || ".png"
  const stem = parsed.name || "slice"
  let candidate = `${stem}${ext}`
  let counter = 2
  while (usedLower.has(candidate.toLowerCase())) {
    candidate = `${stem}_${counter}${ext}`
    counter += 1
  }
  usedLower.add(candidate.toLowerCase())
  return candidate
}

export class DesignHandoffStore {
  private readonly handoffsRoot: string
  private readonly inspectCacheRoot: string
  private readonly records = new Map<string, DesignHandoffRecord>()

  constructor(
    private readonly dataDir: string,
    private readonly registry: DesignPluginRegistry,
    private readonly pluginHost: DesignPluginHost,
    private readonly backendRuntime?: BackendRuntime,
  ) {
    this.handoffsRoot = path.join(dataDir, "design-handoffs")
    this.inspectCacheRoot = path.join(this.handoffsRoot, ".inspect-cache")
  }

  async init(): Promise<void> {
    await mkdir(this.handoffsRoot, { recursive: true })
    await rm(this.inspectCacheRoot, { recursive: true, force: true }).catch(() => undefined)
    await mkdir(this.inspectCacheRoot, { recursive: true })
    await this.syncFromDisk(true)
  }

  /**
   * Synchronizes staged Hand-off packs from `<dataDir>/design-handoffs/` so packs created
   * out-of-band by `fairygui-maker handoff extract` are immediately visible over `/mcp`.
   */
  async syncFromDisk(cleanTemps = false): Promise<void> {
    await mkdir(this.handoffsRoot, { recursive: true })
    const entries = await readdir(this.handoffsRoot, { withFileTypes: true }).catch(() => [])
    const seenIds = new Set<string>()
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name === ".inspect-cache") continue
      const fullDir = path.join(this.handoffsRoot, entry.name)
      if (entry.name.startsWith(".tmp-")) {
        if (cleanTemps) await rm(fullDir, { recursive: true, force: true }).catch(() => undefined)
        continue
      }
      if (this.records.has(entry.name)) {
        seenIds.add(entry.name)
        continue
      }
      try {
        const metaRaw = JSON.parse(await readFile(path.join(fullDir, "handoff-meta.json"), "utf-8"))
        const meta = designHandoffMetaV1Schema.parse(metaRaw)
        const manifestStat = await stat(path.join(fullDir, "bundle", MAKER_IMPORT_BUNDLE_MANIFEST))
        if (!manifestStat.isFile()) continue
        this.records.set(meta.handoffId, {
          summary: summarizeHandoffMeta(meta),
          dir: fullDir,
          meta,
        })
        seenIds.add(meta.handoffId)
      } catch {
        // Ignore broken handoff directories without deleting user data unexpectedly.
      }
    }
    for (const id of [...this.records.keys()]) {
      if (!seenIds.has(id)) this.records.delete(id)
    }
  }

  listPlugins(): DesignPluginPublicInfo[] {
    return this.registry.list()
  }

  setExternalPluginEnabled(pluginId: string, enabled: boolean): Promise<DesignPluginPublicInfo> {
    return this.registry.setExternalPluginEnabled(pluginId, enabled)
  }

  installExternalPlugin(sourceDir: string): Promise<DesignPluginPublicInfo> {
    return this.registry.installExternalPluginFromDir(sourceDir)
  }

  uninstallExternalPlugin(pluginId: string): Promise<boolean> {
    return this.registry.uninstallExternalPlugin(pluginId)
  }

  async reloadPlugins(): Promise<DesignPluginPublicInfo[]> {
    await this.registry.reload()
    return this.registry.list()
  }

  getExternalPluginsDir(): string {
    return this.registry.getExternalPluginsDir()
  }

  async resolveRecord(handoffId: string): Promise<DesignHandoffRecord | null> {
    const existing = this.records.get(handoffId)
    if (existing) return existing
    await this.syncFromDisk()
    return this.records.get(handoffId) ?? null
  }

  /**
   * P3 Bridge: compiles a staged Design Hand-off Pack's `bundle/` directory directly through
   * the existing deterministic `ImportDraftStore` (`Maker Import Bundle v1 -> FairyBuildPlan -> UAM -> .fairy`).
   */
  async compileHandoffToProject(input: {
    handoffId: string
    outputDir?: string
    dryRun?: boolean
  }) {
    const rec = await this.resolveRecord(input.handoffId)
    if (!rec) {
      throw new DesignPluginError("UNSUPPORTED_SOURCE", `未找到设计交付包：${input.handoffId}`)
    }
    const bundleDir = path.join(rec.dir, "bundle")
    const drafts = new ImportDraftStore(this.dataDir)
    await drafts.init()
    let draft = await drafts.create(bundleDir)
    draft = await drafts.parse(draft.draftId, draft.revision)
    const planned = await drafts.plan(draft.draftId, draft.revision)
    draft = planned.draft
    draft = await drafts.compile(draft.draftId, draft.revision)
    if (input.dryRun || !input.outputDir) {
      return {
        handoffId: rec.summary.handoffId,
        bundleDir,
        dryRun: true as const,
        draft,
      }
    }
    const materialized = await drafts.materialize(draft.draftId, draft.revision, input.outputDir)
    return {
      handoffId: rec.summary.handoffId,
      bundleDir,
      dryRun: false as const,
      draftId: materialized.draft.draftId,
      draftRevision: materialized.draft.revision,
      ...materialized.result,
    }
  }

  private async validateSourceBoundary(source: DesignPluginSource): Promise<DesignPluginSource> {
    if (source.kind !== "file") return source
    const canonical = await realpath(path.resolve(source.path)).catch(() => {
      throw new DesignPluginError("UNSUPPORTED_SOURCE", `设计源文件不存在或无法访问：${source.path}`)
    })
    await assertNotPrivateMakerPath(canonical, this.dataDir)
    const info = await stat(canonical)
    if (!info.isFile()) {
      throw new DesignPluginError("UNSUPPORTED_SOURCE", `设计源路径不是文件：${source.path}`)
    }
    return { kind: "file", path: canonical }
  }

  async inspectSource(input: {
    source: DesignPluginSource
    pluginId?: string
    signal?: AbortSignal
  }): Promise<DesignInspectSessionResult> {
    const safeSource = await this.validateSourceBoundary(input.source)
    const inspectId = `insp_${randomUUID().slice(0, 12)}`
    const previewDir = path.join(this.inspectCacheRoot, inspectId)
    await mkdir(previewDir, { recursive: true })

    try {
      const { plugin, result } = await this.pluginHost.inspect({
        source: safeSource,
        previewDir,
        pluginId: input.pluginId,
        signal: input.signal,
      })

      const boardPreviews: Record<string, string> = {}
      for (const board of result.boards) {
        if (!board.previewPath || !SAFE_PREVIEW_PATH.test(board.previewPath)) continue
        const fullPreview = path.join(previewDir, board.previewPath)
        const rawBytes = await readFile(fullPreview).catch(() => null)
        if (!rawBytes) continue
        const { dataUrl } = await resizePngToDataUrl(
          new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength),
          960,
        )
        boardPreviews[board.boardId] = dataUrl
      }

      return {
        inspectId,
        pluginId: plugin.manifest.id,
        pluginName: plugin.manifest.name,
        pluginVersion: plugin.manifest.version,
        capabilities: plugin.manifest.capabilities,
        source: safeSource,
        result,
        boardPreviews,
      }
    } finally {
      await rm(previewDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  async extractToHandoff(input: {
    source: DesignPluginSource
    selection: DesignPluginExtractSelection
    options?: Partial<DesignPluginExtractOptions>
    pluginId?: string
    signal?: AbortSignal
  }): Promise<DesignHandoffSummary> {
    const safeSource = await this.validateSourceBoundary(input.source)
    const handoffId = `ho_${randomUUID().slice(0, 12)}`
    const tmpDir = path.join(this.handoffsRoot, `.tmp-${handoffId}`)
    await mkdir(tmpDir, { recursive: true })

    try {
      await this.pluginHost.extract({
        handoffId,
        source: safeSource,
        outDir: tmpDir,
        selection: input.selection,
        options: input.options,
        pluginId: input.pluginId,
        signal: input.signal,
      })

      // Strict Host verification: verify Maker Import Bundle v1 integrity & handoff-meta.json before commit.
      const bundleFiles = await readBundleFilesStrict(path.join(tmpDir, "bundle"))
      await parseMakerImportBundleV1(bundleFiles)

      const metaRaw = JSON.parse(await readFile(path.join(tmpDir, "handoff-meta.json"), "utf-8"))
      const meta = designHandoffMetaV1Schema.parse(metaRaw)
      if (meta.handoffId !== handoffId) {
        throw new DesignPluginError("INVALID_OUTPUT", `handoffId 不一致：expected ${handoffId}, got ${meta.handoffId}`)
      }
      for (const board of meta.boards) {
        if (!board.referencePath) continue
        if (!SAFE_REF_PATH.test(board.referencePath)) {
          throw new DesignPluginError("INVALID_OUTPUT", `非法的参考图路径：${board.referencePath}`)
        }
        const refStat = await lstat(path.join(tmpDir, board.referencePath))
        if (!refStat.isFile() || refStat.isSymbolicLink()) {
          throw new DesignPluginError("INVALID_OUTPUT", `参考图缺失或为符号链接：${board.referencePath}`)
        }
      }

      const finalDir = path.join(this.handoffsRoot, handoffId)
      await rename(tmpDir, finalDir)

      const summary = summarizeHandoffMeta(meta)
      this.records.set(handoffId, { summary, dir: finalDir, meta })
      await this.pruneLru()
      return summary
    } catch (error) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
  }

  private async pruneLru(): Promise<void> {
    const all = this.list(1_000)
    if (all.length <= MAX_HANDOFFS) return
    const toRemove = all.slice(MAX_HANDOFFS)
    for (const item of toRemove) {
      await this.delete(item.handoffId)
    }
  }

  list(limit = MAX_HANDOFFS): DesignHandoffSummary[] {
    return [...this.records.values()]
      .map((rec) => rec.summary)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(1, Math.min(100, limit)))
  }

  get(handoffId: string): DesignHandoffRecord | null {
    return this.records.get(handoffId) ?? null
  }

  async delete(handoffId: string): Promise<boolean> {
    const rec = this.records.get(handoffId)
    if (!rec) return false
    this.records.delete(handoffId)
    await rm(rec.dir, { recursive: true, force: true }).catch(() => undefined)
    return true
  }

  async getReferenceImage(
    handoffId: string,
    boardId?: string,
    maxEdge = 1280,
  ): Promise<{ board: HandoffBoardMeta; bytes: Uint8Array; base64: string; dataUrl: string } | null> {
    const rec = await this.resolveRecord(handoffId)
    if (!rec) return null
    const board = boardId
      ? rec.meta.boards.find((b) => b.boardId === boardId) ?? rec.meta.boards[0]
      : rec.meta.boards[0]
    if (!board?.referencePath) return null
    const raw = await readFile(path.join(rec.dir, board.referencePath)).catch(() => null)
    if (!raw) return null
    const resized = await resizePngToDataUrl(
      new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      maxEdge,
    )
    return { board, ...resized }
  }

  private async loadValidatedBundle(rec: DesignHandoffRecord): Promise<{
    manifest: MakerImportBundleManifestV1
    document: ImportDocument
  }> {
    const bundleFiles = await readBundleFilesStrict(path.join(rec.dir, "bundle"))
    return parseMakerImportBundleV1(bundleFiles)
  }

  async inspectForAgent(
    input: {
      handoffId: string
      boardId?: string
      nodeId?: string
      maxDepth?: number
      includeReferenceImage?: boolean
      assetCursor?: string
      sessionId?: string
    },
    runtime?: OpenFairyGuiBackendRuntime,
  ): Promise<{
    payload: InspectHandoffForAgentResult
    referenceImageBase64: string | null
  } | { error: { code: string; message: string } }> {
    const rec = await this.resolveRecord(input.handoffId)
    if (!rec) {
      return { error: { code: "handoff_not_found", message: `未找到设计交付包：${input.handoffId}` } }
    }

    const { manifest, document } = await this.loadValidatedBundle(rec)
    const board = input.boardId
      ? rec.meta.boards.find((b) => b.boardId === input.boardId)
      : rec.meta.boards[0]
    if (!board) {
      return { error: { code: "handoff_board_not_found", message: `未找到画板：${input.boardId}` } }
    }

    const projectHashes = input.sessionId && runtime
      ? await collectSessionImageHashes(runtime, input.sessionId, this.backendRuntime)
      : new Map<string, SliceDuplicateMatch>()

    const bindingByNode = new Map(manifest.bindings.map((b) => [b.sourceNodeId, b]))
    const maxDepth = Math.max(1, Math.min(12, input.maxDepth ?? 6))
    let emittedNodes = 0

    const projectNode = (node: ImportNode, depth: number): CompactAgentNode => {
      emittedNodes += 1
      const nodeMeta = rec.meta.nodesMeta[node.id]
      const out: CompactAgentNode = {
        id: node.id,
        name: node.name,
        kind: node.kind,
        rect: [Math.round(node.x), Math.round(node.y), Math.round(node.width), Math.round(node.height)],
      }
      if (!node.visible) out.visible = false
      if (node.opacity < 0.999) out.opacity = Number(node.opacity.toFixed(3))

      if (node.kind === "text") {
        out.text = node.text.length > 512 ? `${node.text.slice(0, 512)}…` : node.text
        out.font = {
          family: node.fontFamily,
          size: Math.round(node.fontSize),
          color: node.color,
          align: node.align,
          ...(node.bold ? { bold: true as const } : {}),
          ...(node.italic ? { italic: true as const } : {}),
          ...(node.shadow ? { shadow: `${node.shadow.color} (${node.shadow.offsetX},${node.shadow.offsetY})` } : {}),
        }
      } else if (node.kind === "shape") {
        out.shape = {
          type: node.shape,
          fillColor: node.fillColor,
          ...(node.strokeColor && node.strokeWidth > 0 ? { strokeColor: node.strokeColor, strokeWidth: node.strokeWidth } : {}),
          ...(node.cornerRadius ? { cornerRadius: node.cornerRadius } : {}),
        }
      } else if (node.kind === "instance") {
        out.componentId = node.componentId
        out.componentHint = nodeMeta?.componentHint ?? null
      } else if (node.kind === "image") {
        const binding = bindingByNode.get(node.id)
        const assetMeta = binding ? rec.meta.assetsMeta[binding.assetPath] : undefined
        if (assetMeta) {
          out.assetId = assetMeta.assetId
          out.suggestedName = assetMeta.suggestedName
          out.suggestedScale9Grid = assetMeta.suggestedScale9Grid
          out.usageCountInHandoff = assetMeta.usageCountInHandoff
          out.exactMatchInProject = projectHashes.get(assetMeta.sha256) ?? null
        }
      }

      if (nodeMeta && nodeMeta.fidelity !== "exact") {
        out.fidelity = nodeMeta.fidelity
        if (nodeMeta.fidelityReasons.length > 0) out.fidelityReasons = nodeMeta.fidelityReasons
      }
      if (nodeMeta?.componentHint && out.componentHint === undefined) {
        out.componentHint = nodeMeta.componentHint
      }

      if (node.kind === "frame" && node.children.length > 0) {
        if (depth >= maxDepth || emittedNodes >= MAX_LLM_NODES) {
          out.truncatedChildrenCount = node.children.length
        } else {
          const children: CompactAgentNode[] = []
          for (let i = 0; i < node.children.length; i += 1) {
            if (emittedNodes >= MAX_LLM_NODES) {
              out.truncatedChildrenCount = node.children.length - i
              break
            }
            children.push(projectNode(node.children[i]!, depth + 1))
          }
          if (children.length > 0) out.children = children
        }
      }
      return out
    }

    const allRoots = document.pages.flatMap((p) => p.roots)
    const startNode = input.nodeId
      ? findNodeById(allRoots, input.nodeId)
      : allRoots.find((r) => r.id === board.boardId) ?? allRoots[0] ?? null
    const tree = startNode ? projectNode(startNode, 0) : null

    const allAssets = Object.values(rec.meta.assetsMeta)
      .sort((a, b) => a.assetId.localeCompare(b.assetId))
      .map((item) => ({
        ...item,
        exactMatchInProject: projectHashes.get(item.sha256) ?? null,
      }))
    const offset = Math.max(0, Number.parseInt(input.assetCursor ?? "0", 10) || 0)
    const pageAssets = allAssets.slice(offset, offset + ASSETS_PAGE_SIZE)
    const nextAssetCursor = offset + ASSETS_PAGE_SIZE < allAssets.length ? String(offset + ASSETS_PAGE_SIZE) : null

    let referenceImageBase64: string | null = null
    if (input.includeReferenceImage !== false) {
      const ref = await this.getReferenceImage(input.handoffId, board.boardId, 1280)
      if (ref) referenceImageBase64 = ref.base64
    }

    const payload: InspectHandoffForAgentResult = {
      ok: true,
      handoffId: rec.meta.handoffId,
      source: rec.meta.source,
      board,
      boards: rec.meta.boards.map(({ boardId: id, name, width, height }) => ({ boardId: id, name, width, height })),
      tree,
      assets: pageAssets,
      assetsSummary: {
        total: allAssets.length,
        exactMatchesInProject: allAssets.filter((a) => a.exactMatchInProject !== null).length,
        degradedNodes: rec.summary.degradedCount,
      },
      diagnostics: rec.meta.diagnostics.slice(0, 50),
      nextAssetCursor,
      referenceImageIncluded: referenceImageBase64 !== null,
    }

    return { payload, referenceImageBase64 }
  }

  async importAssetsToSession(
    input: {
      handoffId: string
      sessionId: string
      expectedRevision: number
      packageId: string
      folderPath?: string
      items: Array<{
        assetId: string
        targetName?: string
        scale9Grid?: [number, number, number, number] | null
        conflictPolicy?: "reuse-exact" | "replace" | "rename"
      }>
    },
    runtime: OpenFairyGuiBackendRuntime,
  ): Promise<ImportHandoffAssetsResult> {
    const rec = await this.resolveRecord(input.handoffId)
    if (!rec) {
      return { ok: false, error: { code: "handoff_not_found", message: `未找到设计交付包：${input.handoffId}` } }
    }
    if (input.items.length === 0 || input.items.length > MAX_IMPORT_ITEMS) {
      return { ok: false, error: { code: "invalid_batch_size", message: `单次按需导入支持 1–${MAX_IMPORT_ITEMS} 张切图。` } }
    }

    const stateResult = runtime.readSessionState({ sessionId: input.sessionId, expectedRevision: input.expectedRevision })
    if (!stateResult.ok) return { ok: false, error: stateResult.error }
    const targetPkg = stateResult.data.project.packages.find((pkg) => pkg.id === input.packageId)
    if (!targetPkg) {
      return { ok: false, error: { code: "slice_package_not_found", message: `目标包不存在：${input.packageId}` } }
    }

    const assetsById = new Map(Object.values(rec.meta.assetsMeta).map((item) => [item.assetId, item]))
    const existingHashes = await collectSessionImageHashes(runtime, input.sessionId, this.backendRuntime)
    const normalizedFolder = !input.folderPath || input.folderPath === "/"
      ? "/"
      : `/${input.folderPath.replaceAll("\\", "/").split("/").filter(Boolean).join("/")}/`

    const usedNamesInSlot = new Set(
      targetPkg.resources
        .filter((r) => r.kind === "image" && (r.path === normalizedFolder || (!r.path && normalizedFolder === "/")))
        .map((r) => r.name.toLowerCase()),
    )

    const results: ImportHandoffAssetResultItem[] = []
    const filesToApply: Array<{ assetId: string; file: SliceInputFile; replaceExisting: boolean }> = []

    for (const item of input.items) {
      const meta = assetsById.get(item.assetId)
      if (!meta) {
        results.push({ assetId: item.assetId, status: "skipped", reason: `未在交付包中找到切图：${item.assetId}` })
        continue
      }

      const rawBuf = await readFile(path.join(rec.dir, "bundle", meta.assetPath)).catch(() => null)
      if (!rawBuf) {
        results.push({ assetId: item.assetId, status: "skipped", reason: `切图字节文件丢失：${meta.assetPath}` })
        continue
      }

      let finalBytes: Uint8Array<ArrayBuffer> = Uint8Array.from(rawBuf)
      let rawName = (item.targetName?.trim() || meta.suggestedName).replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "_")

      // Convert SVG assets to PNG so FairyGUI image resource import works seamlessly.
      if (meta.assetPath.endsWith(".svg")) {
        try {
          const resvg = new Resvg(new TextDecoder().decode(finalBytes))
          const rendered = resvg.render().asPng()
          finalBytes = Uint8Array.from(rendered)
          rawName = rawName.replace(/\.svg$/i, "") + ".png"
        } catch (error) {
          results.push({
            assetId: item.assetId,
            status: "skipped",
            reason: `SVG 转 PNG 失败：${error instanceof Error ? error.message : String(error)}`,
          })
          continue
        }
      } else if (!/\.(png|jpe?g|webp)$/i.test(rawName)) {
        rawName = `${rawName}.png`
      }

      const contentHash = createHash("sha256").update(finalBytes).digest("hex")
      const policy = item.conflictPolicy ?? "reuse-exact"
      const exactDup = existingHashes.get(contentHash)
      if (policy === "reuse-exact" && exactDup) {
        results.push({
          assetId: item.assetId,
          status: "reused",
          packageId: exactDup.packageId,
          resourceId: exactDup.resourceId,
          name: exactDup.name,
          path: exactDup.path,
          reason: `与工程已有图片 ${exactDup.packageName}/${exactDup.name} 字节完全一致，已直接复用`,
        })
        continue
      }

      let finalName = rawName
      if (policy === "rename") {
        finalName = makeUniqueFileName(rawName, usedNamesInSlot)
      } else if (policy === "reuse-exact" && usedNamesInSlot.has(rawName.toLowerCase())) {
        // Avoid silently clobbering a differently-hashed image with the same name unless caller asked to replace.
        finalName = makeUniqueFileName(rawName, usedNamesInSlot)
      } else {
        usedNamesInSlot.add(finalName.toLowerCase())
      }

      const scale9Grid = item.scale9Grid !== undefined ? item.scale9Grid : meta.suggestedScale9Grid
      filesToApply.push({
        assetId: item.assetId,
        file: { name: finalName, bytes: finalBytes, scale9Grid },
        replaceExisting: policy === "replace",
      })
    }

    let currentRevision = stateResult.data.revision
    if (filesToApply.length > 0) {
      // Pre-validate via previewSliceImport for deterministic error reporting.
      const preview = await previewSliceImport({
        runtime,
        backendRuntime: this.backendRuntime,
        sessionId: input.sessionId,
        expectedRevision: currentRevision,
        packageId: input.packageId,
        folderPath: normalizedFolder,
        files: filesToApply.map((entry) => entry.file),
      })
      if (!preview.ok) return preview

      const applied = await applySliceImport({
        runtime,
        backendRuntime: this.backendRuntime,
        sessionId: input.sessionId,
        expectedRevision: currentRevision,
        packageId: input.packageId,
        folderPath: normalizedFolder,
        files: filesToApply.map((entry) => entry.file),
        skipDuplicates: false,
        replaceExisting: filesToApply.some((entry) => entry.replaceExisting),
      })
      if (!applied.ok) return applied

      currentRevision = applied.revision
      const addedByName = new Map(applied.added.map((a) => [a.name.toLowerCase(), a]))
      const replacedByName = new Map(applied.replaced.map((r) => [r.name.toLowerCase(), r]))
      const skippedByName = new Map(applied.skipped.map((s) => [s.name.toLowerCase(), s]))

      for (const entry of filesToApply) {
        const key = entry.file.name.toLowerCase()
        const added = addedByName.get(key)
        if (added) {
          results.push({
            assetId: entry.assetId,
            status: "added",
            packageId: input.packageId,
            resourceId: added.resourceId,
            name: added.name,
            path: added.path,
          })
          continue
        }
        const replaced = replacedByName.get(key)
        if (replaced) {
          results.push({
            assetId: entry.assetId,
            status: "replaced",
            packageId: input.packageId,
            resourceId: replaced.resourceId,
            name: replaced.name,
            path: replaced.path,
          })
          continue
        }
        const skipped = skippedByName.get(key)
        results.push({
          assetId: entry.assetId,
          status: "skipped",
          reason: skipped?.reason ?? "未写入切图",
        })
      }
    }

    const summary = {
      added: results.filter((r) => r.status === "added").length,
      reused: results.filter((r) => r.status === "reused").length,
      replaced: results.filter((r) => r.status === "replaced").length,
      skipped: results.filter((r) => r.status === "skipped").length,
    }

    return {
      ok: true,
      handoffId: input.handoffId,
      packageId: input.packageId,
      revision: currentRevision,
      summary,
      results,
    }
  }
}

export function registerDesignHandoffTools(
  server: McpServer,
  store: DesignHandoffStore,
  runtime: OpenFairyGuiBackendRuntime,
  viewOnly: boolean,
): void {
  if (viewOnly) return

  server.registerTool("list_design_handoffs", {
    title: "List staged Design Hand-off packs",
    description: "List Design Hand-off packs extracted from PSD/Figma sources that are staged in Maker's private data directory for incremental UI assembly. Read-only.",
    inputSchema: {
      limit: z.number().int().min(1).max(50).optional(),
    },
    annotations: { readOnlyHint: true },
  }, async ({ limit }) => {
    await store.syncFromDisk()
    const handoffs = store.list(limit ?? 20)
    const value = { ok: true, handoffs }
    return {
      content: [{ type: "text", text: JSON.stringify(value) }],
      structuredContent: value,
    }
  })

  server.registerTool("inspect_design_handoff", {
    title: "Inspect a staged Design Hand-off pack",
    description: "Read a compact, LLM-friendly node skeleton (exact coordinates, dimensions, text styles, asset IDs, suggested 9-slice grids, fidelity diagnostics, and optional exact SHA-256 matches in an open project session) plus the board's reference PNG.",
    inputSchema: {
      handoffId: z.string().min(1).max(128),
      boardId: z.string().min(1).max(512).optional(),
      nodeId: z.string().min(1).max(512).optional(),
      maxDepth: z.number().int().min(1).max(12).optional(),
      includeReferenceImage: z.boolean().optional(),
      assetCursor: z.string().max(32).optional(),
      sessionId: z.string().min(1).max(128).optional(),
    },
    annotations: { readOnlyHint: true },
  }, async (input) => {
    const inspected = await store.inspectForAgent(input, runtime)
    if ("error" in inspected) {
      const value = { ok: false, error: inspected.error }
      return {
        content: [{ type: "text", text: JSON.stringify(value) }],
        structuredContent: value,
        isError: true,
      }
    }
    const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
      { type: "text", text: JSON.stringify(inspected.payload) },
    ]
    if (inspected.referenceImageBase64) {
      content.push({ type: "image", data: inspected.referenceImageBase64, mimeType: "image/png" })
    }
    return {
      content,
      structuredContent: inspected.payload,
    }
  })

  server.registerTool("import_handoff_assets", {
    title: "Import selected slices from a Design Hand-off into an unsaved session",
    description: "Selectively import exclusive image slices from a staged Design Hand-off pack into the target FairyGUI package of an open Backend session (unsaved draft only; never writes to disk). Prefer reusing Common components first and import only genuinely new artwork.",
    inputSchema: {
      handoffId: z.string().min(1).max(128),
      sessionId: z.string().min(1).max(128),
      expectedRevision: z.number().int().nonnegative(),
      packageId: z.string().min(1).max(128),
      folderPath: z.string().max(256).optional(),
      items: z.array(z.object({
        assetId: z.string().min(1).max(128),
        targetName: z.string().min(1).max(255).optional(),
        scale9Grid: scale9TupleSchema.nullable().optional().describe("Optional 9-slice rect [x, y, width, height] in pixels, or null to disable"),
        conflictPolicy: z.enum(["reuse-exact", "replace", "rename"]).optional(),
      })).min(1).max(MAX_IMPORT_ITEMS),
    },
  }, async (input) => {
    const result = await store.importAssetsToSession(input, runtime)
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
      ...(result.ok ? {} : { isError: true }),
    }
  })
}
