import type { UamAssetResource, UamProject } from "@openfairygui/core"
import {
  Bot,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  ExternalLink,
  FileBox,
  FileCode2,
  Film,
  FolderOpen,
  Image as ImageIcon,
  ImagePlus,
  Search,
  Sparkles,
  Type,
  Volume2,
  X,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { ViewerLoading } from "@/components/workbench"

type ResourceKindFilter = "all" | "image" | "font" | "sound" | "motion" | "other"

type AssetListItem = {
  packageId: string
  packageName: string
  resource: UamAssetResource
  displayPath: string
  fileName: string
  fairyUrl: string
  filterGroup: Exclude<ResourceKindFilter, "all">
}

const FILTER_OPTIONS: ReadonlyArray<{ id: ResourceKindFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "image", label: "图片" },
  { id: "font", label: "字体" },
  { id: "sound", label: "音频" },
  { id: "motion", label: "动效" },
  { id: "other", label: "其他" },
]

function classifyResourceKind(kind: UamAssetResource["kind"]): Exclude<ResourceKindFilter, "all"> {
  if (kind === "image") return "image"
  if (kind === "font") return "font"
  if (kind === "sound") return "sound"
  if (kind === "movieClip" || kind === "spine" || kind === "dragonBones" || kind === "swf") return "motion"
  return "other"
}

function resourceKindLabel(kind: UamAssetResource["kind"]): string {
  switch (kind) {
    case "image": return "图片"
    case "font": return "字体"
    case "sound": return "音频"
    case "movieClip": return "帧动画"
    case "spine": return "Spine"
    case "dragonBones": return "龙骨"
    case "swf": return "SWF"
    case "misc": return "杂项"
  }
}

function mimeFromFileName(name: string): string {
  const lower = name.toLowerCase()
  if (lower.endsWith(".png")) return "image/png"
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg"
  if (lower.endsWith(".webp")) return "image/webp"
  if (lower.endsWith(".gif")) return "image/gif"
  if (lower.endsWith(".svg")) return "image/svg+xml"
  return "image/png"
}

function ResourceTypeIcon({ kind }: { kind: UamAssetResource["kind"] }) {
  if (kind === "image") return <ImageIcon className="size-3.5 shrink-0 text-sky-400" aria-hidden="true" />
  if (kind === "font") return <Type className="size-3.5 shrink-0 text-amber-400" aria-hidden="true" />
  if (kind === "sound") return <Volume2 className="size-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
  if (kind === "movieClip" || kind === "spine" || kind === "dragonBones" || kind === "swf") {
    return <Film className="size-3.5 shrink-0 text-violet-400" aria-hidden="true" />
  }
  return <FileBox className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
}

function LazyImageThumb({
  packageId,
  resourceId,
  fileName,
  sourceRevision,
  readAssetBytes,
  cacheRef,
  sizeClass = "size-7",
}: {
  packageId: string
  resourceId: string
  fileName: string
  sourceRevision: string
  readAssetBytes?: (packageId: string, resourceId: string, signal: AbortSignal) => Promise<Uint8Array>
  cacheRef: React.MutableRefObject<Map<string, string>>
  sizeClass?: string
}) {
  const cacheKey = `${sourceRevision}:${packageId}:${resourceId}`
  const hostRef = useRef<HTMLDivElement>(null)
  const [url, setUrl] = useState<string>(() => cacheRef.current.get(cacheKey) ?? "")
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    const existing = cacheRef.current.get(cacheKey)
    setUrl(existing ?? "")
  }, [cacheKey, cacheRef])

  useEffect(() => {
    const el = hostRef.current
    if (!el || url) return
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin: "80px" },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [url])

  useEffect(() => {
    if (!visible || url || !readAssetBytes) return
    const existing = cacheRef.current.get(cacheKey)
    if (existing) {
      setUrl(existing)
      return
    }
    const controller = new AbortController()
    let active = true
    void readAssetBytes(packageId, resourceId, controller.signal)
      .then((bytes) => {
        if (!active || !bytes.byteLength) return
        const copy = new Uint8Array(bytes.byteLength)
        copy.set(bytes)
        const blobUrl = URL.createObjectURL(new Blob([copy.buffer], { type: mimeFromFileName(fileName) }))
        cacheRef.current.set(cacheKey, blobUrl)
        setUrl(blobUrl)
      })
      .catch(() => undefined)
    return () => {
      active = false
      controller.abort()
    }
  }, [visible, url, readAssetBytes, cacheKey, packageId, resourceId, fileName, cacheRef])

  return (
    <div
      ref={hostRef}
      className={`maker-checkerboard grid shrink-0 place-items-center overflow-hidden rounded border border-border ${sizeClass}`}
    >
      {url ? (
        <img src={url} alt={fileName} className="max-h-full max-w-full object-contain" />
      ) : (
        <ImageIcon className="size-3 text-muted-foreground/60" aria-hidden="true" />
      )}
    </div>
  )
}

export function DesktopResourcesPanel({
  project,
  sourceRevision,
  loading,
  revealLabel,
  changedPackages,
  readAssetBytes,
  onImportSlices,
  onImportMedia,
  onRevealPackage,
  onRevealPackageXml,
  onRevealResource,
  onOpenResourceFile,
  onCopyText,
  onCopyResourceDiskPath,
  onAskAiAboutResource,
}: {
  project: UamProject | null
  sourceRevision: string
  loading: boolean
  revealLabel: string
  changedPackages: Set<string>
  readAssetBytes?: (packageId: string, resourceId: string, signal: AbortSignal) => Promise<Uint8Array>
  onImportSlices: (packageId?: string) => void
  onImportMedia?: (packageId?: string) => void
  onRevealPackage: (packageId: string) => void
  onRevealPackageXml: (packageId: string) => void
  onRevealResource: (packageId: string, resourceId: string, resourceName: string) => void
  onOpenResourceFile: (packageId: string, resourceId: string, resourceName: string) => void
  onCopyText: (value: string, label: string) => void
  onCopyResourceDiskPath: (packageId: string, resourceId?: string) => void
  onAskAiAboutResource: (input: {
    packageId: string
    packageName: string
    resourceId: string
    resourceName: string
    resourceKind: string
    displayPath: string
    fairyUrl: string
  }) => void
}) {
  const [query, setQuery] = useState("")
  const [kindFilter, setKindFilter] = useState<ResourceKindFilter>("all")
  const [collapsedPackages, setCollapsedPackages] = useState(() => new Set<string>())
  const [selectedKey, setSelectedKey] = useState<string>("")
  const thumbCacheRef = useRef<Map<string, string>>(new Map())

  useEffect(() => {
    const cache = thumbCacheRef.current
    return () => {
      for (const blobUrl of cache.values()) URL.revokeObjectURL(blobUrl)
      cache.clear()
    }
  }, [sourceRevision])

  const allItems = useMemo<AssetListItem[]>(() => {
    if (!project) return []
    const items: AssetListItem[] = []
    for (const pkg of project.packages) {
      for (const res of pkg.resources) {
        if (res.kind === "component") continue
        const trimmedPath = (res.path || "/").replace(/^\/+|\/+$/g, "")
        const displayPath = trimmedPath ? `${trimmedPath}/${res.name}` : res.name
        const fileName = ("fileName" in res && res.fileName ? res.fileName : "")
          || ("file" in res && typeof res.file === "string" ? res.file : "")
          || res.name
        items.push({
          packageId: pkg.id,
          packageName: pkg.name,
          resource: res,
          displayPath,
          fileName,
          fairyUrl: `ui://${pkg.id}${res.id}`,
          filterGroup: classifyResourceKind(res.kind),
        })
      }
    }
    return items
  }, [project])

  const groupCounts = useMemo(() => {
    const counts: Record<ResourceKindFilter, number> = {
      all: allItems.length,
      image: 0,
      font: 0,
      sound: 0,
      motion: 0,
      other: 0,
    }
    for (const item of allItems) counts[item.filterGroup] += 1
    return counts
  }, [allItems])

  const filteredPackages = useMemo(() => {
    if (!project) return []
    const needle = query.trim().toLowerCase()
    const grouped = new Map<string, { packageId: string; packageName: string; items: AssetListItem[] }>()
    for (const pkg of project.packages) {
      grouped.set(pkg.id, { packageId: pkg.id, packageName: pkg.name, items: [] })
    }
    for (const item of allItems) {
      if (kindFilter !== "all" && item.filterGroup !== kindFilter) continue
      if (needle) {
        const hay = `${item.packageName}/${item.displayPath} ${item.fileName} ${item.resource.id} ${item.resource.kind}`.toLowerCase()
        if (!hay.includes(needle)) continue
      }
      grouped.get(item.packageId)?.items.push(item)
    }
    return [...grouped.values()].filter((group) => group.items.length > 0)
  }, [project, allItems, kindFilter, query])

  const selectedItem = useMemo(
    () => allItems.find((item) => `${item.packageId}:${item.resource.id}` === selectedKey) ?? null,
    [allItems, selectedKey],
  )

  const allCollapsed = filteredPackages.length > 0 && filteredPackages.every((pkg) => collapsedPackages.has(pkg.packageId))
  const hasActiveSearch = Boolean(query.trim())

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Search + Collapse + Import toolbar */}
      <div className="flex shrink-0 items-center gap-1.5 border-b p-2">
        <label className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索切图、字体、音频…"
            aria-label="搜索包内资源"
            className="h-8 w-full rounded-md border bg-background pl-8 pr-6 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          {query ? (
            <button
              type="button"
              aria-label="清空资源搜索"
              onClick={() => setQuery("")}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          ) : null}
        </label>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 shrink-0"
          title={allCollapsed ? "展开全部包" : "折叠全部包"}
          aria-label={allCollapsed ? "展开全部包" : "折叠全部包"}
          onClick={() => setCollapsedPackages(allCollapsed ? new Set() : new Set(filteredPackages.map((pkg) => pkg.packageId)))}
        >
          {allCollapsed ? <ChevronsUpDown className="size-3.5" /> : <ChevronsDownUp className="size-3.5" />}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="size-8 shrink-0"
          title="批量导入切图（也可直接拖入切图）"
          aria-label="批量导入切图"
          onClick={() => onImportSlices(selectedItem?.packageId)}
        >
          <ImagePlus className="size-3.5" />
        </Button>
        {onImportMedia ? (
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-8 shrink-0"
            title="导入外部媒体（音效 .wav/.mp3/.ogg、位图字体 .fnt、序列帧 .jta/多张PNG、Spine .json/.skel）"
            aria-label="导入外部媒体"
            onClick={() => onImportMedia(selectedItem?.packageId)}
          >
            <Film className="size-3.5" />
          </Button>
        ) : null}
      </div>

      {/* Kind filter strip */}
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b bg-muted/20 px-2 py-1.5">
        {FILTER_OPTIONS.map((opt) => {
          const count = groupCounts[opt.id]
          const active = kindFilter === opt.id
          if (opt.id !== "all" && count === 0 && !active) return null
          return (
            <button
              key={opt.id}
              type="button"
              onClick={() => setKindFilter(opt.id)}
              className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                active
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              {opt.label} {count}
            </button>
          )
        })}
      </div>

      {/* Resource list grouped by package */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {loading && !project ? (
          <ViewerLoading message="读取工程资源…" compact />
        ) : filteredPackages.length > 0 ? (
          filteredPackages.map((pkg) => {
            const collapsed = !hasActiveSearch && collapsedPackages.has(pkg.packageId)
            const pkgDirty = changedPackages.has(pkg.packageName)
            return (
              <div key={pkg.packageId}>
                <ContextMenu>
                  <ContextMenuTrigger asChild>
                    <button
                      type="button"
                      onClick={() => {
                        const next = new Set(collapsedPackages)
                        if (collapsedPackages.has(pkg.packageId)) next.delete(pkg.packageId)
                        else next.add(pkg.packageId)
                        setCollapsedPackages(next)
                      }}
                      className="flex w-full items-center gap-1.5 border-b bg-muted/35 px-2.5 py-1.5 text-left text-xs font-semibold text-muted-foreground hover:bg-muted/60"
                    >
                      {collapsed ? <ChevronRight className="size-3.5 shrink-0" /> : <ChevronDown className="size-3.5 shrink-0" />}
                      <span className="truncate">{pkg.packageName}</span>
                      {pkgDirty ? <span className="size-1.5 shrink-0 rounded-full bg-amber-400" title="此包存在未保存改动" /> : null}
                      <Badge variant="outline" className="ml-auto h-4 px-1 text-[10px]">{pkg.items.length}</Badge>
                    </button>
                  </ContextMenuTrigger>
                  <ContextMenuContent>
                    <ContextMenuLabel>{pkg.packageName}</ContextMenuLabel>
                    <ContextMenuItem onSelect={() => onRevealPackage(pkg.packageId)}>
                      <FolderOpen />{revealLabel}（包目录）
                    </ContextMenuItem>
                    <ContextMenuItem onSelect={() => onRevealPackageXml(pkg.packageId)}>
                      <FileCode2 />定位 package.xml
                    </ContextMenuItem>
                    <ContextMenuItem onSelect={() => onImportSlices(pkg.packageId)}>
                      <ImagePlus />批量导入切图到此包
                    </ContextMenuItem>
                    {onImportMedia ? (
                      <ContextMenuItem onSelect={() => onImportMedia(pkg.packageId)}>
                        <Film />导入音效 / 字体 / 序列帧 / Spine…
                      </ContextMenuItem>
                    ) : null}
                    <ContextMenuSeparator />
                    <ContextMenuItem onSelect={() => onCopyText(pkg.packageName, "包名")}>
                      <Copy />复制包名
                    </ContextMenuItem>
                    <ContextMenuItem onSelect={() => onCopyResourceDiskPath(pkg.packageId)}>
                      <Copy />复制包本地路径
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem
                      onSelect={() => setCollapsedPackages(allCollapsed ? new Set() : new Set(filteredPackages.map((item) => item.packageId)))}
                    >
                      {allCollapsed ? <ChevronsUpDown /> : <ChevronsDownUp />}
                      {allCollapsed ? "展开全部包" : "折叠全部包"}
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>

                {!collapsed ? pkg.items.map((item) => {
                  const key = `${item.packageId}:${item.resource.id}`
                  const active = selectedKey === key
                  const dims = "dimensions" in item.resource ? item.resource.dimensions : undefined
                  const hasScale9 = item.resource.kind === "image" && item.resource.image.scaleOption === 1
                  return (
                    <ContextMenu key={key}>
                      <ContextMenuTrigger asChild>
                        <button
                          type="button"
                          onClick={() => setSelectedKey(active ? "" : key)}
                          title={`${item.packageName}/${item.displayPath} (${item.fairyUrl})`}
                          className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-accent ${
                            active ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground"
                          }`}
                        >
                          {item.resource.kind === "image" ? (
                            <LazyImageThumb
                              packageId={item.packageId}
                              resourceId={item.resource.id}
                              fileName={item.fileName}
                              sourceRevision={sourceRevision}
                              readAssetBytes={readAssetBytes}
                              cacheRef={thumbCacheRef}
                            />
                          ) : (
                            <div className="grid size-7 shrink-0 place-items-center rounded border border-border/70 bg-background/60">
                              <ResourceTypeIcon kind={item.resource.kind} />
                            </div>
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1">
                              <span className="truncate text-foreground/90">{item.resource.name}</span>
                              {item.resource.exported ? (
                                <span className="shrink-0 rounded bg-emerald-500/15 px-1 text-[9px] text-emerald-700 dark:text-emerald-300" title="已导出">导</span>
                              ) : null}
                              {hasScale9 ? (
                                <span className="shrink-0 rounded bg-sky-500/15 px-1 text-[9px] text-sky-700 dark:text-sky-300" title="启用九宫格拉伸">9</span>
                              ) : null}
                            </div>
                            <div className="flex items-center gap-1.5 truncate text-[10px] text-muted-foreground/80">
                              <span>{resourceKindLabel(item.resource.kind)}</span>
                              {dims && dims.width > 0 && dims.height > 0 ? (
                                <span className="font-mono">{Math.round(dims.width)}×{Math.round(dims.height)}</span>
                              ) : null}
                              {item.resource.path && item.resource.path !== "/" ? (
                                <span className="truncate font-mono opacity-75">{item.resource.path}</span>
                              ) : null}
                            </div>
                          </div>
                        </button>
                      </ContextMenuTrigger>
                      <ContextMenuContent>
                        <ContextMenuLabel>{item.packageName}/{item.displayPath}</ContextMenuLabel>
                        <ContextMenuItem onSelect={() => onRevealResource(item.packageId, item.resource.id, item.resource.name)}>
                          <FolderOpen />{revealLabel}
                        </ContextMenuItem>
                        <ContextMenuItem onSelect={() => onOpenResourceFile(item.packageId, item.resource.id, item.resource.name)}>
                          <ExternalLink />用默认应用打开文件
                        </ContextMenuItem>
                        <ContextMenuSeparator />
                        <ContextMenuItem onSelect={() => onCopyText(item.fairyUrl, "FairyGUI URL")}>
                          <Copy />复制 FairyGUI URL
                        </ContextMenuItem>
                        <ContextMenuItem onSelect={() => onCopyText(`${item.packageName}/${item.displayPath}`, "资源路径")}>
                          <Copy />复制资源路径
                        </ContextMenuItem>
                        <ContextMenuItem onSelect={() => onCopyResourceDiskPath(item.packageId, item.resource.id)}>
                          <Copy />复制本地文件路径
                        </ContextMenuItem>
                        <ContextMenuSeparator />
                        <ContextMenuItem
                          onSelect={() => onAskAiAboutResource({
                            packageId: item.packageId,
                            packageName: item.packageName,
                            resourceId: item.resource.id,
                            resourceName: item.resource.name,
                            resourceKind: item.resource.kind,
                            displayPath: item.displayPath,
                            fairyUrl: item.fairyUrl,
                          })}
                        >
                          <Bot />让 AI 处理此资源
                        </ContextMenuItem>
                      </ContextMenuContent>
                    </ContextMenu>
                  )
                }) : null}
              </div>
            )
          })
        ) : (
          <div className="p-6 text-center text-xs text-muted-foreground">
            {allItems.length === 0 ? "当前工程尚无图片、字体或音频资源，可将切图直接拖入此处。" : "没有匹配的本地资源"}
          </div>
        )}
      </div>

      {/* Selected resource quick preview & action footer */}
      {selectedItem ? (
        <div className="shrink-0 space-y-2 border-t bg-card/80 p-2.5 text-xs">
          <div className="flex items-start gap-2">
            {selectedItem.resource.kind === "image" ? (
              <LazyImageThumb
                packageId={selectedItem.packageId}
                resourceId={selectedItem.resource.id}
                fileName={selectedItem.fileName}
                sourceRevision={sourceRevision}
                readAssetBytes={readAssetBytes}
                cacheRef={thumbCacheRef}
                sizeClass="size-12"
              />
            ) : (
              <div className="grid size-10 shrink-0 place-items-center rounded border bg-background/70">
                <ResourceTypeIcon kind={selectedItem.resource.kind} />
              </div>
            )}
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-1">
                <span className="truncate font-medium text-foreground">{selectedItem.resource.name}</span>
                <button
                  type="button"
                  aria-label="关闭资源预览"
                  onClick={() => setSelectedKey("")}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              </div>
              <p className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground" title={selectedItem.fairyUrl}>
                {selectedItem.fairyUrl}
              </p>
              {selectedItem.resource.kind === "image" && selectedItem.resource.image.scaleOption === 1 && selectedItem.resource.image.scale9Grid ? (
                <p className="mt-0.5 font-mono text-[10px] text-sky-700 dark:text-sky-300">
                  9-slice: [{selectedItem.resource.image.scale9Grid.join(", ")}]
                </p>
              ) : null}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 flex-1 px-2 text-[10px]"
              onClick={() => onRevealResource(selectedItem.packageId, selectedItem.resource.id, selectedItem.resource.name)}
            >
              <FolderOpen className="size-3" />{revealLabel}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[10px]"
              onClick={() => onCopyText(selectedItem.fairyUrl, "FairyGUI URL")}
            >
              <Copy className="size-3" />URL
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[10px]"
              onClick={() => onAskAiAboutResource({
                packageId: selectedItem.packageId,
                packageName: selectedItem.packageName,
                resourceId: selectedItem.resource.id,
                resourceName: selectedItem.resource.name,
                resourceKind: selectedItem.resource.kind,
                displayPath: selectedItem.displayPath,
                fairyUrl: selectedItem.fairyUrl,
              })}
            >
              <Sparkles className="size-3" />AI
            </Button>
          </div>
        </div>
      ) : (
        <div className="shrink-0 border-t px-3 py-2 text-[11px] text-muted-foreground">
          提示：右击任意资源可定位本地文件、打开或复制 URL
        </div>
      )}
    </div>
  )
}
