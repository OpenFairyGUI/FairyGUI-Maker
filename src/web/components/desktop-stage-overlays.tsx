import { AlertTriangle, Bot, Check, Pin, Send, Trash2, X } from "lucide-react"
import { useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { SafeAreaPresetId, StressTestMode, TextOverflowFinding } from "@/lib/stress-test"

export type CanvasPinComment = {
  id: string
  index: number
  packageId: string
  packageName: string
  componentId: string
  componentName: string
  targetId: string
  targetName: string
  targetType: string
  stageX: number
  stageY: number
  percentX: number
  percentY: number
  note: string
}

export function SafeAreaOverlay({ preset }: { preset: SafeAreaPresetId }) {
  if (preset === "none") return null

  if (preset === "tv-safe-5") {
    return (
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-10 select-none">
        <div className="absolute inset-[5%] rounded border border-dashed border-emerald-400/75 shadow-[inset_0_0_0_9999px_rgba(0,0,0,0.08)]">
          <span className="absolute left-2 top-1 rounded bg-emerald-950/80 px-1.5 py-0.5 text-[10px] text-emerald-300">
            5% 通用安全区
          </span>
        </div>
      </div>
    )
  }

  if (preset === "iphone-landscape") {
    return (
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-10 select-none">
        {/* Safe inset left/right 5.5%, bottom home bar 5% */}
        <div
          className="absolute border border-dashed border-sky-400/80"
          style={{ left: "5.5%", right: "5.5%", top: "2%", bottom: "5.5%" }}
        >
          <span className="absolute left-2 top-1 rounded bg-sky-950/85 px-1.5 py-0.5 text-[10px] text-sky-300">
            横屏全面屏安全区（避让灵动岛/刘海与底部条）
          </span>
        </div>
        {/* Left Dynamic Island indicator */}
        <div
          className="absolute left-[1.4%] top-1/2 h-[28%] w-[2.2%] -translate-y-1/2 rounded-full border border-sky-400/70 bg-black/75"
        />
        {/* Bottom home indicator */}
        <div
          className="absolute bottom-[1.8%] left-1/2 h-1.5 w-[24%] -translate-x-1/2 rounded-full bg-white/55"
        />
      </div>
    )
  }

  // iphone-portrait
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-10 select-none">
      <div
        className="absolute border border-dashed border-sky-400/80"
        style={{ left: "2.5%", right: "2.5%", top: "6.5%", bottom: "4.5%" }}
      >
        <span className="absolute left-2 top-1 rounded bg-sky-950/85 px-1.5 py-0.5 text-[10px] text-sky-300">
          竖屏全面屏安全区
        </span>
      </div>
      <div className="absolute left-1/2 top-[1.8%] h-[3.2%] w-[28%] -translate-x-1/2 rounded-full border border-sky-400/70 bg-black/75" />
      <div className="absolute bottom-[1.5%] left-1/2 h-1.5 w-[34%] -translate-x-1/2 rounded-full bg-white/55" />
    </div>
  )
}

export function StressOverflowOverlay({
  mode,
  findings,
  stageWidth,
  stageHeight,
  onReset,
  onSendToAi,
}: {
  mode: StressTestMode
  findings: TextOverflowFinding[]
  stageWidth: number
  stageHeight: number
  onReset: () => void
  onSendToAi: () => void
}) {
  if (mode === "none") return null

  return (
    <>
      {/* Red dashed boxes over overflowing text fields */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-10 overflow-hidden select-none">
        {findings.map((item) => {
          if (!item.globalBounds || stageWidth <= 0 || stageHeight <= 0) return null
          const leftPct = Math.max(0, Math.min(98, (item.globalBounds.x / stageWidth) * 100))
          const topPct = Math.max(0, Math.min(98, (item.globalBounds.y / stageHeight) * 100))
          const widthPct = Math.max(1, Math.min(100 - leftPct, (item.globalBounds.width / stageWidth) * 100))
          const heightPct = Math.max(1, Math.min(100 - topPct, (item.globalBounds.height / stageHeight) * 100))
          return (
            <div
              key={item.targetId}
              style={{ left: `${leftPct}%`, top: `${topPct}%`, width: `${widthPct}%`, height: `${heightPct}%` }}
              className="absolute rounded-xs border-2 border-red-500 bg-red-500/15"
            >
              <span className="absolute -top-5 left-0 whitespace-nowrap rounded bg-red-600 px-1 py-0.5 text-[9px] font-medium text-white shadow">
                {item.name}: {item.reason}
              </span>
            </div>
          )
        })}
      </div>

      {/* Top-left floating stress test summary banner */}
      <div
        role="status"
        className="absolute left-3 top-3 z-20 flex max-w-md items-center gap-2 rounded-lg border border-amber-500/50 bg-card/95 px-2.5 py-1.5 text-xs shadow-lg backdrop-blur"
      >
        <AlertTriangle className={`size-4 shrink-0 ${findings.length > 0 ? "text-red-400" : "text-emerald-400"}`} aria-hidden="true" />
        <div className="min-w-0">
          <span className="font-medium">
            压力测试中（临时渲染态，不改草稿）
          </span>
          <span className="ml-1.5 text-[11px] text-muted-foreground">
            {findings.length > 0 ? `发现 ${findings.length} 处文本疑似溢出` : "未检测到文本溢出"}
          </span>
        </div>
        {findings.length > 0 ? (
          <Button type="button" size="sm" className="h-6 shrink-0 px-2 text-[10px]" onClick={onSendToAi}>
            <Bot className="size-3" />发给 AI 修复
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="outline" className="h-6 shrink-0 px-2 text-[10px]" onClick={onReset}>
          还原
        </Button>
      </div>
    </>
  )
}

export function CanvasPinsOverlay({
  pins,
  draftPin,
  onSaveDraft,
  onCancelDraft,
  onRemovePin,
  onClearPins,
  onSubmitPinsToAi,
}: {
  pins: CanvasPinComment[]
  draftPin: Omit<CanvasPinComment, "id" | "index" | "note"> | null
  onSaveDraft: (note: string) => void
  onCancelDraft: () => void
  onRemovePin: (id: string) => void
  onClearPins: () => void
  onSubmitPinsToAi: () => void
}) {
  const [draftNote, setDraftNote] = useState("")
  const [activePinId, setActivePinId] = useState<string | null>(null)

  const submitDraft = () => {
    const trimmed = draftNote.trim()
    if (!trimmed) return
    onSaveDraft(trimmed)
    setDraftNote("")
  }

  return (
    <>
      {/* Existing numbered pin markers */}
      {pins.map((pin) => {
        const expanded = activePinId === pin.id
        return (
          <div
            key={pin.id}
            style={{ left: `${pin.percentX * 100}%`, top: `${pin.percentY * 100}%` }}
            className="absolute z-20 -translate-x-1/2 -translate-y-1/2"
          >
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                setActivePinId(expanded ? null : pin.id)
              }}
              title={`#${pin.index} ${pin.targetName}: ${pin.note}`}
              className="flex size-6 items-center justify-center rounded-full border-2 border-white bg-rose-500 text-[11px] font-bold text-white shadow-lg transition-transform hover:scale-110"
            >
              {pin.index}
            </button>
            {expanded ? (
              <div
                onClick={(e) => e.stopPropagation()}
                className="absolute left-7 top-0 w-56 rounded-lg border bg-card/95 p-2.5 text-xs shadow-xl backdrop-blur"
              >
                <div className="flex items-center justify-between gap-1">
                  <Badge variant="outline" className="h-4 px-1 text-[9px]">#{pin.index} {pin.targetName}</Badge>
                  <button
                    type="button"
                    aria-label={`删除批注 #${pin.index}`}
                    onClick={() => { onRemovePin(pin.id); setActivePinId(null) }}
                    className="text-muted-foreground hover:text-destructive"
                  >
                    <Trash2 className="size-3" />
                  </button>
                </div>
                <p className="mt-1.5 break-words text-[11px] leading-relaxed">{pin.note}</p>
                <p className="mt-1 font-mono text-[9px] text-muted-foreground">({pin.stageX}, {pin.stageY}) · {pin.targetId}</p>
              </div>
            ) : null}
          </div>
        )
      })}

      {/* Draft pin inline composer */}
      {draftPin ? (
        <div
          style={{
            left: `${Math.min(72, Math.max(8, draftPin.percentX * 100))}%`,
            top: `${Math.min(75, Math.max(8, draftPin.percentY * 100))}%`,
          }}
          onClick={(e) => e.stopPropagation()}
          className="absolute z-30 w-64 rounded-xl border border-rose-400/60 bg-card/95 p-2.5 text-xs shadow-2xl backdrop-blur"
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="flex items-center gap-1 truncate font-medium text-rose-700 dark:text-rose-300">
              <Pin className="size-3 shrink-0" aria-hidden="true" />
              批注 #{pins.length + 1} · {draftPin.targetName}
            </span>
            <button type="button" aria-label="取消批注" onClick={() => { setDraftNote(""); onCancelDraft() }} className="text-muted-foreground hover:text-foreground">
              <X className="size-3.5" />
            </button>
          </div>
          <input
            autoFocus
            value={draftNote}
            onChange={(e) => setDraftNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") { setDraftNote(""); onCancelDraft(); return }
              if (e.key === "Enter") {
                e.preventDefault()
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                submitDraft()
              }
            }}
            placeholder="写下此处修改意见（Enter 添加）…"
            className="mt-2 h-8 w-full rounded-md border bg-background px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <div className="mt-2 flex justify-end gap-1.5">
            <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[10px]" onClick={() => { setDraftNote(""); onCancelDraft() }}>
              取消
            </Button>
            <Button type="button" size="sm" className="h-6 px-2 text-[10px]" disabled={!draftNote.trim()} onClick={submitDraft}>
              <Check className="size-3" />添加批注
            </Button>
          </div>
        </div>
      ) : null}

      {/* Floating batch submit bar when there is >= 1 pin */}
      {pins.length > 0 ? (
        <div className="absolute bottom-3 right-3 z-20 flex items-center gap-2 rounded-xl border border-rose-500/40 bg-card/95 px-3 py-2 text-xs shadow-xl backdrop-blur">
          <Pin className="size-3.5 text-rose-400" aria-hidden="true" />
          <span className="font-medium">已打 {pins.length} 条画布批注</span>
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px]" onClick={onClearPins}>
            清空
          </Button>
          <Button type="button" size="sm" className="h-7 px-2.5 text-[11px]" onClick={onSubmitPinsToAi}>
            <Send className="size-3" />批量发给 AI 修改
          </Button>
        </div>
      ) : null}
    </>
  )
}
