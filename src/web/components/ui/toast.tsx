import { AlertCircle, CheckCircle2, Copy, Info, TriangleAlert, X } from "lucide-react"

import { Button } from "@/components/ui/button"

export type ToastTone = "info" | "success" | "warning" | "error"

export type ToastItem = {
  id: string
  tone: ToastTone
  message: string
  detail?: string
  actionLabel?: string
  onAction?: () => void
  copyText?: string
}

const TONE_STYLE: Record<ToastTone, { border: string; iconColor: string; Icon: typeof Info }> = {
  info: {
    border: "border-border/90 bg-popover/95 text-popover-foreground",
    iconColor: "text-sky-600 dark:text-sky-400",
    Icon: Info,
  },
  success: {
    border: "border-emerald-500/45 bg-popover/95 text-popover-foreground",
    iconColor: "text-emerald-600 dark:text-emerald-400",
    Icon: CheckCircle2,
  },
  warning: {
    border: "border-amber-500/50 bg-popover/95 text-popover-foreground",
    iconColor: "text-amber-600 dark:text-amber-400",
    Icon: TriangleAlert,
  },
  error: {
    border: "border-destructive/60 bg-popover/95 text-popover-foreground",
    iconColor: "text-destructive",
    Icon: AlertCircle,
  },
}

export function ToastViewport({
  toasts,
  onDismiss,
}: {
  toasts: ToastItem[]
  onDismiss: (id: string) => void
}) {
  if (toasts.length === 0) return null
  return (
    <div
      aria-live="polite"
      aria-label="全局通知"
      className="pointer-events-none fixed bottom-11 right-4 z-50 flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-2"
    >
      {toasts.map((item) => {
        const { border, iconColor, Icon } = TONE_STYLE[item.tone]
        return (
          <div
            key={item.id}
            role={item.tone === "error" ? "alert" : "status"}
            className={`pointer-events-auto flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-xs shadow-2xl backdrop-blur-md ${border}`}
          >
            <Icon className={`mt-0.5 size-4 shrink-0 ${iconColor}`} aria-hidden="true" />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="break-words font-medium leading-snug">{item.message}</p>
              {item.detail ? (
                <p className="break-words text-[11px] leading-relaxed text-muted-foreground">{item.detail}</p>
              ) : null}
              {(item.actionLabel && item.onAction) || item.copyText ? (
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  {item.actionLabel && item.onAction ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      className="h-6 px-2 text-[10px]"
                      onClick={() => {
                        item.onAction?.()
                        onDismiss(item.id)
                      }}
                    >
                      {item.actionLabel}
                    </Button>
                  ) : null}
                  {item.copyText ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 text-[10px] text-muted-foreground"
                      onClick={() => void navigator.clipboard?.writeText(item.copyText!).catch(() => undefined)}
                    >
                      <Copy className="size-3" />复制详情
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              aria-label="关闭通知"
              onClick={() => onDismiss(item.id)}
              className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
        )
      })}
    </div>
  )
}
