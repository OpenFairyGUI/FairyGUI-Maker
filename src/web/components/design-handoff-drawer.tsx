import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Combine,
  Crop,
  EyeOff,
  FileCode2,
  Image as ImageIcon,
  Layers,
  Loader2,
  Sparkles,
  TriangleAlert,
  X,
} from "lucide-react"
import { useEffect, useId, useMemo, useState } from "react"

import type { SettingsTabId } from "@/components/desktop-dialogs"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { getDesktopApi } from "@/lib/desktop-bridge"
import type { DesignPluginFidelityLevel, DesignPluginSource, DesignPluginTreeNode } from "../../design-plugins/protocol"
import type { DesignHandoffSummary, DesignInspectSessionResult } from "../../server/design-handoff"

type NodeOverrideMode = "default" | "merge" | "ignore" | "crop" | "rasterize"

export type DesignHandoffExtractedPayload = {
  handoff: DesignHandoffSummary
  boardId: string
  boardName: string
  width: number
  height: number
  referenceImage: { name: string; mimeType: string; dataBase64: string; dataUrl: string } | null
  mountReferenceOverlay: boolean
}

const FIDELITY_BADGE: Record<DesignPluginFidelityLevel, { label: string; className: string }> = {
  exact: { label: "精确", className: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" },
  composited: { label: "合成", className: "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300" },
  approximated: { label: "近似", className: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300" },
  degraded: { label: "告警", className: "border-rose-500/50 bg-rose-500/15 text-rose-700 dark:text-rose-300" },
}

function collectNodeAbsBounds(
  node: DesignPluginTreeNode,
  offsetX: number,
  offsetY: number,
  out: Map<string, { x: number; y: number; width: number; height: number; name: string }>,
) {
  const x = offsetX + node.bounds.x
  const y = offsetY + node.bounds.y
  out.set(node.id, { x, y, width: node.bounds.width, height: node.bounds.height, name: node.name })
  for (const child of node.children) {
    collectNodeAbsBounds(child, x, y, out)
  }
}

function collectSuggestedOverrides(nodes: DesignPluginTreeNode[], out: Record<string, NodeOverrideMode>) {
  for (const node of nodes) {
    if (node.suggestedAction === "merge" && node.kind === "frame") {
      out[node.id] = "merge"
    }
    if (node.children.length > 0) collectSuggestedOverrides(node.children, out)
  }
}

function subtreeHasWarning(node: DesignPluginTreeNode): boolean {
  if (node.fidelity === "degraded" || node.fidelity === "approximated") return true
  return node.children.some(subtreeHasWarning)
}

export function DesignHandoffDrawer({
  open,
  source,
  onClose,
  onExtracted,
  onOpenSettings,
  onSwitchToFile,
}: {
  open: boolean
  source: DesignPluginSource | null
  onClose: () => void
  onExtracted: (payload: DesignHandoffExtractedPayload) => void
  onOpenSettings?: (tab?: SettingsTabId) => void
  onSwitchToFile?: () => void
}) {
  const desktop = getDesktopApi()!
  const titleId = useId()
  const [inspecting, setInspecting] = useState(false)
  const [inspectError, setInspectError] = useState("")
  const [session, setSession] = useState<DesignInspectSessionResult | null>(null)
  const [selectedBoardId, setSelectedBoardId] = useState<string>("")
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const [warningsOnly, setWarningsOnly] = useState(false)
  const [overrides, setOverrides] = useState<Record<string, NodeOverrideMode>>({})
  const [mountReferenceOverlay, setMountReferenceOverlay] = useState(true)
  const [extracting, setExtracting] = useState(false)
  const [extractError, setExtractError] = useState("")

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !extracting) onClose()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [open, extracting, onClose])

  const sourceKey = source ? (source.kind === "file" ? `file:${source.path}` : `url:${source.url}`) : ""

  useEffect(() => {
    if (!open || !source) return
    let cancelled = false
    setInspecting(true)
    setInspectError("")
    setExtractError("")
    setSession(null)
    setOverrides({})
    setHoveredNodeId(null)
    setWarningsOnly(false)

    void desktop.inspectDesignSource({ source })
      .then((res) => {
        if (cancelled) return
        setSession(res)
        setSelectedBoardId(res.result.boards[0]?.boardId ?? "")
        const initialOverrides: Record<string, NodeOverrideMode> = {}
        collectSuggestedOverrides(res.result.treeSummary, initialOverrides)
        setOverrides(initialOverrides)
      })
      .catch((error) => {
        if (cancelled) return
        setInspectError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (!cancelled) setInspecting(false)
      })

    return () => {
      cancelled = true
    }
  }, [open, sourceKey, desktop])

  const activeBoard = useMemo(
    () => session?.result.boards.find((b) => b.boardId === selectedBoardId) ?? session?.result.boards[0] ?? null,
    [session, selectedBoardId],
  )

  const activeTree = useMemo(
    () => session?.result.treeSummary.find((root) => root.id === activeBoard?.boardId) ?? session?.result.treeSummary[0] ?? null,
    [session, activeBoard],
  )

  const absBoundsMap = useMemo(() => {
    const map = new Map<string, { x: number; y: number; width: number; height: number; name: string }>()
    if (activeTree) {
      collectNodeAbsBounds(activeTree, -activeTree.bounds.x, -activeTree.bounds.y, map)
    }
    return map
  }, [activeTree])

  const hoveredBox = hoveredNodeId ? absBoundsMap.get(hoveredNodeId) ?? null : null
  const previewUrl = activeBoard ? (session?.boardPreviews[activeBoard.boardId] ?? null) : null
  const canCropFromReference = Boolean(session?.capabilities.cropFromReference && previewUrl)
  const canMergeGroup = Boolean(session?.capabilities.groupMergeOverride)

  const overrideCounts = useMemo(() => {
    let merge = 0
    let ignore = 0
    let crop = 0
    let rasterize = 0
    for (const mode of Object.values(overrides)) {
      if (mode === "merge") merge += 1
      if (mode === "ignore") ignore += 1
      if (mode === "crop") crop += 1
      if (mode === "rasterize") rasterize += 1
    }
    return { merge, ignore, crop, rasterize }
  }, [overrides])

  if (!open) return null

  const toggleOverride = (nodeId: string, mode: NodeOverrideMode) => {
    setOverrides((prev) => {
      const next = { ...prev }
      if (next[nodeId] === mode || mode === "default") delete next[nodeId]
      else next[nodeId] = mode
      return next
    })
  }

  const handleExtract = async () => {
    if (!session || !activeBoard) return
    setExtracting(true)
    setExtractError("")
    try {
      const mergeNodeIds = Object.entries(overrides).filter(([, m]) => m === "merge").map(([id]) => id)
      const ignoreNodeIds = Object.entries(overrides).filter(([, m]) => m === "ignore").map(([id]) => id)
      const rasterizeNodeIds = Object.entries(overrides).filter(([, m]) => m === "rasterize").map(([id]) => id)
      const cropFromReferenceNodeIds = Object.entries(overrides).filter(([, m]) => m === "crop").map(([id]) => id)

      const handoff = await desktop.extractDesignHandoff({
        source: session.source,
        pluginId: session.pluginId,
        selection: {
          boardIds: [activeBoard.boardId],
          mergeNodeIds,
          ignoreNodeIds,
          rasterizeNodeIds,
          cropFromReferenceNodeIds,
        },
        options: {
          pixelRatio: 1,
          autoTrim: true,
          detectScale9: true,
          respectNamingTags: true,
        },
      })

      const referenceImage = await desktop.getHandoffReferenceImage(handoff.handoffId, activeBoard.boardId).catch(() => null)
      onExtracted({
        handoff,
        boardId: activeBoard.boardId,
        boardName: activeBoard.name,
        width: activeBoard.width,
        height: activeBoard.height,
        referenceImage,
        mountReferenceOverlay,
      })
      onClose()
    } catch (error) {
      setExtractError(error instanceof Error ? error.message : String(error))
    } finally {
      setExtracting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !extracting) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex max-h-[88vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border bg-card text-card-foreground shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b px-5 py-3.5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <FileCode2 className="size-4 text-violet-400" aria-hidden="true" />
              <h2 id={titleId} className="truncate text-sm font-semibold">
                设计稿选区与预检（Design Hand-off）
              </h2>
              {session ? (
                <Badge variant="outline" className="h-5 text-[10px]">
                  {session.pluginName} v{session.pluginVersion}
                </Badge>
              ) : null}
            </div>
            <p className="mt-1 truncate text-xs text-muted-foreground">
              {source ? (source.kind === "file" ? source.path : source.url) : "未选择设计源"} · 提取产物暂存于私有工作区，绝不直接写入 .fairy 工程，由 AI 结合通用包按需导入。
            </p>
          </div>
          <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0" disabled={extracting} onClick={onClose} aria-label="关闭预检抽屉">
            <X className="size-4" />
          </Button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-hidden">
          {inspecting ? (
            <div className="flex h-80 flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-5 animate-spin text-violet-400" />
              <span>正在通过隔离插件子进程轻扫描设计稿画板与参考图…</span>
            </div>
          ) : inspectError ? (
            <div className="space-y-3 p-6">
              <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3.5 text-xs text-destructive">
                <p className="font-semibold">设计稿预检失败</p>
                <p className="mt-1 whitespace-pre-wrap">{inspectError}</p>
              </div>
              {source?.kind === "url" ? (
                <div className="flex flex-wrap items-center gap-2">
                  {onOpenSettings ? (
                    <Button type="button" size="sm" variant="secondary" onClick={() => { onClose(); onOpenSettings("plugins") }}>
                      前往「设置 → 设计源插件」配置 Figma Token
                    </Button>
                  ) : null}
                  {onSwitchToFile ? (
                    <Button type="button" size="sm" variant="outline" onClick={() => { onClose(); onSwitchToFile() }}>
                      改用离线 .fig / .psd 文件导入
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : session && activeBoard ? (
            <div className="grid h-[58vh] min-h-0 grid-cols-1 md:grid-cols-12">
              {/* Left: Board selector + Reference image preview with bounding-box overlay */}
              <div className="flex min-h-0 flex-col border-b bg-muted/20 p-3 md:col-span-6 md:border-r md:border-b-0">
                {session.result.boards.length > 1 ? (
                  <div className="mb-2.5 flex flex-wrap gap-1.5">
                    {session.result.boards.map((board) => {
                      const active = board.boardId === activeBoard.boardId
                      return (
                        <button
                          key={board.boardId}
                          type="button"
                          onClick={() => {
                            setSelectedBoardId(board.boardId)
                            setHoveredNodeId(null)
                          }}
                          className={`rounded-md border px-2 py-1 text-[11px] transition-colors ${
                            active
                              ? "border-violet-500/70 bg-violet-500/15 font-medium text-violet-900 dark:border-violet-400/70 dark:bg-violet-500/20 dark:text-violet-100"
                              : "border-border bg-background/60 text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {board.name} ({Math.round(board.width)}×{Math.round(board.height)})
                        </button>
                      )
                    })}
                  </div>
                ) : null}

                <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span className="truncate font-medium text-foreground">
                    {activeBoard.name} · {Math.round(activeBoard.width)}×{Math.round(activeBoard.height)}
                  </span>
                  {activeBoard.previewSource === "psd-composite" ? (
                    <Badge variant="secondary" className="h-5 border border-emerald-500/35 bg-emerald-500/15 text-[10px] text-emerald-700 dark:text-emerald-300">
                      PS 原生合成真图
                    </Badge>
                  ) : activeBoard.previewSource === "figma-cloud" ? (
                    <Badge variant="secondary" className="h-5 border border-violet-500/40 bg-violet-500/15 text-[10px] text-violet-800 dark:bg-violet-500/20 dark:text-violet-200">
                      Figma 云端官方真图
                    </Badge>
                  ) : activeBoard.previewSource === "offline-rendered" ? (
                    <Badge variant="outline" className="h-5 text-[10px]">
                      离线渲染参考图
                    </Badge>
                  ) : null}
                </div>

                <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-lg border bg-stage-backdrop p-2">
                  {previewUrl ? (
                    <div className="relative inline-block max-h-full max-w-full">
                      <img
                        src={previewUrl}
                        alt={activeBoard.name}
                        className="block max-h-[44vh] max-w-full rounded object-contain"
                      />
                      {hoveredBox && activeBoard.width > 0 && activeBoard.height > 0 ? (
                        <div
                          className="pointer-events-none absolute border-2 border-violet-400 bg-violet-400/15 shadow-[0_0_0_1px_rgba(0,0,0,0.6)]"
                          style={{
                            left: `${Math.max(0, Math.min(100, (hoveredBox.x / activeBoard.width) * 100))}%`,
                            top: `${Math.max(0, Math.min(100, (hoveredBox.y / activeBoard.height) * 100))}%`,
                            width: `${Math.max(0.5, Math.min(100, (hoveredBox.width / activeBoard.width) * 100))}%`,
                            height: `${Math.max(0.5, Math.min(100, (hoveredBox.height / activeBoard.height) * 100))}%`,
                          }}
                        />
                      ) : null}
                    </div>
                  ) : (
                    <div className="text-center text-xs text-muted-foreground">
                      <Layers className="mx-auto mb-1.5 size-6 opacity-40" />
                      <p>当前源未附带整页合成图，提取时将自动生成离线参考图。</p>
                    </div>
                  )}
                </div>

                <div className="mt-2.5 flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
                  <span>节点：{activeBoard.nodeCount}</span>
                  <span>文本：{activeBoard.textCount}</span>
                  <span>预计切图：{activeBoard.estimatedSliceCount}</span>
                  {activeBoard.warningsCount > 0 ? (
                    <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-300">
                      <TriangleAlert className="size-3" />{activeBoard.warningsCount} 项保真提示
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300">
                      <CheckCircle2 className="size-3" />无保真告警
                    </span>
                  )}
                </div>
              </div>

              {/* Right: Node Tree with fidelity badges & overrides */}
              <div className="flex min-h-0 flex-col md:col-span-6">
                <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">图层结构与提取策略</span>
                    {(overrideCounts.merge > 0 || overrideCounts.ignore > 0 || overrideCounts.crop > 0 || overrideCounts.rasterize > 0) ? (
                      <span className="text-[11px] text-muted-foreground">
                        {[
                          overrideCounts.merge > 0 ? `合并组 ${overrideCounts.merge}` : "",
                          overrideCounts.rasterize > 0 ? `艺术字栅格 ${overrideCounts.rasterize}` : "",
                          overrideCounts.crop > 0 ? `真图反抠 ${overrideCounts.crop}` : "",
                          overrideCounts.ignore > 0 ? `跳过 ${overrideCounts.ignore}` : "",
                        ].filter(Boolean).join(" · ")}
                      </span>
                    ) : null}
                  </div>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={warningsOnly}
                      onChange={(event) => setWarningsOnly(event.target.checked)}
                      className="rounded border"
                    />
                    仅看保真告警
                  </label>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto p-2">
                  {activeTree ? (
                    <InspectNodeRow
                      node={activeTree}
                      depth={0}
                      isRoot
                      warningsOnly={warningsOnly}
                      overrides={overrides}
                      canMergeGroup={canMergeGroup}
                      canCrop={canCropFromReference}
                      onHover={setHoveredNodeId}
                      onOverride={toggleOverride}
                    />
                  ) : (
                    <p className="p-4 text-center text-xs text-muted-foreground">无节点结构可展示。</p>
                  )}
                </div>
              </div>
            </div>
          ) : null}

          {extractError ? (
            <div role="alert" className="mx-5 my-2 rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive">
              提取失败：{extractError}
            </div>
          ) : null}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t bg-muted/20 px-5 py-3">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={mountReferenceOverlay}
              onChange={(event) => setMountReferenceOverlay(event.target.checked)}
              disabled={extracting}
              className="rounded border"
            />
            提取后自动将整页参考图挂入画布参考层（Onion Skin）
          </label>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" disabled={extracting} onClick={onClose}>
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={inspecting || extracting || !session || !activeBoard}
              onClick={() => void handleExtract()}
            >
              {extracting ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
              {extracting ? "正在提取设计资源…" : "提取并发送到 AI 对话"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

function InspectNodeRow({
  node,
  depth,
  isRoot = false,
  warningsOnly,
  overrides,
  canMergeGroup,
  canCrop,
  onHover,
  onOverride,
}: {
  node: DesignPluginTreeNode
  depth: number
  isRoot?: boolean
  warningsOnly: boolean
  overrides: Record<string, NodeOverrideMode>
  canMergeGroup: boolean
  canCrop: boolean
  onHover: (id: string | null) => void
  onOverride: (nodeId: string, mode: NodeOverrideMode) => void
}) {
  const [expanded, setExpanded] = useState(depth < 2)
  if (warningsOnly && !isRoot && !subtreeHasWarning(node)) return null

  const override = overrides[node.id] ?? "default"
  const badge = FIDELITY_BADGE[node.fidelity]
  const hasChildren = node.children.length > 0

  return (
    <div>
      <div
        onMouseEnter={() => onHover(node.id)}
        onMouseLeave={() => onHover(null)}
        style={{ paddingLeft: `${depth * 14 + 6}px` }}
        className={`group flex items-center justify-between gap-1.5 rounded-md py-1 pr-2 text-[11px] hover:bg-muted/60 ${
          override === "ignore" ? "opacity-50 line-through" : ""
        }`}
      >
        <div className="flex min-w-0 items-center gap-1">
          {hasChildren ? (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="text-muted-foreground hover:text-foreground"
              aria-label={expanded ? "折叠节点" : "展开节点"}
            >
              {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
            </button>
          ) : (
            <span className="inline-block w-3" />
          )}
          <span className="truncate font-medium" title={`${node.name} (${node.kind}, ${Math.round(node.bounds.width)}×${Math.round(node.bounds.height)})`}>
            {node.name}
          </span>
          <span className="shrink-0 text-[10px] text-muted-foreground">
            {node.kind} · {Math.round(node.bounds.width)}×{Math.round(node.bounds.height)}
          </span>
          {node.fidelity !== "exact" ? (
            <span
              title={node.fidelityReasons.join(", ")}
              className={`shrink-0 rounded border px-1 py-0 text-[9px] ${badge.className}`}
            >
              {badge.label}
            </span>
          ) : null}
        </div>

        {!isRoot ? (
          <div className="flex shrink-0 items-center gap-1">
            {canMergeGroup && node.kind === "frame" ? (
              <button
                type="button"
                title="将该图层组（含内部蒙版、混合模式与特效）整体合并烘焙为单张 PNG 切图"
                onClick={() => onOverride(node.id, override === "merge" ? "default" : "merge")}
                className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px] transition-colors ${
                  override === "merge"
                    ? "border-sky-500 bg-sky-500/20 text-sky-900 dark:border-sky-400 dark:bg-sky-500/25 dark:text-sky-100"
                    : "border-border text-muted-foreground hover:border-sky-400/60 hover:text-foreground"
                }`}
              >
                <Combine className="size-2.5" />{override === "merge" ? "已合并烘焙" : "合并烘焙"}
              </button>
            ) : null}
            {node.kind === "text" ? (
              <button
                type="button"
                title="将此文字层按 PS 预渲染艺术字像素烘焙为 PNG（避免缺字体或复杂艺术字跑版）"
                onClick={() => onOverride(node.id, override === "rasterize" ? "default" : "rasterize")}
                className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px] transition-colors ${
                  override === "rasterize"
                    ? "border-emerald-500 bg-emerald-500/15 text-emerald-900 dark:border-emerald-400 dark:bg-emerald-500/20 dark:text-emerald-100"
                    : "border-border text-muted-foreground hover:border-emerald-400/60 hover:text-foreground"
                }`}
              >
                <ImageIcon className="size-2.5" />{override === "rasterize" ? "已转艺术字" : "转图"}
              </button>
            ) : null}
            {canCrop && node.kind !== "frame" && (node.fidelity === "degraded" || node.fidelity === "approximated" || override === "crop") ? (
              <button
                type="button"
                title="从整页 PS 合成真图按节点框反抠单张切图"
                onClick={() => onOverride(node.id, override === "crop" ? "default" : "crop")}
                className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px] transition-colors ${
                  override === "crop"
                    ? "border-violet-500 bg-violet-500/20 text-violet-900 dark:border-violet-400 dark:bg-violet-500/25 dark:text-violet-100"
                    : "border-border text-muted-foreground hover:border-violet-400/60 hover:text-foreground"
                }`}
              >
                <Crop className="size-2.5" />反抠
              </button>
            ) : null}
            <button
              type="button"
              title="跳过此图层（例如辅助标注或交给 AI 复用 Common 通用组件）"
              onClick={() => onOverride(node.id, override === "ignore" ? "default" : "ignore")}
              className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px] transition-colors ${
                override === "ignore"
                  ? "border-amber-500 bg-amber-500/15 text-amber-900 dark:border-amber-400 dark:bg-amber-500/20 dark:text-amber-200"
                  : "border-border text-muted-foreground hover:border-amber-400/60 hover:text-foreground"
              }`}
            >
              <EyeOff className="size-2.5" />{override === "ignore" ? "已跳过" : "跳过"}
            </button>
          </div>
        ) : null}
      </div>

      {hasChildren && expanded ? (
        <div>
          {node.children.map((child) => (
            <InspectNodeRow
              key={child.id}
              node={child}
              depth={depth + 1}
              warningsOnly={warningsOnly}
              overrides={overrides}
              canMergeGroup={canMergeGroup}
              canCrop={canCrop}
              onHover={onHover}
              onOverride={onOverride}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}
