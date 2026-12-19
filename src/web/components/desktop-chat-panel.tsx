import {
  BookOpen,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ImagePlus,
  Loader2,
  MessageSquarePlus,
  Play,
  RotateCcw,
  Send,
  Settings,
  ShieldAlert,
  Square,
  Trash2,
  User,
  X,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"

import { loadByokPreferences } from "@/components/desktop-dialogs"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { getDesktopApi } from "@/lib/desktop-bridge"
import { getAgentProviderPreset, getExternalCliMeta, isExternalCliEngineId } from "../../agent-catalog"
import type {
  AgentApprovalDecision,
  AgentAttachment,
  AgentCanvasSyncEvent,
  AgentContextRef,
  AgentStreamEvent,
  AgentToolStep,
  ChatMessage,
  ChatThread,
  ChatThreadSummary,
} from "../../server/agent-runner"
import type { DesktopProjectSummary } from "../../server/desktop-projects"

const STARTER_PROMPTS = [
  "检查当前组件的布局结构与潜在对齐问题",
  "帮我给当前选中的按钮补充禁用/按下状态并预览",
  "复用现有包资源优化当前界面配色和间距，先保持草稿",
  "审查工程里的断链与未使用资源并给出清理建议",
] as const

type PendingAgentApproval = {
  approvalRequestId: string
  sessionId: string
  revision: number
  operation: string
  projectPath: string
  sessionEligible: boolean
}

type ExternalPendingApproval = {
  approvalRequestId: string
  operation: string
  revision: number
  canonicalProjectPath: string
  sessionEligible: boolean
}

export function DesktopChatPanel({
  summary,
  contextRef,
  onClearContext,
  externalBusy,
  externalPendingApprovals = [],
  onDecideExternalApproval,
  injectedAttachment,
  onConsumeInjectedAttachment,
  injectedPrompt,
  onConsumeInjectedPrompt,
  hasUiSpec,
  onOpenProjectSpec,
  onOpenSettings,
  onSummaryChange,
  onCanvasSync,
  onJumpToComponent,
}: {
  summary: DesktopProjectSummary
  contextRef: AgentContextRef | null
  onClearContext: () => void
  externalBusy: boolean
  externalPendingApprovals?: ExternalPendingApproval[]
  onDecideExternalApproval?: (approvalRequestId: string, decision: "approve" | "approve-session" | "reject" | "revoke") => Promise<void>
  injectedAttachment: AgentAttachment | null
  onConsumeInjectedAttachment: () => void
  injectedPrompt?: { id: string; text: string; autoSend?: boolean } | null
  onConsumeInjectedPrompt?: () => void
  hasUiSpec?: boolean
  onOpenProjectSpec?: () => void
  onOpenSettings: () => void
  onSummaryChange?: (next: DesktopProjectSummary) => void
  onCanvasSync: (sync: AgentCanvasSyncEvent) => void
  onJumpToComponent: (target: { packageId: string; componentId: string; mode?: "viewer" | "player"; artifactId?: string }) => void
}) {
  const desktop = getDesktopApi()!
  const fileInputRef = useRef<HTMLInputElement>(null)
  const scrollEndRef = useRef<HTMLDivElement>(null)

  const [threads, setThreads] = useState<ChatThreadSummary[]>([])
  const [activeThread, setActiveThread] = useState<ChatThread | null>(null)
  const [streamingMessage, setStreamingMessage] = useState<ChatMessage | null>(null)
  const [streamingThreadId, setStreamingThreadId] = useState<string>("")
  const [pendingApproval, setPendingApproval] = useState<PendingAgentApproval | null>(null)
  const [prompt, setPrompt] = useState("")
  const [attachments, setAttachments] = useState<AgentAttachment[]>([])
  const [byokHasKey, setByokHasKey] = useState(false)
  const [chatError, setChatError] = useState("")
  const [chatNotice, setChatNotice] = useState("")
  const [rollingBackId, setRollingBackId] = useState("")

  const prefs = loadByokPreferences()
  const activeProviderPreset = getAgentProviderPreset(prefs.provider)
  const isStreaming = Boolean(streamingMessage)

  const refreshThreads = async () => {
    const list = await desktop.listChatThreads(summary.session.canonicalProjectPath)
    setThreads(list)
  }

  useEffect(() => {
    setActiveThread(null)
    setStreamingMessage(null)
    setPendingApproval(null)
    setChatError("")
    void refreshThreads()
  }, [summary.session.canonicalProjectPath])

  useEffect(() => {
    void desktop.getSecretStatus(`byok.${prefs.provider}.apiKey`).then(setByokHasKey)
  }, [prefs.provider, onOpenSettings])

  useEffect(() => {
    if (!injectedAttachment) return
    setAttachments((prev) => [...prev.slice(-3), injectedAttachment])
    onConsumeInjectedAttachment()
  }, [injectedAttachment, onConsumeInjectedAttachment])

  useEffect(() => {
    if (!injectedPrompt) return
    const nextText = injectedPrompt.text
    const shouldAutoSend = injectedPrompt.autoSend === true
    onConsumeInjectedPrompt?.()
    if (shouldAutoSend && !isStreaming && !externalBusy) {
      void sendMessage(nextText)
    } else {
      setPrompt((prev) => (prev.trim() ? `${prev}\n${nextText}` : nextText))
    }
  }, [injectedPrompt?.id])

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" })
  }, [activeThread?.messages.length, streamingMessage?.text, streamingMessage?.steps?.length, pendingApproval])

  // Subscribe to real-time Electron IPC Agent stream events.
  useEffect(() => {
    const unsubscribe = desktop.onAgentEvent((event: AgentStreamEvent) => {
      if (event.type === "turn-start") {
        setStreamingThreadId(event.threadId)
        setStreamingMessage({
          id: event.assistantMessageId,
          role: "assistant",
          text: "",
          createdAt: new Date().toISOString(),
          steps: [],
        })
        setPendingApproval(null)
        return
      }
      if (event.type === "text-delta") {
        setStreamingMessage((prev) => (prev && prev.id === event.messageId ? { ...prev, text: prev.text + event.delta } : prev))
        return
      }
      if (event.type === "step-update") {
        setStreamingMessage((prev) => {
          if (!prev || prev.id !== event.messageId) return prev
          const steps = [...(prev.steps ?? [])]
          const index = steps.findIndex((item) => item.id === event.step.id)
          if (index === -1) steps.push(event.step)
          else steps[index] = event.step
          return { ...prev, steps }
        })
        return
      }
      if (event.type === "approval-required") {
        setPendingApproval({
          approvalRequestId: event.approvalRequestId,
          sessionId: event.sessionId,
          revision: event.revision,
          operation: event.operation,
          projectPath: event.projectPath,
          sessionEligible: event.sessionEligible,
        })
        return
      }
      if (event.type === "canvas-sync") {
        onCanvasSync(event.sync)
        return
      }
      if (event.type === "turn-done" || event.type === "turn-error") {
        setStreamingMessage(null)
        setStreamingThreadId("")
        setPendingApproval(null)
        if (event.type === "turn-error") setChatError(event.error)
      }
    })
    return unsubscribe
  }, [desktop, onCanvasSync])

  const loadThread = async (threadId: string) => {
    if (!threadId) {
      setActiveThread(null)
      return
    }
    const loaded = await desktop.getChatThread(summary.session.canonicalProjectPath, threadId)
    setActiveThread(loaded)
  }

  const addImageFiles = async (fileList: FileList | File[]) => {
    const next: AgentAttachment[] = []
    for (const file of Array.from(fileList)) {
      if (!file.type.startsWith("image/")) continue
      const buffer = await file.arrayBuffer()
      let binary = ""
      const bytes = new Uint8Array(buffer)
      for (let i = 0; i < bytes.byteLength; i += 1) binary += String.fromCharCode(bytes[i]!)
      next.push({ name: file.name || "reference.png", mimeType: file.type || "image/png", dataBase64: btoa(binary) })
    }
    if (next.length > 0) setAttachments((prev) => [...prev, ...next].slice(0, 4))
  }

  const sendMessage = async (overrideText?: string) => {
    const text = (overrideText ?? prompt).trim()
    if (!text || isStreaming || externalBusy) return
    const currentPrefs = loadByokPreferences()
    if (currentPrefs.engine === "builtin-api") {
      const preset = getAgentProviderPreset(currentPrefs.provider)
      const hasKey = await desktop.getSecretStatus(`byok.${currentPrefs.provider}.apiKey`)
      setByokHasKey(hasKey)
      if (preset.requiresApiKey && !hasKey) {
        setChatError(`请先在「模型设置」中配置 ${preset.name} 的 API Key。`)
        onOpenSettings()
        return
      }
      if (preset.sdk === "openai-compatible" && !currentPrefs.baseUrl.trim() && !preset.defaultBaseUrl) {
        setChatError(`请先在「模型设置」中配置 ${preset.name} 的 Base URL。`)
        onOpenSettings()
        return
      }
    }

    setChatError("")
    setChatNotice("")
    const outgoingAttachments = [...attachments]
    setPrompt("")
    setAttachments([])

    // Optimistically show user message while awaiting stream start.
    const optimisticUser: ChatMessage = {
      id: `local_${Date.now()}`,
      role: "user",
      text,
      createdAt: new Date().toISOString(),
      contextRef,
      ...(outgoingAttachments.length ? { attachments: outgoingAttachments.map((att) => ({ name: att.name, mimeType: att.mimeType, dataUrl: `data:${att.mimeType};base64,${att.dataBase64}` })) } : {}),
    }
    setActiveThread((prev) => prev
      ? { ...prev, messages: [...prev.messages, optimisticUser], messageCount: prev.messages.length + 1 }
      : { threadId: "", projectPath: summary.session.canonicalProjectPath, title: text.slice(0, 42), updatedAt: optimisticUser.createdAt, messageCount: 1, messages: [optimisticUser] })

    try {
      const cliProfile = isExternalCliEngineId(currentPrefs.engine) ? currentPrefs.cliProfiles[currentPrefs.engine] : undefined
      const updated = await desktop.sendChatTurn({
        threadId: activeThread?.threadId || undefined,
        engine: currentPrefs.engine,
        projectPath: summary.session.canonicalProjectPath,
        projectId: summary.project.projectId,
        sessionId: summary.session.sessionId,
        revision: summary.session.revision,
        packages: summary.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: text,
        contextRef,
        attachments: outgoingAttachments,
        provider: currentPrefs.provider,
        model: currentPrefs.model,
        baseUrl: currentPrefs.baseUrl || undefined,
        visionEnabled: currentPrefs.visionEnabled,
        cliExecutable: cliProfile?.command?.trim() || undefined,
        cliModel: cliProfile?.model?.trim() || undefined,
      })
      setActiveThread(updated)
      await refreshThreads()
    } catch (error) {
      setStreamingMessage(null)
      setStreamingThreadId("")
      setChatError(error instanceof Error ? error.message : String(error))
    }
  }

  const handleRollbackTurn = async (checkpointId: string) => {
    if (isStreaming || rollingBackId) return
    setRollingBackId(checkpointId)
    setChatError("")
    setChatNotice("")
    try {
      const res = await desktop.rollbackTurn({
        sessionId: summary.session.sessionId,
        projectPath: summary.session.canonicalProjectPath,
        checkpointId,
      })
      if (!res.ok) {
        setChatError(res.error)
        return
      }
      onSummaryChange?.(res.summary)
      if (res.thread) setActiveThread(res.thread)
      await refreshThreads()
      setChatNotice(`已撤回该轮修改并还原草稿（回放 ${res.replayedCount} 次前置事务，当前 rev ${res.summary.session.revision}）。`)
    } catch (error) {
      setChatError(error instanceof Error ? error.message : String(error))
    } finally {
      setRollingBackId("")
    }
  }

  const respondApproval = async (decision: AgentApprovalDecision) => {
    if (!pendingApproval) return
    await desktop.resolveAgentApproval(pendingApproval.approvalRequestId, decision)
    setPendingApproval(null)
  }

  const displayedMessages = [
    ...(activeThread?.messages ?? []),
    ...(streamingMessage ? [streamingMessage] : []),
  ]

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Chat Header */}
      <div className="flex shrink-0 items-center justify-between gap-1.5 border-b px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <select
            aria-label="切换对话会话"
            value={activeThread?.threadId ?? ""}
            onChange={(event) => void loadThread(event.target.value)}
            disabled={isStreaming}
            className="h-7 max-w-44 truncate rounded-md border bg-background px-2 text-xs"
          >
            <option value="">新建对话</option>
            {threads.map((item) => (
              <option key={item.threadId} value={item.threadId}>{item.title} ({item.messageCount})</option>
            ))}
          </select>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7 shrink-0"
            title="新建对话"
            aria-label="新建对话"
            disabled={isStreaming}
            onClick={() => { setActiveThread(null); setChatError("") }}
          >
            <MessageSquarePlus className="size-3.5" />
          </Button>
          {activeThread?.threadId ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7 shrink-0 text-muted-foreground hover:text-destructive"
              title="删除当前对话"
              aria-label="删除当前对话"
              disabled={isStreaming}
              onClick={async () => {
                await desktop.deleteChatThread(summary.session.canonicalProjectPath, activeThread.threadId)
                setActiveThread(null)
                await refreshThreads()
              }}
            >
              <Trash2 className="size-3.5" />
            </Button>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onOpenProjectSpec ? (
            <button
              type="button"
              onClick={onOpenProjectSpec}
              className="flex items-center gap-1 rounded-md border px-2 py-1 text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground"
              title="编辑工程 UI 规范卡（每轮自动挂载给 AI）"
            >
              <span className={`size-1.5 rounded-full ${hasUiSpec ? "bg-emerald-500" : "bg-muted-foreground/40"}`} aria-hidden="true" />
              <BookOpen className="size-3" aria-hidden="true" />
              <span>规范</span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={onOpenSettings}
            className="flex items-center gap-1 rounded-md border px-2 py-1 text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground"
            title="配置 BYOK 模型或外部 CLI 引擎"
          >
            <span className={`size-1.5 rounded-full ${prefs.engine !== "builtin-api" || !activeProviderPreset.requiresApiKey || byokHasKey ? "bg-emerald-500" : "bg-amber-400"}`} aria-hidden="true" />
            <span className="max-w-24 truncate">
              {isExternalCliEngineId(prefs.engine)
                ? getExternalCliMeta(prefs.engine).shortName
                : (prefs.model || activeProviderPreset.shortName)}
            </span>
            <Settings className="size-3" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* External MCP active lock banner */}
      {externalBusy ? (
        <div role="status" className="flex shrink-0 items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          <ShieldAlert className="size-4 shrink-0 text-amber-400" aria-hidden="true" />
          <span>外部 MCP Agent 正在操作当前工程，内置对话已临时锁定以防冲突。</span>
        </div>
      ) : null}

      {/* Message Feed */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {displayedMessages.length === 0 ? (
          <div className="space-y-4 py-4">
            <div className="rounded-xl border bg-card/70 p-4 text-center">
              <Bot className="mx-auto mb-2 size-8 text-blue-400" aria-hidden="true" />
              <p className="text-xs font-medium">用自然语言修改或验收 FairyGUI 界面</p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                可在画布切换「🎯 选元素」点中任意控件，或直接粘贴参考图让 AI 在安全草稿中修改并实时预览。
              </p>
            </div>
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium text-muted-foreground">快捷开始</p>
              {STARTER_PROMPTS.map((starter) => (
                <button
                  key={starter}
                  type="button"
                  disabled={externalBusy}
                  onClick={() => void sendMessage(starter)}
                  className="block w-full rounded-lg border bg-card/50 px-3 py-2 text-left text-xs text-muted-foreground transition-colors hover:border-foreground/30 hover:bg-accent hover:text-foreground"
                >
                  {starter}
                </button>
              ))}
            </div>
          </div>
        ) : (
          displayedMessages.map((msg) => (
            <ChatBubble
              key={msg.id}
              message={msg}
              canRollback={!isStreaming && !externalBusy && Boolean(msg.checkpointId)}
              rollingBack={Boolean(msg.checkpointId && rollingBackId === msg.checkpointId)}
              onRollback={(checkpointId) => void handleRollbackTurn(checkpointId)}
              onJumpToComponent={onJumpToComponent}
            />
          ))
        )}

        {/* Inline Save Approval Card while Agent Turn is paused */}
        {pendingApproval ? (
          <div role="alert" className="rounded-xl border border-amber-500/50 bg-amber-500/10 p-3 text-xs">
            <p className="font-semibold text-amber-200">AI 请求将改动写入工程磁盘</p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              操作：{pendingApproval.operation} · revision {pendingApproval.revision}
            </p>
            <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{pendingApproval.projectPath}</p>
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              <Button type="button" size="sm" className="h-7 px-2.5 text-[11px]" onClick={() => void respondApproval("approve")}>
                批准保存
              </Button>
              <Button type="button" size="sm" variant="secondary" className="h-7 px-2.5 text-[11px]" onClick={() => void respondApproval("approve-and-publish")}>
                <Play className="size-3" />保存并发布验证
              </Button>
              {pendingApproval.sessionEligible ? (
                <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-[11px]" onClick={() => void respondApproval("approve-session")}>
                  本会话连续保存
                </Button>
              ) : null}
              <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px]" onClick={() => void respondApproval("reject")}>
                先不保存
              </Button>
            </div>
          </div>
        ) : null}

        {/* Inline Save Approval Cards for External CLI / External MCP Save Grants */}
        {onDecideExternalApproval
          ? externalPendingApprovals
            .filter((item) => item.approvalRequestId !== pendingApproval?.approvalRequestId)
            .map((req) => (
              <div key={req.approvalRequestId} role="alert" className="rounded-xl border border-amber-500/50 bg-amber-500/10 p-3 text-xs">
                <p className="font-semibold text-amber-200">外部 Agent 请求写入工程磁盘</p>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  操作：{req.operation} · revision {req.revision}
                </p>
                <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{req.canonicalProjectPath}</p>
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  <Button type="button" size="sm" className="h-7 px-2.5 text-[11px]" onClick={() => void onDecideExternalApproval(req.approvalRequestId, "approve")}>
                    批准一次
                  </Button>
                  {req.sessionEligible ? (
                    <Button type="button" size="sm" variant="secondary" className="h-7 px-2 text-[11px]" onClick={() => void onDecideExternalApproval(req.approvalRequestId, "approve-session")}>
                      本会话连续保存
                    </Button>
                  ) : null}
                  <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-[11px]" onClick={() => void onDecideExternalApproval(req.approvalRequestId, "reject")}>
                    拒绝
                  </Button>
                </div>
              </div>
            ))
          : null}

        {chatNotice ? (
          <div role="status" className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 p-2 text-xs text-emerald-200">
            {chatNotice}
          </div>
        ) : null}

        {chatError ? (
          <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive">
            {chatError}
          </div>
        ) : null}
        <div ref={scrollEndRef} />
      </div>

      {/* Bottom Composer */}
      <div className="shrink-0 border-t bg-card/80 p-2.5">
        {/* Context & Attachment Chips */}
        {(contextRef || attachments.length > 0) ? (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            {contextRef ? (
              <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-200">
                <span className="truncate">
                  @{contextRef.componentName}{contextRef.nodeId ? ` / ${contextRef.nodeName ?? contextRef.nodeId}` : ""}
                </span>
                <button type="button" aria-label="移除选中上下文" onClick={onClearContext} className="hover:text-white">
                  <X className="size-3" />
                </button>
              </span>
            ) : null}
            {attachments.map((att, idx) => (
              <span key={`${att.name}:${idx}`} className="inline-flex items-center gap-1 rounded-md border bg-muted px-1.5 py-0.5 text-[11px]">
                <img src={`data:${att.mimeType};base64,${att.dataBase64}`} alt={att.name} className="size-4 rounded object-cover" />
                <span className="max-w-24 truncate">{att.name}</span>
                <button
                  type="button"
                  aria-label={`移除参考图 ${att.name}`}
                  onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                  className="text-muted-foreground hover:text-destructive"
                >
                  <X className="size-3" />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <textarea
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files)
            if (files.some((f) => f.type.startsWith("image/"))) {
              event.preventDefault()
              void addImageFiles(files)
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault()
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              void sendMessage()
            }
          }}
          disabled={externalBusy || isStreaming}
          rows={3}
          placeholder={externalBusy ? "等待外部 MCP Agent 操作结束…" : "描述修改需求（Enter 发送，Shift+Enter 换行，支持粘贴参考图）…"}
          className="w-full resize-none rounded-lg border bg-background px-2.5 py-2 text-xs leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        />

        <div className="mt-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-muted-foreground"
              disabled={externalBusy || isStreaming}
              onClick={() => fileInputRef.current?.click()}
            >
              <ImagePlus className="size-3.5" />参考图
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              onChange={(event) => {
                if (event.target.files?.length) void addImageFiles(event.target.files)
                event.target.value = ""
              }}
            />
          </div>

          {isStreaming ? (
            <Button
              type="button"
              size="sm"
              variant="destructive"
              className="h-7 px-2.5 text-xs"
              onClick={() => void desktop.abortChatTurn(streamingThreadId)}
            >
              <Square className="size-3" />停止
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              className="h-7 px-3 text-xs"
              disabled={externalBusy || !prompt.trim()}
              onClick={() => void sendMessage()}
            >
              <Send className="size-3" />发送
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

function ChatBubble({
  message,
  canRollback,
  rollingBack,
  onRollback,
  onJumpToComponent,
}: {
  message: ChatMessage
  canRollback: boolean
  rollingBack: boolean
  onRollback: (checkpointId: string) => void
  onJumpToComponent: (target: { packageId: string; componentId: string; mode?: "viewer" | "player"; artifactId?: string }) => void
}) {
  const [stepsExpanded, setStepsExpanded] = useState(false)
  const isUser = message.role === "user"
  const steps = message.steps ?? []
  const runningStep = steps.find((step) => step.status === "running" || step.status === "awaiting_approval")
  const screenshots = steps.filter((step) => Boolean(step.screenshotDataUrl))

  return (
    <div className={`space-y-1.5 ${isUser ? "pl-5" : ""}`}>
      <div className="flex items-center justify-between gap-1.5 text-[11px] text-muted-foreground">
        <div className="flex min-w-0 items-center gap-1.5">
          {isUser ? <User className="size-3" aria-hidden="true" /> : <Bot className="size-3 text-blue-400" aria-hidden="true" />}
          <span>
            {isUser
              ? "你"
              : (message.engineId && isExternalCliEngineId(message.engineId)
                ? getExternalCliMeta(message.engineId).shortName
                : "FairyGUI 助手")}
          </span>
          {message.contextRef ? (
            <Badge variant="outline" className="h-4 px-1 text-[10px]">
              @{message.contextRef.componentName}{message.contextRef.nodeName ? `/${message.contextRef.nodeName}` : ""}
            </Badge>
          ) : null}
        </div>
        {!isUser && canRollback && message.checkpointId ? (
          <button
            type="button"
            disabled={rollingBack}
            onClick={() => onRollback(message.checkpointId!)}
            title="将未保存草稿精确撤回到本轮 AI 修改前的检查点"
            className="inline-flex shrink-0 items-center gap-1 rounded border border-border/70 px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:border-amber-400/60 hover:bg-amber-500/10 hover:text-amber-200 disabled:opacity-50"
          >
            <RotateCcw className={`size-2.5 ${rollingBack ? "animate-spin" : ""}`} aria-hidden="true" />
            {rollingBack ? "回退中…" : "撤回本轮修改"}
          </button>
        ) : null}
      </div>

      {/* Collapsible Tool Timeline */}
      {!isUser && steps.length > 0 ? (
        <div className="rounded-lg border bg-muted/35 px-2.5 py-1.5 text-[11px]">
          <button
            type="button"
            onClick={() => setStepsExpanded((prev) => !prev)}
            className="flex w-full items-center gap-1.5 text-left text-muted-foreground hover:text-foreground"
          >
            {stepsExpanded ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />}
            {runningStep ? <Loader2 className="size-3 shrink-0 animate-spin text-blue-400" /> : <CheckCircle2 className="size-3 shrink-0 text-emerald-500" />}
            <span className="truncate font-medium">
              {runningStep ? `${runningStep.label}…` : `已执行 ${steps.length} 个步骤`}
            </span>
          </button>
          {stepsExpanded ? (
            <ul className="mt-2 space-y-1.5 border-t pt-2">
              {steps.map((step) => (
                <ToolStepRow key={step.id} step={step} />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {/* Inline Rendered Canvas Screenshots */}
      {!isUser && screenshots.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {screenshots.map((step) => (
            <button
              key={step.id}
              type="button"
              onClick={() => step.targetComponent && onJumpToComponent(step.targetComponent)}
              title="点击将中央画布跳转到此组件"
              className="group overflow-hidden rounded-lg border bg-[#202226] text-left transition-colors hover:border-blue-400"
            >
              <img src={step.screenshotDataUrl} alt={step.label} className="max-h-28 max-w-44 object-contain" />
              <div className="border-t bg-card/90 px-2 py-1 text-[10px] text-muted-foreground group-hover:text-foreground">
                {step.label}
              </div>
            </button>
          ))}
        </div>
      ) : null}

      {/* User Attachments */}
      {isUser && message.attachments?.length ? (
        <div className="flex flex-wrap gap-1.5">
          {message.attachments.map((att, idx) => (
            <img key={`${att.name}:${idx}`} src={att.dataUrl} alt={att.name} className="max-h-24 rounded-md border object-contain" />
          ))}
        </div>
      ) : null}

      {/* Text Content */}
      {(message.text || (!isUser && runningStep)) ? (
        <div className={`whitespace-pre-wrap break-words rounded-xl px-3 py-2 text-xs leading-relaxed ${isUser ? "bg-primary text-primary-foreground" : "border bg-card text-card-foreground"}`}>
          {message.text || "正在思考并调用工具…"}
        </div>
      ) : null}
    </div>
  )
}

function ToolStepRow({ step }: { step: AgentToolStep }) {
  return (
    <li className="space-y-0.5 text-[10px]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">{step.label}</span>
        <Badge variant={step.status === "error" ? "destructive" : step.status === "awaiting_approval" ? "secondary" : "outline"} className="h-4 px-1 text-[9px]">
          {step.status === "done" ? "完成" : step.status === "running" ? "进行中" : step.status === "awaiting_approval" ? "待审批" : "失败"}
        </Badge>
      </div>
      {step.outputSummary ? <p className="truncate font-mono text-muted-foreground">{step.outputSummary}</p> : null}
    </li>
  )
}
