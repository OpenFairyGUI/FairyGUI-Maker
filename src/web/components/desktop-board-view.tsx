import {
  AlertTriangle,
  Bot,
  Globe,
  GripHorizontal,
  LayoutGrid,
  Maximize2,
  MousePointerClick,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { ViewerLoading } from "@/components/workbench"
import type { CapturedArtboard } from "../../server/board-capture"
import type { ViewerCatalogPackage, ViewerFitMode } from "../../viewer-protocol"

export type FreeBoardItem = {
  id: string
  packageId: string
  packageName: string
  componentId: string
  componentName: string
  x: number
  y: number
  width: number
  height: number
}

export const DRAG_COMPONENT_MIME = "application/x-fairygui-component"

export function computeFreeBoardDropPosition(input: {
  clientX: number
  clientY: number
  canvasRect: { left: number; top: number }
  boardScale: number
  cardWidth?: number
}): { x: number; y: number } {
  const scale = Math.max(0.1, input.boardScale)
  const rawX = (input.clientX - input.canvasRect.left) / scale
  const rawY = (input.clientY - input.canvasRect.top) / scale
  const offsetX = (input.cardWidth ?? 860) * 0.25
  return {
    x: Math.max(0, Math.round(rawX - offsetX)),
    y: Math.max(0, Math.round(rawY - 24)),
  }
}

export function DesktopBoardView({
  mode,
  loading,
  error,
  artboards,
  catalogPackages = [],
  stateControllers = [],
  selectedStateControllerName = "",
  onSelectStateController,
  resolutionFitMode = "fullscreen",
  onChangeResolutionFitMode,
  onOpenLocalizationManager,
  onFixBoardOverflows,
  freeItems = [],
  onAddFreeItem,
  onMoveFreeItem,
  onRemoveFreeItem,
  onAutoLayoutFreeItems,
  onClearFreeItems,
  onRefresh,
  onActivateArtboard,
}: {
  mode: "states" | "resolutions" | "locales" | "free"
  loading: boolean
  error: string
  artboards: CapturedArtboard[]
  catalogPackages?: ViewerCatalogPackage[]
  stateControllers?: Array<{ name: string; pageCount: number }>
  selectedStateControllerName?: string
  onSelectStateController?: (name: string) => void
  resolutionFitMode?: ViewerFitMode
  onChangeResolutionFitMode?: (fitMode: ViewerFitMode) => void
  onOpenLocalizationManager?: () => void
  onFixBoardOverflows?: (boardsWithOverflow: CapturedArtboard[]) => void
  freeItems?: FreeBoardItem[]
  onAddFreeItem?: (
    target: { packageId: string; packageName: string; componentId: string; componentName: string },
    position?: { x: number; y: number },
  ) => void
  onMoveFreeItem?: (id: string, x: number, y: number) => void
  onRemoveFreeItem?: (id: string) => void
  onAutoLayoutFreeItems?: () => void
  onClearFreeItems?: () => void
  onRefresh: () => void
  onActivateArtboard: (board: CapturedArtboard) => void
}) {
  const defaultScale = mode === "free" ? 0.5 : 0.55
  const [boardScale, setBoardScale] = useState(defaultScale)
  const [pickerValue, setPickerValue] = useState("")
  const [dragOverBoard, setDragOverBoard] = useState(false)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState("")
  const [confirmClearOpen, setConfirmClearOpen] = useState(false)
  const boardScrollRef = useRef<HTMLDivElement>(null)
  const freeCanvasRef = useRef<HTMLDivElement>(null)
  const dragOriginRef = useRef<{ pointerX: number; pointerY: number; itemX: number; itemY: number }>({
    pointerX: 0,
    pointerY: 0,
    itemX: 0,
    itemY: 0,
  })

  useEffect(() => {
    const el = boardScrollRef.current
    if (!el) return
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1
      setBoardScale((prev) => Math.max(0.2, Math.min(1.5, Number((prev * factor).toFixed(2)))))
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [])

  const announce = (text: string) => {
    setAnnouncement(text)
    window.setTimeout(() => setAnnouncement(""), 1200)
  }

  const allComponents = catalogPackages.flatMap((pkg) =>
    pkg.components.map((comp) => ({
      key: `${pkg.packageId}:${comp.id}`,
      packageId: pkg.packageId,
      packageName: pkg.packageName,
      componentId: comp.id,
      componentName: comp.name,
    })),
  )

  const handleAddSelected = () => {
    const selected = allComponents.find((item) => item.key === pickerValue) ?? allComponents[0]
    if (!selected || !onAddFreeItem) return
    onAddFreeItem({
      packageId: selected.packageId,
      packageName: selected.packageName,
      componentId: selected.componentId,
      componentName: selected.componentName,
    })
  }

  const artboardById = new Map(artboards.map((item) => [item.id, item]))
  const modeTitle = mode === "states"
    ? "状态矩阵多画板"
    : mode === "resolutions"
      ? "多分辨率自适应矩阵"
      : mode === "locales"
        ? "多语言矩阵对比"
        : "自由多组件拼板"
  const boardsWithOverflow = artboards.filter((item) => (item.overflowCount ?? 0) > 0)

  // Compute virtual free-canvas dimensions so scrollbars always cover all cards cleanly.
  const freeCanvasWidth = mode === "free"
    ? Math.max(1200, ...freeItems.map((item) => Math.round((item.x + item.width) * boardScale) + 240))
    : 0
  const freeCanvasHeight = mode === "free"
    ? Math.max(780, ...freeItems.map((item) => Math.round((item.y + item.height) * boardScale) + 240))
    : 0

  return (
    <div
      className={`flex size-full flex-col bg-stage-backdrop ${dragOverBoard ? "ring-2 ring-inset ring-sky-400" : ""}`}
      onDragOver={(event) => {
        if (mode !== "free") return
        if (event.dataTransfer.types.includes(DRAG_COMPONENT_MIME)) {
          event.preventDefault()
          setDragOverBoard(true)
        }
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragOverBoard(false)
        }
      }}
      onDrop={(event) => {
        if (mode !== "free") return
        setDragOverBoard(false)
        const raw = event.dataTransfer.getData(DRAG_COMPONENT_MIME)
        if (!raw || !onAddFreeItem) return
        event.preventDefault()
        try {
          const parsed = JSON.parse(raw) as { packageId: string; packageName: string; componentId: string; componentName: string }
          if (!parsed.packageId || !parsed.componentId) return
          const canvasEl = freeCanvasRef.current
          const scrollEl = boardScrollRef.current
          let position: { x: number; y: number } | undefined
          if (canvasEl) {
            const rect = canvasEl.getBoundingClientRect()
            position = computeFreeBoardDropPosition({
              clientX: event.clientX,
              clientY: event.clientY,
              canvasRect: { left: rect.left, top: rect.top },
              boardScale,
            })
          } else if (scrollEl) {
            const rect = scrollEl.getBoundingClientRect()
            position = computeFreeBoardDropPosition({
              clientX: event.clientX,
              clientY: event.clientY,
              canvasRect: { left: rect.left + 24, top: rect.top + 24 },
              boardScale,
            })
          }
          onAddFreeItem(parsed, position)
        } catch {
          // Ignore invalid drop payload.
        }
      }}
    >
      <div className="sr-only" aria-live="polite">{announcement}</div>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-card/60 px-3 py-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
          <LayoutGrid className="size-3.5 text-blue-400" aria-hidden="true" />
          <span className="font-medium text-foreground">{modeTitle}</span>
          <Badge variant="outline" className="h-5 text-[10px]">
            {mode === "free" ? freeItems.length : artboards.length} 个画板 · 单离屏上下文渲染
          </Badge>

          {mode === "states" && stateControllers.length > 0 && onSelectStateController ? (
            <label className="flex items-center gap-1.5">
              <span className="text-[11px] text-muted-foreground">Controller</span>
              <select
                aria-label="选择状态矩阵展开的 Controller"
                value={selectedStateControllerName || stateControllers[0]!.name}
                onChange={(event) => onSelectStateController(event.target.value)}
                className="h-7 max-w-44 truncate rounded-md border bg-background px-2 text-xs text-foreground"
              >
                {stateControllers.map((ctrl) => (
                  <option key={ctrl.name} value={ctrl.name}>
                    {ctrl.name} ({ctrl.pageCount} 页)
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          {mode === "resolutions" && onChangeResolutionFitMode ? (
            <div role="group" aria-label="多分辨率适配模式" className="flex items-center rounded-md border bg-background p-0.5">
              <button
                type="button"
                aria-pressed={resolutionFitMode === "fullscreen"}
                onClick={() => onChangeResolutionFitMode("fullscreen")}
                title="真实调用根组件 setSize(目标分辨率) 触发所有 FairyGUI Relations 自适应重排"
                className={`flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium ${resolutionFitMode === "fullscreen" ? "bg-sky-500 text-white" : "text-muted-foreground hover:text-foreground"}`}
              >
                <Maximize2 className="size-3" />真实拉伸 Relations
              </button>
              <button
                type="button"
                aria-pressed={resolutionFitMode === "contain"}
                onClick={() => onChangeResolutionFitMode("contain")}
                title="保持设计分辨率等比缩放居中"
                className={`rounded px-2 py-0.5 text-[11px] font-medium ${resolutionFitMode === "contain" ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:text-foreground"}`}
              >
                等比缩放
              </button>
            </div>
          ) : null}

          {mode === "locales" && onOpenLocalizationManager ? (
            <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={onOpenLocalizationManager}>
              <Globe className="size-3" />管理多语言 / 翻译
            </Button>
          ) : null}

          {boardsWithOverflow.length > 0 && onFixBoardOverflows ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-7 border border-amber-500/50 bg-amber-500/15 px-2 text-xs text-amber-700 hover:bg-amber-500/25 dark:text-amber-200"
              onClick={() => onFixBoardOverflows(boardsWithOverflow)}
            >
              <Bot className="size-3" />修复 {boardsWithOverflow.length} 个画板溢出
            </Button>
          ) : null}

          {mode === "free" && allComponents.length > 0 ? (
            <div className="flex items-center gap-1">
              <select
                aria-label="选择要加入自由拼板的组件"
                value={pickerValue || allComponents[0]!.key}
                onChange={(e) => setPickerValue(e.target.value)}
                className="h-7 max-w-48 truncate rounded-md border bg-background px-2 text-xs text-foreground"
              >
                {allComponents.map((item) => (
                  <option key={item.key} value={item.key}>
                    {item.packageName}/{item.componentName}
                  </option>
                ))}
              </select>
              <Button type="button" size="sm" variant="secondary" className="h-7 px-2 text-xs" disabled={freeItems.length >= 16} onClick={handleAddSelected}>
                <Plus className="size-3" />添加画板
              </Button>
              {freeItems.length > 1 && onAutoLayoutFreeItems ? (
                <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={onAutoLayoutFreeItems}>
                  <Sparkles className="size-3" />自动整齐排列
                </Button>
              ) : null}
              {freeItems.length > 0 && onClearFreeItems ? (
                <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive" onClick={() => setConfirmClearOpen(true)}>
                  <Trash2 className="size-3" />清空
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex items-center gap-1.5">
          <Button type="button" variant="outline" size="icon" className="size-7" aria-label="缩小画板平铺" onClick={() => setBoardScale((s) => Math.max(0.2, Number((s - 0.1).toFixed(2))))}>
            <ZoomOut className="size-3.5" />
          </Button>
          <button
            type="button"
            title="点击切换 100% / 默认比例（也支持 Ctrl/Cmd+滚轮缩放）"
            onClick={() => setBoardScale((s) => (Math.abs(s - 1) < 0.02 ? defaultScale : 1))}
            className="min-w-11 rounded px-1 py-0.5 text-center text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {Math.round(boardScale * 100)}%
          </button>
          <Button type="button" variant="outline" size="icon" className="size-7" aria-label="放大画板平铺" onClick={() => setBoardScale((s) => Math.min(1.5, Number((s + 0.1).toFixed(2))))}>
            <ZoomIn className="size-3.5" />
          </Button>
          <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs" disabled={loading} onClick={onRefresh}>
            <RefreshCw className={`size-3 ${loading ? "animate-spin" : ""}`} />重绘
          </Button>
        </div>
      </div>

      <div ref={boardScrollRef} className="min-h-0 flex-1 overflow-auto p-6">
        {loading && (mode !== "free" || artboards.length === 0) ? (
          <div className="grid h-full min-h-72 place-items-center">
            <ViewerLoading
              message={
                mode === "states"
                  ? "正在通过内置离屏渲染器依次生成各状态画板…"
                  : mode === "resolutions"
                    ? "正在按真实分辨率重排 Relations 并生成多分辨率画板…"
                    : mode === "locales"
                      ? "正在依次加载各语言 strings.xml 并生成多语言对比画板…"
                      : "正在依次渲染自由拼板中的多个组件…"
              }
            />
          </div>
        ) : error ? (
          <div role="alert" className="grid h-full min-h-72 place-items-center text-center">
            <div className="max-w-md space-y-3">
              <p className="text-sm font-medium text-destructive">多画板渲染失败</p>
              <p className="text-xs text-muted-foreground">{error}</p>
              <Button type="button" size="sm" variant="outline" onClick={onRefresh}>重试</Button>
            </div>
          </div>
        ) : mode === "free" ? (
          freeItems.length === 0 ? (
            <div className="grid h-full min-h-72 place-items-center text-center">
              <div className="max-w-md space-y-3 text-xs text-muted-foreground">
                <LayoutGrid className="mx-auto size-9 text-blue-400/80" aria-hidden="true" />
                <p className="text-sm font-medium text-foreground">自由多组件拼板</p>
                <p>从上方下拉框添加多个关联组件（如入口图标、主面板、二级弹窗、Toast），或直接从左侧「组件」列表拖拽组件到此画板，在同一张画布上并排核对视觉风格一致性。</p>
                {allComponents.length > 0 ? (
                  <Button type="button" size="sm" onClick={handleAddSelected}>
                    <Plus className="size-3.5" />添加第一个组件画板
                  </Button>
                ) : null}
              </div>
            </div>
          ) : (
            <div
              ref={freeCanvasRef}
              className="maker-dot-grid relative rounded-xl border border-dashed border-border/80"
              style={{ width: freeCanvasWidth, height: freeCanvasHeight }}
            >
              {freeItems.map((item) => {
                const captured = artboardById.get(item.id)
                const cardWidth = Math.max(220, Math.round(item.width * boardScale))
                const leftPx = Math.max(12, Math.round(item.x * boardScale))
                const topPx = Math.max(12, Math.round(item.y * boardScale))
                const isDragging = draggingId === item.id

                return (
                  <div
                    key={item.id}
                    style={{ left: leftPx, top: topPx, width: cardWidth }}
                    className={`group absolute flex flex-col overflow-hidden rounded-xl border bg-stage-frame shadow-xl transition-colors ${isDragging ? "z-30 border-sky-400 ring-2 ring-sky-400/40" : "z-10 border-border hover:border-sky-400/70"}`}
                  >
                    <div
                      style={{ touchAction: "none", WebkitUserSelect: "none", userSelect: "none" }}
                      className={`flex items-center justify-between gap-2 border-b border-border bg-card/95 px-2.5 py-1.5 text-xs ${isDragging ? "cursor-grabbing" : "cursor-grab"}`}
                      onPointerDown={(event) => {
                        if (event.button !== 0) return
                        const targetEl = event.target as HTMLElement | null
                        if (targetEl?.closest("button:not([data-board-drag-handle]), a, input, select")) return
                        dragOriginRef.current = {
                          pointerX: event.clientX,
                          pointerY: event.clientY,
                          itemX: item.x,
                          itemY: item.y,
                        }
                        event.currentTarget.setPointerCapture(event.pointerId)
                        setDraggingId(item.id)
                      }}
                      onPointerMove={(event) => {
                        if (!event.currentTarget.hasPointerCapture(event.pointerId) || !onMoveFreeItem) return
                        const dx = (event.clientX - dragOriginRef.current.pointerX) / boardScale
                        const dy = (event.clientY - dragOriginRef.current.pointerY) / boardScale
                        onMoveFreeItem(item.id, Math.max(0, Math.round(dragOriginRef.current.itemX + dx)), Math.max(0, Math.round(dragOriginRef.current.itemY + dy)))
                      }}
                      onLostPointerCapture={() => setDraggingId(null)}
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <button
                          type="button"
                          data-board-drag-handle="true"
                          aria-label={`拖动 ${item.packageName}/${item.componentName} 画板。聚焦后方向键可移动。`}
                          className={`grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:text-foreground ${isDragging ? "cursor-grabbing" : "cursor-grab"}`}
                          onKeyDown={(event) => {
                            if (!onMoveFreeItem || !["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return
                            event.preventDefault()
                            const step = event.shiftKey ? 80 : 24
                            const nx = Math.max(0, item.x + (event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0))
                            const ny = Math.max(0, item.y + (event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0))
                            onMoveFreeItem(item.id, nx, ny)
                            announce(`${item.componentName} 画板已移动`)
                          }}
                        >
                          <GripHorizontal className="size-3.5" aria-hidden="true" />
                        </button>
                        <span className="truncate font-medium">{item.packageName}/{item.componentName}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {captured ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            className="h-6 px-2 text-[10px]"
                            onClick={() => onActivateArtboard(captured)}
                          >
                            <MousePointerClick className="size-3" />编辑
                          </Button>
                        ) : null}
                        {onRemoveFreeItem ? (
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            className="size-6 text-muted-foreground hover:text-destructive"
                            aria-label={`移除画板 ${item.componentName}`}
                            onClick={() => onRemoveFreeItem(item.id)}
                          >
                            <X className="size-3" />
                          </Button>
                        ) : null}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        if (captured) onActivateArtboard(captured)
                      }}
                      className="block w-full overflow-hidden bg-stage-frame text-left"
                    >
                      {captured ? (
                        <img src={captured.dataUrl} alt={captured.label} className="block h-auto w-full object-contain" />
                      ) : (
                        <div className="grid h-36 place-items-center text-[11px] text-muted-foreground">
                          {loading ? "渲染中…" : "点击「重绘」加载快照"}
                        </div>
                      )}
                    </button>
                  </div>
                )
              })}
            </div>
          )
        ) : artboards.length === 0 ? (
          <div className="grid h-full min-h-72 place-items-center text-center text-xs text-muted-foreground">
            {mode === "states" ? (
              "当前组件没有包含多个页面的 Controller。请切换到包含状态的组件，或使用「多分辨率」/「多语言」/「自由拼板」查看。"
            ) : mode === "locales" ? (
              <div className="max-w-md space-y-3">
                <Globe className="mx-auto size-9 text-sky-400/80" aria-hidden="true" />
                <p className="text-sm font-medium text-foreground">多语言矩阵对比</p>
                <p>尚未为当前工程创建翻译语言包。可打开多语言管理添加语种（如 en-US、ja-JP、de-DE）、导入 strings.xml/CSV，或一键让 AI 按控件尺寸自动翻译。</p>
                {onOpenLocalizationManager ? (
                  <Button type="button" size="sm" onClick={onOpenLocalizationManager}>
                    <Globe className="size-3.5" />打开多语言管理
                  </Button>
                ) : null}
              </div>
            ) : (
              "请先在左侧选择一个组件即可生成多分辨率画板。"
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-start gap-6">
            {artboards.map((board) => {
              const boardDim = `${board.width}×${board.height}`
              const cardWidth = Math.max(220, Math.round(board.width * boardScale))
              return (
                <div
                  key={board.id}
                  style={{ width: cardWidth }}
                  className="group flex flex-col overflow-hidden rounded-xl border border-border bg-stage-frame shadow-xl transition-colors hover:border-sky-400/70"
                >
                  <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border-b border-border bg-card/90 px-3 py-2 text-xs">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium">{board.label}</span>
                      {!board.label.includes(boardDim) ? (
                        <span className="text-[11px] text-muted-foreground">{boardDim}</span>
                      ) : null}
                      {mode === "resolutions" && board.fitMode === "fullscreen" ? (
                        <Badge variant="outline" className="h-4 border-sky-500/50 px-1 text-[9px] text-sky-600 dark:text-sky-300">真拉伸</Badge>
                      ) : null}
                      {(board.overflowCount ?? 0) > 0 ? (
                        <Badge
                          variant="outline"
                          title={(board.overflows ?? []).map((o) => `${o.name}: +${o.overflowX}x/+${o.overflowY}y`).join("\n")}
                          className="h-4 gap-0.5 border-amber-500/60 bg-amber-500/15 px-1.5 text-[10px] text-amber-700 dark:text-amber-200"
                        >
                          <AlertTriangle className="size-2.5" />{board.overflowCount} 溢出
                        </Badge>
                      ) : (mode === "locales" || mode === "resolutions") ? (
                        <Badge variant="outline" className="h-4 border-emerald-500/40 px-1 text-[9px] text-emerald-600 dark:text-emerald-300">无溢出</Badge>
                      ) : null}
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      className="h-6 shrink-0 px-2 text-[10px] opacity-85 group-hover:opacity-100"
                      onClick={() => onActivateArtboard(board)}
                    >
                      <MousePointerClick className="size-3" />切入实时交互
                    </Button>
                  </div>
                  <button
                    type="button"
                    onClick={() => onActivateArtboard(board)}
                    className="block w-full overflow-hidden bg-stage-frame text-left"
                  >
                    <img
                      src={board.dataUrl}
                      alt={board.label}
                      className="block h-auto w-full object-contain"
                    />
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmClearOpen}
        title="清空自由拼板？"
        description={`将从自由拼板移除当前摆放的全部 ${freeItems.length} 个组件画板。`}
        detail="仅清空拼板排布视图，不会删除工程中的任何组件。"
        confirmLabel="确认清空"
        confirmVariant="destructive"
        onCancel={() => setConfirmClearOpen(false)}
        onConfirm={() => {
          onClearFreeItems?.()
          setConfirmClearOpen(false)
        }}
      />
    </div>
  )
}
