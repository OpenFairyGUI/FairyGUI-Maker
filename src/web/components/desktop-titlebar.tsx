import { Sparkles } from "lucide-react"
import { useCallback, useEffect, useState, type ReactNode } from "react"

import { getDesktopApi } from "@/lib/desktop-bridge"
import type { DesktopWindowState } from "../../desktop/ipc-contract"

const DEFAULT_WINDOW_STATE: DesktopWindowState = {
  isMaximized: false,
  isFullScreen: false,
  isFocused: true,
}

export function useDesktopWindowState() {
  const desktop = getDesktopApi()
  const [windowState, setWindowState] = useState<DesktopWindowState>(DEFAULT_WINDOW_STATE)

  useEffect(() => {
    if (!desktop) return
    let cancelled = false
    void desktop.getWindowState().then((state) => {
      if (!cancelled && state) setWindowState(state)
    }).catch(() => undefined)
    const unsubscribe = desktop.onWindowStateChange((state) => {
      if (state) setWindowState(state)
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [desktop])

  const minimize = useCallback(() => {
    void desktop?.minimizeWindow().catch(() => undefined)
  }, [desktop])

  const toggleMaximize = useCallback(() => {
    void desktop?.toggleMaximizeWindow().then((state) => {
      if (state) setWindowState(state)
    }).catch(() => undefined)
  }, [desktop])

  const close = useCallback(() => {
    void desktop?.closeWindow().catch(() => undefined)
  }, [desktop])

  return { windowState, minimize, toggleMaximize, close }
}

export function DesktopTitleBar({
  left,
  center,
  right,
  windowState: controlledState,
}: {
  left?: ReactNode
  center?: ReactNode
  right?: ReactNode
  windowState?: DesktopWindowState
}) {
  const desktop = getDesktopApi()
  const [internalState, setInternalState] = useState<DesktopWindowState>(DEFAULT_WINDOW_STATE)

  useEffect(() => {
    if (controlledState || !desktop) return
    let cancelled = false
    void desktop.getWindowState().then((state) => {
      if (!cancelled && state) setInternalState(state)
    }).catch(() => undefined)
    const unsubscribe = desktop.onWindowStateChange((state) => {
      if (state) setInternalState(state)
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [controlledState, desktop])

  const state = controlledState ?? internalState
  const isExpanded = state.isMaximized || state.isFullScreen
  const maximizeLabel = state.isFullScreen
    ? "退出全屏"
    : state.isMaximized
      ? "还原窗口"
      : "最大化窗口"
  const maximizeTitle = state.isFullScreen
    ? "退出全屏"
    : state.isMaximized
      ? "还原"
      : "最大化"

  const dimClass = state.isFocused ? "opacity-100" : "opacity-70"

  return (
    <header
      data-desktop-titlebar=""
      data-window-focused={state.isFocused ? "true" : "false"}
      data-window-maximized={isExpanded ? "true" : "false"}
      className="maker-drag-region flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border bg-sidebar pl-3 pr-0 text-sidebar-foreground"
    >
      <div className={`flex min-w-0 shrink items-center gap-1.5 motion-safe:transition-opacity ${dimClass}`}>
        {left ?? (
          <div className="flex items-center gap-2">
            <div className="grid size-6 shrink-0 place-items-center rounded-md bg-primary text-primary-foreground">
              <Sparkles className="size-3.5" aria-hidden="true" />
            </div>
            <span className="font-heading text-[13px] font-semibold leading-none tracking-tight">FairyGUI Maker</span>
          </div>
        )}
      </div>

      <div className={`flex min-w-0 flex-1 items-center justify-center px-2 motion-safe:transition-opacity ${dimClass}`}>
        {center}
      </div>

      <div className="flex h-full shrink-0 items-center">
        {right ? (
          <div className={`maker-no-drag flex items-center gap-1 pr-1.5 motion-safe:transition-opacity ${dimClass}`}>
            {right}
          </div>
        ) : null}
        {desktop ? (
          <>
            {right ? <span className="h-4 w-px shrink-0 bg-border/80" aria-hidden="true" /> : null}
            <div
              role="group"
              aria-label="窗口控制"
              className={`maker-no-drag flex h-full shrink-0 items-stretch motion-safe:transition-opacity hover:opacity-100 ${dimClass}`}
            >
              <button
                type="button"
                className="maker-window-control"
                aria-label="最小化窗口"
                title="最小化"
                onClick={() => void desktop.minimizeWindow().catch(() => undefined)}
              >
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="M2 6h8" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
                </svg>
              </button>
              <button
                type="button"
                className="maker-window-control"
                aria-label={maximizeLabel}
                title={maximizeTitle}
                onClick={() => {
                  void desktop.toggleMaximizeWindow().then((next) => {
                    if (!controlledState && next) setInternalState(next)
                  }).catch(() => undefined)
                }}
              >
                {isExpanded ? (
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                    <rect x="2" y="3.75" width="6.25" height="6.25" rx="1.1" stroke="currentColor" strokeWidth="1.2" />
                    <path
                      d="M4.25 3.75V2.9c0-.5.4-.9.9-.9H9.1c.5 0 .9.4.9.9v3.95c0 .5-.4.9-.9.9h-.85"
                      stroke="currentColor"
                      strokeWidth="1.2"
                      strokeLinecap="round"
                    />
                  </svg>
                ) : (
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                    <rect x="2.25" y="2.25" width="7.5" height="7.5" rx="1.2" stroke="currentColor" strokeWidth="1.2" />
                  </svg>
                )}
              </button>
              <button
                type="button"
                className="maker-window-control maker-window-control-close"
                aria-label="关闭窗口"
                title="关闭"
                onClick={() => void desktop.closeWindow().catch(() => undefined)}
              >
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          </>
        ) : null}
      </div>
    </header>
  )
}
