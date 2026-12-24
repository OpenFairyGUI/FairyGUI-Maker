import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Code2,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  FolderOpen,
  FolderPlus,
  ImagePlus,
  Info,
  KeyRound,
  Monitor,
  Moon,
  PackageCheck,
  Palette,
  Plug,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
  TriangleAlert,
  Upload,
  Wifi,
  X,
} from "lucide-react"
import { useEffect, useId, useMemo, useRef, useState } from "react"

import { BrandLogo } from "@/components/brand-logo"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ChatMarkdown } from "@/components/ui/chat-markdown"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { getDesktopApi } from "@/lib/desktop-bridge"
import {
  THEME_PREFS_EVENT,
  loadThemePreference,
  saveThemePreference,
  themePreferenceLabel,
  type ThemePreference,
} from "@/lib/theme"
import {
  AGENT_PROVIDER_PRESETS,
  EXTERNAL_CLI_CATALOG,
  IMAGE_GEN_PROVIDER_PRESETS,
  getAgentProviderPreset,
  getExternalCliMeta,
  getImageGenProviderPreset,
  isAgentProviderId,
  isExternalCliEngineId,
  isImageGenProviderId,
  type AgentProviderId,
  type AgentSkillTargetId,
  type AssetInsertMode,
  type ExternalCliEngineId,
  type ImageGenProviderId,
  type McpClientCategory,
} from "../../agent-catalog"
import type {
  AgentSkillTargetStatus,
  DesktopAgentEngineChoice,
  DesktopImageGenClientConfig,
  McpClientId,
  McpClientStatus,
  McpEndpointVerifyResult,
  SliceTransferFile,
} from "../../desktop/ipc-contract"
import type { DesignPluginPublicInfo } from "../../design-plugins/registry"
import type {
  DesktopUpdateStateSnapshot,
  UpdateAssetInfo,
  UpdateChannel,
} from "../../desktop/updater"
import type { AgentConnectionTestResult } from "../../server/agent-runner"
import type {
  CreateProjectEngineTarget,
  DesktopProjectSummary,
} from "../../server/desktop-projects"
import type { ExternalCliEngineStatus } from "../../server/external-cli-engine"
import type { GameExportResult, GameExportTarget } from "../../server/export-game"
import type { ImageConnectionTestResult } from "../../server/image-providers"
import type { ProjectUiSpec } from "../../server/project-spec"
import type { SliceImportApplyResult, SliceImportPreviewResult } from "../../server/slice-import"

function NativeModal({ open, onClose, title, subtitle, children, widthClass = "max-w-2xl", bare = false }: {
  open: boolean
  onClose: () => void
  title: string
  subtitle?: string
  children: React.ReactNode
  widthClass?: string
  bare?: boolean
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
      className={`maker-dialog m-auto w-[calc(100vw-2rem)] ${widthClass} overflow-hidden rounded-xl border bg-card p-0 text-card-foreground shadow-2xl backdrop:bg-black/60 backdrop:backdrop-blur-xs`}
    >
      {bare ? (
        <>
          <h1 id={titleId} className="sr-only">{title}</h1>
          {children}
        </>
      ) : (
        <>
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
        </>
      )}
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
  const [includeSkillOnInstall, setIncludeSkillOnInstall] = useState(true)
  const [verifyResult, setVerifyResult] = useState<McpEndpointVerifyResult | null>(null)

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
    if (open) {
      setVerifyResult(null)
      void refresh()
    }
  }, [open])

  const skillById = useMemo(
    () => Object.fromEntries(skills.map((item) => [item.id, item])) as Partial<Record<AgentSkillTargetId, AgentSkillTargetStatus>>,
    [skills],
  )

  const isClientReady = (c: McpClientStatus) => c.configured && c.endpointMatches && c.tokenMatches && c.configMatches

  const staleConfiguredCount = useMemo(
    () => clients.filter((c) => c.configured && !isClientReady(c)).length,
    [clients],
  )
  const detectedActionableCount = useMemo(
    () => clients.filter((c) => c.detected && !isClientReady(c)).length,
    [clients],
  )
  const readyConfiguredCount = useMemo(
    () => clients.filter((c) => isClientReady(c)).length,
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
      const result = await desktop.installMcpClient(clientId, { includeSkill: includeSkillOnInstall })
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

  const setupAllDetected = async () => {
    if (!desktop) return
    setBusyKey("setup-detected")
    setStatusMessage("")
    try {
      const result = await desktop.setupDetectedMcpClients({ includeSkill: includeSkillOnInstall })
      setStatusMessage(result.message)
      await refresh()
    } finally {
      setBusyKey(null)
    }
  }

  const verifyEndpoint = async () => {
    if (!desktop) return
    setBusyKey("verify")
    setVerifyResult(null)
    try {
      const result = await desktop.verifyMcpEndpoint()
      setVerifyResult(result)
    } catch (error) {
      setVerifyResult({ ok: false, latencyMs: 0, error: error instanceof Error ? error.message : String(error) })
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
                <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={busyKey !== null} onClick={() => void verifyEndpoint()}>
                  {busyKey === "verify" ? <RefreshCw className="size-3.5 animate-spin" /> : <Wifi className="size-3.5" />}
                  {busyKey === "verify" ? "自检中…" : "测试连通"}
                </Button>
                <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void copyText("endpoint", hostInfo.mcpEndpoint, "MCP Endpoint 已复制。")}>
                  {copiedId === "endpoint" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}复制地址
                </Button>
                <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void copyText("bearer", `Bearer ${hostInfo.token}`, "Authorization Bearer 请求头值已复制。")}>
                  {copiedId === "bearer" ? <Check className="size-3.5" /> : <KeyRound className="size-3.5" />}复制令牌
                </Button>
                {detectedActionableCount > 0 ? (
                  <Button type="button" size="sm" className="h-7 px-2.5 text-xs" disabled={busyKey !== null} onClick={() => void setupAllDetected()}>
                    <Sparkles className="size-3" />一键接入已检测 ({detectedActionableCount})
                  </Button>
                ) : staleConfiguredCount > 0 ? (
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
                  ? "令牌已加密持久化，桌面端启动时也会自动同步已配置客户端的最新端口与工具规则。"
                  : "当前为临时会话令牌，重启桌面端后需点击同步更新外部客户端。"}
              </span>
              {readyConfiguredCount > 0 ? (
                <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">已就绪 {readyConfiguredCount} 个客户端</Badge>
              ) : null}
            </div>
            {verifyResult ? (
              <div
                role="status"
                className={`rounded-md border px-2.5 py-1.5 text-[11px] ${verifyResult.ok && verifyResult.applyTransactionAvailable && verifyResult.textMirrorActive ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200"}`}
              >
                {verifyResult.ok ? verifyResult.summary : `MCP 端点自检失败：${verifyResult.error}`}
              </div>
            ) : null}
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
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/20 px-3 py-1.5 text-[11px] text-muted-foreground">
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={includeSkillOnInstall}
                  onChange={(event) => setIncludeSkillOnInstall(event.target.checked)}
                />
                <span>写入 MCP 配置时自动同步 <code className="font-mono text-foreground">use-fairygui-maker</code> Skill（免去切页重复安装）</span>
              </label>
            </div>
            {sortedClients.map((client) => {
              const isReady = isClientReady(client)
              const needsSync = client.configured && !isReady
              const expanded = expandedSnippetId === client.id
              const pairedSkill = client.pairedSkillTargetId ? skillById[client.pairedSkillTargetId] : undefined
              const syncReasonLabel = !client.endpointMatches
                ? "端口需同步"
                : !client.tokenMatches
                  ? "令牌需同步"
                  : "配置需更新"
              return (
                <div key={client.id} className="rounded-lg border p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <Plug className={`size-3.5 shrink-0 ${isReady ? "text-emerald-400" : "text-blue-400"}`} aria-hidden="true" />
                      <span className="text-sm font-medium">{client.name}</span>
                      <Badge variant="outline" className="h-4 px-1.5 text-[10px]">{CATEGORY_LABELS[client.category]}</Badge>
                      {client.detected ? <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">已检测到</Badge> : null}
                      {isReady ? (
                        <Badge variant="secondary" className="h-4 border-emerald-500/40 bg-emerald-500/15 px-1.5 text-[10px] text-emerald-700 dark:text-emerald-300">已连接就绪</Badge>
                      ) : needsSync ? (
                        <Badge variant="outline" className="h-4 border-amber-500/50 bg-amber-500/15 px-1.5 text-[10px] text-amber-700 dark:text-amber-300">
                          {syncReasonLabel}
                        </Badge>
                      ) : null}
                      {pairedSkill ? (
                        <Badge
                          variant="outline"
                          className={`h-4 px-1.5 text-[10px] ${pairedSkill.upToDate ? "border-emerald-500/35 text-emerald-700 dark:text-emerald-300/90" : "text-muted-foreground"}`}
                        >
                          {pairedSkill.upToDate ? "Skill 最新" : pairedSkill.installed ? "Skill 待更新" : "未装 Skill"}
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
                        {busyKey === `install:${client.id}` ? "写入中…" : isReady ? "重新写入" : client.configured ? "同步更新" : includeSkillOnInstall && client.pairedSkillTargetId ? "一键接入" : "一键写入"}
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
                  {client.configIssue ? (
                    <p className="mt-1.5 flex items-center gap-1.5 rounded border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-800 dark:text-amber-200">
                      <TriangleAlert className="size-3.5 shrink-0 text-amber-400" aria-hidden="true" />
                      <span>{client.configIssue}</span>
                    </p>
                  ) : null}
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
                          className={`h-4 px-1.5 text-[10px] ${skill.upToDate ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "border-amber-500/50 bg-amber-500/15 text-amber-700 dark:text-amber-300"}`}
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

export function GameExportDialog({ open, onClose, summary, onSaveBeforeExport, onExported }: {
  open: boolean
  onClose: () => void
  summary: DesktopProjectSummary
  onSaveBeforeExport?: () => Promise<DesktopProjectSummary | null>
  onExported: (result: Extract<GameExportResult, { ok: true }>) => void
}) {
  const desktop = getDesktopApi()
  const [outputDir, setOutputDir] = useState(summary.exportProfile?.outputDir ?? "")
  const [targetType, setTargetType] = useState<GameExportTarget>(summary.exportProfile?.targetType ?? "project")
  const [onlyChanged, setOnlyChanged] = useState(true)
  const [exportOnSave, setExportOnSave] = useState(summary.exportProfile?.exportOnSave ?? false)
  const [generateCode, setGenerateCode] = useState(summary.exportProfile?.generateCode ?? false)
  const [codeOutputDir, setCodeOutputDir] = useState(summary.exportProfile?.codeOutputDir ?? "")
  const [codeNamespace, setCodeNamespace] = useState(summary.exportProfile?.codeNamespace ?? "")
  const [codeGetMemberByName, setCodeGetMemberByName] = useState(summary.exportProfile?.codeGetMemberByName ?? false)
  const [codeIgnoreNoname, setCodeIgnoreNoname] = useState(summary.exportProfile?.codeIgnoreNoname ?? false)
  const [busy, setBusy] = useState<"export" | "save-export" | null>(null)
  const [result, setResult] = useState<GameExportResult | null>(null)

  useEffect(() => {
    if (!open) return
    setOutputDir(summary.exportProfile?.outputDir ?? "")
    setTargetType(summary.exportProfile?.targetType ?? "project")
    setExportOnSave(summary.exportProfile?.exportOnSave ?? false)
    setGenerateCode(summary.exportProfile?.generateCode ?? false)
    setCodeOutputDir(summary.exportProfile?.codeOutputDir ?? "")
    setCodeNamespace(summary.exportProfile?.codeNamespace ?? "")
    setCodeGetMemberByName(summary.exportProfile?.codeGetMemberByName ?? false)
    setCodeIgnoreNoname(summary.exportProfile?.codeIgnoreNoname ?? false)
    setResult(null)
  }, [
    open,
    summary.exportProfile?.outputDir,
    summary.exportProfile?.targetType,
    summary.exportProfile?.exportOnSave,
    summary.exportProfile?.generateCode,
    summary.exportProfile?.codeOutputDir,
    summary.exportProfile?.codeNamespace,
    summary.exportProfile?.codeGetMemberByName,
    summary.exportProfile?.codeIgnoreNoname,
  ])

  const pickOutputDir = async () => {
    if (!desktop) return
    const picked = await desktop.pickDirectory({ title: "选择游戏工程 UI 导出目录", defaultPath: outputDir || undefined })
    if (picked) setOutputDir(picked)
  }

  const pickCodeOutputDir = async () => {
    if (!desktop) return
    const picked = await desktop.pickDirectory({ title: "选择客户端 UI 绑定代码输出目录", defaultPath: codeOutputDir || outputDir || undefined })
    if (picked) setCodeOutputDir(picked)
  }

  const runExportWithSummary = async (activeSummary: DesktopProjectSummary) => {
    if (!desktop || !outputDir.trim()) return
    const exported = await desktop.exportToGame({
      sessionId: activeSummary.session.sessionId,
      expectedRevision: activeSummary.session.revision,
      outputDir: outputDir.trim(),
      targetType,
      onlyChangedPackages: onlyChanged && activeSummary.changedPackages.length > 0,
      saveProfile: true,
      exportOnSave,
      generateCode,
      codeOutputDir: generateCode ? codeOutputDir.trim() : (codeOutputDir.trim() || undefined),
      codeNamespace: codeNamespace.trim() || undefined,
      codeGetMemberByName: generateCode ? codeGetMemberByName : undefined,
      codeIgnoreNoname: generateCode ? codeIgnoreNoname : undefined,
    })
    setResult(exported)
    if (exported.ok) onExported(exported)
  }

  const runExport = async () => {
    if (!desktop || !outputDir.trim()) return
    setBusy("export")
    setResult(null)
    try {
      await runExportWithSummary(summary)
    } finally {
      setBusy(null)
    }
  }

  const runSaveAndExport = async () => {
    if (!desktop || !outputDir.trim() || !onSaveBeforeExport) return
    setBusy("save-export")
    setResult(null)
    try {
      const savedSummary = await onSaveBeforeExport()
      if (!savedSummary) return
      await runExportWithSummary(savedSummary)
    } finally {
      setBusy(null)
    }
  }

  return (
    <NativeModal open={open} onClose={onClose} title="快捷导出 .fui 到游戏项目目录" subtitle="仅覆盖本次发布生成的 .fui 与图集文件，绝不清空目标目录，完整保留 Unity .meta 等原生文件。">
      <div className="space-y-4">
        {summary.session.dirty ? (
          <div role="alert" className="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-400" aria-hidden="true" />
            <span>
              {onSaveBeforeExport
                ? "当前工程存在未保存改动。可直接点击下方「保存并立即导出」，一键写入磁盘并同步导出最新 `.fui`。"
                : "当前工程存在未保存改动。请先点击顶栏「保存」后再导出，确保导出的 `.fui` 与磁盘版本一致。"}
            </span>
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

        <div className="space-y-3 rounded-lg border bg-muted/20 p-3">
          <label className="flex items-center gap-2 text-xs font-medium">
            <input type="checkbox" checked={generateCode} onChange={(event) => setGenerateCode(event.target.checked)} />
            <Code2 className="size-3.5 text-primary" aria-hidden="true" />
            <span>同步生成客户端强类型绑定代码（TS / C# / C++）</span>
          </label>
          {generateCode ? (
            <div className="space-y-2.5 pl-5">
              <div className="space-y-1">
                <label className="text-[11px] text-muted-foreground" htmlFor="export-code-output-dir">客户端代码输出目录（仅原子写入生成的 UI_* / *Binder 文件，保留手写代码与 .meta）</label>
                <div className="flex gap-2">
                  <input
                    id="export-code-output-dir"
                    value={codeOutputDir}
                    onChange={(event) => setCodeOutputDir(event.target.value)}
                    placeholder="例如：D:\GameClient\Assets\Scripts\UI\Gen"
                    className="h-8 min-w-0 flex-1 rounded-md border bg-background px-2.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                  <Button type="button" size="sm" variant="outline" onClick={() => void pickCodeOutputDir()}>
                    <FolderOpen className="size-3.5" />选择目录
                  </Button>
                </div>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-2">
                <label className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">命名空间 / 包前缀（可选，留空沿用工程设置）</span>
                  <input
                    value={codeNamespace}
                    onChange={(event) => setCodeNamespace(event.target.value)}
                    placeholder="例如：Game.UI"
                    className="h-8 w-full rounded-md border bg-background px-2.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                </label>
                <div className="flex flex-col justify-end gap-1.5 pb-0.5 text-[11px] text-muted-foreground">
                  <label className="flex items-center gap-1.5">
                    <input type="checkbox" checked={codeGetMemberByName} onChange={(event) => setCodeGetMemberByName(event.target.checked)} />
                    <span>按名称查找成员（GetChild）</span>
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input type="checkbox" checked={codeIgnoreNoname} onChange={(event) => setCodeIgnoreNoname(event.target.checked)} />
                    <span>忽略默认命名节点（n0/n1...）</span>
                  </label>
                </div>
              </div>
            </div>
          ) : null}
        </div>

        {result ? (
          result.ok ? (
            <div role="status" className="space-y-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-300">
                  <PackageCheck className="size-4" aria-hidden="true" />
                  导出完成：{result.exportedPackages.length} 个包，写入 {result.files.length} 个资源文件
                  {result.codeFiles ? ` + ${result.codeFiles.length} 个绑定代码文件` : ""}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button type="button" size="sm" variant="outline" onClick={() => void desktop?.openInFolder(result.outputDir)}>打开目录</Button>
                  {result.codeOutputDir ? (
                    <Button type="button" size="sm" variant="outline" onClick={() => void desktop?.openInFolder(result.codeOutputDir!)}>打开代码目录</Button>
                  ) : null}
                </div>
              </div>
              <ul className="max-h-32 space-y-1 overflow-y-auto text-[11px] text-muted-foreground">
                {result.files.map((file) => (
                  <li key={file.relativePath} className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono">{file.relativePath}</span>
                    <span className="shrink-0">{file.replaced ? "已更新" : "新增"} · {(file.size / 1024).toFixed(1)} KB</span>
                  </li>
                ))}
                {(result.codeFiles ?? []).map((file) => (
                  <li key={`code:${file.relativePath}`} className="flex items-center justify-between gap-2 text-emerald-800/90 dark:text-emerald-200/90">
                    <span className="truncate font-mono">[code] {file.relativePath}</span>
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
          {summary.session.dirty && onSaveBeforeExport ? (
            <Button type="button" onClick={() => void runSaveAndExport()} disabled={Boolean(busy) || !outputDir.trim() || (generateCode && !codeOutputDir.trim())}>
              {busy === "save-export" ? <RefreshCw className="size-4 animate-spin" /> : <Upload className="size-4" />}
              {busy === "save-export" ? "正在保存并导出…" : "保存并立即导出"}
            </Button>
          ) : (
            <Button type="button" onClick={() => void runExport()} disabled={Boolean(busy) || !outputDir.trim() || (generateCode && !codeOutputDir.trim()) || summary.session.dirty}>
              {busy === "export" ? <RefreshCw className="size-4 animate-spin" /> : <Upload className="size-4" />}
              {busy === "export" ? "正在导出…" : "立即导出到游戏目录"}
            </Button>
          )}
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
  const [debouncedFolderPath, setDebouncedFolderPath] = useState("/")
  const [replaceExisting, setReplaceExisting] = useState(true)
  const [skipDuplicates, setSkipDuplicates] = useState(false)
  const [preview, setPreview] = useState<SliceImportPreviewResult | null>(null)
  const [thumbUrls, setThumbUrls] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    if (!open) return
    const nextPkg = initialPackageId && summary.packages.some((pkg) => pkg.id === initialPackageId)
      ? initialPackageId
      : (summary.packages[0]?.id ?? "")
    setPackageId(nextPkg)
    setDebouncedFolderPath(folderPath)
    setError("")
  }, [open, initialPackageId, summary.packages])

  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      setDebouncedFolderPath(folderPath)
    }, 280)
    return () => window.clearTimeout(timer)
  }, [open, folderPath])

  useEffect(() => {
    if (!open || files.length === 0) {
      setThumbUrls([])
      return
    }
    const created = files.map((file) => {
      const ext = file.name.split(".").pop()?.toLowerCase()
      const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp" : "image/png"
      return URL.createObjectURL(new Blob([Uint8Array.from(file.bytes)], { type: mime }))
    })
    setThumbUrls(created)
    return () => {
      for (const url of created) URL.revokeObjectURL(url)
    }
  }, [open, files])

  useEffect(() => {
    if (!open || !desktop || !packageId || files.length === 0) return
    let cancelled = false
    setBusy(true)
    setError("")
    void desktop.previewSlices({
      sessionId: summary.session.sessionId,
      expectedRevision: summary.session.revision,
      packageId,
      folderPath: debouncedFolderPath,
      files,
    }).then((result) => {
      if (!cancelled) setPreview(result)
    }).catch((err) => {
      if (!cancelled) setError(err instanceof Error ? err.message : String(err))
    }).finally(() => {
      if (!cancelled) setBusy(false)
    })
    return () => { cancelled = true }
  }, [open, desktop, packageId, debouncedFolderPath, files, summary.session.sessionId, summary.session.revision])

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
            {preview.items.map((item, idx) => {
              const thumbSrc = thumbUrls[idx]
              return (
              <div key={`${item.name}:${idx}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  {thumbSrc ? (
                    <div
                      className="maker-checkerboard flex size-9 shrink-0 items-center justify-center overflow-hidden rounded border border-border"
                    >
                      <img src={thumbSrc} alt={item.name} className="max-h-full max-w-full object-contain" />
                    </div>
                  ) : null}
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
                </div>
                <Badge variant={item.action === "invalid" ? "destructive" : item.action === "replace" ? "secondary" : "outline"}>
                  {item.action === "invalid" ? "无效" : item.action === "replace" ? "同名替换" : "新增切图"}
                </Badge>
              </div>
              )
            })}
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
const IMAGE_GEN_PREFS_KEY = "fairygui-maker.desktop.image-gen.v1"

export type ImageGenProviderProfile = {
  model: string
  baseUrl: string
  reuseChatApiKey: boolean
  reuseFromChatProvider?: AgentProviderId
}

export type ImageGenPreferences = {
  enabled: boolean
  provider: ImageGenProviderId
  assetInsertMode: AssetInsertMode
  maxImagesPerTurn: number
  profiles: Partial<Record<ImageGenProviderId, ImageGenProviderProfile>>
}

export function loadImageGenPreferences(): ImageGenPreferences {
  try {
    const parsed = JSON.parse(localStorage.getItem(IMAGE_GEN_PREFS_KEY) ?? "null")
    if (parsed && typeof parsed === "object") {
      const provider: ImageGenProviderId = isImageGenProviderId(parsed.provider) ? parsed.provider : "openai"
      const assetInsertMode: AssetInsertMode = parsed.assetInsertMode === "confirm" ? "confirm" : "auto"
      const maxImagesRaw = Number(parsed.maxImagesPerTurn)
      const maxImagesPerTurn = Number.isFinite(maxImagesRaw) ? Math.max(1, Math.min(12, Math.round(maxImagesRaw))) : 6
      const profiles = (parsed.profiles && typeof parsed.profiles === "object")
        ? (parsed.profiles as Partial<Record<ImageGenProviderId, ImageGenProviderProfile>>)
        : {}
      return {
        enabled: parsed.enabled === true,
        provider,
        assetInsertMode,
        maxImagesPerTurn,
        profiles,
      }
    }
  } catch {
    // Ignore malformed preferences.
  }
  return {
    enabled: false,
    provider: "openai",
    assetInsertMode: "auto",
    maxImagesPerTurn: 6,
    profiles: {},
  }
}

export const IMAGE_GEN_PREFS_EVENT = "fairygui-maker:image-gen-prefs-changed"

export function saveImageGenPreferences(next: ImageGenPreferences): void {
  localStorage.setItem(IMAGE_GEN_PREFS_KEY, JSON.stringify(next))
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(IMAGE_GEN_PREFS_EVENT))
  }
}

export function resolveImageGenProfile(
  prefs: ImageGenPreferences,
  provider: ImageGenProviderId = prefs.provider,
): ImageGenProviderProfile {
  const preset = getImageGenProviderPreset(provider)
  const stored = prefs.profiles[provider]
  return {
    model: stored?.model ?? preset.defaultModel,
    baseUrl: stored?.baseUrl ?? preset.defaultBaseUrl,
    reuseChatApiKey: stored?.reuseChatApiKey ?? (preset.linkedChatProviders.length > 0),
    reuseFromChatProvider: stored?.reuseFromChatProvider ?? preset.linkedChatProviders[0],
  }
}

export function toDesktopImageGenClientConfig(
  prefs: ImageGenPreferences,
  byokPrefs?: ByokPreferences,
): DesktopImageGenClientConfig | null {
  if (!prefs.enabled) return null
  const profile = resolveImageGenProfile(prefs, prefs.provider)
  const preset = getImageGenProviderPreset(prefs.provider)
  const fallbackChatProvider = byokPrefs && preset.linkedChatProviders.includes(byokPrefs.provider)
    ? byokPrefs.provider
    : preset.linkedChatProviders[0]
  return {
    enabled: true,
    provider: prefs.provider,
    model: profile.model.trim() || preset.defaultModel,
    baseUrl: profile.baseUrl.trim() || undefined,
    reuseChatApiKey: profile.reuseChatApiKey,
    reuseFromChatProvider: profile.reuseFromChatProvider ?? fallbackChatProvider,
    maxImagesPerTurn: prefs.maxImagesPerTurn,
  }
}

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

export const BYOK_PREFS_EVENT = "fairygui-maker:byok-prefs-changed"

export function notifyByokPreferencesChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(BYOK_PREFS_EVENT))
  }
}

export function saveByokPreferences(next: ByokPreferences): void {
  localStorage.setItem(BYOK_PREFS_KEY, JSON.stringify(next))
  notifyByokPreferencesChanged()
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

export type SettingsTabId = "cloud" | "local" | "cli" | "image-gen" | "plugins" | "appearance" | "about"

const CLOUD_PROVIDERS = AGENT_PROVIDER_PRESETS.filter((p) => p.category !== "local")
const LOCAL_PROVIDERS = AGENT_PROVIDER_PRESETS.filter((p) => p.category === "local")

function tabForPreferences(prefs: ByokPreferences): SettingsTabId {
  if (isExternalCliEngineId(prefs.engine)) return "cli"
  return getAgentProviderPreset(prefs.provider).category === "local" ? "local" : "cloud"
}

export function SettingsDialog({ open, initialTab = null, onClose }: { open: boolean; initialTab?: SettingsTabId | null; onClose: () => void }) {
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
  const [imagePrefs, setImagePrefs] = useState<ImageGenPreferences>(loadImageGenPreferences)
  const [imageApiKeyDraft, setImageApiKeyDraft] = useState("")
  const [savedImageKeys, setSavedImageKeys] = useState<Partial<Record<ImageGenProviderId, boolean>>>({})
  const [testingImageConn, setTestingImageConn] = useState(false)
  const [imageTestResult, setImageTestResult] = useState<ImageConnectionTestResult | null>(null)
  const [status, setStatus] = useState("")
  const [externalClis, setExternalClis] = useState<ExternalCliEngineStatus[]>([])
  const [mcpClients, setMcpClients] = useState<McpClientStatus[]>([])
  const [syncingLinkedMcp, setSyncingLinkedMcp] = useState(false)
  const [detectingClis, setDetectingClis] = useState(false)
  const [testingConn, setTestingConn] = useState(false)
  const [testResult, setTestResult] = useState<AgentConnectionTestResult | null>(null)
  const [probingModels, setProbingModels] = useState(false)
  const [discoveredModels, setDiscoveredModels] = useState<Partial<Record<AgentProviderId, string[]>>>({})
  const [probeError, setProbeError] = useState("")
  const [appVersion, setAppVersion] = useState("")
  const [updateState, setUpdateState] = useState<DesktopUpdateStateSnapshot | null>(null)
  const [selectedAssetName, setSelectedAssetName] = useState("")
  const [installingUpdate, setInstallingUpdate] = useState(false)
  const [updateInstallNotice, setUpdateInstallNotice] = useState<{ tone: "ok" | "error"; message: string; gatekeeperCommand?: string } | null>(null)
  const [copiedGatekeeper, setCopiedGatekeeper] = useState(false)
  const [designPlugins, setDesignPlugins] = useState<DesignPluginPublicInfo[]>([])
  const [hasFigmaPat, setHasFigmaPat] = useState(false)
  const [figmaPatDraft, setFigmaPatDraft] = useState("")
  const [savingFigmaPat, setSavingFigmaPat] = useState(false)
  const [pendingUninstallPlugin, setPendingUninstallPlugin] = useState<DesignPluginPublicInfo | null>(null)
  const [uninstallingPlugin, setUninstallingPlugin] = useState(false)
  const [themePref, setThemePref] = useState<ThemePreference>(loadThemePreference)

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
  const linkedMcpStatus = selectedCliMeta.linkedMcpClientId
    ? mcpClients.find((c) => c.id === selectedCliMeta.linkedMcpClientId)
    : undefined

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
    const imageEntries = await Promise.all(
      IMAGE_GEN_PROVIDER_PRESETS.map(async (preset) => [
        preset.id,
        await desktop.getSecretStatus(`imageGen.${preset.id}.apiKey`).catch(() => false),
      ] as const),
    )
    setSavedImageKeys(Object.fromEntries(imageEntries))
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
    setThemePref(loadThemePreference())
    const syncTheme = () => setThemePref(loadThemePreference())
    window.addEventListener(THEME_PREFS_EVENT, syncTheme)
    const loaded = loadByokPreferences()
    setPrefs(loaded)
    setImagePrefs(loadImageGenPreferences())
    setImageApiKeyDraft("")
    setImageTestResult(null)
    const nextTab = initialTab ?? tabForPreferences(loaded)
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
    setFigmaPatDraft("")
    void refreshSavedKeyStatuses()
    void desktop.listDesignPlugins().then(setDesignPlugins).catch(() => setDesignPlugins([]))
    void desktop.getSecretStatus("plugin.figma.pat").then(setHasFigmaPat).catch(() => setHasFigmaPat(false))
    void desktop.getMcpClients().then(setMcpClients).catch(() => setMcpClients([]))
    void refreshExternalClis(loaded.cliProfiles)
    void desktop.getAppVersion().then(setAppVersion).catch(() => setAppVersion(""))
    void desktop.getUpdateState().then((snapshot) => {
      setUpdateState(snapshot)
      setSelectedAssetName((prev) => prev || snapshot.lastCheck?.matchedAsset?.name || "")
    }).catch(() => undefined)
    const unsubscribeUpdate = desktop.onUpdateStateChange((snapshot) => {
      setUpdateState(snapshot)
      setSelectedAssetName((prev) => {
        const list = snapshot.lastCheck?.availableAssets ?? []
        if (prev && list.some((item) => item.name === prev)) return prev
        return snapshot.lastCheck?.matchedAsset?.name ?? list[0]?.name ?? ""
      })
    })
    return () => {
      window.removeEventListener(THEME_PREFS_EVENT, syncTheme)
      unsubscribeUpdate()
    }
  }, [open, initialTab, desktop])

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
      saveByokPreferences(nextPrefs)
      if (desktop) {
        void desktop.syncImageGenConfig(toDesktopImageGenClientConfig(loadImageGenPreferences(), nextPrefs))
      }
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
      saveByokPreferences(nextPrefs)
      void refreshExternalClis(nextPrefs.cliProfiles)
      setStatus(
        activateCurrent
          ? `已切换协作引擎为 ${selectedCliMeta.name}。`
          : `已保存 ${selectedCliMeta.name} 的路径与模型覆写配置。`,
      )
      return
    }

    if (activeTab === "image-gen") {
      const imgProvider = imagePrefs.provider
      const imgProfile = resolveImageGenProfile(imagePrefs, imgProvider)
      const nextImgPrefs: ImageGenPreferences = {
        ...imagePrefs,
        profiles: {
          ...imagePrefs.profiles,
          [imgProvider]: imgProfile,
        },
      }
      if (desktop && imageApiKeyDraft.trim()) {
        try {
          await desktop.setSecret(`imageGen.${imgProvider}.apiKey`, imageApiKeyDraft.trim())
          setSavedImageKeys((prev) => ({ ...prev, [imgProvider]: true }))
          setImageApiKeyDraft("")
        } catch (err) {
          setStatus(err instanceof Error ? err.message : "生图 API Key 加密保存失败。")
          return
        }
      }
      setImagePrefs(nextImgPrefs)
      saveImageGenPreferences(nextImgPrefs)
      if (desktop) {
        void desktop.syncImageGenConfig(toDesktopImageGenClientConfig(nextImgPrefs, prefs))
      }
      const imgPreset = getImageGenProviderPreset(imgProvider)
      setStatus(
        nextImgPrefs.enabled
          ? `已保存并启用图像生成（${imgPreset.shortName} · ${imgProfile.model || imgPreset.defaultModel} · ${nextImgPrefs.assetInsertMode === "confirm" ? "先选再入" : "自动入包"}）。`
          : "已保存图像生成配置（当前为关闭状态，SVG 矢量切图仍可免配置使用）。",
      )
    }
  }

  const updateImageProfile = (providerId: ImageGenProviderId, patch: Partial<ImageGenProviderProfile>) => {
    setImagePrefs((prev) => {
      const base = resolveImageGenProfile(prev, providerId)
      return {
        ...prev,
        profiles: {
          ...prev.profiles,
          [providerId]: { ...base, ...patch },
        },
      }
    })
  }

  const testImageConnection = async () => {
    if (!desktop) return
    const imgProfile = resolveImageGenProfile(imagePrefs, imagePrefs.provider)
    setTestingImageConn(true)
    setImageTestResult(null)
    try {
      const res = await desktop.testImageGenConnection({
        provider: imagePrefs.provider,
        model: imgProfile.model.trim() || getImageGenProviderPreset(imagePrefs.provider).defaultModel,
        baseUrl: imgProfile.baseUrl.trim() || undefined,
        reuseChatApiKey: imgProfile.reuseChatApiKey,
        reuseFromChatProvider: imgProfile.reuseFromChatProvider,
        apiKeyOverride: imageApiKeyDraft.trim() || undefined,
      })
      setImageTestResult(res)
    } catch (err) {
      setImageTestResult({ ok: false, latencyMs: 0, error: err instanceof Error ? err.message : String(err) })
    } finally {
      setTestingImageConn(false)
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
    notifyByokPreferencesChanged()
    setStatus(`已清除 ${selectedPreset.name} 的加密 API Key。`)
  }

  const syncLinkedMcp = async (clientId: McpClientId) => {
    if (!desktop) return
    setSyncingLinkedMcp(true)
    setStatus("")
    try {
      const res = await desktop.installMcpClient(clientId, { includeSkill: true })
      setStatus(res.ok ? res.message : `同步失败：${res.error}`)
      const list = await desktop.getMcpClients().catch(() => [])
      setMcpClients(list)
    } finally {
      setSyncingLinkedMcp(false)
    }
  }

  const checkUpdates = async (channelOverride?: UpdateChannel) => {
    if (!desktop) return
    setUpdateInstallNotice(null)
    await desktop.checkForUpdates({ channel: channelOverride ?? updateState?.preferences.channel, ignoreSkip: true })
  }

  const updateChannelPref = async (channel: UpdateChannel) => {
    if (!desktop) return
    setUpdateInstallNotice(null)
    const next = await desktop.setUpdatePreferences({ channel })
    setUpdateState(next)
    await desktop.checkForUpdates({ channel, ignoreSkip: true })
  }

  const toggleAutoCheckPref = async (enabled: boolean) => {
    if (!desktop) return
    const next = await desktop.setUpdatePreferences({ autoCheckOnStartup: enabled })
    setUpdateState(next)
  }

  const toggleSkipVersion = async (version: string | null) => {
    if (!desktop) return
    const next = await desktop.setUpdatePreferences({ skippedVersion: version })
    setUpdateState(next)
  }

  const startDownloadUpdate = async () => {
    if (!desktop) return
    setUpdateInstallNotice(null)
    await desktop.downloadUpdate(selectedAssetName ? { assetName: selectedAssetName } : undefined)
  }

  const cancelDownloadUpdate = async () => {
    if (!desktop) return
    await desktop.cancelUpdateDownload()
  }

  const launchDownloadedUpdate = async () => {
    if (!desktop) return
    setInstallingUpdate(true)
    setUpdateInstallNotice(null)
    try {
      const res = await desktop.installDownloadedUpdate()
      if (res.ok) {
        setUpdateInstallNotice({
          tone: "ok",
          message: res.message,
          gatekeeperCommand: res.gatekeeperCommand,
        })
      } else {
        setUpdateInstallNotice({ tone: "error", message: res.error })
      }
    } finally {
      setInstallingUpdate(false)
    }
  }

  const copyGatekeeperCommand = (command: string) => {
    void navigator.clipboard?.writeText(command).then(() => {
      setCopiedGatekeeper(true)
      window.setTimeout(() => setCopiedGatekeeper(false), 1500)
    }).catch(() => undefined)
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
  const activeEngineTab = tabForPreferences(prefs)

  const activeTabHeader: Record<SettingsTabId, { title: string; subtitle: string }> = {
    cloud: {
      title: "云端 API 提供方",
      subtitle: "各提供方独立保留模型、地址与系统加密密钥，切换引擎不丢失原有配置。",
    },
    local: {
      title: "本地离线模型",
      subtitle: "连接 Ollama、LM Studio、vLLM 等本机或局域网服务，支持免密钥自动探测可用模型。",
    },
    cli: {
      title: "本机 CLI 引擎",
      subtitle: "调用本机已安装的外部编码代理 CLI 协作，并自动保持 MCP 端口与 Skill 同步。",
    },
    "image-gen": {
      title: "AI 图像生成",
      subtitle: "几何底板、按钮与扁平图标默认内置 SVG 免密钥生成；启用后可额外生成位图氛围图与拟物图标。",
    },
    plugins: {
      title: "设计源插件与凭据",
      subtitle: "管理本地 PSD / Figma 解析插件（子进程隔离运行），以及可选的 Figma 官方链接直连令牌。",
    },
    appearance: {
      title: "外观主题",
      subtitle: "切换桌面工作台、弹窗与画板背景的深浅色主题，并同步操作系统标题栏与原生菜单外观。",
    },
    about: {
      title: "应用与更新",
      subtitle: "查看当前桌面端版本、检查在线更新，以及本地密钥加密存储说明。",
    },
  }

  const navGroups: Array<{
    title: string
    items: Array<{
      id: SettingsTabId
      label: string
      Icon: typeof Cloud
      badge?: string
      activeDot?: boolean
    }>
  }> = [
    {
      title: "AI 对话引擎",
      items: [
        { id: "cloud", label: "云端 API", Icon: Cloud, badge: String(CLOUD_PROVIDERS.length), activeDot: activeEngineTab === "cloud" },
        { id: "local", label: "本地模型", Icon: Cpu, badge: String(LOCAL_PROVIDERS.length), activeDot: activeEngineTab === "local" },
        { id: "cli", label: "本机 CLI", Icon: Terminal, badge: `${availableCliCount}/${EXTERNAL_CLI_CATALOG.length}`, activeDot: activeEngineTab === "cli" },
      ],
    },
    {
      title: "创作与扩展",
      items: [
        { id: "image-gen", label: "图像生成", Icon: ImagePlus, badge: imagePrefs.enabled ? "已开" : "未开", activeDot: imagePrefs.enabled },
        { id: "plugins", label: "设计源插件", Icon: Plug, badge: String(designPlugins.length) },
      ],
    },
    {
      title: "通用偏好",
      items: [
        { id: "appearance", label: "外观主题", Icon: Palette, badge: themePreferenceLabel(themePref) },
        {
          id: "about",
          label: "应用与更新",
          Icon: Info,
          badge: updateState?.lastCheck?.status === "update-available" && !updateState.lastCheck.skipped
            ? `v${updateState.lastCheck.latestVersion}`
            : (appVersion ? `v${appVersion}` : undefined),
          activeDot: Boolean(updateState?.lastCheck?.status === "update-available" && !updateState.lastCheck.skipped),
        },
      ],
    },
  ]

  const currentTabMeta = activeTabHeader[activeTab]

  return (
    <NativeModal
      open={open}
      onClose={onClose}
      title="桌面端设置"
      widthClass="max-w-5xl"
      bare
    >
      <div className="flex h-[min(84vh,720px)] max-h-[88vh] flex-col overflow-hidden md:flex-row">
        {/* Left Grouped Settings Navigation Sidebar */}
        <aside className="flex shrink-0 flex-col border-b bg-sidebar/95 md:w-56 md:border-r md:border-b-0">
          <div className="flex items-center justify-between gap-2 px-4 pt-4 pb-3">
            <div>
              <p className="font-heading text-sm font-semibold tracking-tight text-foreground">设置</p>
              <p className="text-[11px] text-muted-foreground">FairyGUI Maker</p>
            </div>
            <Button type="button" variant="ghost" size="icon" className="size-7 md:hidden" aria-label="关闭弹窗" onClick={onClose}>
              <X className="size-4" />
            </Button>
          </div>

          <nav
            role="tablist"
            aria-label="设置分类"
            aria-orientation="vertical"
            className="flex gap-2 overflow-x-auto px-3 pb-3 md:min-h-0 md:flex-1 md:flex-col md:gap-4 md:overflow-x-visible md:overflow-y-auto md:px-2.5 md:pb-3"
          >
            {navGroups.map((group) => (
              <div key={group.title} className="flex shrink-0 items-center gap-1 md:block md:space-y-1">
                <p className="hidden px-2.5 pb-0.5 text-[10px] font-semibold tracking-wider text-muted-foreground/80 uppercase md:block">
                  {group.title}
                </p>
                {group.items.map(({ id, label, Icon, badge, activeDot }) => {
                  const selected = activeTab === id
                  return (
                    <button
                      key={id}
                      role="tab"
                      type="button"
                      aria-selected={selected}
                      onClick={() => setActiveTab(id)}
                      className={`flex shrink-0 items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium transition-colors md:w-full ${
                        selected
                          ? "bg-accent text-accent-foreground shadow-xs"
                          : "text-muted-foreground hover:bg-accent/55 hover:text-foreground"
                      }`}
                    >
                      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                      <span className="truncate">{label}</span>
                      <span className="ml-auto flex shrink-0 items-center gap-1.5">
                        {activeDot ? (
                          <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
                        ) : null}
                        {badge ? (
                          <span className="rounded bg-muted/80 px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                            {badge}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  )
                })}
              </div>
            ))}
          </nav>

          {/* Compact Active Chat Engine Status Card */}
          <div className="hidden border-t p-3 md:block">
            <button
              type="button"
              onClick={() => setActiveTab(activeEngineTab)}
              title="点击跳转到当前生效的对话引擎配置"
              className="w-full rounded-lg border bg-card/85 p-2.5 text-left transition-colors hover:border-foreground/25 hover:bg-accent/40"
            >
              <div className="flex items-center justify-between gap-1.5 text-[10px]">
                <span className="flex items-center gap-1.5 font-medium text-muted-foreground">
                  <span className={`size-1.5 shrink-0 rounded-full ${activeEngineSummary.ready ? "bg-emerald-500" : "bg-amber-400"}`} aria-hidden="true" />
                  当前对话引擎
                </span>
                <span className={activeEngineSummary.ready ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-300"}>
                  {activeEngineSummary.ready ? "已就绪" : "待配置"}
                </span>
              </div>
              <p className="mt-1 truncate text-xs font-medium text-foreground">{activeEngineSummary.detail}</p>
              <p className="mt-0.5 text-[10px] text-muted-foreground">{activeEngineSummary.categoryLabel}</p>
            </button>
          </div>
        </aside>

        {/* Right Detail Pane: Sticky Header + Spacious Scroll Body + Sticky Footer */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-card">
          <div className="flex shrink-0 items-start justify-between gap-4 border-b px-6 py-4">
            <div className="min-w-0">
              <h2 className="font-heading text-base font-semibold text-foreground">{currentTabMeta.title}</h2>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{currentTabMeta.subtitle}</p>
            </div>
            <Button type="button" variant="ghost" size="icon" className="hidden size-8 shrink-0 md:inline-flex" aria-label="关闭弹窗" onClick={onClose}>
              <X className="size-4" />
            </Button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
            {/* Tab 1 & 2: Cloud BYOK / Local Models (Master-Detail Layout) */}
            {(activeTab === "cloud" || activeTab === "local") ? (
              <div className="grid gap-4 lg:grid-cols-[224px_minmax(0,1fr)]">
                {/* Left Provider List */}
                <div className="flex flex-col rounded-xl border bg-muted/20 p-2.5">
                  {activeTab === "cloud" ? (
                    <div className="relative mb-2.5">
                      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                      <input
                        value={cloudQuery}
                        onChange={(event) => setCloudQuery(event.target.value)}
                        placeholder="筛选云端提供方…"
                        aria-label="筛选云端提供方"
                        className="h-8 w-full rounded-md border bg-background pr-2.5 pl-8 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      />
                    </div>
                  ) : (
                    <div className="mb-2.5 flex items-center justify-between px-1.5 text-[11px] text-muted-foreground">
                      <span>离线 / 局域网运行时</span>
                      <Badge variant="outline" className="h-4 px-1.5 text-[9px]">免密钥</Badge>
                    </div>
                  )}

                  <div className="max-h-[430px] space-y-1 overflow-y-auto pr-0.5">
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
                          className={`w-full rounded-lg border px-2.5 py-2 text-left transition-colors ${isSelected ? "border-primary bg-primary/10 text-foreground shadow-2xs" : "border-transparent text-muted-foreground hover:bg-accent/70 hover:text-foreground"}`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate text-xs font-medium">{item.shortName}</span>
                            <div className="flex shrink-0 items-center gap-1">
                              {isActive ? (
                                <span className="rounded bg-emerald-500/20 px-1 py-0.5 text-[9px] font-medium text-emerald-700 dark:text-emerald-300">使用中</span>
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
                <div className="space-y-4 rounded-xl border bg-background/50 p-5">
                  <div className="border-b pb-3.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-foreground">{selectedPreset.name}</h3>
                      <Badge variant="outline" className="h-5 px-2 text-[10px]">
                        {selectedPreset.visionTransport === "native" ? "原生视觉" : "桥接视觉"}
                      </Badge>
                      {!selectedPreset.requiresApiKey ? (
                        <Badge variant="secondary" className="h-5 px-2 text-[10px]">免 API Key</Badge>
                      ) : null}
                      {isViewingActiveTarget ? (
                        <Badge variant="secondary" className="h-5 border-emerald-500/40 bg-emerald-500/15 px-2 text-[10px] text-emerald-700 dark:text-emerald-300">当前生效</Badge>
                      ) : null}
                    </div>
                    <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{selectedPreset.note}</p>
                  </div>

                  {activeTab === "local" ? (
                    <div className="space-y-4">
                      {/* Local Model Primary Flow: Base URL + Discover Models + Model ID */}
                      <div className="space-y-1.5">
                        <label className="text-xs font-medium text-foreground/85" htmlFor="local-base-url">
                          服务地址 (Base URL)
                        </label>
                        <div className="flex gap-2">
                          <input
                            id="local-base-url"
                            value={currentForm.baseUrl}
                            onChange={(event) => updateProviderForm(selectedProvider, { baseUrl: event.target.value })}
                            placeholder={selectedPreset.baseUrlPlaceholder}
                            className="h-9 min-w-0 flex-1 rounded-md border bg-background px-3 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          />
                          <Button type="button" variant="outline" className="h-9 shrink-0 px-3 text-xs" disabled={probingModels} onClick={() => void probeModels()}>
                            <RefreshCw className={`size-3.5 ${probingModels ? "animate-spin" : ""}`} />
                            {probingModels ? "探测中…" : "探测模型"}
                          </Button>
                        </div>
                        {probeError ? <p role="alert" className="text-[11px] text-amber-700 dark:text-amber-300">{probeError}</p> : null}
                      </div>

                      <div className="space-y-1.5">
                        <label className="text-xs font-medium text-foreground/85" htmlFor="local-model-id">
                          模型 ID
                        </label>
                        <div className="flex gap-2">
                          <input
                            id="local-model-id"
                            value={currentForm.model}
                            onChange={(event) => updateProviderForm(selectedProvider, { model: event.target.value })}
                            placeholder={selectedPreset.modelPlaceholder}
                            className="h-9 min-w-0 flex-1 rounded-md border bg-background px-3 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          />
                          <Button type="button" variant="outline" className="h-9 shrink-0 px-3 text-xs" disabled={testingConn} onClick={() => void testConnection()}>
                            {testingConn ? <RefreshCw className="size-3.5 animate-spin" /> : <Wifi className="size-3.5" />}
                            {testingConn ? "测试中…" : "测试连接"}
                          </Button>
                        </div>
                      </div>

                      {quickPickModels.length > 0 ? (
                        <div className="space-y-1.5">
                          <span className="text-[11px] text-muted-foreground">
                            {probedModelList.length > 0 ? `已探测到 ${probedModelList.length} 个本机模型（点击选用）：` : "常用模型快捷选择："}
                          </span>
                          <div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto text-[11px]">
                            {quickPickModels.map((modelName) => (
                              <button
                                key={modelName}
                                type="button"
                                onClick={() => updateProviderForm(selectedProvider, { model: modelName })}
                                className={`rounded-md border px-2 py-0.5 font-mono transition-colors ${currentForm.model === modelName ? "border-primary bg-primary/15 text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"}`}
                              >
                                {modelName}
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : null}

                      <div className="space-y-3 rounded-lg border bg-muted/20 p-3.5">
                        <label className="flex cursor-pointer items-center gap-2 text-xs">
                          <input
                            type="checkbox"
                            checked={currentForm.visionEnabled}
                            onChange={(event) => updateProviderForm(selectedProvider, { visionEnabled: event.target.checked })}
                          />
                          <span>启用画布视觉自检（仅视觉多模态模型如 Qwen-VL / Llama-Vision 开启）</span>
                        </label>

                        <details className="border-t pt-2.5 text-xs">
                          <summary className="cursor-pointer select-none text-[11px] text-muted-foreground hover:text-foreground">
                            可选访问令牌（大多数本机服务无需填写{hasSavedKey ? " · 已保存" : ""}）
                          </summary>
                          <div className="mt-2.5 space-y-1.5">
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
                              className="h-8 w-full rounded-md border bg-background px-2.5 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
                            />
                          </div>
                        </details>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-4">
                      {/* Cloud BYOK Form */}
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <label className="text-xs font-medium text-foreground/85" htmlFor="byok-api-key">
                            API Key {!selectedPreset.requiresApiKey ? "（内网免鉴权可留空）" : ""}
                          </label>
                          {hasSavedKey ? (
                            <div className="flex items-center gap-2 text-[11px] text-emerald-700 dark:text-emerald-400">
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
                            className="h-9 min-w-0 flex-1 rounded-md border bg-background px-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          />
                          <Button type="button" variant="outline" className="h-9 shrink-0 px-3 text-xs" disabled={testingConn} onClick={() => void testConnection()}>
                            {testingConn ? <RefreshCw className="size-3.5 animate-spin" /> : <Wifi className="size-3.5" />}
                            {testingConn ? "测试中…" : "测试连接"}
                          </Button>
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <label className="text-xs font-medium text-foreground/85" htmlFor="cloud-model-id">模型 ID</label>
                        <input
                          id="cloud-model-id"
                          value={currentForm.model}
                          onChange={(event) => updateProviderForm(selectedProvider, { model: event.target.value })}
                          placeholder={selectedPreset.modelPlaceholder}
                          className="h-9 w-full rounded-md border bg-background px-3 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        />
                        {quickPickModels.length > 0 ? (
                          <div className="flex max-h-24 flex-wrap items-center gap-1.5 overflow-y-auto pt-1 text-[11px]">
                            <span className="text-muted-foreground">{probedModelList.length > 0 ? "已探测：" : "推荐模型："}</span>
                            {quickPickModels.map((modelName) => (
                              <button
                                key={modelName}
                                type="button"
                                onClick={() => updateProviderForm(selectedProvider, { model: modelName })}
                                className={`rounded-md border px-2 py-0.5 font-mono transition-colors ${currentForm.model === modelName ? "border-primary bg-primary/15 text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"}`}
                              >
                                {modelName}
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </div>

                      <div className="space-y-1.5">
                        <label className="text-xs font-medium text-foreground/85" htmlFor="cloud-base-url">
                          Base URL {selectedPreset.category === "official" ? "（可选中转）" : selectedPreset.id === "openai-compatible" ? "（必填）" : "（可覆盖）"}
                        </label>
                        <div className="flex gap-2">
                          <input
                            id="cloud-base-url"
                            value={currentForm.baseUrl}
                            onChange={(event) => updateProviderForm(selectedProvider, { baseUrl: event.target.value })}
                            placeholder={selectedPreset.baseUrlPlaceholder}
                            className="h-9 min-w-0 flex-1 rounded-md border bg-background px-3 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          />
                          {selectedPreset.sdk === "openai-compatible" ? (
                            <Button
                              type="button"
                              variant="outline"
                              className="h-9 shrink-0 px-3 text-xs"
                              title="从网关 GET /models 探测模型列表"
                              disabled={probingModels}
                              onClick={() => void probeModels()}
                            >
                              <RefreshCw className={`size-3.5 ${probingModels ? "animate-spin" : ""}`} />
                              探测模型
                            </Button>
                          ) : null}
                        </div>
                        {probeError ? <p role="alert" className="text-[11px] text-amber-700 dark:text-amber-300">{probeError}</p> : null}
                      </div>

                      <div className="rounded-lg border bg-muted/20 p-3.5">
                        <label className="flex cursor-pointer items-center gap-2 text-xs">
                          <input
                            type="checkbox"
                            checked={currentForm.visionEnabled}
                            onChange={(event) => updateProviderForm(selectedProvider, { visionEnabled: event.target.checked })}
                          />
                          <span>
                            启用画布视觉自检（{selectedPreset.visionTransport === "native" ? "原生多模态工具结果" : "视觉消息桥接模式"}；纯文本模型可关闭）
                          </span>
                        </label>
                      </div>
                    </div>
                  )}

                  {testResult ? (
                    <div
                      role="status"
                      className={`rounded-lg border px-3 py-2 text-xs ${testResult.ok ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "border-destructive/40 bg-destructive/10 text-destructive"}`}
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
              <div className="grid gap-4 lg:grid-cols-[224px_minmax(0,1fr)]">
                <div className="flex flex-col rounded-xl border bg-muted/20 p-2.5">
                  <div className="mb-2.5 flex items-center justify-between px-1.5 text-[11px] text-muted-foreground">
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
                  <div className="max-h-[430px] space-y-1 overflow-y-auto pr-0.5">
                    {EXTERNAL_CLI_CATALOG.map((cli) => {
                      const info = externalClis.find((c) => c.id === cli.id)
                      const isSelected = editingCliId === cli.id
                      const isActive = prefs.engine === cli.id
                      return (
                        <button
                          key={cli.id}
                          type="button"
                          onClick={() => setEditingCliId(cli.id)}
                          className={`w-full rounded-lg border px-2.5 py-2 text-left transition-colors ${isSelected ? "border-primary bg-primary/10 text-foreground shadow-2xs" : "border-transparent text-muted-foreground hover:bg-accent/70 hover:text-foreground"}`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="flex items-center gap-1.5 truncate text-xs font-medium">
                              <Terminal className="size-3 shrink-0" aria-hidden="true" />
                              <span className="truncate">{cli.shortName}</span>
                            </span>
                            <div className="flex shrink-0 items-center gap-1">
                              {isActive ? (
                                <span className="rounded bg-emerald-500/20 px-1 py-0.5 text-[9px] font-medium text-emerald-700 dark:text-emerald-300">使用中</span>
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

                <div className="space-y-4 rounded-xl border bg-background/50 p-5">
                  <div className="space-y-1.5 border-b pb-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold">{selectedCliMeta.name}</h3>
                        {isViewingActiveTarget ? (
                          <Badge variant="secondary" className="h-5 border-emerald-500/40 bg-emerald-500/15 px-2 text-[10px] text-emerald-700 dark:text-emerald-300">当前生效</Badge>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline" className="h-5 px-2 text-[10px]">
                          {selectedCliMeta.supportsDynamicMcp ? "动态注入 MCP" : "复用外部 MCP 配置"}
                        </Badge>
                        {selectedCliMeta.supportsResume ? (
                          <Badge variant="outline" className="h-5 px-2 text-[10px]">多轮续接</Badge>
                        ) : null}
                      </div>
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">{selectedCliMeta.note}</p>
                  </div>

                  <div className={`rounded-lg border px-3.5 py-2.5 text-xs ${selectedCliStatus?.available ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200" : "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-200"}`}>
                    {selectedCliStatus?.available ? (
                      <p className="truncate font-mono text-[11px]">
                        已就绪：{selectedCliStatus.resolvedCommand ?? selectedCliStatus.command}
                        {selectedCliStatus.version ? ` (${selectedCliStatus.version})` : ""}
                      </p>
                    ) : (
                      <p className="text-[11px] leading-relaxed">
                        当前 PATH 中未检测到 `{selectedCliStatus?.command ?? selectedCliMeta.defaultCommand}`，请先安装对应 CLI 或在下方指定可执行路径。
                      </p>
                    )}
                  </div>

                  {!selectedCliMeta.supportsDynamicMcp && selectedCliMeta.linkedMcpClientId ? (() => {
                    const linkedId = selectedCliMeta.linkedMcpClientId as McpClientId
                    const mcpReady = Boolean(linkedMcpStatus?.configured && linkedMcpStatus.endpointMatches && linkedMcpStatus.tokenMatches && linkedMcpStatus.configMatches)
                    return (
                      <div className={`rounded-lg border px-3.5 py-3 text-xs ${mcpReady ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200" : "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200"}`}>
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <p className="font-medium">
                              {mcpReady
                                ? `关联 MCP 配置已同步（${linkedMcpStatus?.name ?? linkedId}）`
                                : !linkedMcpStatus?.configured
                                  ? `尚未写入 ${linkedMcpStatus?.name ?? linkedId} MCP 配置`
                                  : !linkedMcpStatus.endpointMatches
                                    ? "关联 MCP 端口已变动，需同步"
                                    : !linkedMcpStatus.tokenMatches
                                      ? "关联 MCP 令牌已变动，需同步"
                                      : "关联 MCP 工具规则已更新，需同步"}
                            </p>
                            <p className="mt-1 text-[11px] opacity-85">
                              {linkedMcpStatus?.configIssue
                                ?? (mcpReady
                                  ? "发送对话前若端口、令牌或工具配置有变动也会自动同步。"
                                  : "点击右侧即可一键写入 MCP 配置并同步 Skill（发起对话时也会自动补齐）。")}
                            </p>
                          </div>
                          <Button
                            type="button"
                            size="sm"
                            variant={mcpReady ? "outline" : "default"}
                            className="h-8 shrink-0 px-3 text-xs"
                            disabled={syncingLinkedMcp}
                            onClick={() => void syncLinkedMcp(linkedId)}
                          >
                            <RefreshCw className={`size-3.5 ${syncingLinkedMcp ? "animate-spin" : ""}`} />
                            {syncingLinkedMcp ? "同步中…" : mcpReady ? "重新同步" : "一键写入 MCP + Skill"}
                          </Button>
                        </div>
                      </div>
                    )
                  })() : null}

                  <div className="space-y-4">
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-foreground/85">可选模型覆盖（--model）</span>
                      <input
                        value={selectedCliProfile.model}
                        onChange={(event) => updateCliProfile(editingCliId, { model: event.target.value })}
                        placeholder={selectedCliMeta.modelPlaceholder}
                        className="h-9 w-full rounded-md border bg-background px-3 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      />
                    </label>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-foreground/85">自定义可执行路径（可选）</span>
                      <input
                        value={selectedCliProfile.command}
                        onChange={(event) => updateCliProfile(editingCliId, { command: event.target.value })}
                        placeholder={`留空自动查找 ${selectedCliMeta.commands.join(" / ")}`}
                        className="h-9 w-full rounded-md border bg-background px-3 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      />
                    </label>
                  </div>
                </div>
              </div>
            ) : activeTab === "image-gen" ? (() => {
              const activeImgPreset = getImageGenProviderPreset(imagePrefs.provider)
              const activeImgProfile = resolveImageGenProfile(imagePrefs, imagePrefs.provider)
              const linkedChatProvider = activeImgProfile.reuseFromChatProvider ?? activeImgPreset.linkedChatProviders[0]
              const linkedChatHasKey = linkedChatProvider ? Boolean(savedKeys[linkedChatProvider]) : false
              const hasDedicatedKey = Boolean(savedImageKeys[imagePrefs.provider])
              return (
                <div className="space-y-5 text-xs">
                  {/* Section 1: Master Switch + Provider Cards */}
                  <section className="space-y-3 rounded-xl border bg-background/50 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h3 className="text-sm font-semibold text-foreground">AI 位图素材生成</h3>
                        <p className="mt-0.5 text-[11px] text-muted-foreground">
                          适用于 Banner、角色氛围图与拟物道具图标；基础几何底板仍走零成本内置 SVG。
                        </p>
                      </div>
                      <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border bg-card px-3 py-1.5 text-xs font-medium shadow-2xs">
                        <input
                          type="checkbox"
                          checked={imagePrefs.enabled}
                          onChange={(event) => setImagePrefs((prev) => ({ ...prev, enabled: event.target.checked }))}
                        />
                        <span>{imagePrefs.enabled ? "已启用" : "未启用"}</span>
                      </label>
                    </div>

                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                      {IMAGE_GEN_PROVIDER_PRESETS.map((preset) => {
                        const selected = imagePrefs.provider === preset.id
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => {
                              setImagePrefs((prev) => ({ ...prev, provider: preset.id }))
                              setImageApiKeyDraft("")
                              setImageTestResult(null)
                            }}
                            className={`rounded-xl border p-3 text-left transition ${
                              selected
                                ? "border-primary bg-primary/8 text-foreground ring-1 ring-primary/30"
                                : "border-border bg-card/70 text-muted-foreground hover:border-foreground/25 hover:bg-accent/40"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="font-semibold text-foreground">{preset.name}</span>
                              {preset.supportsNativeTransparency ? (
                                <Badge variant="secondary" className="h-4 px-1.5 text-[9px] text-emerald-700 dark:text-emerald-300">原生透明</Badge>
                              ) : null}
                            </div>
                            <p className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">{preset.note}</p>
                          </button>
                        )
                      })}
                    </div>
                  </section>

                  {/* Section 2: Model, Endpoint & Credentials */}
                  <section className="space-y-4 rounded-xl border bg-background/50 p-4">
                    <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">模型与鉴权</h3>
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <label className="block space-y-1.5">
                        <span className="text-xs font-medium text-foreground/85">图像模型 ID</span>
                        <input
                          value={activeImgProfile.model}
                          onChange={(event) => updateImageProfile(imagePrefs.provider, { model: event.target.value })}
                          placeholder={activeImgPreset.modelPlaceholder}
                          className="h-9 w-full rounded-md border bg-background px-3 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        />
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {activeImgPreset.suggestedModels.map((candidate) => (
                            <button
                              key={candidate}
                              type="button"
                              onClick={() => updateImageProfile(imagePrefs.provider, { model: candidate })}
                              className={`rounded-md border px-2 py-0.5 font-mono text-[10px] transition-colors ${
                                activeImgProfile.model === candidate
                                  ? "border-primary bg-primary/15 text-foreground"
                                  : "bg-muted/40 text-muted-foreground hover:text-foreground"
                              }`}
                            >
                              {candidate}
                            </button>
                          ))}
                        </div>
                      </label>

                      <label className="block space-y-1.5">
                        <span className="text-xs font-medium text-foreground/85">
                          Base URL {imagePrefs.provider === "openai-compatible" ? "（必填）" : "（可选中转）"}
                        </span>
                        <input
                          value={activeImgProfile.baseUrl}
                          onChange={(event) => updateImageProfile(imagePrefs.provider, { baseUrl: event.target.value })}
                          placeholder={activeImgPreset.baseUrlPlaceholder}
                          className="h-9 w-full rounded-md border bg-background px-3 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        />
                      </label>
                    </div>

                    <div className="space-y-2.5 rounded-lg border bg-muted/20 p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium">
                          <input
                            type="checkbox"
                            checked={activeImgProfile.reuseChatApiKey}
                            onChange={(event) => updateImageProfile(imagePrefs.provider, { reuseChatApiKey: event.target.checked })}
                          />
                          <span>沿用对话模型 API Key（免重复配置）</span>
                        </label>
                        {activeImgProfile.reuseChatApiKey && activeImgPreset.linkedChatProviders.length > 0 ? (
                          <div className="flex items-center gap-1.5">
                            <select
                              aria-label="选择沿用的对话模型密钥来源"
                              value={linkedChatProvider ?? ""}
                              onChange={(event) => updateImageProfile(imagePrefs.provider, { reuseFromChatProvider: event.target.value as AgentProviderId })}
                              className="h-7 rounded-md border bg-background px-2 text-[11px]"
                            >
                              {activeImgPreset.linkedChatProviders.map((cid) => (
                                <option key={cid} value={cid}>
                                  {getAgentProviderPreset(cid).name} {savedKeys[cid] ? "（已存密钥）" : "（未配置）"}
                                </option>
                              ))}
                            </select>
                            <Badge variant={linkedChatHasKey ? "secondary" : "outline"} className="text-[10px]">
                              {linkedChatHasKey ? "可复用" : "未存密钥"}
                            </Badge>
                          </div>
                        ) : null}
                      </div>

                      {!activeImgProfile.reuseChatApiKey ? (
                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          <input
                            type="password"
                            value={imageApiKeyDraft}
                            onChange={(event) => setImageApiKeyDraft(event.target.value)}
                            placeholder={hasDedicatedKey ? "已加密保存独立密钥（留空保持不变，输入新值可覆盖）" : "输入生图专用 API Key（经 OS 安全存储加密）"}
                            className="h-8 min-w-0 flex-1 rounded-md border bg-background px-2.5 font-mono text-xs"
                          />
                          {hasDedicatedKey ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-8 px-2.5 text-[11px] text-destructive"
                              onClick={async () => {
                                if (!desktop) return
                                await desktop.deleteSecret(`imageGen.${imagePrefs.provider}.apiKey`)
                                setSavedImageKeys((prev) => ({ ...prev, [imagePrefs.provider]: false }))
                                setStatus(`已清除 ${activeImgPreset.name} 的独立密钥。`)
                              }}
                            >
                              清除密钥
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </section>

                  {/* Section 3: Insert Policy & Connectivity */}
                  <section className="space-y-4 rounded-xl border bg-background/50 p-4">
                    <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">入包策略与连通性</h3>
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <span className="text-xs font-medium text-foreground/85">默认素材入包模式（右栏也可随时切换）</span>
                        <div className="grid grid-cols-2 gap-2">
                          {([
                            { id: "auto", label: "全自动入包", desc: "直出草稿，支持单轮回退" },
                            { id: "confirm", label: "先选再入", desc: "右栏确认卡挑图 / 重抽" },
                          ] as const).map((mode) => (
                            <button
                              key={mode.id}
                              type="button"
                              onClick={() => setImagePrefs((prev) => ({ ...prev, assetInsertMode: mode.id }))}
                              className={`rounded-lg border px-3 py-2 text-left transition-colors ${
                                imagePrefs.assetInsertMode === mode.id
                                  ? "border-primary bg-primary/10 text-foreground"
                                  : "border-border bg-card/70 text-muted-foreground hover:text-foreground"
                              }`}
                            >
                              <div className="font-medium">{mode.label}</div>
                              <div className="mt-0.5 text-[10px] text-muted-foreground">{mode.desc}</div>
                            </button>
                          ))}
                        </div>
                      </div>

                      <label className="block space-y-1.5">
                        <span className="text-xs font-medium text-foreground/85">单轮生图上限（1–12 张）</span>
                        <input
                          type="number"
                          min={1}
                          max={12}
                          value={imagePrefs.maxImagesPerTurn}
                          onChange={(event) => {
                            const val = Number(event.target.value)
                            if (Number.isFinite(val)) {
                              setImagePrefs((prev) => ({ ...prev, maxImagesPerTurn: Math.max(1, Math.min(12, Math.round(val))) }))
                            }
                          }}
                          className="h-9 w-full rounded-md border bg-background px-3 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        />
                        <p className="text-[11px] text-muted-foreground">生成图默认落入目标包 `/ai_generated/`，不污染正式美术目录。</p>
                      </label>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
                      <Button type="button" size="sm" variant="outline" className="h-8 px-3 text-xs" disabled={testingImageConn} onClick={() => void testImageConnection()}>
                        <Wifi className="size-3.5" />{testingImageConn ? "检测中…" : "测试生图连通性"}
                      </Button>
                      {imageTestResult ? (
                        <span className={`text-xs ${imageTestResult.ok ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}`}>
                          {imageTestResult.ok
                            ? `✓ ${imageTestResult.message} (${imageTestResult.latencyMs}ms)`
                            : `✗ ${imageTestResult.error}`}
                        </span>
                      ) : null}
                    </div>
                  </section>
                </div>
              )
            })() : activeTab === "plugins" ? (
              <div className="space-y-5 text-xs">
                {/* Section 1: Figma REST PAT Configuration */}
                <section className="space-y-3 rounded-xl border bg-background/50 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <KeyRound className="size-4 text-violet-600 dark:text-violet-400" aria-hidden="true" />
                      <h3 className="text-sm font-semibold text-foreground">Figma 链接直连凭据（可选增强）</h3>
                    </div>
                    <Badge variant={hasFigmaPat ? "secondary" : "outline"} className="h-5 px-2 text-[10px]">
                      {hasFigmaPat ? "已加密保存" : "未配置（可继续使用离线 .fig）"}
                    </Badge>
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    配置 Figma Personal Access Token（需勾选 <code className="rounded bg-muted px-1">File content: Read</code>）后，可直接粘贴 Figma Frame 链接拉取官方云端 100% 渲染切图与整页真图；断网或内网环境仍可随时直接拖入离线 <code className="rounded bg-muted px-1">.fig</code> 文件。
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="password"
                      value={figmaPatDraft}
                      onChange={(event) => setFigmaPatDraft(event.target.value)}
                      placeholder={hasFigmaPat ? "已加密存储，留空保持不变或输入新 Token 覆盖…" : "输入 figd_... 个人访问令牌"}
                      className="h-9 min-w-52 flex-1 rounded-md border bg-background px-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                    <Button
                      type="button"
                      size="sm"
                      className="h-9 px-3"
                      disabled={savingFigmaPat || !figmaPatDraft.trim()}
                      onClick={() => {
                        if (!desktop || !figmaPatDraft.trim()) return
                        setSavingFigmaPat(true)
                        setStatus("")
                        void desktop.setSecret("plugin.figma.pat", figmaPatDraft.trim())
                          .then(() => {
                            setHasFigmaPat(true)
                            setFigmaPatDraft("")
                            setStatus("Figma Personal Access Token 已通过操作系统安全存储加密保存。")
                          })
                          .catch((err) => setStatus(err instanceof Error ? err.message : String(err)))
                          .finally(() => setSavingFigmaPat(false))
                      }}
                    >
                      保存 Token
                    </Button>
                    {hasFigmaPat ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-9 px-3"
                        disabled={savingFigmaPat}
                        onClick={() => {
                          if (!desktop) return
                          setSavingFigmaPat(true)
                          setStatus("")
                          void desktop.deleteSecret("plugin.figma.pat")
                            .then(() => {
                              setHasFigmaPat(false)
                              setStatus("已清除已保存的 Figma Token。")
                            })
                            .catch((err) => setStatus(err instanceof Error ? err.message : String(err)))
                            .finally(() => setSavingFigmaPat(false))
                        }}
                      >
                        清除
                      </Button>
                    ) : null}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    Token 仅通过系统 DPAPI / Keychain 加密存储，且只定向透传给隔离的 <code className="rounded bg-muted px-1">maker.builtin.figma</code> 子进程，绝不向模型对话、日志或外部 MCP 泄露。
                  </p>
                </section>

                {/* Section 2: Installed Design Source Plugins List */}
                <section className="space-y-3 rounded-xl border bg-background/50 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-semibold text-foreground">已注册设计源解析插件（{designPlugins.length}）</h3>
                      <p className="mt-0.5 text-[11px] text-muted-foreground">独立 Node 子进程隔离运行；外部插件默认停用，确认来源可信后再手动启用。</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        className="h-8 text-xs"
                        onClick={() => {
                          if (!desktop) return
                          setStatus("")
                          void desktop.pickDirectory({ title: "选择包含 plugin.json 的外部设计源插件目录" })
                            .then(async (picked) => {
                              if (!picked) return
                              const installed = await desktop.installDesignPlugin(picked)
                              const refreshed = await desktop.listDesignPlugins()
                              setDesignPlugins(refreshed)
                              setStatus(`已安装外部插件「${installed.name}」（默认停用，请核实来源后点击启用）。`)
                            })
                            .catch((err) => setStatus(err instanceof Error ? err.message : String(err)))
                        }}
                      >
                        <Upload className="size-3.5" />安装外部插件…
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 text-xs"
                        onClick={() => {
                          if (!desktop) return
                          void desktop.openDesignPluginsFolder()
                        }}
                      >
                        <FolderOpen className="size-3.5" />插件目录
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-8 px-2.5 text-xs"
                        onClick={() => {
                          if (!desktop) return
                          void desktop.reloadDesignPlugins()
                            .then((list) => {
                              setDesignPlugins(list)
                              setStatus(`已刷新插件列表，共发现 ${list.length} 个插件。`)
                            })
                            .catch((err) => setStatus(err instanceof Error ? err.message : String(err)))
                        }}
                      >
                        <RefreshCw className="size-3.5" />刷新
                      </Button>
                    </div>
                  </div>
                  <div className="space-y-2.5">
                    {designPlugins.map((plugin) => (
                      <div key={plugin.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card/80 px-3.5 py-2.5">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground">{plugin.name}</span>
                            <Badge variant="outline" className="h-4 px-1.5 text-[10px]">v{plugin.version}</Badge>
                            <Badge variant={plugin.kind === "builtin" ? "secondary" : "outline"} className="h-4 px-1.5 text-[10px]">
                              {plugin.kind === "builtin" ? "官方内置" : "外部扩展"}
                            </Badge>
                          </div>
                          <p className="mt-1 text-[11px] text-muted-foreground">
                            ID: {plugin.id} · 支持：{plugin.extensions.join(", ") || "—"}
                            {plugin.urlPatterns.length > 0 ? " + 官方链接直连" : ""}
                          </p>
                        </div>
                        {plugin.kind === "external" ? (
                          <div className="flex items-center gap-1.5">
                            <Button
                              type="button"
                              size="sm"
                              variant={plugin.enabled ? "secondary" : "outline"}
                              className="h-7 text-[11px]"
                              onClick={() => {
                                if (!desktop) return
                                void desktop.setDesignPluginEnabled(plugin.id, !plugin.enabled)
                                  .then((updated) => {
                                    setDesignPlugins((prev) => prev.map((p) => (p.id === updated.id ? updated : p)))
                                    setStatus(`外部插件 ${updated.name} 已${updated.enabled ? "启用" : "停用"}。`)
                                  })
                                  .catch((err) => setStatus(err instanceof Error ? err.message : String(err)))
                              }}
                            >
                              {plugin.enabled ? "已启用" : "启用"}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                              aria-label={`卸载插件 ${plugin.name}`}
                              onClick={() => setPendingUninstallPlugin(plugin)}
                            >
                              <Trash2 className="size-3.5" />
                            </Button>
                          </div>
                        ) : (
                          <Badge variant="secondary" className="h-5 border border-emerald-500/35 bg-emerald-500/15 px-2 text-[10px] text-emerald-700 dark:text-emerald-300">
                            内置就绪
                          </Badge>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              </div>
            ) : activeTab === "appearance" ? (
              /* Dedicated Tab: Appearance Theme */
              <div className="space-y-5 text-xs">
                <section className="space-y-4 rounded-xl border bg-background/50 p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-foreground">界面主题模式</h3>
                      <p className="mt-0.5 text-[11px] text-muted-foreground">
                        实时作用于三栏工作台、右键菜单、代码块、弹窗与多画板，并同步操作系统标题栏外观。
                      </p>
                    </div>
                    <Badge variant="outline" className="h-5 px-2 text-[10px]">
                      当前：{themePreferenceLabel(themePref)}
                    </Badge>
                  </div>

                  <div className="grid gap-3.5 sm:grid-cols-3" role="radiogroup" aria-label="界面外观主题">
                    {([
                      {
                        id: "dark",
                        label: "深色模式",
                        desc: "低眩光深灰工作台，突出游戏 UI 色彩、透明度与切图边缘细节。",
                        Icon: Moon,
                      },
                      {
                        id: "light",
                        label: "浅色模式",
                        desc: "明亮高对比界面，适合白天办公与策划/设计文档对照验收。",
                        Icon: Sun,
                      },
                      {
                        id: "system",
                        label: "跟随系统",
                        desc: "自动监听 Windows / macOS 系统的深浅色偏好变化并实时切换。",
                        Icon: Monitor,
                      },
                    ] as const).map(({ id, label, desc, Icon }) => {
                      const selected = themePref === id
                      return (
                        <button
                          key={id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          onClick={() => {
                            setThemePref(id)
                            saveThemePreference(id)
                            setStatus(`已切换界面主题为「${label}」。`)
                          }}
                          className={`flex flex-col gap-3 rounded-xl border p-3.5 text-left transition-colors ${
                            selected
                              ? "border-primary bg-primary/5 ring-1 ring-primary/40"
                              : "border-border bg-card/70 hover:border-foreground/30 hover:bg-accent/40"
                          }`}
                        >
                          {/* Mini Studio Wireframe Preview */}
                          <div className="relative h-20 w-full overflow-hidden rounded-lg border border-border/80">
                            {id === "dark" ? (
                              <div className="flex size-full bg-[#16181c]">
                                <div className="w-1/4 border-r border-white/10 bg-[#1e2025] p-1.5 space-y-1">
                                  <div className="h-1.5 w-3/4 rounded bg-white/20" />
                                  <div className="h-1.5 w-1/2 rounded bg-white/10" />
                                  <div className="h-1.5 w-2/3 rounded bg-sky-400/40" />
                                </div>
                                <div className="flex flex-1 items-center justify-center p-2">
                                  <div className="h-10 w-16 rounded border border-white/15 bg-[#24272d]" />
                                </div>
                              </div>
                            ) : id === "light" ? (
                              <div className="flex size-full bg-[#e9ecf1]">
                                <div className="w-1/4 border-r border-slate-300 bg-[#f6f7fa] p-1.5 space-y-1">
                                  <div className="h-1.5 w-3/4 rounded bg-slate-400/60" />
                                  <div className="h-1.5 w-1/2 rounded bg-slate-300" />
                                  <div className="h-1.5 w-2/3 rounded bg-sky-500/45" />
                                </div>
                                <div className="flex flex-1 items-center justify-center p-2">
                                  <div className="h-10 w-16 rounded border border-slate-300 bg-white shadow-2xs" />
                                </div>
                              </div>
                            ) : (
                              <div className="grid size-full grid-cols-2">
                                <div className="flex bg-[#16181c] p-2 items-center justify-center">
                                  <div className="h-10 w-full rounded border border-white/15 bg-[#24272d]" />
                                </div>
                                <div className="flex bg-[#e9ecf1] p-2 items-center justify-center border-l border-border">
                                  <div className="h-10 w-full rounded border border-slate-300 bg-white" />
                                </div>
                              </div>
                            )}
                          </div>

                          <div className="space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                                <Icon className="size-3.5" aria-hidden="true" />
                                {label}
                              </span>
                              {selected ? (
                                <Badge variant="secondary" className="h-4 px-1.5 text-[9px]">已启用</Badge>
                              ) : null}
                            </div>
                            <p className="text-[11px] leading-relaxed text-muted-foreground">{desc}</p>
                          </div>
                        </button>
                      )
                    })}
                  </div>
                </section>

                <section className="rounded-xl border bg-muted/20 p-4 text-[11px] leading-relaxed text-muted-foreground">
                  提示：你也可以随时点击工作台或启动页右上角的主题图标一键循环切换，或在快速跳转面板（<code className="rounded bg-muted px-1 font-mono">Ctrl/Cmd+K</code>）中输入 <code className="rounded bg-muted px-1 font-mono">&gt;主题</code> 切换。画布内部的深灰 / 浅灰 / 棋盘格底色仍可独立按当前 UI 资产自由切换。
                </section>
              </div>
            ) : (
              /* Dedicated Tab: App Version & Updates */
              (() => {
                const check = updateState?.lastCheck ?? null
                const dl = updateState?.download ?? null
                const prefsUpdate = updateState?.preferences ?? {
                  channel: "stable" as UpdateChannel,
                  autoCheckOnStartup: true,
                  skippedVersion: null,
                  lastCheckedAt: null,
                }
                const checking = Boolean(updateState?.checking)
                const isDownloading = dl?.status === "downloading" || dl?.status === "verifying"
                const availableAssets = check?.availableAssets ?? []
                const activeAsset: UpdateAssetInfo | null = (
                  availableAssets.find((item) => item.name === selectedAssetName)
                  ?? check?.matchedAsset
                  ?? availableAssets[0]
                  ?? null
                )
                const formatBytes = (bytes: number) => {
                  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
                  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
                  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
                }
                const assetKindLabel = (asset: UpdateAssetInfo) => {
                  switch (asset.kind) {
                    case "win-nsis": return "Windows 安装版 (NSIS)"
                    case "win-portable": return "Windows 便携版 (Portable)"
                    case "mac-dmg": return `macOS 镜像 (${asset.arch === "arm64" ? "Apple Silicon" : "Intel"} DMG)`
                    case "mac-zip": return `macOS 压缩包 (${asset.arch === "arm64" ? "Apple Silicon" : "Intel"} ZIP)`
                  }
                }
                const installButtonLabel = dl?.assetKind === "win-nsis"
                  ? "启动安装并退出应用"
                  : dl?.assetKind === "mac-dmg"
                    ? "打开 DMG 安装镜像"
                    : "在文件夹中打开更新包"
                const platformBadge = updateState
                  ? `${updateState.platform === "darwin" ? "macOS" : updateState.platform === "win32" ? "Windows" : updateState.platform} · ${updateState.arch}${updateState.isPortable ? " · Portable" : ""}`
                  : ""
                const gatekeeperCmd = updateInstallNotice?.gatekeeperCommand
                  ?? dl?.gatekeeperCommand
                  ?? (updateState?.platform === "darwin" ? 'xattr -cr "/Applications/FairyGUI Maker.app" && open "/Applications/FairyGUI Maker.app"' : undefined)

                return (
                  <div className="space-y-4 text-xs">
                    {/* Version, Channel & Auto-Check Controls */}
                    <section className="space-y-4 rounded-xl border bg-background/50 p-5">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="flex items-start gap-3">
                          <BrandLogo className="mt-0.5 size-9 shrink-0" />
                          <div>
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="text-sm font-semibold text-foreground">FairyGUI Maker Desktop</h3>
                              {platformBadge ? (
                                <Badge variant="secondary" className="font-mono text-[10px]">{platformBadge}</Badge>
                              ) : null}
                            </div>
                            <p className="mt-1 font-mono text-xs text-muted-foreground">
                              当前版本：{appVersion ? `v${appVersion}` : "读取中…"}
                              {prefsUpdate.lastCheckedAt ? ` · 上次检查：${new Date(prefsUpdate.lastCheckedAt).toLocaleString()}` : ""}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-8 px-3 text-xs"
                            disabled={checking || isDownloading}
                            onClick={() => void checkUpdates()}
                          >
                            <RefreshCw className={`size-3.5 ${checking ? "animate-spin" : ""}`} />
                            {checking ? "检查中…" : "立即检查更新"}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-8 px-2.5 text-xs"
                            onClick={() => void desktop?.openExternalUrl(check?.releaseUrl || "https://github.com/OpenFairyGUI/FairyGUI-Maker/releases")}
                          >
                            <ExternalLink className="size-3.5" />GitHub Releases
                          </Button>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[11px] text-muted-foreground">更新频道：</span>
                          <div role="radiogroup" aria-label="更新频道" className="inline-flex rounded-lg border bg-muted/40 p-0.5">
                            {([
                              { id: "stable" as const, label: "稳定版 (Stable)" },
                              { id: "prerelease" as const, label: "预览版 (Pre-release)" },
                            ]).map((item) => {
                              const active = prefsUpdate.channel === item.id
                              return (
                                <button
                                  key={item.id}
                                  type="button"
                                  role="radio"
                                  aria-checked={active}
                                  disabled={checking || isDownloading}
                                  onClick={() => void updateChannelPref(item.id)}
                                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                                    active
                                      ? "bg-background text-foreground shadow-xs"
                                      : "text-muted-foreground hover:text-foreground"
                                  }`}
                                >
                                  {item.label}
                                </button>
                              )
                            })}
                          </div>
                        </div>

                        <label className="flex cursor-pointer items-center gap-2 text-[11px] text-muted-foreground">
                          <input
                            type="checkbox"
                            checked={prefsUpdate.autoCheckOnStartup}
                            onChange={(event) => void toggleAutoCheckPref(event.target.checked)}
                          />
                          <span>启动时后台静默检查更新</span>
                        </label>
                      </div>

                      {/* Check Outcome */}
                      {check ? (
                        <div className="space-y-3 border-t pt-3.5">
                          {check.status === "update-available" ? (
                            <>
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-400">
                                    <Sparkles className="size-3.5" aria-hidden="true" />
                                    发现新版本 v{check.latestVersion}
                                  </span>
                                  {check.isPrerelease ? (
                                    <Badge variant="outline" className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:text-amber-300">
                                      Pre-release
                                    </Badge>
                                  ) : null}
                                  {check.publishedAt ? (
                                    <span className="text-[11px] text-muted-foreground">
                                      发布于 {new Date(check.publishedAt).toLocaleDateString()}
                                    </span>
                                  ) : null}
                                </div>
                                {check.latestVersion ? (
                                  check.skipped ? (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      className="h-7 px-2 text-[11px]"
                                      onClick={() => void toggleSkipVersion(null)}
                                    >
                                      取消跳过此版本
                                    </Button>
                                  ) : (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      className="h-7 px-2 text-[11px] text-muted-foreground"
                                      onClick={() => void toggleSkipVersion(check.latestVersion!)}
                                    >
                                      跳过 v{check.latestVersion}
                                    </Button>
                                  )
                                ) : null}
                              </div>

                              {/* Asset selector + Download / Verify / Install controls */}
                              {availableAssets.length > 0 ? (
                                <div className="space-y-3 rounded-lg border bg-card/80 p-3.5">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <label className="flex min-w-0 flex-1 flex-col gap-1">
                                      <span className="text-[11px] text-muted-foreground">选择匹配的安装包（下载后自动校验 SHA-256）：</span>
                                      <select
                                        aria-label="选择更新安装包"
                                        disabled={isDownloading}
                                        value={activeAsset?.name ?? ""}
                                        onChange={(event) => setSelectedAssetName(event.target.value)}
                                        className="h-8 rounded-md border bg-background px-2.5 font-mono text-[11px]"
                                      >
                                        {availableAssets.map((asset) => (
                                          <option key={asset.name} value={asset.name}>
                                            {asset.recommended ? "★ 推荐 · " : ""}
                                            {assetKindLabel(asset)} — {asset.name} ({formatBytes(asset.size)})
                                          </option>
                                        ))}
                                      </select>
                                    </label>
                                    <div className="flex shrink-0 items-center gap-2 self-end">
                                      {isDownloading ? (
                                        <Button type="button" size="sm" variant="outline" className="h-8 px-3 text-xs" onClick={() => void cancelDownloadUpdate()}>
                                          取消下载
                                        </Button>
                                      ) : dl?.status === "ready" && dl.assetName === activeAsset?.name ? (
                                        <>
                                          <Button
                                            type="button"
                                            size="sm"
                                            className="h-8 px-3 text-xs"
                                            disabled={installingUpdate}
                                            onClick={() => void launchDownloadedUpdate()}
                                          >
                                            <PackageCheck className="size-3.5" />
                                            {installingUpdate ? "启动中…" : installButtonLabel}
                                          </Button>
                                          {dl.filePath ? (
                                            <Button
                                              type="button"
                                              size="sm"
                                              variant="outline"
                                              className="h-8 px-2.5 text-xs"
                                              onClick={() => void desktop?.revealInFolder(dl.filePath!)}
                                            >
                                              <FolderOpen className="size-3.5" />定位文件
                                            </Button>
                                          ) : null}
                                        </>
                                      ) : (
                                        <Button
                                          type="button"
                                          size="sm"
                                          className="h-8 px-3 text-xs"
                                          disabled={!activeAsset}
                                          onClick={() => void startDownloadUpdate()}
                                        >
                                          <Download className="size-3.5" />下载并校验更新
                                        </Button>
                                      )}
                                    </div>
                                  </div>

                                  {activeAsset?.sha256 ? (
                                    <p className="truncate font-mono text-[10px] text-muted-foreground" title={activeAsset.sha256}>
                                      校验来源：{activeAsset.checksumSource === "sha256sums" ? "Release SHA256SUMS.txt" : "GitHub Asset Digest"} · SHA-256: {activeAsset.sha256}
                                    </p>
                                  ) : (
                                    <p className="text-[10px] text-amber-700 dark:text-amber-300">
                                      该版本暂未附带 SHA-256 清单，下载后将仅验证来源域名与文件完整性。
                                    </p>
                                  )}

                                  {/* Progress bar & Status */}
                                  {dl && dl.status !== "idle" ? (
                                    <div className="space-y-1.5 border-t pt-2.5">
                                      {dl.status === "downloading" || dl.status === "verifying" ? (
                                        <>
                                          <div className="flex items-center justify-between text-[11px]">
                                            <span className="text-foreground">
                                              {dl.status === "verifying" ? "正在校验 SHA-256 哈希…" : `正在下载 ${dl.assetName}…`}
                                            </span>
                                            <span className="font-mono text-muted-foreground">
                                              {formatBytes(dl.bytesDownloaded)}{dl.totalBytes > 0 ? ` / ${formatBytes(dl.totalBytes)} (${dl.percent}%)` : ""}
                                            </span>
                                          </div>
                                          <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                                            <div
                                              className="h-full rounded-full bg-primary transition-[width] duration-150"
                                              style={{ width: `${dl.status === "verifying" ? 100 : dl.percent}%` }}
                                            />
                                          </div>
                                        </>
                                      ) : dl.status === "ready" ? (
                                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-emerald-700 dark:text-emerald-400">
                                          <span className="inline-flex items-center gap-1.5 font-medium">
                                            <ShieldCheck className="size-3.5" aria-hidden="true" />
                                            {dl.checksumVerified ? "下载完成且 SHA-256 校验通过" : "下载完成，可启动安装"}（{formatBytes(dl.bytesDownloaded)}）
                                          </span>
                                          {dl.actualSha256 ? (
                                            <span className="font-mono text-[10px] text-muted-foreground">
                                              {dl.actualSha256.slice(0, 16)}…
                                            </span>
                                          ) : null}
                                        </div>
                                      ) : dl.status === "error" || dl.status === "canceled" ? (
                                        <p className="text-[11px] text-amber-700 dark:text-amber-300">
                                          {dl.error}
                                        </p>
                                      ) : null}
                                    </div>
                                  ) : null}

                                  {updateInstallNotice ? (
                                    <div
                                      role="status"
                                      className={`rounded-md border px-3 py-2 text-[11px] ${
                                        updateInstallNotice.tone === "ok"
                                          ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300"
                                          : "border-destructive/35 bg-destructive/10 text-destructive"
                                      }`}
                                    >
                                      {updateInstallNotice.message}
                                    </div>
                                  ) : null}

                                  {/* macOS Ad-hoc Gatekeeper Helper */}
                                  {gatekeeperCmd && (activeAsset?.platform === "darwin" || dl?.assetKind === "mac-dmg" || dl?.assetKind === "mac-zip") ? (
                                    <div className="space-y-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px]">
                                      <div className="flex items-center justify-between gap-2">
                                        <span className="font-medium text-amber-800 dark:text-amber-200">
                                          macOS 首次打开提示（ad-hoc 签名 Gatekeeper 放行命令）
                                        </span>
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="ghost"
                                          className="h-6 px-2 text-[10px]"
                                          onClick={() => copyGatekeeperCommand(gatekeeperCmd)}
                                        >
                                          {copiedGatekeeper ? <Check className="size-3 text-emerald-500" /> : <Copy className="size-3" />}
                                          {copiedGatekeeper ? "已复制" : "复制命令"}
                                        </Button>
                                      </div>
                                      <p className="text-[10px] text-muted-foreground">
                                        将新版本 <code className="rounded bg-muted px-1">FairyGUI Maker.app</code> 拖入「应用程序」后，若系统提示「已损坏」或「无法验证开发者」，在终端执行：
                                      </p>
                                      <code className="block overflow-x-auto rounded bg-background/80 px-2 py-1 font-mono text-[10px] text-foreground">
                                        {gatekeeperCmd}
                                      </code>
                                    </div>
                                  ) : null}
                                </div>
                              ) : (
                                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card/80 p-3 text-[11px] text-muted-foreground">
                                  <span>该 Release 暂未附带匹配当前平台（{platformBadge || "桌面端"}）的预构建安装包。</span>
                                  {check.releaseUrl ? (
                                    <Button type="button" size="sm" variant="secondary" className="h-7 px-2.5 text-xs" onClick={() => void desktop?.openExternalUrl(check.releaseUrl!)}>
                                      <ExternalLink className="size-3.5" />前往发布页查看
                                    </Button>
                                  ) : null}
                                </div>
                              )}

                              {/* Rendered Release Notes */}
                              {check.releaseNotes ? (
                                <div className="space-y-2">
                                  <p className="text-[11px] font-medium text-muted-foreground">
                                    版本更新说明（{check.releaseName || check.tagName}）
                                  </p>
                                  <div className="max-h-56 overflow-y-auto rounded-lg border bg-card/60 p-3 text-xs">
                                    <ChatMarkdown
                                      content={check.releaseNotes}
                                      onOpenExternalUrl={(url) => void desktop?.openExternalUrl(url)}
                                    />
                                  </div>
                                </div>
                              ) : null}
                            </>
                          ) : check.status === "up-to-date" ? (
                            <span className="text-muted-foreground">
                              当前已是 {prefsUpdate.channel === "prerelease" ? "预览版" : "稳定版"} 频道最新版本（v{check.currentVersion}）。
                            </span>
                          ) : (
                            <span className="text-amber-700 dark:text-amber-300">更新检查未完成：{check.error}</span>
                          )}
                        </div>
                      ) : null}
                    </section>

                    <section className="space-y-2 rounded-xl border bg-background/50 p-5">
                      <h3 className="text-sm font-semibold text-foreground">凭据与本地安全说明</h3>
                      <ul className="list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
                        <li>所有 BYOK API Key、生图密钥、Figma Token 与桌面端 MCP 令牌均经操作系统安全存储（Windows DPAPI / macOS Keychain）加密保存于应用私有数据目录。</li>
                        <li>敏感凭据绝不写入用户 FairyGUI 工程目录，也不会暴露给模型对话历史或导出产物。</li>
                        <li>桌面端更新包仅从官方 GitHub Releases 域名流式下载至私有数据目录，并强制对照发布页 <code className="rounded bg-muted px-1 font-mono text-[11px]">SHA256SUMS.txt</code> 校验通过后才允许启动安装。</li>
                        <li>所有手动微调与 AI 修改均优先进入内存/会话草稿，落盘写入磁盘前必须由用户显式确认或授权。</li>
                      </ul>
                    </section>
                  </div>
                )
              })()
            )}
          </div>

          {/* Sticky Footer: Status + Contextual Save Actions */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t bg-muted/20 px-6 py-3.5">
            <p role="status" className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={status}>
              {status}
            </p>
            <div className="flex shrink-0 items-center gap-2">
              <Button type="button" variant="outline" onClick={onClose}>关闭</Button>
              {activeTab === "image-gen" ? (
                <Button type="button" onClick={() => void saveConfig(true)}>
                  保存图像生成配置
                </Button>
              ) : activeTab === "cloud" || activeTab === "local" || activeTab === "cli" ? (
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
        </div>
      </div>

      <ConfirmDialog
        open={Boolean(pendingUninstallPlugin)}
        title="卸载外部设计源插件？"
        description={`确定卸载外部插件「${pendingUninstallPlugin?.name ?? ""}」吗？`}
        detail="将从桌面端插件目录移除该插件文件，之后需重新安装才可解析其支持的设计稿格式。"
        confirmLabel="确认卸载"
        confirmVariant="destructive"
        busy={uninstallingPlugin}
        onCancel={() => setPendingUninstallPlugin(null)}
        onConfirm={async () => {
          if (!desktop || !pendingUninstallPlugin) return
          const target = pendingUninstallPlugin
          setUninstallingPlugin(true)
          try {
            await desktop.uninstallDesignPlugin(target.id)
            setDesignPlugins(await desktop.listDesignPlugins())
            setStatus(`已卸载外部插件 ${target.name}。`)
            setPendingUninstallPlugin(null)
          } catch (err) {
            setStatus(err instanceof Error ? err.message : String(err))
            setPendingUninstallPlugin(null)
          } finally {
            setUninstallingPlugin(false)
          }
        }}
      />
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

const LAST_CREATE_PARENT_KEY = "fairygui-maker.desktop.last-create-parent-dir.v1"

const CREATE_ENGINE_OPTIONS: ReadonlyArray<{ id: CreateProjectEngineTarget; label: string; note: string }> = [
  { id: "unity", label: "Unity", note: "最常见商业游戏客户端" },
  { id: "layabox", label: "LayaBox", note: "H5 / 小游戏 / 与内置预览同源" },
  { id: "cocos", label: "Cocos Creator", note: "跨端与微信/抖音小游戏" },
  { id: "unreal", label: "Unreal", note: "虚幻引擎 UI 工程" },
  { id: "egret", label: "Egret", note: "Egret H5 运行时" },
  { id: "pixi", label: "PixiJS", note: "Web 2D 渲染引擎" },
]

const CREATE_RESOLUTION_PRESETS = [
  { label: "横屏 16:9 (1920×1080)", width: 1920, height: 1080 },
  { label: "轻横屏 (1280×720)", width: 1280, height: 720 },
  { label: "竖屏手游 (750×1334)", width: 750, height: 1334 },
  { label: "竖屏高清 (1080×1920)", width: 1080, height: 1920 },
] as const

export function CreateProjectDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean
  onClose: () => void
  onCreated: (summary: DesktopProjectSummary) => void
}) {
  const desktop = getDesktopApi()
  const [name, setName] = useState("MyGameUI")
  const [parentDir, setParentDir] = useState(() => localStorage.getItem(LAST_CREATE_PARENT_KEY) ?? "")
  const [projectType, setProjectType] = useState<CreateProjectEngineTarget>("unity")
  const [designWidth, setDesignWidth] = useState(1920)
  const [designHeight, setDesignHeight] = useState(1080)
  const [initialPackageName, setInitialPackageName] = useState("Main")
  const [initialComponentName, setInitialComponentName] = useState("MainPanel")
  const [includeCommonPackage, setIncludeCommonPackage] = useState(true)
  const [seedUiSpec, setSeedUiSpec] = useState(true)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    if (!open) return
    setError("")
    const remembered = localStorage.getItem(LAST_CREATE_PARENT_KEY) ?? ""
    if (remembered && !parentDir) setParentDir(remembered)
  }, [open])

  const pickParentDir = async () => {
    if (!desktop) return
    const picked = await desktop.pickDirectory({
      title: "选择新 FairyGUI 工程的存放父目录",
      defaultPath: parentDir || undefined,
    })
    if (picked) {
      setParentDir(picked)
      localStorage.setItem(LAST_CREATE_PARENT_KEY, picked)
      setError("")
    }
  }

  const trimmedName = name.trim()
  const previewPath = parentDir.trim() && trimmedName
    ? `${parentDir.trim().replace(/[\\/]+$/, "")}${desktop?.platform === "win32" ? "\\" : "/"}${trimmedName}`
    : ""

  const submit = async () => {
    if (!desktop || creating) return
    if (!trimmedName) {
      setError("请填写工程名称。")
      return
    }
    if (!parentDir.trim()) {
      setError("请选择工程存放目录。")
      return
    }
    setCreating(true)
    setError("")
    try {
      const summary = await desktop.createProject({
        parentDir: parentDir.trim(),
        name: trimmedName,
        projectType,
        initialPackageName: initialPackageName.trim() || "Main",
        initialComponentName: initialComponentName.trim() || "MainPanel",
        includeCommonPackage,
        designWidth: Math.max(128, Math.min(4096, Math.round(Number(designWidth) || 1920))),
        designHeight: Math.max(128, Math.min(4096, Math.round(Number(designHeight) || 1080))),
        seedUiSpec,
      })
      localStorage.setItem(LAST_CREATE_PARENT_KEY, parentDir.trim())
      onCreated(summary)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setCreating(false)
    }
  }

  return (
    <NativeModal
      open={open}
      onClose={onClose}
      title="新建 FairyGUI 工程"
      subtitle="从零初始化标准 .fairy 工程目录（绝不覆盖非空文件夹），创建后立即进入工作台与 AI 协作。"
      widthClass="max-w-xl"
    >
      <div className="space-y-4 text-xs">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="font-medium text-muted-foreground">工程名称（同时作为文件夹名与 .fairy 名）</span>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  void submit()
                }
              }}
              placeholder="例如：MyGameUI"
              className="h-9 w-full rounded-md border bg-background px-3 text-xs"
              autoFocus
            />
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-muted-foreground">目标游戏引擎</span>
            <select
              value={projectType}
              onChange={(event) => setProjectType(event.target.value as CreateProjectEngineTarget)}
              className="h-9 w-full rounded-md border bg-background px-2.5 text-xs"
            >
              {CREATE_ENGINE_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label} — {opt.note}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="space-y-1">
          <span className="block font-medium text-muted-foreground">存放位置（将在此目录下新建同名工程文件夹）</span>
          <div className="flex gap-2">
            <input
              value={parentDir}
              onChange={(event) => setParentDir(event.target.value)}
              placeholder="点击右侧按钮选择本地目录…"
              className="h-9 min-w-0 flex-1 rounded-md border bg-background px-3 font-mono text-xs"
            />
            <Button type="button" variant="outline" className="h-9 shrink-0 px-3 text-xs" onClick={() => void pickParentDir()}>
              <FolderOpen className="size-3.5" />选择目录
            </Button>
          </div>
          {previewPath ? (
            <p className="truncate font-mono text-[10px] text-muted-foreground" title={previewPath}>
              将创建：{previewPath}
            </p>
          ) : null}
        </div>

        <div className="space-y-2 rounded-lg border bg-muted/15 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-muted-foreground">初始画布设计分辨率</span>
            <div className="flex flex-wrap gap-1">
              {CREATE_RESOLUTION_PRESETS.map((preset) => {
                const active = designWidth === preset.width && designHeight === preset.height
                return (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => {
                      setDesignWidth(preset.width)
                      setDesignHeight(preset.height)
                    }}
                    className={`rounded border px-2 py-0.5 text-[10px] transition ${
                      active
                        ? "border-primary bg-primary/15 text-foreground"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {preset.label}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <label className="block space-y-1">
              <span className="text-[10px] text-muted-foreground">画布宽 (px)</span>
              <input
                type="number"
                min={128}
                max={4096}
                value={designWidth}
                onChange={(event) => setDesignWidth(Number(event.target.value))}
                className="h-8 w-full rounded-md border bg-background px-2 font-mono text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[10px] text-muted-foreground">画布高 (px)</span>
              <input
                type="number"
                min={128}
                max={4096}
                value={designHeight}
                onChange={(event) => setDesignHeight(Number(event.target.value))}
                className="h-8 w-full rounded-md border bg-background px-2 font-mono text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[10px] text-muted-foreground">初始主包</span>
              <input
                value={initialPackageName}
                onChange={(event) => setInitialPackageName(event.target.value)}
                placeholder="Main"
                className="h-8 w-full rounded-md border bg-background px-2 text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[10px] text-muted-foreground">初始主组件</span>
              <input
                value={initialComponentName}
                onChange={(event) => setInitialComponentName(event.target.value)}
                placeholder="MainPanel"
                className="h-8 w-full rounded-md border bg-background px-2 text-xs"
              />
            </label>
          </div>
        </div>

        <div className="space-y-1.5">
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={includeCommonPackage}
              onChange={(event) => setIncludeCommonPackage(event.target.checked)}
            />
            <span>同时预建 <code className="rounded bg-muted px-1 py-0.5 text-[10px]">Common</code> 通用包（推荐，便于沉淀可复用按钮与底框组件）</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={seedUiSpec}
              onChange={(event) => setSeedUiSpec(event.target.checked)}
            />
            <span>自动初始化工程 UI 规范卡（将目标分辨率、通用包与 <code className="rounded bg-muted px-1 py-0.5 text-[10px]">/ai_generated/</code> 约定同步给 AI）</span>
          </label>
        </div>

        {error ? (
          <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
            {error}
          </p>
        ) : null}

        <div className="flex justify-end gap-2 border-t pt-3">
          <Button type="button" variant="outline" onClick={onClose} disabled={creating}>取消</Button>
          <Button type="button" onClick={() => void submit()} disabled={creating || !trimmedName || !parentDir.trim()}>
            <FolderPlus className="size-3.5" />
            {creating ? "正在创建工程…" : "创建并进入工作台"}
          </Button>
        </div>
      </div>
    </NativeModal>
  )
}
