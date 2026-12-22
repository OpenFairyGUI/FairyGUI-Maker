import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bot,
  Eye,
  EyeOff,
  Grid3x3,
  GripHorizontal,
  Loader2,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react"
import { useCallback, useEffect, useId, useRef, useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { InspectedDisplayNode, PatchDisplayNodeInput } from "../../server/desktop-projects"
import type { GeneratedAssetMeta } from "../../server/generated-assets"

type MicroInspectorProps = {
  node: InspectedDisplayNode | null
  loading: boolean
  saving: boolean
  generatedAsset?: GeneratedAssetMeta | null
  imageGenEnabled?: boolean
  regeneratingImage?: boolean
  onPatch: (patch: PatchDisplayNodeInput["patch"]) => Promise<void>
  onRegenerateImage?: (input: { prompt: string; transparent: boolean }) => Promise<void>
  onOpenImageGenSettings?: () => void
  onAskAi: () => void
  onClose: () => void
}

function isImeConfirmingEnter(event: React.KeyboardEvent<HTMLInputElement>): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true
  return target.isContentEditable
}

export function DesktopMicroInspector({
  node,
  loading,
  saving,
  generatedAsset = null,
  imageGenEnabled = false,
  regeneratingImage = false,
  onPatch,
  onRegenerateImage,
  onOpenImageGenSettings,
  onAskAi,
  onClose,
}: MicroInspectorProps) {
  const cardRef = useRef<HTMLDivElement>(null)
  const handleRef = useRef<HTMLButtonElement>(null)
  const dragOffsetRef = useRef({ x: 0, y: 0 })
  const colorTimerRef = useRef<number | null>(null)
  const pendingColorRef = useRef<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const [announcement, setAnnouncement] = useState("")
  const [showKeyHelp, setShowKeyHelp] = useState(false)

  const [xVal, setXVal] = useState("")
  const [yVal, setYVal] = useState("")
  const [wVal, setWVal] = useState("")
  const [hVal, setHVal] = useState("")
  const [textVal, setTextVal] = useState("")
  const [colorVal, setColorVal] = useState("#ffffff")
  const [alphaVal, setAlphaVal] = useState(100)
  const [scale9Vals, setScale9Vals] = useState<[string, string, string, string]>(["12", "12", "12", "12"])
  const [regenOpen, setRegenOpen] = useState(false)
  const [regenPrompt, setRegenPrompt] = useState("")
  const [regenTransparent, setRegenTransparent] = useState(true)

  const xId = useId()
  const yId = useId()
  const wId = useId()
  const hId = useId()
  const textId = useId()
  const colorId = useId()
  const alphaId = useId()

  useEffect(() => {
    if (!node) return
    setXVal(String(node.x))
    setYVal(String(node.y))
    setWVal(String(node.width))
    setHVal(String(node.height))
    setTextVal(node.text ?? "")
    setColorVal(/^#[0-9a-fA-F]{6}$/.test(node.color ?? "") ? node.color! : "#ffffff")
    setAlphaVal(Math.round((node.alpha ?? 1) * 100))
    const grid = node.scale9?.scale9Grid
    if (grid) {
      setScale9Vals([String(grid[0]), String(grid[1]), String(grid[2]), String(grid[3])])
    }
    setRegenOpen(false)
  }, [node])

  useEffect(() => {
    if (!node) return
    setRegenPrompt(generatedAsset?.prompt ?? generatedAsset?.description ?? node.name ?? "")
    setRegenTransparent(
      generatedAsset
        ? generatedAsset.hasAlpha
        : true,
    )
  }, [node?.displayNodeId, generatedAsset?.assetId])

  const announce = useCallback((text: string) => {
    setAnnouncement(text)
    window.setTimeout(() => setAnnouncement(""), 1200)
  }, [])

  const clampPosition = useCallback((left: number, top: number) => {
    const width = cardRef.current?.offsetWidth ?? 272
    const height = cardRef.current?.offsetHeight ?? 320
    const maxLeft = Math.max(8, window.innerWidth - width - 8)
    const maxTop = Math.max(52, window.innerHeight - height - 8)
    return {
      left: Math.max(8, Math.min(left, maxLeft)),
      top: Math.max(52, Math.min(top, maxTop)),
    }
  }, [])

  useEffect(() => {
    const onResize = () => {
      setPos((prev) => (prev ? clampPosition(prev.left, prev.top) : prev))
    }
    window.addEventListener("resize", onResize)
    return () => window.removeEventListener("resize", onResize)
  }, [clampPosition])

  // Keyboard arrow-key 1px / Shift+10px nudge for the selected UI element (outside text inputs).
  useEffect(() => {
    if (!node?.editable) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) return
      if (document.activeElement === handleRef.current) return
      if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return
      event.preventDefault()
      const step = event.shiftKey ? 10 : 1
      const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0
      const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0
      void onPatch({ x: node.x + dx, y: node.y + dy })
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [node, onPatch])

  useEffect(() => {
    return () => {
      if (colorTimerRef.current !== null) {
        window.clearTimeout(colorTimerRef.current)
        colorTimerRef.current = null
      }
    }
  }, [])

  const flushColorCommit = useCallback(() => {
    if (colorTimerRef.current !== null) {
      window.clearTimeout(colorTimerRef.current)
      colorTimerRef.current = null
    }
    const nextColor = pendingColorRef.current
    pendingColorRef.current = null
    if (nextColor) void onPatch({ color: nextColor })
  }, [onPatch])

  const scheduleColorCommit = useCallback((nextColor: string) => {
    pendingColorRef.current = nextColor
    if (colorTimerRef.current !== null) window.clearTimeout(colorTimerRef.current)
    colorTimerRef.current = window.setTimeout(() => {
      colorTimerRef.current = null
      const color = pendingColorRef.current
      pendingColorRef.current = null
      if (color) void onPatch({ color })
    }, 90)
  }, [onPatch])

  if (!node && !loading) return null

  const commitNumber = (field: "x" | "y" | "width" | "height", raw: string) => {
    if (!node?.editable) return
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return
    const rounded = Math.round(parsed)
    if (rounded === node[field]) return
    void onPatch({ [field]: field === "width" || field === "height" ? Math.max(0, rounded) : rounded })
  }

  const commitText = () => {
    if (!node?.editable || !node.textEditable) return
    if (textVal === (node.text ?? "")) return
    void onPatch({ text: textVal })
  }

  const commitScale9 = (enabled: boolean, nextVals = scale9Vals) => {
    if (!node?.editable || !node.scale9) return
    const nums = nextVals.map((item) => Math.max(0, Math.round(Number(item) || 0))) as [number, number, number, number]
    void onPatch({ scale9: { enabled, grid: enabled ? nums : null } })
  }

  const scale9Enabled = Boolean(node?.scale9 && node.scale9.scaleOption === 1)

  const handlePointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !cardRef.current) return
    const rect = cardRef.current.getBoundingClientRect()
    dragOffsetRef.current = { x: event.clientX - rect.left, y: event.clientY - rect.top }
    event.currentTarget.setPointerCapture(event.pointerId)
    setDragging(true)
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
    setPos(clampPosition(event.clientX - dragOffsetRef.current.x, event.clientY - dragOffsetRef.current.y))
  }

  const handleLostCapture = () => {
    setDragging(false)
  }

  const handleDragHandleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key) || !cardRef.current) return
    event.preventDefault()
    const rect = cardRef.current.getBoundingClientRect()
    const step = event.shiftKey ? 32 : 16
    const nextLeft = rect.left + (event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0)
    const nextTop = rect.top + (event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0)
    setPos(clampPosition(nextLeft, nextTop))
    const dir = event.key === "ArrowLeft" ? "左移" : event.key === "ArrowRight" ? "右移" : event.key === "ArrowUp" ? "上移" : "下移"
    announce(`微调卡已${dir}`)
  }

  return (
    <aside
      ref={cardRef}
      aria-label="极简属性急救微调卡"
      style={pos ? { position: "fixed", left: pos.left, top: pos.top } : undefined}
      className={`${pos ? "z-40" : "absolute bottom-3 left-3 z-20"} w-72 rounded-xl border border-border bg-card/95 text-xs shadow-2xl backdrop-blur`}
    >
      <div className="sr-only" aria-live="polite">{announcement}</div>

      {/* Header with dedicated accessible drag handle */}
      <div className="flex items-center justify-between gap-1.5 border-b px-2.5 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            ref={handleRef}
            type="button"
            aria-label="拖动属性微调卡。聚焦后可用方向键移动面板位置。"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onLostPointerCapture={handleLostCapture}
            onKeyDown={handleDragHandleKeyDown}
            style={{ touchAction: "none", WebkitUserSelect: "none", userSelect: "none" }}
            className={`grid size-6 shrink-0 place-items-center rounded border border-transparent text-muted-foreground hover:border-border hover:text-foreground ${dragging ? "cursor-grabbing" : "cursor-grab"}`}
            title="拖动移动卡片（聚焦后方向键也可移动）"
          >
            <GripHorizontal className="size-3.5" aria-hidden="true" />
          </button>
          <span className="truncate font-semibold">{node?.name || "读取中…"}</span>
          {node ? <Badge variant="outline" className="h-4 shrink-0 px-1 text-[9px]">{node.kind}</Badge> : null}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {saving ? <Loader2 className="mr-1 size-3.5 animate-spin text-sky-400" aria-hidden="true" /> : null}
          <Button type="button" variant="ghost" size="sm" className="h-6 px-1.5 text-[10px]" onClick={() => setShowKeyHelp((v) => !v)} title="查看快捷键">
            ?
          </Button>
          <Button type="button" variant="ghost" size="icon" className="size-6" aria-label="关闭属性微调卡" onClick={onClose}>
            <X className="size-3.5" />
          </Button>
        </div>
      </div>

      {showKeyHelp ? (
        <div className="border-b bg-muted/40 px-3 py-1.5 text-[10px] text-muted-foreground">
          <p>选中元素后直接按方向键微调 1px，按住 Shift+方向键微调 10px；也可点击单指针方向按钮移动。</p>
          <div className="mt-1 flex gap-1">
            <button type="button" onClick={() => { setPos(clampPosition(16, 120)); announce("微调卡已停靠左侧") }} className="underline hover:text-foreground">停靠左上</button>
            <span>·</span>
            <button type="button" onClick={() => { setPos(clampPosition(window.innerWidth - 310, 120)); announce("微调卡已停靠右侧") }} className="underline hover:text-foreground">停靠右上</button>
          </div>
        </div>
      ) : null}

      <div className="space-y-2.5 p-2.5">
        {loading && !node ? (
          <div className="flex items-center gap-2 py-4 text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />正在读取节点 UAM 属性…
          </div>
        ) : node && !node.editable ? (
          <div className="space-y-2 text-[11px] text-muted-foreground">
            <p>{node.reason ?? "当前节点暂不支持直接微调。"}</p>
            <Button type="button" size="sm" variant="secondary" className="h-7 w-full text-xs" onClick={onAskAi}>
              <Bot className="size-3.5" />交给右侧 AI 调整
            </Button>
          </div>
        ) : node ? (
          <>
            {/* 1. Position X / Y + 1px / 10px Nudge */}
            <div className="space-y-1.5">
              <div className="grid grid-cols-2 gap-1.5">
                <label htmlFor={xId} className="flex items-center gap-1 rounded-md border bg-background px-2 py-1">
                  <span className="text-[10px] font-medium text-muted-foreground">X</span>
                  <input
                    id={xId}
                    type="number"
                    value={xVal}
                    onChange={(e) => setXVal(e.target.value)}
                    onBlur={() => commitNumber("x", xVal)}
                    onKeyDown={(e) => { if (e.key === "Enter" && !isImeConfirmingEnter(e)) { e.preventDefault(); commitNumber("x", xVal) } }}
                    className="w-full bg-transparent text-right font-mono text-xs outline-none"
                  />
                </label>
                <label htmlFor={yId} className="flex items-center gap-1 rounded-md border bg-background px-2 py-1">
                  <span className="text-[10px] font-medium text-muted-foreground">Y</span>
                  <input
                    id={yId}
                    type="number"
                    value={yVal}
                    onChange={(e) => setYVal(e.target.value)}
                    onBlur={() => commitNumber("y", yVal)}
                    onKeyDown={(e) => { if (e.key === "Enter" && !isImeConfirmingEnter(e)) { e.preventDefault(); commitNumber("y", yVal) } }}
                    className="w-full bg-transparent text-right font-mono text-xs outline-none"
                  />
                </label>
              </div>

              {/* 2. Size W / H */}
              <div className="grid grid-cols-2 gap-1.5">
                <label htmlFor={wId} className="flex items-center gap-1 rounded-md border bg-background px-2 py-1">
                  <span className="text-[10px] font-medium text-muted-foreground">W</span>
                  <input
                    id={wId}
                    type="number"
                    min={0}
                    value={wVal}
                    onChange={(e) => setWVal(e.target.value)}
                    onBlur={() => commitNumber("width", wVal)}
                    onKeyDown={(e) => { if (e.key === "Enter" && !isImeConfirmingEnter(e)) { e.preventDefault(); commitNumber("width", wVal) } }}
                    className="w-full bg-transparent text-right font-mono text-xs outline-none"
                  />
                </label>
                <label htmlFor={hId} className="flex items-center gap-1 rounded-md border bg-background px-2 py-1">
                  <span className="text-[10px] font-medium text-muted-foreground">H</span>
                  <input
                    id={hId}
                    type="number"
                    min={0}
                    value={hVal}
                    onChange={(e) => setHVal(e.target.value)}
                    onBlur={() => commitNumber("height", hVal)}
                    onKeyDown={(e) => { if (e.key === "Enter" && !isImeConfirmingEnter(e)) { e.preventDefault(); commitNumber("height", hVal) } }}
                    className="w-full bg-transparent text-right font-mono text-xs outline-none"
                  />
                </label>
              </div>

              {/* Quick 1px / Shift+10px nudge buttons */}
              <div className="flex items-center justify-between gap-1 pt-0.5">
                <span className="text-[10px] text-muted-foreground">方向键 1px / Shift 10px</span>
                <div className="flex items-center gap-0.5">
                  <Button type="button" variant="outline" size="icon" className="size-6" title="左移 1px（按住 Shift 10px）" aria-label="左移元素" onClick={(e) => void onPatch({ x: node.x - (e.shiftKey ? 10 : 1) })}>
                    <ArrowLeft className="size-3" />
                  </Button>
                  <Button type="button" variant="outline" size="icon" className="size-6" title="上移 1px（按住 Shift 10px）" aria-label="上移元素" onClick={(e) => void onPatch({ y: node.y - (e.shiftKey ? 10 : 1) })}>
                    <ArrowUp className="size-3" />
                  </Button>
                  <Button type="button" variant="outline" size="icon" className="size-6" title="下移 1px（按住 Shift 10px）" aria-label="下移元素" onClick={(e) => void onPatch({ y: node.y + (e.shiftKey ? 10 : 1) })}>
                    <ArrowDown className="size-3" />
                  </Button>
                  <Button type="button" variant="outline" size="icon" className="size-6" title="右移 1px（按住 Shift 10px）" aria-label="右移元素" onClick={(e) => void onPatch({ x: node.x + (e.shiftKey ? 10 : 1) })}>
                    <ArrowRight className="size-3" />
                  </Button>
                </div>
              </div>
            </div>

            {/* 3. Text / Title */}
            {node.textEditable ? (
              <div className="space-y-1">
                <label htmlFor={textId} className="block text-[10px] font-medium text-muted-foreground">
                  {node.kind === "component" ? "实例标题 (title)" : "文本内容"}
                </label>
                <input
                  id={textId}
                  value={textVal}
                  onChange={(e) => setTextVal(e.target.value)}
                  onBlur={commitText}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeConfirmingEnter(e)) {
                      e.preventDefault()
                      commitText()
                    }
                  }}
                  className="h-7 w-full rounded-md border bg-background px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
            ) : null}

            {/* 4. Color + Alpha + 5. Visibility */}
            <div className="flex items-center gap-2">
              {node.colorEditable ? (
                <label htmlFor={colorId} className="flex items-center gap-1.5 rounded-md border bg-background px-1.5 py-1">
                  <input
                    id={colorId}
                    type="color"
                    value={colorVal}
                    onChange={(e) => {
                      const next = e.target.value
                      setColorVal(next)
                      scheduleColorCommit(next)
                    }}
                    onBlur={flushColorCommit}
                    className="size-4 cursor-pointer rounded border-0 bg-transparent p-0"
                  />
                  <span className="font-mono text-[10px] uppercase">{colorVal}</span>
                </label>
              ) : null}

              <label htmlFor={alphaId} className="flex min-w-0 flex-1 items-center gap-1.5 text-[10px] text-muted-foreground">
                <span className="shrink-0">透明</span>
                <input
                  id={alphaId}
                  type="range"
                  min={0}
                  max={100}
                  value={alphaVal}
                  onChange={(e) => setAlphaVal(Number(e.target.value))}
                  onPointerUp={() => void onPatch({ alpha: alphaVal / 100 })}
                  onKeyUp={() => void onPatch({ alpha: alphaVal / 100 })}
                  className="min-w-0 flex-1"
                />
                <span className="w-7 text-right font-mono">{alphaVal}%</span>
              </label>

              <Button
                type="button"
                variant={node.visible ? "outline" : "secondary"}
                size="icon"
                className="size-7 shrink-0"
                title={node.visible ? "当前可见（点击隐藏）" : "当前隐藏（点击显示）"}
                aria-label={node.visible ? "隐藏元素" : "显示元素"}
                onClick={() => void onPatch({ visible: !node.visible })}
              >
                {node.visible ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5 text-amber-400" />}
              </Button>
            </div>

            {/* 6. Scale-9 toggle (for Image nodes) */}
            {node.scale9 ? (
              <div className="space-y-1.5 rounded-lg border bg-muted/25 p-2">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1 text-[10px] font-medium text-muted-foreground">
                    <Grid3x3 className="size-3" aria-hidden="true" />九宫格拉伸 (Scale-9)
                  </span>
                  <input
                    type="checkbox"
                    aria-label="启用九宫格拉伸"
                    checked={scale9Enabled}
                    onChange={(e) => commitScale9(e.target.checked)}
                  />
                </div>
                {scale9Enabled ? (
                  <div className="grid grid-cols-4 gap-1">
                    {(["X", "Y", "W", "H"] as const).map((label, idx) => (
                      <label key={label} className="flex flex-col gap-0.5 text-[9px] text-muted-foreground">
                        <span>{label}</span>
                        <input
                          type="number"
                          min={0}
                          value={scale9Vals[idx]}
                          onChange={(e) => {
                            const next = [...scale9Vals] as [string, string, string, string]
                            next[idx] = e.target.value
                            setScale9Vals(next)
                          }}
                          onBlur={() => commitScale9(true)}
                          className="h-6 rounded border bg-background px-1 text-right font-mono text-[10px]"
                        />
                      </label>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* 7. In-place AI image regeneration (preserves resourceId) */}
            {node.scale9 && onRegenerateImage ? (
              <div className="space-y-1.5 rounded-lg border border-sky-500/30 bg-sky-500/5 p-2">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="flex items-center gap-1 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                    <Sparkles className="size-3" aria-hidden="true" />
                    {generatedAsset
                      ? (generatedAsset.sourceKind === "ai-bitmap" ? "AI 生成贴图" : "矢量生成切图")
                      : "AI 贴图原地重绘"}
                  </span>
                  {imageGenEnabled ? (
                    <button
                      type="button"
                      disabled={regeneratingImage}
                      onClick={() => setRegenOpen((prev) => !prev)}
                      className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-sky-700 hover:bg-sky-500/20 disabled:opacity-50 dark:text-sky-200"
                    >
                      <RotateCcw className={`size-2.5 ${regeneratingImage ? "animate-spin" : ""}`} />
                      {regenOpen ? "收起" : "重生成此图"}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={onOpenImageGenSettings}
                      className="text-[10px] text-muted-foreground underline hover:text-foreground"
                    >
                      配置生图
                    </button>
                  )}
                </div>
                {generatedAsset?.prompt && !regenOpen ? (
                  <p className="line-clamp-2 text-[10px] text-muted-foreground" title={generatedAsset.prompt}>
                    提示词：{generatedAsset.prompt}
                  </p>
                ) : null}
                {regenOpen && imageGenEnabled ? (
                  <div className="space-y-1.5 border-t border-sky-500/20 pt-1.5">
                    <textarea
                      rows={3}
                      value={regenPrompt}
                      onChange={(event) => setRegenPrompt(event.target.value)}
                      placeholder="描述新的画面效果（生成后保留原 resourceId 原地替换像素）…"
                      className="w-full resize-none rounded border bg-background px-2 py-1 text-[11px] outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    />
                    <div className="flex items-center justify-between gap-2">
                      <label className="inline-flex cursor-pointer items-center gap-1 text-[10px] text-muted-foreground">
                        <input
                          type="checkbox"
                          checked={regenTransparent}
                          onChange={(event) => setRegenTransparent(event.target.checked)}
                        />
                        <span>透明背景</span>
                      </label>
                      <Button
                        type="button"
                        size="sm"
                        className="h-6 px-2 text-[10px]"
                        disabled={!regenPrompt.trim() || regeneratingImage}
                        onClick={async () => {
                          await onRegenerateImage({ prompt: regenPrompt.trim(), transparent: regenTransparent })
                          setRegenOpen(false)
                        }}
                      >
                        {regeneratingImage ? <Loader2 className="size-3 animate-spin" /> : <RotateCcw className="size-3" />}
                        原地替换
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="flex items-center justify-between border-t pt-2">
              <span className="truncate font-mono text-[10px] text-muted-foreground">{node.displayNodeId}</span>
              <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[10px]" onClick={onAskAi}>
                <Bot className="size-3" />交给 AI 细改
              </Button>
            </div>
          </>
        ) : null}
      </div>
    </aside>
  )
}
