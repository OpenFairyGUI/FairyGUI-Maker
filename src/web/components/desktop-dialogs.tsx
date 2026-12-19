import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  Cpu,
  ExternalLink,
  FolderOpen,
  Info,
  KeyRound,
  PackageCheck,
  Plug,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  TriangleAlert,
  Upload,
  Wifi,
  X,
} from "lucide-react"
import { useEffect, useId, useMemo, useRef, useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { getDesktopApi } from "@/lib/desktop-bridge"
import {
  AGENT_PROVIDER_PRESETS,
  EXTERNAL_CLI_CATALOG,
  getAgentProviderPreset,
  getExternalCliMeta,
  isAgentProviderId,
  isExternalCliEngineId,
  type AgentProviderId,
  type AgentSkillTargetId,
  type ExternalCliEngineId,
  type McpClientCategory,
} from "../../agent-catalog"
import type {
  AgentSkillTargetStatus,
  DesktopAgentEngineChoice,
  McpClientId,
  McpClientStatus,
  SliceTransferFile,
} from "../../desktop/ipc-contract"
import type { UpdateCheckResult } from "../../desktop/updater"
import type { AgentConnectionTestResult } from "../../server/agent-runner"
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

const CATEGORY_LABELS: Record<McpClientCategory, string> = {
  ide: "IDE",
  cli: "终端 CLI",
  extension: "插件",
}

export function McpConnectDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const desktop = getDesktopApi()
  const [tab, setTab] = useState<"clients" | "skills" | "manual">("clients")
  const [categoryFilter, setCategoryFilter] = useState<"all" | McpClientCategory>("all")
  const [clients, setClients] = useState<McpClientStatus[]>([])
  const [skills, setSkills] = useState<AgentSkillTargetStatus[]>([])
  const [hostInfo, setHostInfo] = useState<{ mcpEndpoint: string; token: string; tokenPersistent: boolean } | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [expandedSnippetId, setExpandedSnippetId] = useState<string>("")
  const [statusMessage, setStatusMessage] = useState("")
  const [copiedId, setCopiedId] = useState<string>("")

  const refresh = async () => {
    if (!desktop) return
    const [info, list, skillList] = await Promise.all([
      desktop.getHostInfo(),
      desktop.getMcpClients(),
      desktop.getAgentSkills(),
    ])
    setHostInfo({ mcpEndpoint: info.mcpEndpoint, token: info.token, tokenPersistent: info.tokenPersistent })
    setClients(list)
    setSkills(skillList)
  }

  useEffect(() => {
    if (open) void refresh()
  }, [open])

  const staleConfiguredCount = useMemo(
    () => clients.filter((c) => c.configured && (!c.endpointMatches || !c.tokenMatches)).length,
    [clients],
  )
  const readyConfiguredCount = useMemo(
    () => clients.filter((c) => c.configured && c.endpointMatches && c.tokenMatches).length,
    [clients],
  )

  const sortedClients = useMemo(() => {
    const filtered = categoryFilter === "all" ? clients : clients.filter((c) => c.category === categoryFilter)
    return [...filtered].sort((a, b) => {
      const score = (item: McpClientStatus) => (item.configured ? 4 : 0) + (item.detected ? 2 : 0)
      return score(b) - score(a)
    })
  }, [clients, categoryFilter])

  const install = async (clientId: McpClientId) => {
    if (!desktop) return
    setBusyKey(`install:${clientId}`)
    setStatusMessage("")
    try {
      const result = await desktop.installMcpClient(clientId)
      setStatusMessage(result.ok ? result.message : `写入失败：${result.error}`)
      await refresh()
    } finally {
      setBusyKey(null)
    }
  }

  const uninstall = async (clientId: McpClientId) => {
    if (!desktop) return
    setBusyKey(`uninstall:${clientId}`)
    setStatusMessage("")
    try {
      const result = await desktop.uninstallMcpClient(clientId)
      setStatusMessage(result.ok ? result.message : `移除失败：${result.error}`)
      await refresh()
    } finally {
      setBusyKey(null)
    }
  }

  const syncAll = async () => {
    if (!desktop) return
    setBusyKey("sync-all")
    setStatusMessage("")
    try {
      const result = await desktop.syncMcpClients()
      setStatusMessage(result.message)
      await refresh()
    } finally {
      setBusyKey(null)
    }
  }

  const installSkill = async (targetId: AgentSkillTargetId) => {
    if (!desktop) return
    setBusyKey(`skill:${targetId}`)
    setStatusMessage("")
    try {
      const result = await desktop.installAgentSkill(targetId)
      setStatusMessage(result.ok ? result.message : `安装失败：${result.error}`)
      await refresh()
    } finally {
      setBusyKey(null)
    }
  }

  const copyText = async (id: string, text: string, successMessage = "已复制到剪贴板。") => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedId(id)
      setStatusMessage(successMessage)
      setTimeout(() => setCopiedId((cur) => (cur === id ? "" : cur)), 1500)
    } catch {
      setStatusMessage("复制失败，请手动选中复制。")
    }
  }

  const genericSnippet = hostInfo
    ? JSON.stringify({
      mcpServers: {
        "fairygui-maker": {
          type: "http",
          url: hostInfo.mcpEndpoint,
          headers: { Authorization: `Bearer ${hostInfo.token}` },
        },
      },
    }, null, 2)
    : ""

  return (
    <NativeModal
      open={open}
      onClose={onClose}
      title="连接外部 AI Agent（MCP & Skills）"
      subtitle="支持 Claude Code、Codex、Cursor、Antigravity (App/IDE/agy)、Windsurf、VS Code、OpenCode、Cline、Roo Code 一键接入与 Skill 同步。"
      widthClass="max-w-3xl"
    >
      <div className="space-y-4">
        {hostInfo ? (
          <div className="space-y-2 rounded-lg border bg-muted/40 px-3.5 py-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <span className="text-muted-foreground">Streamable HTTP Endpoint：</span>
                <code className="font-mono text-foreground">{hostInfo.mcpEndpoint}</code>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void copyText("endpoint", hostInfo.mcpEndpoint, "MCP Endpoint 已复制。")}>
                  {copiedId === "endpoint" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}复制地址
                </Button>
                <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void copyText("bearer", `Bearer ${hostInfo.token}`, "Authorization Bearer 请求头值已复制。")}>
                  {copiedId === "bearer" ? <Check className="size-3.5" /> : <KeyRound className="size-3.5" />}复制 Bearer 令牌
                </Button>
                {staleConfiguredCount > 0 ? (
                  <Button type="button" size="sm" className="h-7 px-2.5 text-xs" disabled={busyKey !== null} onClick={() => void syncAll()}>
                    <RefreshCw className={`size-3 ${busyKey === "sync-all" ? "animate-spin" : ""}`} />一键同步 {staleConfiguredCount} 个过期配置
                  </Button>
                ) : null}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <ShieldCheck className={`size-3.5 ${hostInfo.tokenPersistent ? "text-emerald-400" : "text-amber-400"}`} aria-hidden="true" />
                {hostInfo.tokenPersistent
                  ? "令牌已加密持久化，重启桌面端后已接入的外部 Agent 无需重配。"
                  : "当前为临时会话令牌，重启桌面端后需点击同步更新外部客户端。"}
              </span>
              {readyConfiguredCount > 0 ? (
                <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">已就绪 {readyConfiguredCount} 个客户端</Badge>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Sub-navigation tabs */}
        <div role="tablist" aria-label="外部 Agent 接入选项卡" className="flex flex-wrap items-center justify-between gap-2 border-b pb-2">
          <div className="flex items-center gap-1">
            {([
              { id: "clients", label: `客户端一键接入 (${clients.length})` },
              { id: "skills", label: `Agent Skills (${skills.filter((s) => s.installed).length}/${skills.length})` },
              { id: "manual", label: "通用手动接入" },
            ] as const).map((item) => (
              <button
                key={item.id}
                role="tab"
                type="button"
                aria-selected={tab === item.id}
                onClick={() => setTab(item.id)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${tab === item.id ? "bg-primary/15 text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"}`}
              >
                {item.label}
              </button>
            ))}
          </div>
          {tab === "clients" ? (
            <div className="flex items-center gap-1 text-[11px]">
              {(["all", "ide", "cli", "extension"] as const).map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategoryFilter(cat)}
                  className={`rounded px-2 py-0.5 transition-colors ${categoryFilter === cat ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground"}`}
                >
                  {cat === "all" ? "全部" : CATEGORY_LABELS[cat]}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        {tab === "clients" ? (
          <div className="space-y-2.5">
            {sortedClients.map((client) => {
              const isReady = client.configured && client.endpointMatches && client.tokenMatches
              const needsSync = client.configured && (!client.endpointMatches || !client.tokenMatches)
              const expanded = expandedSnippetId === client.id
              return (
                <div key={client.id} className="rounded-lg border p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <Plug className={`size-3.5 shrink-0 ${isReady ? "text-emerald-400" : "text-blue-400"}`} aria-hidden="true" />
                      <span className="text-sm font-medium">{client.name}</span>
                      <Badge variant="outline" className="h-4 px-1.5 text-[10px]">{CATEGORY_LABELS[client.category]}</Badge>
                      {client.detected ? <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">已检测到</Badge> : null}
                      {isReady ? (
                        <Badge variant="secondary" className="h-4 border-emerald-500/40 bg-emerald-500/15 px-1.5 text-[10px] text-emerald-300">已连接就绪</Badge>
                      ) : needsSync ? (
                        <Badge variant="outline" className="h-4 border-amber-500/50 bg-amber-500/15 px-1.5 text-[10px] text-amber-300">
                          {!client.endpointMatches ? "端口需同步" : "令牌需同步"}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs text-muted-foreground"
                        onClick={() => setExpandedSnippetId((cur) => (cur === client.id ? "" : client.id))}
                      >
                        {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}片段
                      </Button>
                      <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void copyText(client.id, client.previewSnippet, `${client.name} 配置片段已复制。`)}>
                        {copiedId === client.id ? <Check className="size-3" /> : <Copy className="size-3" />}复制
                      </Button>
                      <Button type="button" size="sm" className="h-7 px-2.5 text-xs" onClick={() => void install(client.id)} disabled={busyKey !== null}>
                        {busyKey === `install:${client.id}` ? "写入中…" : isReady ? "重新写入" : client.configured ? "同步更新" : "一键写入"}
                      </Button>
                      {client.configured ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7 px-1.5 text-xs text-muted-foreground hover:text-destructive"
                          title={`从 ${client.name} 移除 FairyGUI Maker MCP 配置`}
                          aria-label={`移除 ${client.name} 配置`}
                          disabled={busyKey !== null}
                          onClick={() => void uninstall(client.id)}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span className="truncate font-mono">{client.configPath}</span>
                    <span className="shrink-0 opacity-80">{client.transportNote}</span>
                  </div>
                  {expanded ? (
                    <pre className="mt-2 overflow-x-auto rounded-md bg-muted/60 p-2.5 text-[11px] leading-relaxed text-muted-foreground">{client.previewSnippet}</pre>
                  ) : null}
                </div>
              )
            })}
          </div>
        ) : tab === "skills" ? (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">
              将内置的 <code className="font-mono text-foreground">use-fairygui-maker</code> Skill（含 UAM 事务、Controller/Relations 规范与 Player 验收流程）安装到本机 Agent 全局 Skill 目录，让外部 Agent 显著减少试错。
            </p>
            <div className="space-y-2.5">
              {skills.map((skill) => (
                <div key={skill.id} className="rounded-lg border p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <BookOpen className="size-3.5 text-blue-400" aria-hidden="true" />
                      <span className="text-sm font-medium">{skill.name}</span>
                      {skill.detected ? <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">已检测到目录</Badge> : null}
                      {skill.installed ? (
                        <Badge
                          variant={skill.upToDate ? "secondary" : "outline"}
                          className={`h-4 px-1.5 text-[10px] ${skill.upToDate ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300" : "border-amber-500/50 bg-amber-500/15 text-amber-300"}`}
                        >
                          {skill.upToDate ? "已安装且最新" : "已安装（可更新）"}
                        </Badge>
                      ) : null}
                    </div>
                    <Button type="button" size="sm" className="h-7 px-2.5 text-xs" disabled={busyKey !== null} onClick={() => void installSkill(skill.id)}>
                      {busyKey === `skill:${skill.id}` ? "安装中…" : skill.installed ? "同步更新 Skill" : "一键安装 Skill"}
                    </Button>
                  </div>
                  <p className="mt-1 text-[11px] text-muted-foreground">{skill.description}</p>
                  <p className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground/80">{skill.targetDir}</p>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-3 text-xs">
            <p className="text-muted-foreground">
              任意支持标准 <strong>MCP Streamable HTTP</strong> 的客户端（如 Trae、Zed、JetBrains AI、Goose、Cherry Studio 或自研 Agent）均可使用以下端点和请求头直接接入：
            </p>
            {hostInfo ? (
              <>
                <div className="rounded-lg border bg-muted/40 p-3 space-y-1.5 font-mono text-[11px]">
                  <div><span className="text-muted-foreground">Transport: </span>Streamable HTTP</div>
                  <div><span className="text-muted-foreground">URL: </span>{hostInfo.mcpEndpoint}</div>
                  <div><span className="text-muted-foreground">Header: </span>Authorization: Bearer {hostInfo.token}</div>
                </div>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-muted-foreground">标准 mcpServers JSON 片段</span>
                    <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void copyText("generic", genericSnippet, "通用 MCP JSON 已复制。")}>
                      {copiedId === "generic" ? <Check className="size-3" /> : <Copy className="size-3" />}复制 JSON
                    </Button>
                  </div>
                  <pre className="overflow-x-auto rounded-md bg-muted/60 p-2.5 text-[11px] leading-relaxed text-muted-foreground">{genericSnippet}</pre>
                </div>
              </>
            ) : null}
          </div>
        )}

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

export type ProviderProfile = {
  model: string
  baseUrl: string
  visionEnabled: boolean
}

export type ExternalCliProfile = {
  command: string
  model: string
}

export type ByokPreferences = {
  engine: DesktopAgentEngineChoice
  provider: AgentProviderId
  baseUrl: string
  model: string
  visionEnabled: boolean
  providerProfiles: Partial<Record<AgentProviderId, ProviderProfile>>
  cliProfiles: Partial<Record<ExternalCliEngineId, ExternalCliProfile>>
}

export function loadByokPreferences(): ByokPreferences {
  try {
    const parsed = JSON.parse(localStorage.getItem(BYOK_PREFS_KEY) ?? "null")
    if (parsed && typeof parsed === "object") {
      const engine: DesktopAgentEngineChoice = isExternalCliEngineId(parsed.engine) ? parsed.engine : "builtin-api"
      const provider: AgentProviderId = isAgentProviderId(parsed.provider) ? parsed.provider : "anthropic"
      const preset = getAgentProviderPreset(provider)
      const providerProfiles = (parsed.providerProfiles && typeof parsed.providerProfiles === "object")
        ? (parsed.providerProfiles as Partial<Record<AgentProviderId, ProviderProfile>>)
        : {}
      const cliProfiles = (parsed.cliProfiles && typeof parsed.cliProfiles === "object")
        ? (parsed.cliProfiles as Partial<Record<ExternalCliEngineId, ExternalCliProfile>>)
        : {}
      const activeProfile = providerProfiles[provider]
      return {
        engine,
        provider,
        baseUrl: typeof parsed.baseUrl === "string" ? parsed.baseUrl : (activeProfile?.baseUrl ?? preset.defaultBaseUrl),
        model: typeof parsed.model === "string" ? parsed.model : (activeProfile?.model ?? preset.defaultModel),
        visionEnabled: typeof parsed.visionEnabled === "boolean" ? parsed.visionEnabled : (activeProfile?.visionEnabled ?? preset.defaultVision),
        providerProfiles,
        cliProfiles,
      }
    }
  } catch {
    // Ignore malformed preferences.
  }
  return {
    engine: "builtin-api",
    provider: "anthropic",
    baseUrl: "",
    model: "claude-sonnet-4-5",
    visionEnabled: true,
    providerProfiles: {},
    cliProfiles: {},
  }
}

type SettingsTabId = "cloud" | "local" | "cli" | "about"

const CLOUD_PROVIDERS = AGENT_PROVIDER_PRESETS.filter((p) => p.category !== "local")
const LOCAL_PROVIDERS = AGENT_PROVIDER_PRESETS.filter((p) => p.category === "local")

function tabForPreferences(prefs: ByokPreferences): SettingsTabId {
  if (isExternalCliEngineId(prefs.engine)) return "cli"
  return getAgentProviderPreset(prefs.provider).category === "local" ? "local" : "cloud"
}

export function SettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const desktop = getDesktopApi()
  const [prefs, setPrefs] = useState<ByokPreferences>(loadByokPreferences)
  const [activeTab, setActiveTab] = useState<SettingsTabId>(() => tabForPreferences(loadByokPreferences()))
  const [editingCloudProvider, setEditingCloudProvider] = useState<AgentProviderId>(() => {
    const initial = loadByokPreferences()
    return getAgentProviderPreset(initial.provider).category !== "local" ? initial.provider : "anthropic"
  })
  const [editingLocalProvider, setEditingLocalProvider] = useState<AgentProviderId>(() => {
    const initial = loadByokPreferences()
    return getAgentProviderPreset(initial.provider).category === "local" ? initial.provider : "ollama"
  })
  const [editingCliId, setEditingCliId] = useState<ExternalCliEngineId>(() => {
    const initial = loadByokPreferences()
    return isExternalCliEngineId(initial.engine) ? initial.engine : "claude-cli"
  })
  const [cloudQuery, setCloudQuery] = useState("")
  const [apiKeyDraft, setApiKeyDraft] = useState("")
  const [savedKeys, setSavedKeys] = useState<Partial<Record<AgentProviderId, boolean>>>({})
  const [status, setStatus] = useState("")
  const [externalClis, setExternalClis] = useState<ExternalCliEngineStatus[]>([])
  const [detectingClis, setDetectingClis] = useState(false)
  const [testingConn, setTestingConn] = useState(false)
  const [testResult, setTestResult] = useState<AgentConnectionTestResult | null>(null)
  const [probingModels, setProbingModels] = useState(false)
  const [discoveredModels, setDiscoveredModels] = useState<Partial<Record<AgentProviderId, string[]>>>({})
  const [probeError, setProbeError] = useState("")
  const [appVersion, setAppVersion] = useState("")
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null)

  const selectedProvider: AgentProviderId = activeTab === "local" ? editingLocalProvider : editingCloudProvider
  const selectedPreset = getAgentProviderPreset(selectedProvider)
  const secretKeyName = `byok.${selectedProvider}.apiKey`
  const hasSavedKey = Boolean(savedKeys[selectedProvider])

  const readProviderForm = (providerId: AgentProviderId): ProviderProfile => {
    const preset = getAgentProviderPreset(providerId)
    const saved = prefs.providerProfiles[providerId]
    if (saved) return saved
    if (prefs.provider === providerId) {
      return { model: prefs.model, baseUrl: prefs.baseUrl, visionEnabled: prefs.visionEnabled }
    }
    return {
      model: preset.defaultModel,
      baseUrl: preset.defaultBaseUrl,
      visionEnabled: preset.defaultVision,
    }
  }

  const updateProviderForm = (providerId: AgentProviderId, patch: Partial<ProviderProfile>) => {
    const current = readProviderForm(providerId)
    const nextProfile: ProviderProfile = { ...current, ...patch }
    setPrefs((prev) => ({
      ...prev,
      ...(prev.provider === providerId
        ? { model: nextProfile.model, baseUrl: nextProfile.baseUrl, visionEnabled: nextProfile.visionEnabled }
        : {}),
      providerProfiles: {
        ...prev.providerProfiles,
        [providerId]: nextProfile,
      },
    }))
  }

  const currentForm = readProviderForm(selectedProvider)
  const selectedCliMeta = getExternalCliMeta(editingCliId)
  const selectedCliProfile = prefs.cliProfiles[editingCliId] ?? { command: "", model: "" }
  const selectedCliStatus = externalClis.find((c) => c.id === editingCliId)

  const isViewingActiveTarget = (
    (activeTab === "cloud" && prefs.engine === "builtin-api" && prefs.provider === editingCloudProvider)
    || (activeTab === "local" && prefs.engine === "builtin-api" && prefs.provider === editingLocalProvider)
    || (activeTab === "cli" && prefs.engine === editingCliId)
  )

  const refreshSavedKeyStatuses = async () => {
    if (!desktop) return
    const entries = await Promise.all(
      AGENT_PROVIDER_PRESETS.map(async (preset) => [
        preset.id,
        await desktop.getSecretStatus(`byok.${preset.id}.apiKey`).catch(() => false),
      ] as const),
    )
    setSavedKeys(Object.fromEntries(entries))
  }

  const refreshExternalClis = async (profiles?: Partial<Record<ExternalCliEngineId, ExternalCliProfile>>) => {
    if (!desktop) return
    setDetectingClis(true)
    try {
      const source = profiles ?? prefs.cliProfiles
      const customCommands: Partial<Record<ExternalCliEngineId, string>> = {}
      for (const item of EXTERNAL_CLI_CATALOG) {
        const custom = source[item.id]?.command?.trim()
        if (custom) customCommands[item.id] = custom
      }
      const list = await desktop.detectExternalClis(Object.keys(customCommands).length ? customCommands : undefined)
      setExternalClis(list)
    } catch {
      setExternalClis([])
    } finally {
      setDetectingClis(false)
    }
  }

  useEffect(() => {
    if (!open || !desktop) return
    const loaded = loadByokPreferences()
    setPrefs(loaded)
    const nextTab = tabForPreferences(loaded)
    setActiveTab(nextTab)
    if (getAgentProviderPreset(loaded.provider).category === "local") {
      setEditingLocalProvider(loaded.provider)
    } else {
      setEditingCloudProvider(loaded.provider)
    }
    if (isExternalCliEngineId(loaded.engine)) {
      setEditingCliId(loaded.engine)
    }
    setStatus("")
    setApiKeyDraft("")
    setTestResult(null)
    setProbeError("")
    void refreshSavedKeyStatuses()
    void refreshExternalClis(loaded.cliProfiles)
    void desktop.getAppVersion().then(setAppVersion).catch(() => setAppVersion(""))
  }, [open, desktop])

  useEffect(() => {
    setApiKeyDraft("")
    setTestResult(null)
    setProbeError("")
  }, [activeTab, selectedProvider, editingCliId])

  const updateCliProfile = (engineId: ExternalCliEngineId, patch: Partial<ExternalCliProfile>) => {
    setPrefs((prev) => ({
      ...prev,
      cliProfiles: {
        ...prev.cliProfiles,
        [engineId]: {
          command: prev.cliProfiles[engineId]?.command ?? "",
          model: prev.cliProfiles[engineId]?.model ?? "",
          ...patch,
        },
      },
    }))
  }

  const saveConfig = async (activateCurrent: boolean) => {
    setStatus("")
    let nextPrefs: ByokPreferences = { ...prefs }

    if (activeTab === "cloud" || activeTab === "local") {
      const form = readProviderForm(selectedProvider)
      const nextProfiles: Partial<Record<AgentProviderId, ProviderProfile>> = {
        ...nextPrefs.providerProfiles,
        [selectedProvider]: form,
      }
      nextPrefs = {
        ...nextPrefs,
        providerProfiles: nextProfiles,
        ...(activateCurrent
          ? {
            engine: "builtin-api",
            provider: selectedProvider,
            model: form.model,
            baseUrl: form.baseUrl,
            visionEnabled: form.visionEnabled,
          }
          : {}),
      }

      if (desktop && apiKeyDraft.trim()) {
        try {
          await desktop.setSecret(secretKeyName, apiKeyDraft.trim())
          setSavedKeys((prev) => ({ ...prev, [selectedProvider]: true }))
          setApiKeyDraft("")
        } catch (err) {
          setStatus(err instanceof Error ? err.message : "密钥加密保存失败。")
          return
        }
      }

      setPrefs(nextPrefs)
      localStorage.setItem(BYOK_PREFS_KEY, JSON.stringify(nextPrefs))
      setStatus(
        activateCurrent
          ? `已保存并启用「${selectedPreset.name}」${form.model ? `（${form.model}）` : ""}。`
          : `已保存「${selectedPreset.name}」的配置（当前生效引擎未变更）。`,
      )
      return
    }

    if (activeTab === "cli") {
      nextPrefs = {
        ...nextPrefs,
        ...(activateCurrent ? { engine: editingCliId } : {}),
      }
      setPrefs(nextPrefs)
      localStorage.setItem(BYOK_PREFS_KEY, JSON.stringify(nextPrefs))
      void refreshExternalClis(nextPrefs.cliProfiles)
      setStatus(
        activateCurrent
          ? `已切换协作引擎为 ${selectedCliMeta.name}。`
          : `已保存 ${selectedCliMeta.name} 的路径与模型覆写配置。`,
      )
    }
  }

  const testConnection = async () => {
    if (!desktop) return
    setTestingConn(true)
    setTestResult(null)
    try {
      const res = await desktop.testAgentConnection({
        provider: selectedProvider,
        model: currentForm.model.trim() || selectedPreset.defaultModel,
        baseUrl: currentForm.baseUrl.trim() || undefined,
        visionEnabled: currentForm.visionEnabled,
        apiKeyOverride: apiKeyDraft.trim() || undefined,
      })
      setTestResult(res)
    } catch (error) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setTestingConn(false)
    }
  }

  const probeModels = async () => {
    if (!desktop) return
    setProbingModels(true)
    setProbeError("")
    try {
      const res = await desktop.listProviderModels({
        provider: selectedProvider,
        baseUrl: currentForm.baseUrl.trim() || undefined,
        apiKeyOverride: apiKeyDraft.trim() || undefined,
      })
      if (!res.ok) {
        setProbeError(res.error)
        return
      }
      setDiscoveredModels((prev) => ({ ...prev, [selectedProvider]: res.models }))
      if (res.models.length === 0) {
        setProbeError("已连上服务，但返回的模型列表为空（请确认已拉取或加载模型）。")
      } else if (!currentForm.model.trim()) {
        updateProviderForm(selectedProvider, { model: res.models[0]! })
      }
    } catch (error) {
      setProbeError(error instanceof Error ? error.message : String(error))
    } finally {
      setProbingModels(false)
    }
  }

  const clearKey = async () => {
    if (!desktop) return
    await desktop.deleteSecret(secretKeyName)
    setSavedKeys((prev) => ({ ...prev, [selectedProvider]: false }))
    setStatus(`已清除 ${selectedPreset.name} 的加密 API Key。`)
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

  const filteredCloudProviders = useMemo(() => {
    const q = cloudQuery.trim().toLowerCase()
    if (!q) return CLOUD_PROVIDERS
    return CLOUD_PROVIDERS.filter((p) =>
      p.name.toLowerCase().includes(q)
      || p.shortName.toLowerCase().includes(q)
      || p.id.toLowerCase().includes(q),
    )
  }, [cloudQuery])

  const activeEngineSummary = useMemo(() => {
    if (isExternalCliEngineId(prefs.engine)) {
      const meta = getExternalCliMeta(prefs.engine)
      const cliModel = prefs.cliProfiles[prefs.engine]?.model?.trim()
      const ready = externalClis.find((c) => c.id === prefs.engine)?.available
      return {
        categoryLabel: "本机 CLI",
        detail: `${meta.shortName}${cliModel ? ` · ${cliModel}` : ""}`,
        ready: Boolean(ready),
      }
    }
    const preset = getAgentProviderPreset(prefs.provider)
    const isLocal = preset.category === "local"
    const keyOk = !preset.requiresApiKey || Boolean(savedKeys[prefs.provider])
    return {
      categoryLabel: isLocal ? "本地模型" : "云端 BYOK",
      detail: `${preset.shortName}${prefs.model ? ` · ${prefs.model}` : ""}`,
      ready: keyOk,
    }
  }, [prefs, externalClis, savedKeys])

  const availableCliCount = externalClis.filter((c) => c.available).length
  const probedModelList = discoveredModels[selectedProvider] ?? []
  const quickPickModels = probedModelList.length > 0 ? probedModelList : [...selectedPreset.suggestedModels]

  return (
    <NativeModal
      open={open}
      onClose={onClose}
      title="AI 模型与 Agent 设置"
      subtitle="云端 API、本地离线模型与本机 CLI 分页独立管理，每个提供方独立保留配置，扩展更多模型也不拥挤。"
      widthClass="max-w-3xl"
    >
      <div className="space-y-3.5">
        {/* Current Active Engine Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-xs">
          <div className="flex min-w-0 items-center gap-2">
            <span className={`size-2 shrink-0 rounded-full ${activeEngineSummary.ready ? "bg-emerald-500" : "bg-amber-400"}`} aria-hidden="true" />
            <span className="text-muted-foreground">当前对话生效引擎：</span>
            <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">{activeEngineSummary.categoryLabel}</Badge>
            <span className="truncate font-medium text-foreground">{activeEngineSummary.detail}</span>
          </div>
          {!activeEngineSummary.ready ? (
            <span className="text-[11px] text-amber-300">尚未就绪（请补充密钥或检查命令）</span>
          ) : (
            <span className="text-[11px] text-emerald-400">已就绪</span>
          )}
        </div>

        {/* 4-Category Navigation Tabs */}
        <div role="tablist" aria-label="设置分类" className="grid grid-cols-2 gap-1 rounded-lg border bg-muted/25 p-1 sm:grid-cols-4">
          {([
            { id: "cloud", label: "云端 API", count: CLOUD_PROVIDERS.length, Icon: Cloud },
            { id: "local", label: "本地模型", count: LOCAL_PROVIDERS.length, Icon: Cpu },
            { id: "cli", label: "本机 CLI", count: EXTERNAL_CLI_CATALOG.length, Icon: Terminal },
            { id: "about", label: "应用与更新", count: null, Icon: Info },
          ] as const).map(({ id, label, count, Icon }) => {
            const selected = activeTab === id
            return (
              <button
                key={id}
                role="tab"
                type="button"
                aria-selected={selected}
                onClick={() => setActiveTab(id)}
                className={`flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${selected ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`}
              >
                <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{label}</span>
                {count !== null ? <span className="text-[10px] opacity-65">({count})</span> : null}
              </button>
            )
          })}
        </div>

        {/* Tab 1 & 2: Cloud BYOK / Local Models (Master-Detail Layout) */}
        {(activeTab === "cloud" || activeTab === "local") ? (
          <div className="grid gap-3 md:grid-cols-[215px_minmax(0,1fr)]">
            {/* Left Provider List */}
            <div className="flex flex-col rounded-lg border bg-muted/15 p-2">
              {activeTab === "cloud" ? (
                <div className="relative mb-2">
                  <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                  <input
                    value={cloudQuery}
                    onChange={(event) => setCloudQuery(event.target.value)}
                    placeholder="筛选云端提供方…"
                    aria-label="筛选云端提供方"
                    className="h-7 w-full rounded-md border bg-background pr-2 pl-7 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  />
                </div>
              ) : (
                <div className="mb-2 flex items-center justify-between px-1 text-[11px] text-muted-foreground">
                  <span>离线 / 局域网运行时</span>
                  <Badge variant="outline" className="h-4 px-1 text-[9px]">免密钥</Badge>
                </div>
              )}

              <div className="max-h-[310px] space-y-1 overflow-y-auto pr-0.5">
                {(activeTab === "cloud" ? filteredCloudProviders : LOCAL_PROVIDERS).map((item) => {
                  const isSelected = selectedProvider === item.id
                  const isActive = prefs.engine === "builtin-api" && prefs.provider === item.id
                  const hasKey = Boolean(savedKeys[item.id])
                  const savedProfile = prefs.providerProfiles[item.id]
                  const subtitle = activeTab === "local"
                    ? (savedProfile?.baseUrl || item.defaultBaseUrl || "自定义地址").replace(/^https?:\/\//, "")
                    : (item.category === "official" ? "官方原生 SDK" : (item.id === "openai-compatible" ? "兼容接口" : "云端 API"))
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        if (activeTab === "local") setEditingLocalProvider(item.id)
                        else setEditingCloudProvider(item.id)
                      }}
                      className={`w-full rounded-md border px-2.5 py-2 text-left transition-colors ${isSelected ? "border-primary bg-primary/10 text-foreground" : "border-transparent hover:bg-accent/70 text-muted-foreground hover:text-foreground"}`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-xs font-medium">{item.shortName}</span>
                        <div className="flex shrink-0 items-center gap-1">
                          {isActive ? (
                            <span className="rounded bg-emerald-500/20 px-1 py-0.5 text-[9px] font-medium text-emerald-300">使用中</span>
                          ) : null}
                          {activeTab === "cloud" ? (
                            <span
                              title={hasKey ? "已保存 API Key" : (item.requiresApiKey ? "未配置 API Key" : "可选密钥")}
                              className={`size-1.5 rounded-full ${hasKey ? "bg-emerald-500" : "bg-muted-foreground/35"}`}
                              aria-hidden="true"
                            />
                          ) : null}
                        </div>
                      </div>
                      <p className="mt-0.5 truncate font-mono text-[10px] opacity-70">{subtitle}</p>
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Right Provider Detail Form */}
            <div className="space-y-3 rounded-lg border bg-card/50 p-3.5">
              <div className="flex flex-wrap items-start justify-between gap-2 border-b pb-2.5">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <h2 className="text-sm font-semibold">{selectedPreset.name}</h2>
                    <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                      {selectedPreset.visionTransport === "native" ? "原生视觉" : "桥接视觉"}
                    </Badge>
                    {!selectedPreset.requiresApiKey ? (
                      <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">免 API Key</Badge>
                    ) : null}
                    {isViewingActiveTarget ? (
                      <Badge variant="secondary" className="h-4 border-emerald-500/40 bg-emerald-500/15 px-1.5 text-[10px] text-emerald-300">当前生效</Badge>
                    ) : null}
                  </div>
                  <p className="mt-1 text-[11px] text-muted-foreground">{selectedPreset.note}</p>
                </div>
              </div>

              {activeTab === "local" ? (
                <>
                  {/* Local Model Primary Flow: Base URL + Discover Models + Model ID */}
                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-muted-foreground" htmlFor="local-base-url">
                      服务地址 (Base URL)
                    </label>
                    <div className="flex gap-2">
                      <input
                        id="local-base-url"
                        value={currentForm.baseUrl}
                        onChange={(event) => updateProviderForm(selectedProvider, { baseUrl: event.target.value })}
                        placeholder={selectedPreset.baseUrlPlaceholder}
                        className="h-9 min-w-0 flex-1 rounded-md border bg-background px-3 font-mono text-xs"
                      />
                      <Button type="button" variant="outline" className="h-9 shrink-0 px-2.5 text-xs" disabled={probingModels} onClick={() => void probeModels()}>
                        <RefreshCw className={`size-3.5 ${probingModels ? "animate-spin" : ""}`} />
                        {probingModels ? "探测中…" : "探测模型"}
                      </Button>
                    </div>
                    {probeError ? <p role="alert" className="text-[11px] text-amber-300">{probeError}</p> : null}
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-muted-foreground" htmlFor="local-model-id">
                      模型 ID
                    </label>
                    <div className="flex gap-2">
                      <input
                        id="local-model-id"
                        value={currentForm.model}
                        onChange={(event) => updateProviderForm(selectedProvider, { model: event.target.value })}
                        placeholder={selectedPreset.modelPlaceholder}
                        className="h-9 min-w-0 flex-1 rounded-md border bg-background px-3 font-mono text-xs"
                      />
                      <Button type="button" variant="outline" className="h-9 shrink-0 px-2.5 text-xs" disabled={testingConn} onClick={() => void testConnection()}>
                        {testingConn ? <RefreshCw className="size-3.5 animate-spin" /> : <Wifi className="size-3.5" />}
                        {testingConn ? "测试中…" : "测试连接"}
                      </Button>
                    </div>
                  </div>

                  {quickPickModels.length > 0 ? (
                    <div className="space-y-1">
                      <span className="text-[11px] text-muted-foreground">
                        {probedModelList.length > 0 ? `已探测到 ${probedModelList.length} 个本机模型（点击选用）：` : "常用模型快捷选择："}
                      </span>
                      <div className="flex max-h-20 flex-wrap gap-1.5 overflow-y-auto text-[11px]">
                        {quickPickModels.map((modelName) => (
                          <button
                            key={modelName}
                            type="button"
                            onClick={() => updateProviderForm(selectedProvider, { model: modelName })}
                            className={`rounded border px-2 py-0.5 font-mono transition-colors ${currentForm.model === modelName ? "border-primary bg-primary/15 text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"}`}
                          >
                            {modelName}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  <label className="flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={currentForm.visionEnabled}
                      onChange={(event) => updateProviderForm(selectedProvider, { visionEnabled: event.target.checked })}
                    />
                    <span>启用画布视觉自检（仅视觉多模态模型如 Qwen-VL / Llama-Vision 开启）</span>
                  </label>

                  {/* Optional Access Token tucked neatly out of the way */}
                  <details className="rounded-md border bg-muted/20 px-3 py-2 text-xs">
                    <summary className="cursor-pointer select-none text-[11px] text-muted-foreground hover:text-foreground">
                      可选访问令牌（大多数本机服务无需填写{hasSavedKey ? " · 已保存" : ""}）
                    </summary>
                    <div className="mt-2 space-y-1.5">
                      <div className="flex items-center justify-between">
                        <label className="text-[11px] text-muted-foreground" htmlFor="local-optional-key">Bearer Token</label>
                        {hasSavedKey ? (
                          <button type="button" onClick={() => void clearKey()} className="text-[11px] text-muted-foreground underline hover:text-destructive">清除已存令牌</button>
                        ) : null}
                      </div>
                      <input
                        id="local-optional-key"
                        type="password"
                        value={apiKeyDraft}
                        onChange={(event) => setApiKeyDraft(event.target.value)}
                        placeholder={hasSavedKey ? "留空则保留已保存令牌" : "留空即可；若服务启用了 --api-key 请填写"}
                        className="h-8 w-full rounded-md border bg-background px-2.5 text-xs"
                      />
                    </div>
                  </details>
                </>
              ) : (
                <>
                  {/* Cloud BYOK Form */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-medium text-muted-foreground" htmlFor="byok-api-key">
                        API Key {!selectedPreset.requiresApiKey ? "（内网免鉴权可留空）" : ""}
                      </label>
                      {hasSavedKey ? (
                        <div className="flex items-center gap-2 text-[11px] text-emerald-400">
                          <KeyRound className="size-3.5" aria-hidden="true" />已加密保存
                          <button type="button" onClick={() => void clearKey()} className="text-muted-foreground underline hover:text-destructive">清除</button>
                        </div>
                      ) : null}
                    </div>
                    <div className="flex gap-2">
                      <input
                        id="byok-api-key"
                        type="password"
                        value={apiKeyDraft}
                        onChange={(event) => setApiKeyDraft(event.target.value)}
                        placeholder={
                          hasSavedKey
                            ? "留空保留已保存的加密密钥，输入新值可覆盖"
                            : selectedPreset.requiresApiKey
                              ? "输入 API Key（经系统 safeStorage 加密保存）"
                              : "输入 API Key，或免鉴权网关留空"
                        }
                        className="h-9 min-w-0 flex-1 rounded-md border bg-background px-3 text-sm"
                      />
                      <Button type="button" variant="outline" className="h-9 shrink-0 px-2.5 text-xs" disabled={testingConn} onClick={() => void testConnection()}>
                        {testingConn ? <RefreshCw className="size-3.5 animate-spin" /> : <Wifi className="size-3.5" />}
                        {testingConn ? "测试中…" : "测试连接"}
                      </Button>
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-muted-foreground">模型 ID</span>
                      <input
                        value={currentForm.model}
                        onChange={(event) => updateProviderForm(selectedProvider, { model: event.target.value })}
                        placeholder={selectedPreset.modelPlaceholder}
                        className="h-9 w-full rounded-md border bg-background px-3 font-mono text-xs"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-muted-foreground">
                        Base URL {selectedPreset.category === "official" ? "（可选中转）" : selectedPreset.id === "openai-compatible" ? "（必填）" : "（可覆盖）"}
                      </span>
                      <div className="flex gap-1.5">
                        <input
                          value={currentForm.baseUrl}
                          onChange={(event) => updateProviderForm(selectedProvider, { baseUrl: event.target.value })}
                          placeholder={selectedPreset.baseUrlPlaceholder}
                          className="h-9 min-w-0 flex-1 rounded-md border bg-background px-2.5 font-mono text-xs"
                        />
                        {selectedPreset.sdk === "openai-compatible" ? (
                          <Button
                            type="button"
                            size="icon"
                            variant="outline"
                            className="size-9 shrink-0"
                            title="从网关 GET /models 探测模型列表"
                            aria-label="探测模型列表"
                            disabled={probingModels}
                            onClick={() => void probeModels()}
                          >
                            <RefreshCw className={`size-3.5 ${probingModels ? "animate-spin" : ""}`} />
                          </Button>
                        ) : null}
                      </div>
                    </label>
                  </div>

                  {probeError ? <p role="alert" className="text-[11px] text-amber-300">{probeError}</p> : null}

                  {quickPickModels.length > 0 ? (
                    <div className="flex max-h-16 flex-wrap items-center gap-1.5 overflow-y-auto text-[11px]">
                      <span className="text-muted-foreground">{probedModelList.length > 0 ? "已探测：" : "快捷选择："}</span>
                      {quickPickModels.map((modelName) => (
                        <button
                          key={modelName}
                          type="button"
                          onClick={() => updateProviderForm(selectedProvider, { model: modelName })}
                          className={`rounded border px-2 py-0.5 font-mono transition-colors ${currentForm.model === modelName ? "border-primary bg-primary/15 text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"}`}
                        >
                          {modelName}
                        </button>
                      ))}
                    </div>
                  ) : null}

                  <label className="flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={currentForm.visionEnabled}
                      onChange={(event) => updateProviderForm(selectedProvider, { visionEnabled: event.target.checked })}
                    />
                    <span>
                      启用画布视觉自检（{selectedPreset.visionTransport === "native" ? "原生多模态工具结果" : "视觉消息桥接模式"}；纯文本模型可关闭）
                    </span>
                  </label>
                </>
              )}

              {testResult ? (
                <div
                  role="status"
                  className={`rounded-md border px-2.5 py-1.5 text-[11px] ${testResult.ok ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300" : "border-destructive/40 bg-destructive/10 text-destructive"}`}
                >
                  {testResult.ok
                    ? `连接成功（${testResult.latencyMs}ms）：${testResult.replyPreview}`
                    : `连接失败：${testResult.error}`}
                </div>
              ) : null}
            </div>
          </div>
        ) : activeTab === "cli" ? (
          /* Tab 3: Local CLI Agents (Master-Detail Layout) */
          <div className="grid gap-3 md:grid-cols-[215px_minmax(0,1fr)]">
            <div className="flex flex-col rounded-lg border bg-muted/15 p-2">
              <div className="mb-2 flex items-center justify-between px-1 text-[11px] text-muted-foreground">
                <span>已就绪 {availableCliCount}/{EXTERNAL_CLI_CATALOG.length}</span>
                <button
                  type="button"
                  disabled={detectingClis}
                  onClick={() => void refreshExternalClis()}
                  className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-50"
                >
                  <RefreshCw className={`size-3 ${detectingClis ? "animate-spin" : ""}`} />重检
                </button>
              </div>
              <div className="max-h-[310px] space-y-1 overflow-y-auto pr-0.5">
                {EXTERNAL_CLI_CATALOG.map((cli) => {
                  const info = externalClis.find((c) => c.id === cli.id)
                  const isSelected = editingCliId === cli.id
                  const isActive = prefs.engine === cli.id
                  return (
                    <button
                      key={cli.id}
                      type="button"
                      onClick={() => setEditingCliId(cli.id)}
                      className={`w-full rounded-md border px-2.5 py-2 text-left transition-colors ${isSelected ? "border-primary bg-primary/10 text-foreground" : "border-transparent hover:bg-accent/70 text-muted-foreground hover:text-foreground"}`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="flex items-center gap-1.5 truncate text-xs font-medium">
                          <Terminal className="size-3 shrink-0" aria-hidden="true" />
                          <span className="truncate">{cli.shortName}</span>
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          {isActive ? (
                            <span className="rounded bg-emerald-500/20 px-1 py-0.5 text-[9px] font-medium text-emerald-300">使用中</span>
                          ) : null}
                          <span className={`size-1.5 rounded-full ${info?.available ? "bg-emerald-500" : "bg-muted-foreground/35"}`} aria-hidden="true" />
                        </div>
                      </div>
                      <p className="mt-0.5 truncate font-mono text-[10px] opacity-70">
                        {detectingClis && !info
                          ? "检测中…"
                          : info?.available
                            ? (info.version?.slice(0, 22) || info.command)
                            : `未检测到 ${cli.defaultCommand}`}
                      </p>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="space-y-3 rounded-lg border bg-card/50 p-3.5">
              <div className="space-y-1.5 border-b pb-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <h2 className="text-sm font-semibold">{selectedCliMeta.name}</h2>
                    {isViewingActiveTarget ? (
                      <Badge variant="secondary" className="h-4 border-emerald-500/40 bg-emerald-500/15 px-1.5 text-[10px] text-emerald-300">当前生效</Badge>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                      {selectedCliMeta.supportsDynamicMcp ? "动态注入 MCP" : "复用外部 MCP 配置"}
                    </Badge>
                    {selectedCliMeta.supportsResume ? (
                      <Badge variant="outline" className="h-4 px-1.5 text-[10px]">多轮续接</Badge>
                    ) : null}
                  </div>
                </div>
                <p className="text-[11px] text-muted-foreground">{selectedCliMeta.note}</p>
              </div>

              <div className={`rounded-md border px-3 py-2 text-xs ${selectedCliStatus?.available ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200" : "border-amber-500/35 bg-amber-500/10 text-amber-200"}`}>
                {selectedCliStatus?.available ? (
                  <p className="truncate font-mono text-[11px]">
                    已就绪：{selectedCliStatus.resolvedCommand ?? selectedCliStatus.command}
                    {selectedCliStatus.version ? ` (${selectedCliStatus.version})` : ""}
                  </p>
                ) : (
                  <p className="text-[11px]">
                    当前 PATH 中未检测到 `{selectedCliStatus?.command ?? selectedCliMeta.defaultCommand}`，请先安装对应 CLI 或在下方指定可执行路径。
                  </p>
                )}
                {!selectedCliMeta.supportsDynamicMcp ? (
                  <p className="mt-1 text-[11px] opacity-85">
                    提示：请先在顶栏「外部 MCP」中点击一键写入 {selectedCliMeta.shortName.replace(" CLI", "")} 配置，此引擎将自动复用。
                  </p>
                ) : null}
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-muted-foreground">可选模型覆盖（--model）</span>
                  <input
                    value={selectedCliProfile.model}
                    onChange={(event) => updateCliProfile(editingCliId, { model: event.target.value })}
                    placeholder={selectedCliMeta.modelPlaceholder}
                    className="h-9 w-full rounded-md border bg-background px-3 font-mono text-xs"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-muted-foreground">自定义可执行路径（可选）</span>
                  <input
                    value={selectedCliProfile.command}
                    onChange={(event) => updateCliProfile(editingCliId, { command: event.target.value })}
                    placeholder={`留空自动查找 ${selectedCliMeta.commands.join(" / ")}`}
                    className="h-9 w-full rounded-md border bg-background px-3 font-mono text-xs"
                  />
                </label>
              </div>
            </div>
          </div>
        ) : (
          /* Tab 4: App Version & Updates */
          <div className="space-y-3 rounded-lg border bg-card/50 p-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-semibold">FairyGUI Maker Desktop</p>
                <p className="mt-0.5 font-mono text-muted-foreground">当前版本：v{appVersion || "0.1.2"}</p>
              </div>
              <Button type="button" size="sm" variant="outline" className="h-8 px-3 text-xs" disabled={checkingUpdate} onClick={() => void checkUpdates()}>
                <RefreshCw className={`size-3.5 ${checkingUpdate ? "animate-spin" : ""}`} />检查更新
              </Button>
            </div>
            {updateResult ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-xs">
                {updateResult.status === "update-available" ? (
                  <>
                    <span className="text-emerald-400">发现新版本 v{updateResult.latestVersion}（当前 v{updateResult.currentVersion}）</span>
                    {updateResult.releaseUrl ? (
                      <Button type="button" size="sm" variant="secondary" className="h-7 px-2.5 text-xs" onClick={() => void desktop?.openExternalUrl(updateResult.releaseUrl!)}>
                        <ExternalLink className="size-3.5" />前往发布页下载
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
            <p className="border-t pt-3 text-[11px] text-muted-foreground">
              所有 BYOK API Key 与桌面端 MCP 令牌均经操作系统安全存储（Windows DPAPI / macOS Keychain）加密保存于应用私有数据目录，绝不写入用户工程目录。
            </p>
          </div>
        )}

        <p role="status" className="min-h-5 text-xs text-muted-foreground">{status}</p>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
          <Button type="button" variant="outline" onClick={onClose}>关闭</Button>
          {activeTab !== "about" ? (
            <>
              {!isViewingActiveTarget ? (
                <Button type="button" variant="secondary" onClick={() => void saveConfig(false)}>
                  仅保存配置
                </Button>
              ) : null}
              <Button type="button" onClick={() => void saveConfig(true)}>
                {isViewingActiveTarget ? "保存配置" : "保存并设为当前引擎"}
              </Button>
            </>
          ) : null}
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
