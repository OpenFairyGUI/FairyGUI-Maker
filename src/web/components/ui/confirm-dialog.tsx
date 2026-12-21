import { TriangleAlert, X } from "lucide-react"
import { useEffect, useId, useRef } from "react"

import { Button } from "@/components/ui/button"

export type ConfirmDialogProps = {
  open: boolean
  title: string
  description: string
  detail?: string
  confirmLabel?: string
  confirmVariant?: "default" | "destructive" | "secondary" | "outline"
  secondaryLabel?: string
  secondaryVariant?: "default" | "destructive" | "secondary" | "outline" | "ghost"
  cancelLabel?: string
  busy?: boolean
  onConfirm: () => void | Promise<void>
  onSecondary?: () => void | Promise<void>
  onCancel: () => void
}

export function ConfirmDialog({
  open,
  title,
  description,
  detail,
  confirmLabel = "确认",
  confirmVariant = "destructive",
  secondaryLabel,
  secondaryVariant = "outline",
  cancelLabel = "取消",
  busy = false,
  onConfirm,
  onSecondary,
  onCancel,
}: ConfirmDialogProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const descId = useId()

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) {
      dialog.showModal()
    } else if (!open && dialog.open) {
      dialog.close()
    }
  }, [open])

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={descId}
      onCancel={(event) => {
        if (busy) {
          event.preventDefault()
          return
        }
        onCancel()
      }}
      onClose={() => {
        if (open && !busy) onCancel()
      }}
      className="maker-dialog m-auto w-[calc(100vw-2rem)] max-w-md rounded-xl border bg-card p-0 text-card-foreground shadow-2xl backdrop:bg-black/60 backdrop:backdrop-blur-xs"
    >
      <div className="flex items-start justify-between gap-3 border-b px-5 py-4">
        <div className="flex min-w-0 items-start gap-2.5">
          <TriangleAlert
            className={`mt-0.5 size-4 shrink-0 ${confirmVariant === "destructive" ? "text-destructive" : "text-amber-400"}`}
            aria-hidden="true"
          />
          <h2 id={titleId} className="font-heading text-sm font-semibold leading-snug">{title}</h2>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7 shrink-0"
          aria-label="关闭确认弹窗"
          disabled={busy}
          onClick={onCancel}
        >
          <X className="size-4" />
        </Button>
      </div>
      <div className="space-y-2 px-5 py-4 text-xs">
        <p id={descId} className="leading-relaxed text-foreground/90">{description}</p>
        {detail ? <p className="leading-relaxed text-muted-foreground">{detail}</p> : null}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t bg-muted/20 px-5 py-3">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          {cancelLabel}
        </Button>
        {secondaryLabel && onSecondary ? (
          <Button type="button" size="sm" variant={secondaryVariant} disabled={busy} onClick={() => void onSecondary()}>
            {secondaryLabel}
          </Button>
        ) : null}
        <Button type="button" size="sm" variant={confirmVariant} disabled={busy} onClick={() => void onConfirm()}>
          {busy ? "处理中…" : confirmLabel}
        </Button>
      </div>
    </dialog>
  )
}
