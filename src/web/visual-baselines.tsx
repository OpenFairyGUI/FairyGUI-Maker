import { useQuery } from "@tanstack/react-query"
import { AlertTriangle, CheckCircle2, History, Images, RefreshCw, Search } from "lucide-react"
import { useEffect, useId, useMemo, useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { ErrorState, MetricCard, ViewerLoading, formatTime } from "@/components/workbench"
import { getVisualBaselineDetail, getVisualBaselines, visualBaselineImageUrl } from "@/lib/api"
import type { VisualBaseline, VisualBaselineDetail, VisualBaselineListItem } from "../server/visual-baselines"

type StatusFilter = "all" | "diff" | "matched" | "uncompared"
type InspectMode = "baseline" | "diff" | "side-by-side" | "overlay"

export function VisualBaselinesPage() {
  const searchId = useId()
  const suiteFilterId = useId()
  const statusFilterId = useId()
  const [query, setQuery] = useState("")
  const [suiteFilter, setSuiteFilter] = useState("all")
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all")
  const [selectedId, setSelectedId] = useState("")

  const list = useQuery({
    queryKey: ["visual-baselines"],
    queryFn: () => getVisualBaselines(),
  })

  const baselines = list.data?.baselines ?? []
  const suites = useMemo(
    () => [...new Set(baselines.map((item) => item.suite))].sort((left, right) => left.localeCompare(right)),
    [baselines],
  )

  const summary = useMemo(() => {
    let diff = 0
    let matched = 0
    for (const item of baselines) {
      if (!item.lastComparison) continue
      if (item.lastComparison.withinTolerance) matched += 1
      else diff += 1
    }
    return { total: baselines.length, suites: suites.length, diff, matched }
  }, [baselines, suites])

  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    return baselines.filter((item) => {
      if (suiteFilter !== "all" && item.suite !== suiteFilter) return false
      if (statusFilter === "diff" && (!item.lastComparison || item.lastComparison.withinTolerance)) return false
      if (statusFilter === "matched" && (!item.lastComparison || !item.lastComparison.withinTolerance)) return false
      if (statusFilter === "uncompared" && item.lastComparison !== null) return false
      if (!needle) return true
      return `${item.suite}/${item.key} ${item.reason ?? ""}`.toLocaleLowerCase().includes(needle)
    })
  }, [baselines, query, suiteFilter, statusFilter])

  const active = visible.find((item) => baselineId(item) === selectedId) ?? visible[0] ?? null
  useEffect(() => {
    const next = active ? baselineId(active) : ""
    if (next !== selectedId) setSelectedId(next)
  }, [active, selectedId])

  const detail = useQuery({
    queryKey: ["visual-baselines", "detail", active?.suite, active?.key, active?.revision, active?.lastComparison?.comparedAt],
    queryFn: () => getVisualBaselineDetail(active!.suite, active!.key),
    enabled: active !== null,
  })

  if (list.isError) return <ErrorState retry={() => void list.refetch()} />

  return (
    <div className="space-y-6">
      <section className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="mb-2 text-xs font-semibold uppercase tracking-[0.18em] text-blue-400">Visual regression review</p>
          <h1 className="font-heading text-3xl font-semibold tracking-tight">Visual Baselines</h1>
          <p className="mt-2 max-w-2xl text-sm text-muted-foreground">只读审查 Agent 保存的视觉基线、最近一次像素差异图与历史修订；基线创建与替换仍通过 MCP 工具管理。</p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline">只读审查</Badge>
          <Button variant="outline" onClick={() => { void list.refetch(); if (active) void detail.refetch() }} disabled={list.isFetching}>
            <RefreshCw className={list.isFetching ? "animate-spin" : ""} />刷新
          </Button>
        </div>
      </section>

      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard label="已存基线" value={String(summary.total)} detail="持久化在 Maker data-dir" />
        <MetricCard label="Suite 数量" value={String(summary.suites)} detail="按功能或页面分组" />
        <MetricCard label="超出容差" value={String(summary.diff)} detail="最近一次比对存在回归差异" />
        <MetricCard label="比对通过" value={String(summary.matched)} detail="最近一次比对一致或在容差内" />
      </section>

      {list.isPending ? (
        <ViewerLoading message="正在读取视觉基线…" />
      ) : baselines.length === 0 ? (
        <Card>
          <CardContent className="grid min-h-56 place-items-center p-8 text-center">
            <div className="max-w-md">
              <Images className="mx-auto mb-4 size-9 text-blue-400" aria-hidden="true" />
              <h2 className="text-lg font-medium">尚无视觉基线</h2>
              <p className="mt-2 text-sm text-muted-foreground">当 Agent 通过 MCP 调用 <code>save_visual_baseline</code> 与 <code>compare_visual_baseline</code> 后，基线、差异图与最近 5 个历史版本会显示在此处。</p>
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-6 xl:grid-cols-[360px_minmax(0,1fr)]">
          <Card className="min-w-0">
            <CardHeader className="border-b">
              <CardTitle>基线清单</CardTitle>
              <CardDescription>{visible.length} / {baselines.length} 条基线</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 pt-4">
              <div className="space-y-2">
                <label htmlFor={searchId} className="sr-only">搜索视觉基线</label>
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                  <input
                    id={searchId}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="搜索 suite / key / 原因"
                    className="h-9 w-full rounded-md border bg-background pl-9 pr-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label htmlFor={suiteFilterId} className="mb-1 block text-xs text-muted-foreground">Suite</label>
                    <select
                      id={suiteFilterId}
                      value={suiteFilter}
                      onChange={(event) => setSuiteFilter(event.target.value)}
                      className="h-9 w-full rounded-md border bg-background px-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <option value="all">全部 Suite</option>
                      {suites.map((suite) => <option key={suite} value={suite}>{suite}</option>)}
                    </select>
                  </div>
                  <div>
                    <label htmlFor={statusFilterId} className="mb-1 block text-xs text-muted-foreground">比对状态</label>
                    <select
                      id={statusFilterId}
                      value={statusFilter}
                      onChange={(event) => setStatusFilter(event.target.value as StatusFilter)}
                      className="h-9 w-full rounded-md border bg-background px-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <option value="all">全部状态</option>
                      <option value="diff">超出容差</option>
                      <option value="matched">比对通过</option>
                      <option value="uncompared">未比对</option>
                    </select>
                  </div>
                </div>
              </div>

              {visible.length === 0 ? (
                <p className="py-10 text-center text-sm text-muted-foreground">没有匹配筛选条件的基线。</p>
              ) : (
                <ul className="max-h-[60vh] divide-y overflow-auto rounded-lg border">
                  {visible.map((item) => {
                    const id = baselineId(item)
                    const selected = active !== null && baselineId(active) === id
                    return (
                      <li key={id}>
                        <button
                          type="button"
                          onClick={() => setSelectedId(id)}
                          aria-pressed={selected}
                          className={`flex w-full flex-col gap-1.5 px-3 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${selected ? "bg-accent text-accent-foreground" : "hover:bg-muted/50"}`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-sm font-medium">{item.suite} / {item.key}</span>
                            <Badge variant="outline">r{item.revision}</Badge>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <ComparisonStatusBadge item={item} />
                            {item.lastComparison?.environmentDifferences.length ? <Badge variant="outline" className="border-amber-500/40 text-amber-400">ENV DRIFT</Badge> : null}
                            <span className="ml-auto text-[11px] text-muted-foreground">{item.environment.mode} · {item.environment.image.width}×{item.environment.image.height}</span>
                          </div>
                          {item.reason ? <p className="truncate text-xs text-muted-foreground">{item.reason}</p> : null}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </CardContent>
          </Card>

          <div className="min-w-0 space-y-6">
            {!active ? (
              <Card><CardContent className="py-12 text-center text-sm text-muted-foreground">请选择一条视觉基线查看详情。</CardContent></Card>
            ) : detail.isError ? (
              <ErrorState retry={() => void detail.refetch()} />
            ) : !detail.data ? (
              <ViewerLoading message="正在读取基线详情与历史版本…" />
            ) : (
              <BaselineDetailPanel detail={detail.data} />
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function BaselineDetailPanel({ detail }: { detail: VisualBaselineDetail }) {
  const { baseline, lastComparison, hasLastDiff, history } = detail
  const opacityId = useId()
  const [selectedHistoryRev, setSelectedHistoryRev] = useState<number | null>(history[0]?.revision ?? null)
  const [mode, setMode] = useState<InspectMode>(hasLastDiff ? "diff" : "baseline")
  const [opacity, setOpacity] = useState(50)

  useEffect(() => {
    setSelectedHistoryRev(history[0]?.revision ?? null)
    setMode(hasLastDiff ? "diff" : "baseline")
  }, [baseline.suite, baseline.key, baseline.revision, hasLastDiff, history])

  const selectedHistory = history.find((item) => item.revision === selectedHistoryRev) ?? history[0] ?? null
  const baselineSrc = visualBaselineImageUrl({ suite: baseline.suite, key: baseline.key, kind: "baseline" })
  const diffSrc = visualBaselineImageUrl({ suite: baseline.suite, key: baseline.key, kind: "diff" })
  const historySrc = selectedHistory
    ? visualBaselineImageUrl({ suite: baseline.suite, key: baseline.key, kind: "history", revision: selectedHistory.revision })
    : null
  const canCompare = historySrc !== null || hasLastDiff
  const effectiveMode: InspectMode = (mode === "diff" && !hasLastDiff) || ((mode === "side-by-side" || mode === "overlay") && !canCompare)
    ? "baseline"
    : mode
  const imageKey = `${baseline.sha256}:${baseline.revision}:${lastComparison?.comparedAt ?? "none"}`
  const { width, height } = baseline.environment.image

  return (
    <>
      <Card>
        <CardHeader className="border-b">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <CardTitle className="break-all">{baseline.suite} / {baseline.key}</CardTitle>
              <CardDescription className="mt-1">
                Revision {baseline.revision} · 创建于 {formatTime(baseline.createdAt)} · SHA-256 <code>{baseline.sha256.slice(0, 12)}</code>
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <ComparisonStatusBadge item={{ ...baseline, lastComparison }} />
              {lastComparison?.environmentDifferences.length ? <Badge variant="outline" className="border-amber-500/40 text-amber-400">环境差异</Badge> : null}
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-5 pt-4">
          {baseline.reason ? (
            <div className="rounded-lg border bg-muted/20 px-3 py-2 text-sm">
              <span className="font-medium">基线更新原因：</span>{baseline.reason}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2" role="toolbar" aria-label="视觉对比模式">
            <Button type="button" size="sm" variant={effectiveMode === "baseline" ? "default" : "outline"} aria-pressed={effectiveMode === "baseline"} onClick={() => setMode("baseline")}>
              当前基线 (r{baseline.revision})
            </Button>
            {hasLastDiff ? (
              <Button type="button" size="sm" variant={effectiveMode === "diff" ? "default" : "outline"} aria-pressed={effectiveMode === "diff"} onClick={() => setMode("diff")}>
                Pixel Diff
              </Button>
            ) : null}
            {canCompare ? (
              <>
                <Button type="button" size="sm" variant={effectiveMode === "side-by-side" ? "default" : "outline"} aria-pressed={effectiveMode === "side-by-side"} onClick={() => setMode("side-by-side")}>
                  Side-by-side
                </Button>
                {historySrc ? (
                  <Button type="button" size="sm" variant={effectiveMode === "overlay" ? "default" : "outline"} aria-pressed={effectiveMode === "overlay"} onClick={() => setMode("overlay")}>
                    Opacity Overlay
                  </Button>
                ) : null}
              </>
            ) : null}
            {effectiveMode === "overlay" && historySrc ? (
              <div className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
                <label htmlFor={opacityId}>r{baseline.revision} 不透明度 {opacity}%</label>
                <input
                  id={opacityId}
                  type="range"
                  min={0}
                  max={100}
                  value={opacity}
                  onChange={(event) => setOpacity(Number(event.target.value))}
                />
              </div>
            ) : null}
          </div>

          {effectiveMode === "baseline" ? (
            <BaselineFigure
              key={`baseline:${imageKey}`}
              label={`当前基线 r${baseline.revision} (${width}×${height})`}
              alt={`${baseline.suite}/${baseline.key} 当前基线 revision ${baseline.revision}`}
              src={baselineSrc}
              width={width}
              height={height}
              priority
            />
          ) : effectiveMode === "diff" ? (
            <BaselineFigure
              key={`diff:${imageKey}`}
              label={`最近一次比对 Pixel Diff (${lastComparison?.metrics.differentPixels ?? 0} 差异像素)`}
              alt={`${baseline.suite}/${baseline.key} 最近一次视觉比对像素差异图`}
              src={diffSrc}
              width={lastComparison?.metrics.width ?? width}
              height={lastComparison?.metrics.height ?? height}
              dark
              priority
            />
          ) : effectiveMode === "side-by-side" ? (
            <div className="grid gap-3 lg:grid-cols-2">
              {selectedHistory && historySrc ? (
                <BaselineFigure
                  key={`history:${selectedHistory.revision}:${selectedHistory.sha256}`}
                  label={`历史基线 r${selectedHistory.revision} (${selectedHistory.environment.image.width}×${selectedHistory.environment.image.height})`}
                  alt={`${baseline.suite}/${baseline.key} 历史基线 revision ${selectedHistory.revision}`}
                  src={historySrc}
                  width={selectedHistory.environment.image.width}
                  height={selectedHistory.environment.image.height}
                />
              ) : (
                <BaselineFigure
                  key={`diff-side:${imageKey}`}
                  label="最近一次比对 Pixel Diff"
                  alt={`${baseline.suite}/${baseline.key} 像素差异图`}
                  src={diffSrc}
                  width={lastComparison?.metrics.width ?? width}
                  height={lastComparison?.metrics.height ?? height}
                  dark
                />
              )}
              <BaselineFigure
                key={`current-side:${imageKey}`}
                label={`当前基线 r${baseline.revision} (${width}×${height})`}
                alt={`${baseline.suite}/${baseline.key} 当前基线 revision ${baseline.revision}`}
                src={baselineSrc}
                width={width}
                height={height}
                priority
              />
            </div>
          ) : (
            <figure className="overflow-auto rounded-lg border bg-[#202226] p-3">
              <figcaption className="mb-2 text-xs text-muted-foreground">
                底层：r{selectedHistory?.revision} · 上层：r{baseline.revision}（{opacity}%）
              </figcaption>
              <div className="grid max-h-[460px] place-items-center overflow-auto">
                <div className="relative grid max-w-full">
                  <img
                    key={`overlay-base:${selectedHistory?.revision}:${selectedHistory?.sha256}`}
                    src={historySrc!}
                    alt={`${baseline.suite}/${baseline.key} 历史基线 revision ${selectedHistory?.revision}`}
                    width={selectedHistory?.environment.image.width}
                    height={selectedHistory?.environment.image.height}
                    className="col-start-1 row-start-1 max-h-[440px] max-w-full object-contain"
                  />
                  <img
                    key={`overlay-top:${imageKey}`}
                    src={baselineSrc}
                    alt={`${baseline.suite}/${baseline.key} 当前基线 revision ${baseline.revision} 叠加视图`}
                    width={width}
                    height={height}
                    fetchPriority="high"
                    className="col-start-1 row-start-1 max-h-[440px] max-w-full object-contain"
                    style={{ opacity: opacity / 100 }}
                  />
                </div>
              </div>
            </figure>
          )}

          {lastComparison ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold">最近一次比对</h2>
                <span className="text-xs text-muted-foreground">针对 r{lastComparison.baselineRevision} · {formatTime(lastComparison.comparedAt)}</span>
              </div>
              {lastComparison.environmentDifferences.length > 0 ? (
                <div role="status" className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <p>渲染环境与基线不一致（{lastComparison.environmentDifferences.join("、")}）；请先在同一环境重跑再判定是否为 UI 回归。</p>
                </div>
              ) : null}
              <div className="grid gap-3 text-sm sm:grid-cols-2 xl:grid-cols-4">
                <MetricTile label="Compared" value={`${lastComparison.metrics.width}×${lastComparison.metrics.height}`} />
                <MetricTile label="Different pixels" value={`${lastComparison.metrics.differentPixels} / ${lastComparison.metrics.totalPixels}`} />
                <MetricTile label="Mean absolute error" value={lastComparison.metrics.meanAbsoluteError.toFixed(4)} />
                <MetricTile label="Max channel delta" value={String(lastComparison.metrics.maxChannelDelta)} />
              </div>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">该基线尚未记录比对结果；Agent 调用 <code>compare_visual_baseline</code> 后会显示像素指标与差异图。</p>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader className="border-b">
            <CardTitle className="text-base">渲染环境与来源</CardTitle>
            <CardDescription>跨浏览器、缩放、背景或尺寸变化可能导致非回归像素差异。</CardDescription>
          </CardHeader>
          <CardContent className="pt-4">
            <table className="w-full text-sm">
              <caption className="sr-only">基线渲染环境与来源元数据</caption>
              <tbody className="divide-y">
                <EnvRow label="Runtime Profile" value={baseline.environment.runtimeProfile} />
                <EnvRow label="模式" value={baseline.environment.mode} />
                <EnvRow label="图片尺寸" value={`${width} × ${height}`} />
                <EnvRow label="视图参数" value={`zoom ${baseline.environment.view.zoom} · ${baseline.environment.view.background} · ${baseline.environment.view.width}×${baseline.environment.view.height}`} />
                <EnvRow label="User-Agent" value={baseline.environment.userAgent ?? "未记录"} />
                <EnvRow label="来源记录" value={formatSource(baseline.source)} />
              </tbody>
            </table>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="border-b">
            <CardTitle className="flex items-center gap-2 text-base"><History className="size-4" aria-hidden="true" />历史修订（最多保留 5 版）</CardTitle>
            <CardDescription>点击任一历史版本可在上方 Side-by-side / Opacity Overlay 中与当前基线对比。</CardDescription>
          </CardHeader>
          <CardContent className="pt-4">
            {history.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">当前为首次建立的基线，尚无被替换的历史版本。</p>
            ) : (
              <ul className="space-y-2">
                {history.map((item) => {
                  const activeHistory = selectedHistory?.revision === item.revision
                  return (
                    <li key={item.revision}>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedHistoryRev(item.revision)
                          if (effectiveMode === "baseline" || effectiveMode === "diff") setMode("side-by-side")
                        }}
                        aria-pressed={activeHistory}
                        className={`flex w-full items-center gap-3 rounded-lg border p-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${activeHistory ? "border-primary bg-accent/60" : "hover:bg-muted/40"}`}
                      >
                        <img
                          src={visualBaselineImageUrl({ suite: baseline.suite, key: baseline.key, kind: "history", revision: item.revision })}
                          alt={`${baseline.suite}/${baseline.key} 历史版本 revision ${item.revision} 缩略图`}
                          width={item.environment.image.width}
                          height={item.environment.image.height}
                          loading="lazy"
                          className="size-14 shrink-0 rounded border bg-[#202226] object-contain p-1"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium">Revision {item.revision}</span>
                            <span className="text-xs text-muted-foreground">{formatTime(item.createdAt)}</span>
                          </div>
                          <p className="mt-0.5 truncate text-xs text-muted-foreground">{item.reason ?? "初始基线"}</p>
                          <p className="mt-0.5 text-[11px] text-muted-foreground">{item.environment.image.width}×{item.environment.image.height} · <code>{item.sha256.slice(0, 10)}</code></p>
                        </div>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </>
  )
}

function BaselineFigure({ label, alt, src, width, height, dark = false, priority = false }: {
  label: string
  alt: string
  src: string
  width: number
  height: number
  dark?: boolean
  priority?: boolean
}) {
  return (
    <figure className={`overflow-auto rounded-lg border p-3 ${dark ? "bg-[#202226]" : "bg-muted/20"}`}>
      <figcaption className="mb-2 text-xs text-muted-foreground">{label}</figcaption>
      <img
        src={src}
        alt={alt}
        width={width}
        height={height}
        {...(priority ? { fetchPriority: "high" as const } : {})}
        className="mx-auto max-h-[420px] max-w-full object-contain"
      />
    </figure>
  )
}

function ComparisonStatusBadge({ item }: { item: Pick<VisualBaselineListItem, "lastComparison"> }) {
  if (!item.lastComparison) return <Badge variant="outline">未比对</Badge>
  if (item.lastComparison.identical) {
    return <Badge variant="secondary" className="gap-1"><CheckCircle2 className="size-3" aria-hidden="true" />完全一致</Badge>
  }
  if (item.lastComparison.withinTolerance) return <Badge variant="secondary">容差内通过</Badge>
  return <Badge variant="destructive">差异 ({item.lastComparison.metrics.differentPixels} px)</Badge>
}

function MetricTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border bg-muted/20 p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 font-medium">{value}</p>
    </div>
  )
}

function EnvRow({ label, value }: { label: string; value: string }) {
  return (
    <tr>
      <th scope="row" className="w-36 py-2 pr-3 text-left font-medium text-muted-foreground">{label}</th>
      <td className="break-all py-2 text-xs">{value}</td>
    </tr>
  )
}

function formatSource(source: VisualBaseline["source"]) {
  const parts: string[] = []
  if (typeof source.artifactId === "string") parts.push(`artifact ${source.artifactId}`)
  if (typeof source.projectId === "string") parts.push(`project ${source.projectId}`)
  if (typeof source.sourceRevision === "string") parts.push(`rev ${source.sourceRevision.slice(0, 12)}`)
  if (typeof source.semanticStateVersion === "number") parts.push(`state v${source.semanticStateVersion}`)
  return parts.length ? parts.join(" · ") : "—"
}

function baselineId(item: Pick<VisualBaseline, "suite" | "key">) {
  return `${item.suite}/${item.key}`
}
