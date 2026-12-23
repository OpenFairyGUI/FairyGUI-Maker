import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Download,
  Globe,
  Info,
  LayoutGrid,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  Trash2,
  Upload,
  X,
  XCircle,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { getDesktopApi } from "@/lib/desktop-bridge"
import type { DesktopProjectSummary } from "../../server/desktop-projects"
import type { ExtractedStringsResult, LocaleSummary } from "../../server/localization"
import type { CraftLintCategory, CraftLintIssue, CraftLintReport } from "../../server/ui-craft-linter"

const COMMON_LOCALE_PRESETS: ReadonlyArray<{ code: string; label: string; rtl?: boolean }> = [
  { code: "en-US", label: "English (en-US)" },
  { code: "ja-JP", label: "日本語 (ja-JP)" },
  { code: "ko-KR", label: "한국어 (ko-KR)" },
  { code: "zh-TW", label: "繁體中文 (zh-TW)" },
  { code: "de-DE", label: "Deutsch (de-DE)" },
  { code: "fr-FR", label: "Français (fr-FR)" },
  { code: "es-ES", label: "Español (es-ES)" },
  { code: "ru-RU", label: "Русский (ru-RU)" },
  { code: "th-TH", label: "ไทย (th-TH)" },
  { code: "ar-SA", label: "العربية (ar-SA)", rtl: true },
]

const CATEGORY_LABELS: Record<CraftLintCategory, string> = {
  pivot: "轴心缩放",
  relations: "关联布局",
  interaction: "交互热区",
  layout: "布局结构",
  typography: "文字排版",
  media: "九宫格/素材",
}

export function CraftLintDialog({
  open,
  onClose,
  summary,
  currentComponent,
  onLocateIssue,
  onSendFixPrompt,
  onReportUpdated,
}: {
  open: boolean
  onClose: () => void
  summary: DesktopProjectSummary
  currentComponent?: { packageId: string; packageName: string; componentId: string; componentName: string } | null
  onLocateIssue?: (issue: CraftLintIssue) => void
  onSendFixPrompt: (prompt: string) => void
  onReportUpdated?: (report: CraftLintReport) => void
}) {
  const desktop = getDesktopApi()
  const [scope, setScope] = useState<"component" | "project">(currentComponent ? "component" : "project")
  const [categoryFilter, setCategoryFilter] = useState<CraftLintCategory | "all">("all")
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [report, setReport] = useState<CraftLintReport | null>(null)

  const runLint = useCallback(async (targetScope: "component" | "project") => {
    if (!desktop) return
    setLoading(true)
    setError("")
    try {
      const result = await desktop.lintComponentCraft({
        sessionId: summary.session.sessionId,
        ...(targetScope === "component" && currentComponent
          ? { packageId: currentComponent.packageId, componentId: currentComponent.componentId }
          : {}),
      })
      if (!result.ok) {
        setError(result.message)
        setReport(null)
      } else {
        setReport(result)
        onReportUpdated?.(result)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [desktop, summary.session.sessionId, currentComponent, onReportUpdated])

  useEffect(() => {
    if (!open) return
    const nextScope = currentComponent ? scope : "project"
    if (nextScope !== scope) setScope(nextScope)
    void runLint(nextScope)
  }, [open, summary.session.revision, currentComponent?.packageId, currentComponent?.componentId])

  const filteredIssues = useMemo(() => {
    if (!report) return []
    if (categoryFilter === "all") return report.issues
    return report.issues.filter((item) => item.category === categoryFilter)
  }, [report, categoryFilter])

  if (!open) return null

  const score = report?.summary.score ?? 100
  const scoreColor = score >= 90 ? "text-emerald-500" : score >= 70 ? "text-amber-500" : "text-rose-500"

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/55 p-4 backdrop-blur-[1px]" role="dialog" aria-modal="true" aria-label="FairyGUI UI 工艺体检">
      <div className="flex max-h-[86vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border bg-card shadow-2xl">
        <div className="flex items-center justify-between border-b px-4 py-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="size-4 text-emerald-500" />
            <h2 className="text-sm font-semibold">FairyGUI UI 工艺自动体检</h2>
            {report ? (
              <Badge variant="outline" className={`font-mono text-xs ${scoreColor}`}>
                {score} 分
              </Badge>
            ) : null}
          </div>
          <Button type="button" variant="ghost" size="icon" className="size-7" onClick={onClose} aria-label="关闭工艺体检">
            <X className="size-4" />
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/30 px-4 py-2 text-xs">
          <div className="flex items-center gap-1.5">
            <div className="flex rounded-md border bg-background p-0.5">
              <button
                type="button"
                disabled={!currentComponent}
                onClick={() => {
                  setScope("component")
                  void runLint("component")
                }}
                className={`rounded px-2 py-1 text-xs font-medium ${scope === "component" ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:text-foreground disabled:opacity-40"}`}
              >
                当前组件{currentComponent ? ` (${currentComponent.componentName})` : ""}
              </button>
              <button
                type="button"
                onClick={() => {
                  setScope("project")
                  void runLint("project")
                }}
                className={`rounded px-2 py-1 text-xs font-medium ${scope === "project" ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:text-foreground"}`}
              >
                整个工程
              </button>
            </div>
            <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs" disabled={loading} onClick={() => void runLint(scope)}>
              <RefreshCw className={`size-3 ${loading ? "animate-spin" : ""}`} />重检
            </Button>
          </div>

          {report ? (
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
              <span>检查 {report.summary.checkedComponents} 组件 / {report.summary.checkedNodes} 节点</span>
              <Badge variant={report.summary.errorCount > 0 ? "destructive" : "outline"} className="h-5 text-[10px]">
                {report.summary.errorCount} 错误
              </Badge>
              <Badge variant="outline" className="h-5 border-amber-500/50 text-[10px] text-amber-600 dark:text-amber-300">
                {report.summary.warningCount} 警告
              </Badge>
              <Badge variant="outline" className="h-5 text-[10px]">
                {report.summary.infoCount} 建议
              </Badge>
            </div>
          ) : null}
        </div>

        {report && report.issues.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1 border-b px-4 py-1.5 text-[11px]">
            <button
              type="button"
              onClick={() => setCategoryFilter("all")}
              className={`rounded px-2 py-0.5 ${categoryFilter === "all" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-accent"}`}
            >
              全部 ({report.issues.length})
            </button>
            {(Object.keys(CATEGORY_LABELS) as CraftLintCategory[]).map((cat) => {
              const count = report.summary.byCategory[cat]
              if (!count) return null
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategoryFilter(cat)}
                  className={`rounded px-2 py-0.5 ${categoryFilter === cat ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-accent"}`}
                >
                  {CATEGORY_LABELS[cat]} ({count})
                </button>
              )
            })}
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-auto p-4">
          {error ? (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">{error}</div>
          ) : loading && !report ? (
            <div className="grid h-48 place-items-center text-xs text-muted-foreground">正在扫描按钮轴心、关联布局、九宫格与热区规范…</div>
          ) : filteredIssues.length === 0 ? (
            <div className="grid h-48 place-items-center text-center">
              <div className="space-y-2">
                <CheckCircle2 className="mx-auto size-8 text-emerald-500" />
                <p className="text-sm font-medium">未发现 UI 工艺问题</p>
                <p className="text-xs text-muted-foreground">按钮中心轴心、关联布局、遮罩防穿透、九宫格与文本排版均符合规范。</p>
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredIssues.map((issue, idx) => (
                <div key={`${issue.ruleId}:${issue.componentId}:${issue.nodeId ?? ""}:${idx}`} className="rounded-lg border bg-background/70 p-3 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {issue.severity === "error" ? (
                        <XCircle className="size-3.5 shrink-0 text-rose-500" />
                      ) : issue.severity === "warning" ? (
                        <AlertTriangle className="size-3.5 shrink-0 text-amber-500" />
                      ) : (
                        <Info className="size-3.5 shrink-0 text-sky-500" />
                      )}
                      <span className="font-medium">
                        {issue.packageName}/{issue.componentName}
                        {issue.nodeName ? ` → ${issue.nodeName}` : ""}
                      </span>
                      <Badge variant="secondary" className="h-4 px-1.5 font-mono text-[10px]">{issue.ruleId}</Badge>
                      <Badge variant="outline" className="h-4 px-1.5 text-[10px]">{CATEGORY_LABELS[issue.category]}</Badge>
                    </div>
                    {onLocateIssue ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 shrink-0 px-2 text-[11px]"
                        onClick={() => {
                          onLocateIssue(issue)
                          onClose()
                        }}
                      >
                        定位
                      </Button>
                    ) : null}
                  </div>
                  <p className="mt-1.5 text-foreground/90">{issue.message}</p>
                  <p className="mt-1 text-[11px] text-muted-foreground">建议：{issue.suggestion}</p>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t bg-muted/20 px-4 py-2.5 text-xs">
          <span className="text-muted-foreground">体检规则覆盖：中心轴心缩放、FairyGUI Relations 拉伸误区、热区大小、遮罩防穿透、九宫格与文本防裁切</span>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onClose}>关闭</Button>
            {report && report.issues.length > 0 ? (
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  onSendFixPrompt(report.suggestedFixPrompt)
                  onClose()
                }}
              >
                <Bot className="size-3.5" />一键交给 AI 修复
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}

export function LocalizationManagerDialog({
  open,
  onClose,
  summary,
  activeLocale,
  onPreviewLocale,
  onOpenLocaleMatrix,
  onSendTranslatePrompt,
  onLocalesChanged,
}: {
  open: boolean
  onClose: () => void
  summary: DesktopProjectSummary
  activeLocale: string
  onPreviewLocale: (locale: string) => void
  onOpenLocaleMatrix: () => void
  onSendTranslatePrompt: (prompt: string) => void
  onLocalesChanged: () => void
}) {
  const desktop = getDesktopApi()
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")
  const [locales, setLocales] = useState<LocaleSummary[]>([])
  const [branches, setBranches] = useState<string[]>([])
  const [selectedLocale, setSelectedLocale] = useState<string>(activeLocale || "")
  const [newLocaleCode, setNewLocaleCode] = useState("en-US")
  const [extracted, setExtracted] = useState<ExtractedStringsResult | null>(null)
  const [draftTranslations, setDraftTranslations] = useState<Record<string, string>>({})
  const [dirty, setDirty] = useState(false)
  const [search, setSearch] = useState("")

  const loadAll = useCallback(async (preferredLocale?: string) => {
    if (!desktop) return
    setLoading(true)
    setError("")
    try {
      const listRes = await desktop.listProjectLocales({ sessionId: summary.session.sessionId })
      if (!listRes.ok) {
        setError(listRes.error)
        return
      }
      setLocales(listRes.locales)
      setBranches(listRes.branches)
      const targetLocale = preferredLocale ?? (selectedLocale || activeLocale || listRes.locales[0]?.locale || "")
      setSelectedLocale(targetLocale)

      const extRes = await desktop.extractProjectStrings({
        sessionId: summary.session.sessionId,
        ...(targetLocale ? { locale: targetLocale } : {}),
      })
      if (!extRes.ok) {
        setError(extRes.message)
        return
      }
      setExtracted(extRes)
      setDraftTranslations(extRes.localeDiff?.translations ?? {})
      setDirty(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [desktop, summary.session.sessionId, selectedLocale, activeLocale])

  useEffect(() => {
    if (open) void loadAll(activeLocale || selectedLocale || undefined)
  }, [open, summary.session.revision])

  const handleSelectLocale = async (code: string) => {
    setSelectedLocale(code)
    setNotice("")
    await loadAll(code)
  }

  const handleCreateLocale = async () => {
    const code = newLocaleCode.trim()
    if (!code || !desktop) return
    setSaving(true)
    setError("")
    try {
      const res = await desktop.saveLocaleStrings({
        sessionId: summary.session.sessionId,
        projectId: summary.project.projectId,
        locale: code,
        entries: {},
        merge: true,
      })
      if (!res.ok) {
        setError(res.error)
      } else {
        setNotice(`已创建语言包 ${res.locale}，可在线编辑、导入 XML/CSV，或点击「让 AI 翻译」自动补全。`)
        onLocalesChanged()
        await loadAll(res.locale)
      }
    } finally {
      setSaving(false)
    }
  }

  const handleSaveDraft = async () => {
    if (!selectedLocale || !desktop) return
    setSaving(true)
    setError("")
    try {
      const res = await desktop.saveLocaleStrings({
        sessionId: summary.session.sessionId,
        projectId: summary.project.projectId,
        locale: selectedLocale,
        entries: draftTranslations,
        merge: false,
      })
      if (!res.ok) {
        setError(res.error)
      } else {
        setDirty(false)
        setNotice(`已保存 ${res.locale}（覆盖率 ${res.stats.coveragePercent}%，${res.stats.translatedCount}/${res.stats.total} 条）。`)
        onLocalesChanged()
        if (activeLocale === selectedLocale) onPreviewLocale(selectedLocale)
        await loadAll(selectedLocale)
      }
    } finally {
      setSaving(false)
    }
  }

  const handleImportFile = async () => {
    if (!selectedLocale || !desktop) return
    setError("")
    const res = await desktop.importLocaleFile({
      sessionId: summary.session.sessionId,
      projectId: summary.project.projectId,
      locale: selectedLocale,
      merge: true,
    })
    if (!res.ok) {
      setError(res.error)
    } else if (!res.canceled) {
      setNotice(`已导入 ${res.locale} 译文（已覆盖 ${res.translatedCount ?? 0} 条，覆盖率 ${res.coveragePercent ?? 0}%）。`)
      onLocalesChanged()
      await loadAll(selectedLocale)
    }
  }

  const handleExportFile = async (format: "xml" | "csv") => {
    if (!desktop) return
    setError("")
    const res = await desktop.exportLocaleFile({
      sessionId: summary.session.sessionId,
      projectPath: summary.session.canonicalProjectPath,
      locale: selectedLocale || undefined,
      format,
    })
    if (!res.ok) setError(res.error)
    else if (!res.canceled && res.filePath) setNotice(`已导出到：${res.filePath}`)
  }

  const handleDeleteLocale = async (code: string) => {
    if (!desktop) return
    const res = await desktop.deleteLocale({
      projectPath: summary.session.canonicalProjectPath,
      projectId: summary.project.projectId,
      locale: code,
    })
    if (res.ok) {
      setNotice(`已删除语言包 ${code}。`)
      if (activeLocale === code) onPreviewLocale("")
      onLocalesChanged()
      const next = locales.find((item) => item.locale !== code)?.locale ?? ""
      await loadAll(next)
    }
  }

  const filteredEntries = useMemo(() => {
    const list = extracted?.entries ?? []
    const q = search.trim().toLowerCase()
    if (!q) return list
    return list.filter((e) => (
      e.key.toLowerCase().includes(q)
      || e.sourceText.toLowerCase().includes(q)
      || (draftTranslations[e.key] ?? "").toLowerCase().includes(q)
      || `${e.packageName}/${e.componentName}/${e.nodeName}`.toLowerCase().includes(q)
    ))
  }, [extracted, search, draftTranslations])

  if (!open) return null

  const activeSummary = locales.find((l) => l.locale === selectedLocale)

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/55 p-4 backdrop-blur-[1px]" role="dialog" aria-modal="true" aria-label="多语言管理 (strings.xml)">
      <div className="flex h-[86vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border bg-card shadow-2xl">
        <div className="flex items-center justify-between border-b px-4 py-3">
          <div className="flex items-center gap-2">
            <Globe className="size-4 text-sky-500" />
            <h2 className="text-sm font-semibold">多语言全链路管理（FairyGUI strings.xml）</h2>
            <Badge variant="outline" className="text-[11px]">
              {extracted?.totalEntries ?? 0} 条可翻译文案
            </Badge>
            {branches.length > 0 ? (
              <Badge variant="secondary" className="text-[11px]">
                {branches.length} 个 UI 分支：{branches.join(" / ")}
              </Badge>
            ) : null}
          </div>
          <Button type="button" variant="ghost" size="icon" className="size-7" onClick={onClose} aria-label="关闭多语言管理">
            <X className="size-4" />
          </Button>
        </div>

        <div className="flex min-h-0 flex-1">
          {/* Left: Locale List */}
          <div className="flex w-60 shrink-0 flex-col border-r bg-muted/20 p-3">
            <div className="mb-2 text-[11px] font-medium text-muted-foreground">语言包列表</div>
            <div className="min-h-0 flex-1 space-y-1.5 overflow-auto">
              {locales.length === 0 ? (
                <p className="rounded-md border border-dashed p-2.5 text-[11px] text-muted-foreground">
                  暂未创建语言包。在下方选择语种并点击添加，或直接让 AI 自动生成译文。
                </p>
              ) : locales.map((item) => (
                <div
                  key={item.locale}
                  className={`group flex items-center justify-between rounded-lg border px-2.5 py-2 text-xs transition-colors ${
                    selectedLocale === item.locale ? "border-sky-500/70 bg-sky-500/10" : "border-border bg-card hover:bg-accent/50"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => void handleSelectLocale(item.locale)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium">{item.locale}</span>
                      {item.rtl ? <Badge variant="outline" className="h-4 px-1 text-[9px]">RTL</Badge> : null}
                    </div>
                    <div className="mt-0.5 text-[10px] text-muted-foreground">
                      覆盖 {item.coveragePercent}% ({item.translatedCount}/{item.translatedCount + item.missingCount})
                    </div>
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-6 opacity-60 hover:text-destructive hover:opacity-100"
                    title={`删除 ${item.locale}`}
                    onClick={() => void handleDeleteLocale(item.locale)}
                  >
                    <Trash2 className="size-3" />
                  </Button>
                </div>
              ))}
            </div>

            <div className="mt-3 space-y-1.5 border-t pt-3">
              <label className="block text-[11px] text-muted-foreground">新增语种</label>
              <div className="flex gap-1">
                <select
                  value={newLocaleCode}
                  onChange={(e) => setNewLocaleCode(e.target.value)}
                  className="h-8 min-w-0 flex-1 rounded-md border bg-background px-2 text-xs"
                >
                  {COMMON_LOCALE_PRESETS.map((preset) => (
                    <option key={preset.code} value={preset.code}>{preset.label}</option>
                  ))}
                </select>
                <Button type="button" size="sm" className="h-8 px-2" disabled={saving} onClick={() => void handleCreateLocale()}>
                  <Plus className="size-3.5" />
                </Button>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 w-full text-xs"
                onClick={() => {
                  onOpenLocaleMatrix()
                  onClose()
                }}
              >
                <LayoutGrid className="size-3.5" />打开多语言矩阵对比
              </Button>
            </div>
          </div>

          {/* Right: String Table & Actions */}
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/10 px-4 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="搜索组件 / 原文 / 译文 / Key..."
                    className="h-8 w-56 rounded-md border bg-background pl-7 pr-2 text-xs"
                  />
                </div>
                {selectedLocale ? (
                  <>
                    <Button type="button" variant="outline" size="sm" className="h-8 px-2.5 text-xs" onClick={() => void handleImportFile()}>
                      <Upload className="size-3.5" />导入 XML/CSV
                    </Button>
                    <Button type="button" variant="outline" size="sm" className="h-8 px-2.5 text-xs" onClick={() => void handleExportFile("xml")}>
                      <Download className="size-3.5" />导出 XML
                    </Button>
                    <Button type="button" variant="outline" size="sm" className="h-8 px-2.5 text-xs" onClick={() => void handleExportFile("csv")}>
                      <Download className="size-3.5" />导出 CSV
                    </Button>
                  </>
                ) : (
                  <Button type="button" variant="outline" size="sm" className="h-8 px-2.5 text-xs" onClick={() => void handleExportFile("xml")}>
                    <Download className="size-3.5" />导出原文 strings.xml
                  </Button>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                {selectedLocale ? (
                  <>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="h-8 px-2.5 text-xs"
                      onClick={() => {
                        onSendTranslatePrompt(
                          `请调用 extract_project_strings(sessionId="${summary.session.sessionId}", locale="${selectedLocale}") 提取缺失的多语言词条，按照每个控件的尺寸（boxWidth×boxHeight）与 maxRecommendedChars 字符预算，用自然的游戏本地化风格翻译成 ${selectedLocale}，然后调用 save_locale_strings 保存，并在 Viewer 中用 set_render_view({ view: { locale: "${selectedLocale}" } }) 预览检查是否有文本溢出。`,
                        )
                        onClose()
                      }}
                    >
                      <Bot className="size-3.5" />让 AI 自动翻译 {selectedLocale}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-8 px-2.5 text-xs"
                      onClick={() => {
                        onPreviewLocale(selectedLocale)
                        onClose()
                      }}
                    >
                      实时预览
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      className="h-8 px-2.5 text-xs"
                      disabled={!dirty || saving}
                      onClick={() => void handleSaveDraft()}
                    >
                      <Save className="size-3.5" />保存译文
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    className="h-8 px-2.5 text-xs"
                    onClick={() => {
                      onSendTranslatePrompt(
                        `请调用 extract_project_strings(sessionId="${summary.session.sessionId}") 提取当前工程全部可翻译词条，按照各控件尺寸与字符预算，依次生成 en-US（英文）和 ja-JP（日文）两套游戏本地化译文并通过 save_locale_strings 保存，随后切换 set_render_view 预览确认无溢出。`,
                      )
                      onClose()
                    }}
                  >
                    <Bot className="size-3.5" />一键让 AI 生成英/日多语言包
                  </Button>
                )}
              </div>
            </div>

            {error ? (
              <div className="mx-4 mt-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs text-destructive">{error}</div>
            ) : null}
            {notice ? (
              <div className="mx-4 mt-2 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-700 dark:text-emerald-300">{notice}</div>
            ) : null}

            <div className="min-h-0 flex-1 overflow-auto p-3">
              {loading && !extracted ? (
                <div className="grid h-48 place-items-center text-xs text-muted-foreground">正在提取工程可翻译文案…</div>
              ) : filteredEntries.length === 0 ? (
                <div className="grid h-48 place-items-center text-xs text-muted-foreground">未匹配到可翻译词条。</div>
              ) : (
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="sticky top-0 bg-card text-[11px] text-muted-foreground shadow-xs">
                    <tr className="border-b">
                      <th className="w-48 px-2 py-1.5 font-medium">组件 / 节点</th>
                      <th className="w-56 px-2 py-1.5 font-medium">原文（含尺寸预算）</th>
                      <th className="px-2 py-1.5 font-medium">
                        {selectedLocale ? `译文 (${selectedLocale}${activeSummary ? ` · ${activeSummary.coveragePercent}%` : ""})` : "请先在左侧选择或新增语言包"}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {filteredEntries.map((entry) => {
                      const val = draftTranslations[entry.key] ?? ""
                      const overBudget = Boolean(selectedLocale && entry.maxRecommendedChars && val.length > entry.maxRecommendedChars * 1.15)
                      return (
                        <tr key={entry.key} className="align-top hover:bg-muted/20">
                          <td className="px-2 py-2">
                            <div className="font-medium">{entry.packageName}/{entry.componentName}</div>
                            <div className="text-[10px] text-muted-foreground">{entry.nodeName} · {entry.field}</div>
                            <div className="mt-0.5 font-mono text-[10px] text-muted-foreground/70">{entry.key}</div>
                          </td>
                          <td className="px-2 py-2">
                            <div className="whitespace-pre-wrap break-words text-foreground">{entry.sourceText}</div>
                            <div className="mt-1 text-[10px] text-muted-foreground">
                              {entry.boxWidth}×{entry.boxHeight}px
                              {entry.maxRecommendedChars ? ` · 建议 ≤ ${entry.maxRecommendedChars} 字` : ""}
                            </div>
                          </td>
                          <td className="px-2 py-2">
                            {selectedLocale ? (
                              <div>
                                <input
                                  value={val}
                                  placeholder={`输入 ${selectedLocale} 译文…`}
                                  onChange={(e) => {
                                    setDraftTranslations((prev) => ({ ...prev, [entry.key]: e.target.value }))
                                    setDirty(true)
                                  }}
                                  className={`h-8 w-full rounded-md border bg-background px-2 text-xs ${overBudget ? "border-amber-500/80" : ""}`}
                                />
                                {overBudget ? (
                                  <div className="mt-0.5 text-[10px] text-amber-600 dark:text-amber-300">
                                    译文 {val.length} 字，超出控件推荐预算（≤ {entry.maxRecommendedChars} 字），建议精简或调整控件自适应。
                                  </div>
                                ) : null}
                              </div>
                            ) : (
                              <span className="text-[11px] text-muted-foreground">—</span>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
