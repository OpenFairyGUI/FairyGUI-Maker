import { BookOpen, Check, Copy, ExternalLink, FolderOpen, KeyRound, PackageCheck, Plug, RefreshCw, Sparkles, Terminal, TriangleAlert, Upload, X } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { getDesktopApi } from "@/lib/desktop-bridge"
import type { DesktopAgentEngineChoice, McpClientId, McpClientStatus, SliceTransferFile } from "../../desktop/ipc-contract"
import type { UpdateCheckResult } from "../../desktop/updater"
import type { DesktopProjectSummary } from "../../server/desktop-projects"
import type { ExternalCliEngineStatus } from "../../server/external-cli-engine"
import type { GameExportResult, GameExportTarget } from "../../server/export-game"
import type { ProjectUiSpec } from "../../server/project-spec"
import type { SliceImportApplyResult, SliceImportPreviewResult } from "../../server/slice-import"

function NativeModal({ open, onClose, title, subtitle, children, widthClass = "max-w-2xl" }: {
  open: boolean
  onClose: () => void
  title: string
  subtitle?: string
  children: React.ReactNode
  widthClass?: string
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) {
      dialog.showModal()
    } else if (!open && dialog.open) {
      dialog.close()
    }
  }, [open])

  useEffect(() => {
    const dialog = ref.current
    if (!dialog || "closedBy" in HTMLDialogElement.prototype) return
    const outside = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect()
      return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom
    }
    let pressedOutside = false
    const onDown = (event: PointerEvent) => { pressedOutside = outside(event) }
    const onUp = (event: PointerEvent) => { if (pressedOutside && outside(event)) dialog.close() }
    dialog.addEventListener("pointerdown", onDown)
    dialog.addEventListener("pointerup", onUp)
    return () => {
      dialog.removeEventListener("pointerdown", onDown)
      dialog.removeEventListener("pointerup", onUp)
    }
  }, [])

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      {...({ closedby: "any" } as Record<string, string>)}
      onClose={() => {
        if (ref.current) ref.current.returnValue = ""
        onClose()
      }}
      className={`maker-dialog m-auto w-[calc(100vw-2rem)] ${widthClass} rounded-xl border bg-card p-0 text-card-foreground shadow-2xl backdrop:bg-black/60 backdrop:backdrop-blur-xs`}
    >
      <div className="flex items-start justify-between gap-4 border-b px-5 py-4">
        <div className="min-w-0">
          <h1 id={titleId} className="font-heading text-base font-semibold">{title}</h1>
          {subtitle ? <p className="mt-1 text-xs text-muted-foreground">{subtitle}</p> : null}
        </div>
        <Button type="button" variant="ghost" size="icon" aria-label="关闭弹窗" onClick={() => ref.current?.close()}>
          <X className="size-4" />
        </Button>
      </div>
      <div className="max-h-[75vh] overflow-y-auto px-5 py-4">{children}</div>
    </dialog>
  )
}

export function McpConnectDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const desktop = getDesktopApi()
  const [clients, setClients] = useState<McpClientStatus[]>([])
  const [hostInfo, setHostInfo] = useState<{ mcpEndpoint: string; token: string } | null>(null)
  const [busyId, setBusyId] = useState<McpClientId | null>(null)
  const [statusMessage, setStatusMessage] = useState("")
  const [copiedId, setCopiedId] = useState<string>("")

  const refresh = async () => {
    if (!desktop) return
    const [info, list] = await Promise.all([desktop.getHostInfo(), desktop.getMcpClients()])
    setHostInfo({ mcpEndpoint: info.mcpEndpoint, token: info.token })
    setClients(list)
  }

  useEffect(() => {
    if (open) void refresh()
  }, [open])

  const install = async (clientId: McpClientId) => {
    if (!desktop) return
    setBusyId(clientId)
    setStatusMessage("")
    try {
      const result = await desktop.installMcpClient(clientId)
      setStatusMessage(result.ok ? result.message : `写入失败：${result.error}`)
      await refresh()
    } finally {
      setBusyId(null)
    }
  }

  const copyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedId(id)
      setStatusMessage("配置片段已复制到剪贴板。")
      setTimeout(() => setCopiedId((cur) => (cur === id ? "" : cur)), 1500)
    } catch {
      setStatusMessage("复制失败，请手动选中复制。")
    }
  }

  return (
    <NativeModal open={open} onClose={onClose} title="连接外部 AI Agent（MCP）" subtitle="让本机 Claude Code / Codex / Cursor 直接接入当前桌面端工作台与实时画布。">
      <div className="space-y-4">
        {hostInfo ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/40 px-3.5 py-2.5 text-xs">
            <div className="min-w-0">
              <span className="text-muted-foreground">Streamable HTTP Endpoint：</span>
              <code className="font-mono text-foreground">{hostInfo.mcpEndpoint}</code>
            </div>
            <Button type="button" size="sm" variant="outline" onClick={() => void copyText("endpoint", hostInfo.mcpEndpoint)}>
              {copiedId === "endpoint" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}复制地址
            </Button>
          </div>
        ) : null}

        <div className="space-y-3">
          {clients.map((client) => (
            <div key={client.id} className="rounded-lg border p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Plug className="size-4 text-blue-400" aria-hidden="true" />
                  <span className="text-sm font-medium">{client.name}</span>
                  {client.detected ? <Badge variant="secondary">已检测到</Badge> : <Badge variant="outline">未检测到目录</Badge>}
                  {client.configured ? (
                    <Badge variant={client.endpointMatches ? "secondary" : "outline"}>
                      {client.endpointMatches ? "已接入当前端口" : "端口需更新"}
                    </Badge>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <Button type="button" size="sm" variant="outline" onClick={() => void copyText(client.id, client.previewSnippet)}>
                    {copiedId === client.id ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}复制片段
                  </Button>
                  <Button type="button" size="sm" onClick={() => void install(client.id)} disabled={busyId !== null}>
                    {busyId === client.id ? "写入中…" : client.configured ? "更新配置" : "一键写入配置"}
                  </Button>
                </div>
              </div>
              <p className="mt-1.5 truncate text-[11px] text-muted-foreground">{client.configPath}</p>
              <pre className="mt-2 overflow-x-auto rounded-md bg-muted/60 p-2.5 text-[11px] leading-relaxed text-muted-foreground">{client.previewSnippet}</pre>
            </div>
          ))}
        </div>

        <p role="status" className="min-h-5 text-xs text-muted-foreground">{statusMessage}</p>
      </div>
    </NativeModal>
  )
}

export function GameExportDialog({ open, onClose, summary, onExported }: {
  open: boolean
  onClose: () => void
  summary: DesktopProjectSummary
  onExported: (result: Extract<GameExportResult, { ok: true }>) => void
}) {
  const desktop = getDesktopApi()
  const [outputDir, setOutputDir] = useState(summary.exportProfile?.outputDir ?? "")
  const [targetType, setTargetType] = useState<GameExportTarget>(summary.exportProfile?.targetType ?? "project")
  const [onlyChanged, setOnlyChanged] = useState(true)
  const [exportOnSave, setExportOnSave] = useState(summary.exportProfile?.exportOnSave ?? false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<GameExportResult | null>(null)

  useEffect(() => {
    if (!open) return
    setOutputDir(summary.exportProfile?.outputDir ?? "")
    setTargetType(summary.exportProfile?.targetType ?? "project")
    setExportOnSave(summary.exportProfile?.exportOnSave ?? false)
    setResult(null)
  }, [open, summary.exportProfile?.outputDir, summary.exportProfile?.targetType, summary.exportProfile?.exportOnSave])

  const pickOutputDir = async () => {
    if (!desktop) return
    const picked = await desktop.pickDirectory({ title: "选择游戏工程 UI 导出目录", defaultPath: outputDir || undefined })
    if (picked) setOutputDir(picked)
  }

  const runExport = async () => {
    if (!desktop || !outputDir.trim()) return
    setBusy(true)
    setResult(null)
    try {
      const exported = await desktop.exportToGame({
        sessionId: summary.session.sessionId,
        expectedRevision: summary.session.revision,
        outputDir: outputDir.trim(),
        targetType,
        onlyChangedPackages: onlyChanged && summary.changedPackages.length > 0,
        saveProfile: true,
        exportOnSave,
      })
      setResult(exported)
      if (exported.ok) onExported(exported)
    } finally {
      setBusy(false)
    }
  }

  return (
    <NativeModal open={open} onClose={onClose} title="快捷导出 .fui 到游戏项目目录" subtitle="仅覆盖本次发布生成的 .fui 与图集文件，绝不清空目标目录，完整保留 Unity .meta 等原生文件。">
      <div className="space-y-4">
        {summary.session.dirty ? (
          <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-400" aria-hidden="true" />
            <span>当前工程存在未保存改动。请先点击顶栏「保存」后再导出，确保导出的 `.fui` 与磁盘版本一致。</span>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <label className="text-xs font-medium text-muted-foreground" htmlFor="export-output-dir">游戏项目 UI 输出目录</label>
          <div className="flex gap-2">
            <input
              id="export-output-dir"
              value={outputDir}
              onChange={(event) => setOutputDir(event.target.value)}
              placeholder="例如：D:\GameClient\Assets\Bundle\UI"
              className="h-9 min-w-0 flex-1 rounded-md border bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <Button type="button" variant="outline" onClick={() => void pickOutputDir()}><FolderOpen className="size-4" />选择目录</Button>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">目标引擎格式</span>
            <select
              value={targetType}
              onChange={(event) => setTargetType(event.target.value as GameExportTarget)}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <option value="project">沿用 .fairy 工程自身设置（推荐）</option>
              <option value="unity">Unity (_fui.bytes)</option>
              <option value="layabox">LayaBox (.fui)</option>
              <option value="cocos">Cocos Creator (.bin)</option>
              <option value="unreal">Unreal</option>
            </select>
          </label>
          <div className="flex flex-col justify-end gap-2 pb-1 text-xs">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={onlyChanged} onChange={(event) => setOnlyChanged(event.target.checked)} disabled={summary.changedPackages.length === 0} />
              <span>仅导出改动包 {summary.changedPackages.length > 0 ? `(${summary.changedPackages.join(", ")})` : "（当前将导出全部包）"}</span>
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={exportOnSave} onChange={(event) => setExportOnSave(event.target.checked)} />
              <span>每次在桌面端保存后自动同步导出到此目录</span>
            </label>
          </div>
        </div>

        {result ? (
          result.ok ? (
            <div role="status" className="space-y-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-medium text-emerald-300">
                  <PackageCheck className="size-4" aria-hidden="true" />
                  导出完成：{result.exportedPackages.length} 个包，写入 {result.files.length} 个文件
                </span>
                <Button type="button" size="sm" variant="outline" onClick={() => void desktop?.openInFolder(result.outputDir)}>打开目录</Button>
              </div>
              <ul className="max-h-32 space-y-1 overflow-y-auto text-[11px] text-muted-foreground">
                {result.files.map((file) => (
                  <li key={file.relativePath} className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono">{file.relativePath}</span>
                    <span className="shrink-0">{file.replaced ? "已更新" : "新增"} · {(file.size / 1024).toFixed(1)} KB</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
              {result.error.message}（{result.error.code}）
            </div>
          )
        ) : null}

        <div className="flex justify-end gap-2 border-t pt-3">
          <Button type="button" variant="outline" onClick={onClose}>关闭</Button>
          <Button type="button" onClick={() => void runExport()} disabled={busy || !outputDir.trim() || summary.session.dirty}>
            {busy ? <RefreshCw className="size-4 animate-spin" /> : <Upload className="size-4" />}
            {busy ? "正在导出…" : "立即导出到游戏目录"}
          </Button>
        </div>
      </div>
    </NativeModal>
  )
}

export function SliceImportDialog({ open, onClose, summary, initialPackageId, files, onApplied }: {
  open: boolean
  onClose: () => void
  summary: DesktopProjectSummary
  initialPackageId?: string
  files: SliceTransferFile[]
  onApplied: (result: SliceImportApplyResult & { summary?: DesktopProjectSummary | null }) => void
}) {
  const desktop = getDesktopApi()
  const [packageId, setPackageId] = useState(initialPackageId || summary.packages[0]?.id || "")
  const [folderPath, setFolderPath] = useState("/")
  const [replaceExisting, setReplaceExisting] = useState(true)
  const [skipDuplicates, setSkipDuplicates] = useState(false)
  const [preview, setPreview] = useState<SliceImportPreviewResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    if (!open) return
    const nextPkg = initialPackageId && summary.packages.some((pkg) => pkg.id === initialPackageId)
      ? initialPackageId
      : (summary.packages[0]?.id ?? "")
    setPackageId(nextPkg)
    setError("")
  }, [open, initialPackageId, summary.packages])

  useEffect(() => {
    if (!open || !desktop || !packageId || files.length === 0) return
    let cancelled = false
    setBusy(true)
    setError("")
    void desktop.previewSlices({
      sessionId: summary.session.sessionId,
      expectedRevision: summary.session.revision,
      packageId,
      folderPath,
      files,
    }).then((result) => {
      if (!cancelled) setPreview(result)
    }).catch((err) => {
      if (!cancelled) setError(err instanceof Error ? err.message : String(err))
    }).finally(() => {
      if (!cancelled) setBusy(false)
    })
    return () => { cancelled = true }
  }, [open, desktop, packageId, folderPath, files, summary.session.sessionId, summary.session.revision])

  const commit = async () => {
    if (!desktop || !packageId || files.length === 0) return
    setBusy(true)
    setError("")
    try {
      const applied = await desktop.applySlices({
        sessionId: summary.session.sessionId,
        expectedRevision: summary.session.revision,
        packageId,
        folderPath,
        files,
        replaceExisting,
        skipDuplicates,
      })
      if (!applied.ok) {
        setError(applied.error.message)
        return
      }
      onApplied(applied)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <NativeModal open={open} onClose={onClose} title={`批量导入切图（${files.length} 个文件）`} subtitle="自动检查跨包重复图与同名替换尺寸变化；导入仅写入当前未保存草稿，确认后再保存到磁盘。">
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1">
            <span className="text-xs text-muted-foreground">目标包</span>
            <select value={packageId} onChange={(event) => setPackageId(event.target.value)} className="h-9 w-full rounded-md border bg-background px-3 text-sm">
              {summary.packages.map((pkg) => <option key={pkg.id} value={pkg.id}>{pkg.name} ({pkg.resourceCount})</option>)}
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-xs text-muted-foreground">包内目录路径</span>
            <input value={folderPath} onChange={(event) => setFolderPath(event.target.value)} placeholder="/" className="h-9 w-full rounded-md border bg-background px-3 text-sm" />
          </label>
        </div>

        <div className="flex flex-wrap gap-4 text-xs">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={replaceExisting} onChange={(event) => setReplaceExisting(event.target.checked)} />
            <span>同名切图原地替换字节（保留 resourceId 与全部引用）</span>
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={skipDuplicates} onChange={(event) => setSkipDuplicates(event.target.checked)} />
            <span>自动跳过跨包完全重复图片</span>
          </label>
        </div>

        {preview && preview.ok ? (
          <div className="max-h-64 divide-y overflow-y-auto rounded-lg border text-xs">
            {preview.items.map((item, idx) => (
              <div key={`${item.name}:${idx}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-medium">{item.name}</span>
                    {item.width && item.height ? <span className="text-[11px] text-muted-foreground">{item.width}×{item.height}</span> : null}
                  </div>
                  {item.error ? <p className="mt-0.5 text-[11px] text-destructive">{item.error}</p> : null}
                  {item.dimensionChanged ? (
                    <p className="mt-0.5 text-[11px] text-amber-400">
                      尺寸变化预警：原 {item.previousWidth ?? "?"}×{item.previousHeight ?? "?"} → 新 {item.width}×{item.height}（请检查九宫格与布局）
                    </p>
                  ) : null}
                  {item.duplicateOf ? (
                    <p className="mt-0.5 text-[11px] text-blue-400">
                      发现重复资源：与 {item.duplicateOf.packageName}/{item.duplicateOf.name}（{item.duplicateOf.resourceId}）字节完全一致
                    </p>
                  ) : null}
                </div>
                <Badge variant={item.action === "invalid" ? "destructive" : item.action === "replace" ? "secondary" : "outline"}>
                  {item.action === "invalid" ? "无效" : item.action === "replace" ? "同名替换" : "新增切图"}
                </Badge>
              </div>
            ))}
          </div>
        ) : preview && !preview.ok ? (
          <p role="alert" className="text-xs text-destructive">{preview.error.message}</p>
        ) : null}

        {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}

        <div className="flex justify-end gap-2 border-t pt-3">
          <Button type="button" variant="outline" onClick={onClose}>取消</Button>
          <Button type="button" onClick={() => void commit()} disabled={busy || !preview?.ok}>
            {busy ? "处理中…" : "导入到当前草稿"}
          </Button>
        </div>
      </div>
    </NativeModal>
  )
}

const BYOK_PREFS_KEY = "fairygui-maker.desktop.byok.v1"

export type ByokPreferences = {
  engine: DesktopAgentEngineChoice
  provider: "anthropic" | "google" | "openai" | "openai-compatible"
  baseUrl: string
  model: string
  visionEnabled: boolean
}

export function loadByokPreferences(): ByokPreferences {
  try {
    const parsed = JSON.parse(localStorage.getItem(BYOK_PREFS_KEY) ?? "null")
    if (parsed && typeof parsed === "object") {
      const engine: DesktopAgentEngineChoice = parsed.engine === "claude-cli" || parsed.engine === "codex-cli"
        ? parsed.engine
        : "builtin-api"
      return {
        engine,
        provider: parsed.provider ?? "anthropic",
        baseUrl: typeof parsed.baseUrl === "string" ? parsed.baseUrl : "",
        model: typeof parsed.model === "string" ? parsed.model : "claude-sonnet-4-5",
        visionEnabled: parsed.visionEnabled !== false,
      }
    }
  } catch {
    // Ignore malformed preferences.
  }
  return { engine: "builtin-api", provider: "anthropic", baseUrl: "", model: "claude-sonnet-4-5", visionEnabled: true }
}

export function SettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const desktop = getDesktopApi()
  const [prefs, setPrefs] = useState<ByokPreferences>(loadByokPreferences)
  const [apiKey, setApiKey] = useState("")
  const [hasSavedKey, setHasSavedKey] = useState(false)
  const [status, setStatus] = useState("")
  const [externalClis, setExternalClis] = useState<ExternalCliEngineStatus[]>([])
  const [appVersion, setAppVersion] = useState("")
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null)
  const secretKeyName = `byok.${prefs.provider}.apiKey`

  useEffect(() => {
    if (!open || !desktop) return
    setStatus("")
    setApiKey("")
    void desktop.getSecretStatus(secretKeyName).then(setHasSavedKey)
  }, [open, desktop, secretKeyName])

  useEffect(() => {
    if (!open || !desktop) return
    void desktop.detectExternalClis().then(setExternalClis).catch(() => setExternalClis([]))
    void desktop.getAppVersion().then(setAppVersion).catch(() => setAppVersion(""))
  }, [open, desktop])

  const save = async () => {
    localStorage.setItem(BYOK_PREFS_KEY, JSON.stringify(prefs))
    if (prefs.engine === "builtin-api" && desktop && apiKey.trim()) {
      try {
        await desktop.setSecret(secretKeyName, apiKey.trim())
        setHasSavedKey(true)
        setApiKey("")
        setStatus("模型配置已保存，API Key 已通过系统安全存储加密落盘。")
        return
      } catch (err) {
        setStatus(err instanceof Error ? err.message : "密钥加密保存失败。")
        return
      }
    }
    setStatus(prefs.engine === "builtin-api" ? "模型配置已保存。" : `已切换协作引擎为 ${prefs.engine === "claude-cli" ? "Claude Code CLI" : "Codex CLI"}。`)
  }

  const clearKey = async () => {
    if (!desktop) return
    await desktop.deleteSecret(secretKeyName)
    setHasSavedKey(false)
    setStatus("已清除该提供方的加密 API Key。")
  }

  const checkUpdates = async () => {
    if (!desktop) return
    setCheckingUpdate(true)
    try {
      const result = await desktop.checkForUpdates()
      setUpdateResult(result)
    } finally {
      setCheckingUpdate(false)
    }
  }

  return (
    <NativeModal open={open} onClose={onClose} title="模型、引擎与版本设置" subtitle="默认使用内置 BYOK 引擎（API Key 加密存储，不写工程目录）；高级用户可选切外部 CLI 引擎。" widthClass="max-w-xl">
      <div className="space-y-4">
        {/* Agent Engine Selector */}
        <div className="space-y-1.5 rounded-lg border bg-muted/20 p-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold">AI 对话驱动引擎</span>
            <Badge variant="outline" className="text-[10px]">
              {prefs.engine === "builtin-api" ? "内置 BYOK（推荐）" : "外部 CLI 适配"}
            </Badge>
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            <button
              type="button"
              onClick={() => setPrefs((prev) => ({ ...prev, engine: "builtin-api" }))}
              className={`rounded-md border px-2.5 py-2 text-left text-xs transition-colors ${prefs.engine === "builtin-api" ? "border-primary bg-primary/10 font-medium text-foreground" : "bg-background text-muted-foreground hover:text-foreground"}`}
            >
              <div>内置 BYOK</div>
              <div className="mt-0.5 text-[10px] opacity-75">开箱即用 · 多模态截图</div>
            </button>
            {(["claude-cli", "codex-cli"] as const).map((cliId) => {
              const info = externalClis.find((c) => c.id === cliId)
              const selected = prefs.engine === cliId
              return (
                <button
                  key={cliId}
                  type="button"
                  onClick={() => setPrefs((prev) => ({ ...prev, engine: cliId }))}
                  className={`rounded-md border px-2.5 py-2 text-left text-xs transition-colors ${selected ? "border-primary bg-primary/10 font-medium text-foreground" : "bg-background text-muted-foreground hover:text-foreground"}`}
                >
                  <div className="flex items-center gap-1">
                    <Terminal className="size-3" aria-hidden="true" />
                    <span>{cliId === "claude-cli" ? "Claude CLI" : "Codex CLI"}</span>
                  </div>
                  <div className="mt-0.5 truncate text-[10px] opacity-75">
                    {info?.available ? `已就绪${info.version ? ` · ${info.version.slice(0, 18)}` : ""}` : "未检测到本机命令"}
                  </div>
                </button>
              )
            })}
          </div>
        </div>

        {prefs.engine === "builtin-api" ? (
          <>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-muted-foreground">模型提供方</span>
              <select
                value={prefs.provider}
                onChange={(event) => {
                  const provider = event.target.value as ByokPreferences["provider"]
                  const defaultModel = provider === "anthropic" ? "claude-sonnet-4-5" : provider === "google" ? "gemini-2.5-pro" : provider === "openai" ? "gpt-5" : ""
                  setPrefs((prev) => ({ ...prev, provider, model: defaultModel || prev.model }))
                }}
                className="h-9 w-full rounded-md border bg-background px-3 text-sm"
              >
                <option value="anthropic">Anthropic (Claude)</option>
                <option value="google">Google (Gemini)</option>
                <option value="openai">OpenAI</option>
                <option value="openai-compatible">自定义 OpenAI 兼容（公司中转 / 国产模型）</option>
              </select>
            </label>

            {prefs.provider === "openai-compatible" ? (
              <label className="block space-y-1">
                <span className="text-xs font-medium text-muted-foreground">Base URL</span>
                <input
                  value={prefs.baseUrl}
                  onChange={(event) => setPrefs((prev) => ({ ...prev, baseUrl: event.target.value }))}
                  placeholder="例如：https://api.studio.internal/v1"
                  className="h-9 w-full rounded-md border bg-background px-3 text-sm"
                />
              </label>
            ) : null}

            <label className="block space-y-1">
              <span className="text-xs font-medium text-muted-foreground">模型 ID</span>
              <input
                value={prefs.model}
                onChange={(event) => setPrefs((prev) => ({ ...prev, model: event.target.value }))}
                placeholder="例如：claude-sonnet-4-5"
                className="h-9 w-full rounded-md border bg-background px-3 text-sm"
              />
            </label>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-muted-foreground" htmlFor="byok-api-key">API Key</label>
                {hasSavedKey ? (
                  <div className="flex items-center gap-2 text-[11px] text-emerald-400">
                    <KeyRound className="size-3.5" aria-hidden="true" />已安全保存
                    <button type="button" onClick={() => void clearKey()} className="text-muted-foreground underline hover:text-destructive">清除</button>
                  </div>
                ) : null}
              </div>
              <input
                id="byok-api-key"
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={hasSavedKey ? "留空则保留已保存的加密密钥，输入新值可覆盖" : "输入 API Key"}
                className="h-9 w-full rounded-md border bg-background px-3 text-sm"
              />
            </div>

            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={prefs.visionEnabled} onChange={(event) => setPrefs((prev) => ({ ...prev, visionEnabled: event.target.checked }))} />
              <span>启用画布视觉自检（向模型发送画布渲染截图，纯文本模型可关闭）</span>
            </label>
          </>
        ) : (
          <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 p-3 text-xs text-sky-200">
            <p className="font-medium">外部 CLI 适配器已选择：{prefs.engine === "claude-cli" ? "Claude Code CLI" : "Codex CLI"}</p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              发起对话时，桌面端会自动把当前工程上下文、UI 规范卡和本地 MCP 凭据临时挂载给本机 CLI 进程；无需填写 BYOK API Key，也共享单轮草稿检查点回退与保存审批门禁。
            </p>
          </div>
        )}

        {/* Version & Update Checker */}
        <div className="rounded-lg border bg-muted/20 p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div>
              <span className="font-medium">应用版本：</span>
              <span className="font-mono text-muted-foreground">v{appVersion || "0.1.2"}</span>
            </div>
            <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" disabled={checkingUpdate} onClick={() => void checkUpdates()}>
              <RefreshCw className={`size-3 ${checkingUpdate ? "animate-spin" : ""}`} />检查更新
            </Button>
          </div>
          {updateResult ? (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-[11px]">
              {updateResult.status === "update-available" ? (
                <>
                  <span className="text-emerald-400">发现新版本 v{updateResult.latestVersion}（当前 v{updateResult.currentVersion}）</span>
                  {updateResult.releaseUrl ? (
                    <Button type="button" size="sm" variant="secondary" className="h-6 px-2 text-[10px]" onClick={() => void desktop?.openExternalUrl(updateResult.releaseUrl!)}>
                      <ExternalLink className="size-3" />前往发布页下载
                    </Button>
                  ) : null}
                </>
              ) : updateResult.status === "up-to-date" ? (
                <span className="text-muted-foreground">当前已是最新版本（v{updateResult.currentVersion}）。</span>
              ) : (
                <span className="text-amber-300">更新检查未完成：{updateResult.error}</span>
              )}
            </div>
          ) : null}
        </div>

        <p role="status" className="min-h-5 text-xs text-muted-foreground">{status}</p>

        <div className="flex justify-end gap-2 border-t pt-3">
          <Button type="button" variant="outline" onClick={onClose}>关闭</Button>
          <Button type="button" onClick={() => void save()}>保存设置</Button>
        </div>
      </div>
    </NativeModal>
  )
}

export function ProjectSpecDialog({
  open,
  onClose,
  summary,
  onSaved,
}: {
  open: boolean
  onClose: () => void
  summary: DesktopProjectSummary
  onSaved: (spec: ProjectUiSpec) => void
}) {
  const desktop = getDesktopApi()
  const [loading, setLoading] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState("")
  const [enabled, setEnabled] = useState(true)
  const [commonPackagesText, setCommonPackagesText] = useState("")
  const [componentTemplates, setComponentTemplates] = useState("")
  const [paletteAndTypography, setPaletteAndTypography] = useState("")
  const [layoutRules, setLayoutRules] = useState("")
  const [forbiddenPatterns, setForbiddenPatterns] = useState("")
  const [extraNotes, setExtraNotes] = useState("")

  const hydrate = (spec: ProjectUiSpec) => {
    setEnabled(spec.enabled)
    setCommonPackagesText(spec.commonPackages.join(", "))
    setComponentTemplates(spec.componentTemplates)
    setPaletteAndTypography(spec.paletteAndTypography)
    setLayoutRules(spec.layoutRules)
    setForbiddenPatterns(spec.forbiddenPatterns)
    setExtraNotes(spec.extraNotes)
  }

  useEffect(() => {
    if (!open || !desktop) return
    setLoading(true)
    setStatus("")
    void desktop.getProjectSpec(summary.session.canonicalProjectPath)
      .then(hydrate)
      .catch((err) => setStatus(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false))
  }, [open, desktop, summary.session.canonicalProjectPath])

  const generateDraft = async () => {
    if (!desktop) return
    setGenerating(true)
    setStatus("")
    try {
      const draft = await desktop.generateProjectSpecDraft(summary.session.sessionId, summary.session.canonicalProjectPath)
      hydrate(draft)
      setStatus("已根据当前工程的导出组件、常用色板与字号自动生成初稿，可按需修改后保存。")
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err))
    } finally {
      setGenerating(false)
    }
  }

  const save = async () => {
    if (!desktop) return
    setSaving(true)
    setStatus("")
    try {
      const saved = await desktop.saveProjectSpec({
        projectPath: summary.session.canonicalProjectPath,
        enabled,
        commonPackages: commonPackagesText.split(/[,，、\n]/).map((s) => s.trim()).filter(Boolean),
        componentTemplates,
        paletteAndTypography,
        layoutRules,
        forbiddenPatterns,
        extraNotes,
      })
      onSaved(saved)
      setStatus("工程 UI 规范卡已保存，后续每轮 AI 对话将自动挂载遵守。")
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <NativeModal
      open={open}
      onClose={onClose}
      title="工程 UI 规范卡（DESIGN 规范）"
      subtitle="按工程绑定的轻规范页：配置通用包、按钮/弹窗模板、色板字号与禁用规则，每轮对话自动注入 AI。"
      widthClass="max-w-2xl"
    >
      <div className="space-y-3.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/25 px-3 py-2">
          <label className="flex items-center gap-2 font-medium">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            <span>启用本工程 UI 规范卡（自动挂载到 AI 系统提示词）</span>
          </label>
          <Button type="button" size="sm" variant="secondary" className="h-7 px-2.5 text-xs" disabled={generating || loading} onClick={() => void generateDraft()}>
            <Sparkles className="size-3.5" />{generating ? "扫描中…" : "从工程自动扫描生成"}
          </Button>
        </div>

        <label className="block space-y-1">
          <span className="font-medium text-muted-foreground">推荐优先复用的通用包（逗号分隔）</span>
          <input
            value={commonPackagesText}
            onChange={(e) => setCommonPackagesText(e.target.value)}
            placeholder="例如：Common, Basics, Shared"
            className="h-8 w-full rounded-md border bg-background px-2.5 text-xs"
          />
        </label>

        <label className="block space-y-1">
          <span className="font-medium text-muted-foreground">通用按钮 / 弹窗 / 列表项模板清单</span>
          <textarea
            rows={4}
            value={componentTemplates}
            onChange={(e) => setComponentTemplates(e.target.value)}
            placeholder="- Common/ButtonPrimary：主确认按钮&#10;- Common/WindowFrame：通用弹窗底框"
            className="w-full rounded-md border bg-background p-2 font-mono text-[11px] leading-relaxed"
          />
        </label>

        <div className="grid grid-cols-2 gap-3">
          <label className="block space-y-1">
            <span className="font-medium text-muted-foreground">色板与字号规范</span>
            <textarea
              rows={3}
              value={paletteAndTypography}
              onChange={(e) => setPaletteAndTypography(e.target.value)}
              placeholder="标题 #fff3c4 28px，正文 #e2e8f0 20px，警告 #ef4444"
              className="w-full rounded-md border bg-background p-2 text-xs leading-relaxed"
            />
          </label>
          <label className="block space-y-1">
            <span className="font-medium text-muted-foreground">分辨率、Relations 与安全区规范</span>
            <textarea
              rows={3}
              value={layoutRules}
              onChange={(e) => setLayoutRules(e.target.value)}
              placeholder="设计基准 1920×1080，弹窗居中，左右避让全面屏安全区"
              className="w-full rounded-md border bg-background p-2 text-xs leading-relaxed"
            />
          </label>
        </div>

        <label className="block space-y-1">
          <span className="font-medium text-muted-foreground">禁用规则（AI 严禁违反）</span>
          <textarea
            rows={3}
            value={forbiddenPatterns}
            onChange={(e) => setForbiddenPatterns(e.target.value)}
            placeholder="- 禁止手绘纯色矩形替代已有通用按钮&#10;- 禁止写死无法容纳 1.5 倍多语言文本的窄文本框"
            className="w-full rounded-md border bg-background p-2 text-xs leading-relaxed"
          />
        </label>

        <label className="block space-y-1">
          <span className="font-medium text-muted-foreground">其他补充约定（可选）</span>
          <textarea
            rows={2}
            value={extraNotes}
            onChange={(e) => setExtraNotes(e.target.value)}
            placeholder="例如命名规范、动效时长范围、策划文案习惯等…"
            className="w-full rounded-md border bg-background p-2 text-xs leading-relaxed"
          />
        </label>

        <p role="status" className="min-h-4 text-xs text-muted-foreground">{status}</p>

        <div className="flex justify-end gap-2 border-t pt-3">
          <Button type="button" variant="outline" onClick={onClose}>关闭</Button>
          <Button type="button" disabled={saving || loading} onClick={() => void save()}>
            <BookOpen className="size-3.5" />{saving ? "保存中…" : "保存规范卡"}
          </Button>
        </div>
      </div>
    </NativeModal>
  )
}
