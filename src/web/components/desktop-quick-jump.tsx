import { Command, Keyboard, LayoutGrid, Package, Search, X } from "lucide-react"
import { useEffect, useId, useMemo, useRef, useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { ViewerCatalogPackage } from "../../viewer-protocol"

export type QuickJumpAction = {
  id: string
  label: string
  shortcut?: string
  keywords?: string
  run: () => void
}

type QuickJumpEntry =
  | {
    kind: "component"
    key: string
    packageId: string
    packageName: string
    componentId: string
    componentName: string
    pathHint?: string
    exported?: boolean
  }
  | {
    kind: "action"
    key: string
    action: QuickJumpAction
  }

export function QuickJumpDialog({
  open,
  onClose,
  packages,
  componentMetaMap,
  activeComponentKey,
  actions,
  onSelectComponent,
  onAddComponentToFreeBoard,
}: {
  open: boolean
  onClose: () => void
  packages: ViewerCatalogPackage[]
  componentMetaMap: Map<string, { exported: boolean; path: string; branch: string }>
  activeComponentKey: string
  actions: QuickJumpAction[]
  onSelectComponent: (packageId: string, componentId: string) => void
  onAddComponentToFreeBoard: (target: { packageId: string; packageName: string; componentId: string; componentName: string }) => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const titleId = useId()
  const [query, setQuery] = useState("")
  const [selectedIndex, setSelectedIndex] = useState(0)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (open && !dialog.open) {
      setQuery("")
      setSelectedIndex(0)
      dialog.showModal()
      window.setTimeout(() => inputRef.current?.focus(), 0)
    } else if (!open && dialog.open) {
      dialog.close()
    }
  }, [open])

  const entries = useMemo<QuickJumpEntry[]>(() => {
    const trimmed = query.trim()
    const actionsOnly = trimmed.startsWith(">")
    const needle = (actionsOnly ? trimmed.slice(1) : trimmed).trim().toLowerCase()

    const matchedActions: QuickJumpEntry[] = actions
      .filter((action) => {
        if (!needle) return actionsOnly
        return `${action.label} ${action.keywords ?? ""} ${action.shortcut ?? ""}`.toLowerCase().includes(needle)
      })
      .map((action) => ({ kind: "action", key: `act:${action.id}`, action }))

    if (actionsOnly) return matchedActions

    const compEntries: QuickJumpEntry[] = []
    for (const pkg of packages) {
      for (const comp of pkg.components) {
        const meta = componentMetaMap.get(`${pkg.packageId}:${comp.id}`)
        const pathHint = meta?.path && meta.path !== "/" ? meta.path.replace(/^\/+|\/+$/g, "") : ""
        if (needle) {
          const hay = `${pkg.packageName}/${pathHint ? `${pathHint}/` : ""}${comp.name} ${comp.id}`.toLowerCase()
          if (!hay.includes(needle)) continue
        }
        compEntries.push({
          kind: "component",
          key: `${pkg.packageId}:${comp.id}`,
          packageId: pkg.packageId,
          packageName: pkg.packageName,
          componentId: comp.id,
          componentName: comp.name,
          pathHint,
          exported: meta?.exported,
        })
      }
    }
    return needle ? [...compEntries.slice(0, 60), ...matchedActions] : compEntries.slice(0, 80)
  }, [actions, componentMetaMap, packages, query])

  useEffect(() => {
    setSelectedIndex((idx) => (entries.length === 0 ? 0 : Math.min(idx, entries.length - 1)))
  }, [entries.length])

  const runEntry = (entry: QuickJumpEntry | undefined, shiftKey = false) => {
    if (!entry) return
    if (entry.kind === "action") {
      onClose()
      entry.action.run()
      return
    }
    if (shiftKey) {
      onAddComponentToFreeBoard({
        packageId: entry.packageId,
        packageName: entry.packageName,
        componentId: entry.componentId,
        componentName: entry.componentName,
      })
      onClose()
      return
    }
    onSelectComponent(entry.packageId, entry.componentId)
    onClose()
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onClose={() => { if (open) onClose() }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
      className="maker-dialog mx-auto mt-[12vh] w-[calc(100vw-2rem)] max-w-xl rounded-xl border bg-card p-0 text-card-foreground shadow-2xl backdrop:bg-black/55 backdrop:backdrop-blur-xs"
    >
      <h2 id={titleId} className="sr-only">快速跳转组件与命令</h2>
      <div className="flex items-center gap-2 border-b px-3.5 py-2.5">
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setSelectedIndex(0)
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault()
              setSelectedIndex((idx) => (entries.length > 0 ? (idx + 1) % entries.length : 0))
            } else if (event.key === "ArrowUp") {
              event.preventDefault()
              setSelectedIndex((idx) => (entries.length > 0 ? (idx - 1 + entries.length) % entries.length : 0))
            } else if (event.key === "Enter") {
              event.preventDefault()
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              runEntry(entries[selectedIndex], event.shiftKey)
            } else if (event.key === "Escape") {
              event.preventDefault()
              onClose()
            }
          }}
          placeholder="搜索组件名 / 包名 / ID（输入 > 筛选工作台命令）…"
          className="h-7 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground/70"
        />
        {query ? (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => setQuery("")}
            className="rounded p-1 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        ) : null}
        <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">Esc</kbd>
      </div>

      <div className="max-h-80 overflow-y-auto p-1.5">
        {entries.length === 0 ? (
          <div className="py-10 text-center text-xs text-muted-foreground">没有匹配的组件或命令</div>
        ) : (
          entries.map((entry, idx) => {
            const focused = idx === selectedIndex
            if (entry.kind === "action") {
              return (
                <button
                  key={entry.key}
                  type="button"
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => runEntry(entry)}
                  className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                    focused ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-accent/50"
                  }`}
                >
                  <Command className="size-3.5 shrink-0 text-sky-400" aria-hidden="true" />
                  <span className="flex-1 truncate font-medium text-foreground">{entry.action.label}</span>
                  {entry.action.shortcut ? (
                    <kbd className="rounded border bg-background px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                      {entry.action.shortcut}
                    </kbd>
                  ) : null}
                </button>
              )
            }
            const isCurrent = entry.key === activeComponentKey
            return (
              <div
                key={entry.key}
                onMouseEnter={() => setSelectedIndex(idx)}
                className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs transition-colors ${
                  focused ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-accent/50"
                }`}
              >
                <button
                  type="button"
                  onClick={() => runEntry(entry)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                >
                  <Package className="size-3.5 shrink-0 opacity-65" aria-hidden="true" />
                  <span className="truncate font-medium text-foreground">{entry.componentName}</span>
                  <span className="truncate text-[11px] text-muted-foreground">
                    {entry.packageName}{entry.pathHint ? `/${entry.pathHint}` : ""}
                  </span>
                  {entry.exported ? (
                    <span className="shrink-0 rounded bg-emerald-500/15 px-1 text-[9px] text-emerald-700 dark:text-emerald-300">导</span>
                  ) : null}
                  {isCurrent ? (
                    <Badge variant="secondary" className="h-4 px-1 text-[9px]">当前</Badge>
                  ) : null}
                  <code className="ml-auto pl-2 text-[10px] opacity-50">{entry.componentId}</code>
                </button>
                <button
                  type="button"
                  title="加入自由拼板对比（Shift+Enter）"
                  aria-label={`将 ${entry.componentName} 加入自由拼板`}
                  onClick={() => runEntry(entry, true)}
                  className="rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground"
                >
                  <LayoutGrid className="size-3" />
                </button>
              </div>
            )
          })
        )}
      </div>

      <div className="flex items-center justify-between border-t bg-muted/20 px-3.5 py-2 text-[10px] text-muted-foreground">
        <span>↑↓ 选择 · Enter 打开组件 · Shift+Enter 加入自由拼板</span>
        <span>输入 <code className="rounded bg-muted px-1">&gt;</code> 切换命令模式</span>
      </div>
    </dialog>
  )
}

export function ShortcutsHelpDialog({
  open,
  onClose,
  isMac,
}: {
  open: boolean
  onClose: () => void
  isMac: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const mod = isMac ? "⌘" : "Ctrl"

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) dialog.showModal()
    else if (!open && dialog.open) dialog.close()
  }, [open])

  const sections = [
    {
      title: "工程与导航",
      items: [
        { keys: `${mod} + K`, desc: "快速跳转组件 / 命令面板" },
        { keys: `${mod} + F`, desc: "聚焦左侧组件搜索框" },
        { keys: `${mod} + Z`, desc: "撤销上一步手动微调" },
        { keys: isMac ? `${mod} + Shift + Z` : `${mod} + Shift + Z / ${mod} + Y`, desc: "重做手动微调" },
        { keys: `${mod} + S`, desc: "保存当前草稿到磁盘" },
        { keys: `${mod} + Shift + S`, desc: "保存并发布原生验收产物" },
        { keys: `${mod} + E`, desc: "导出 .fui 到游戏项目目录" },
        { keys: `${mod} + ,`, desc: "打开模型、外观与插件设置" },
      ],
    },
    {
      title: "画布与布局",
      items: [
        { keys: `${mod} + 滚轮`, desc: "缩放中央画布" },
        { keys: "Space + 拖动 / 中键拖动", desc: "平移中央画布" },
        { keys: `${mod} + 0 / + / -`, desc: "重置视图 100% / 放大 / 缩小" },
        { keys: "1 / 2 / 3", desc: "切换 交互 / 选元素 / 批注 模式" },
        { keys: `${mod} + B / ${mod} + \\`, desc: "折叠或展开 左侧栏 / 右侧 AI 栏" },
        { keys: "方向键 / Shift+方向键", desc: "微调选中元素 1px / 10px" },
        { keys: "Esc", desc: "退出选元素/批注或关闭浮动微调卡" },
      ],
    },
  ]

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={() => { if (open) onClose() }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
      className="maker-dialog m-auto w-[calc(100vw-2rem)] max-w-2xl rounded-xl border bg-card p-0 text-card-foreground shadow-2xl backdrop:bg-black/60 backdrop:backdrop-blur-xs"
    >
      <div className="flex items-center justify-between gap-3 border-b px-5 py-3.5">
        <div className="flex items-center gap-2">
          <Keyboard className="size-4 text-sky-400" aria-hidden="true" />
          <h2 id={titleId} className="font-heading text-sm font-semibold">桌面工作台快捷键</h2>
        </div>
        <Button type="button" variant="ghost" size="icon" className="size-7" aria-label="关闭快捷键说明" onClick={onClose}>
          <X className="size-4" />
        </Button>
      </div>
      <div className="grid gap-5 p-5 sm:grid-cols-2">
        {sections.map((section) => (
          <div key={section.title} className="space-y-2.5">
            <h3 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">{section.title}</h3>
            <ul className="space-y-1.5 text-xs">
              {section.items.map((item) => (
                <li key={item.keys} className="flex items-center justify-between gap-3 rounded-md bg-muted/30 px-2.5 py-1.5">
                  <span className="text-foreground/90">{item.desc}</span>
                  <kbd className="shrink-0 rounded border bg-background px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                    {item.keys}
                  </kbd>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </dialog>
  )
}
