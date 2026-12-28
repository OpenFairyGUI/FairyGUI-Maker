import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ArrowDown,
  BookOpen,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  ImagePlus,
  Link2,
  Loader2,
  Maximize2,
  MessageSquarePlus,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  Settings,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  User,
  X,
} from "lucide-react"
import { useCallback, useEffect, useId, useRef, useState } from "react"

import {
  BYOK_PREFS_EVENT,
  IMAGE_GEN_PREFS_EVENT,
  loadByokPreferences,
  loadImageGenPreferences,
  saveImageGenPreferences,
  toDesktopImageGenClientConfig,
  type ByokPreferences,
  type ImageGenPreferences,
  type SettingsTabId,
} from "@/components/desktop-dialogs"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ChatMarkdown } from "@/components/ui/chat-markdown"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { getDesktopApi } from "@/lib/desktop-bridge"
import {
  getAgentProviderPreset,
  getExternalCliMeta,
  getImageGenProviderPreset,
  isExternalCliEngineId,
  type AssetInsertMode,
} from "../../agent-catalog"
import {
  applyStreamingStepUpdate,
  applyStreamingTextDelta,
  buildChatDisplayBlocks,
} from "../../agent-message-segments"
import { summarizeToolStepOutput } from "../../agent-step-summary"
import type {
  AgentApprovalDecision,
  AgentAttachment,
  AgentCanvasSyncEvent,
  AgentContextRef,
  AgentHandoffRef,
  AgentStreamEvent,
  AgentToolStep,
  ChatMessage,
  ChatThread,
  ChatThreadSummary,
  PendingGeneratedAssetItem,
} from "../../server/agent-runner"
import type { DesktopProjectSummary } from "../../server/desktop-projects"

const STARTER_PROMPTS = [
  "检查当前组件的布局结构与潜在对齐问题",
  "帮我给当前选中的按钮补充禁用/按下状态并预览",
  "复用现有包资源优化当前界面配色和间距，先保持草稿",
  "审查工程里的断链与未使用资源并给出清理建议",
] as const

function formatThreadTime(iso: string): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ""
  const diffMs = Date.now() - ts
  if (diffMs < 60_000) return "刚刚"
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}分钟前`
  const date = new Date(ts)
  const now = new Date()
  const hh = String(date.getHours()).padStart(2, "0")
  const mm = String(date.getMinutes()).padStart(2, "0")
  if (
    date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  ) {
    return `${hh}:${mm}`
  }
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

type PendingAgentApproval = {
  approvalRequestId: string
  sessionId: string
  revision: number
  operation: string
  projectPath: string
  sessionEligible: boolean
}

type PendingAssetApprovalState = {
  approvalRequestId: string
  batchId: string
  sessionId: string
  packageId: string
  folderPath: string
  items: PendingGeneratedAssetItem[]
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
  handoffRef,
  onClearHandoff,
  onPickDesignSource,
  onSubmitFigmaUrl,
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
  onStreamingChange,
}: {
  summary: DesktopProjectSummary
  contextRef: AgentContextRef | null
  onClearContext: () => void
  handoffRef?: AgentHandoffRef | null
  onClearHandoff?: () => void
  onPickDesignSource?: () => void
  onSubmitFigmaUrl?: (url: string) => void
  externalBusy: boolean
  externalPendingApprovals?: ExternalPendingApproval[]
  onDecideExternalApproval?: (approvalRequestId: string, decision: "approve" | "approve-session" | "reject" | "revoke") => Promise<void>
  injectedAttachment: AgentAttachment | null
  onConsumeInjectedAttachment: () => void
  injectedPrompt?: { id: string; text: string; autoSend?: boolean } | null
  onConsumeInjectedPrompt?: () => void
  hasUiSpec?: boolean
  onOpenProjectSpec?: () => void
  onOpenSettings: (tab?: SettingsTabId) => void
  onSummaryChange?: (next: DesktopProjectSummary) => void
  onCanvasSync: (sync: AgentCanvasSyncEvent) => void
  onJumpToComponent: (target: { packageId: string; componentId: string; mode?: "viewer" | "player"; artifactId?: string }) => void
  onStreamingChange?: (streaming: boolean) => void
}) {
  const desktop = getDesktopApi()!
  const sessionPopoverId = useId()
  const sessionPopoverRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const feedScrollRef = useRef<HTMLDivElement>(null)
  const scrollEndRef = useRef<HTMLDivElement>(null)
  const composerInputRef = useRef<HTMLTextAreaElement>(null)
  const pinnedToBottomRef = useRef(true)
  const lastTurnErroredRef = useRef(false)
  const lastOutgoingRef = useRef<{
    prompt: string
    attachments: AgentAttachment[]
    handoffRef: AgentHandoffRef | null
    optimisticId: string
  } | null>(null)

  const [threads, setThreads] = useState<ChatThreadSummary[]>([])
  const [activeThread, setActiveThread] = useState<ChatThread | null>(null)
  const [streamingMessage, setStreamingMessage] = useState<ChatMessage | null>(null)
  const [streamingThreadId, setStreamingThreadId] = useState<string>("")
  const [pendingApproval, setPendingApproval] = useState<PendingAgentApproval | null>(null)
  const [pendingAssetApproval, setPendingAssetApproval] = useState<PendingAssetApprovalState | null>(null)
  const [selectedAssetIds, setSelectedAssetIds] = useState<string[]>([])
  const [editingAssetId, setEditingAssetId] = useState<string | null>(null)
  const [editingAssetPrompt, setEditingAssetPrompt] = useState("")
  const [regeneratingAssetId, setRegeneratingAssetId] = useState<string | null>(null)
  const [byokPrefs, setByokPrefs] = useState<ByokPreferences>(loadByokPreferences)
  const [imageGenPrefs, setImageGenPrefs] = useState<ImageGenPreferences>(loadImageGenPreferences)
  const [prompt, setPrompt] = useState("")
  const [attachments, setAttachments] = useState<AgentAttachment[]>([])
  const [byokHasKey, setByokHasKey] = useState(false)
  const [chatError, setChatError] = useState("")
  const [chatNotice, setChatNotice] = useState("")
  const [failedDraft, setFailedDraft] = useState<{
    prompt: string
    attachments: AgentAttachment[]
    handoffRef: AgentHandoffRef | null
  } | null>(null)
  const [pinnedToBottom, setPinnedToBottom] = useState(true)
  const [lightboxImage, setLightboxImage] = useState<{ src: string; title: string } | null>(null)
  const [rollingBackId, setRollingBackId] = useState("")
  const [figmaUrlInputOpen, setFigmaUrlInputOpen] = useState(false)
  const [figmaUrlDraft, setFigmaUrlDraft] = useState("")
  const [threadFilter, setThreadFilter] = useState<"active" | "archived">("active")
  const [archivingThreadId, setArchivingThreadId] = useState("")
  const [recentlyArchived, setRecentlyArchived] = useState<{ threadId: string; title: string } | null>(null)
  const [pendingDeleteThread, setPendingDeleteThread] = useState<ChatThreadSummary | null>(null)
  const [deletingThread, setDeletingThread] = useState(false)

  const prefs = byokPrefs
  const activeProviderPreset = getAgentProviderPreset(prefs.provider)
  const isStreaming = Boolean(streamingMessage)

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    pinnedToBottomRef.current = true
    setPinnedToBottom(true)
    scrollEndRef.current?.scrollIntoView({ behavior, block: "end" })
  }, [])

  const handleFeedScroll = useCallback(() => {
    const el = feedScrollRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distanceFromBottom <= 60
    pinnedToBottomRef.current = nearBottom
    setPinnedToBottom(nearBottom)
  }, [])

  const copyChatText = useCallback((value: string, label: string) => {
    void navigator.clipboard?.writeText(value).then(() => {
      setRecentlyArchived(null)
      setChatNotice(`已复制${label}。`)
      window.setTimeout(() => setChatNotice((prev) => (prev === `已复制${label}。` ? "" : prev)), 1800)
    }).catch(() => undefined)
  }, [])

  useEffect(() => {
    onStreamingChange?.(isStreaming)
  }, [isStreaming, onStreamingChange])

  const refreshThreads = async () => {
    const list = await desktop.listChatThreads(summary.session.canonicalProjectPath)
    setThreads(list)
  }

  useEffect(() => {
    setActiveThread(null)
    setStreamingMessage(null)
    setPendingApproval(null)
    setChatError("")
    setChatNotice("")
    setRecentlyArchived(null)
    setPendingDeleteThread(null)
    setThreadFilter("active")
    setFailedDraft(null)
    void refreshThreads()
  }, [summary.session.canonicalProjectPath])

  useEffect(() => {
    void desktop.getSecretStatus(`byok.${prefs.provider}.apiKey`).then(setByokHasKey)
  }, [desktop, prefs.provider])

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
      window.requestAnimationFrame(() => composerInputRef.current?.focus())
    }
  }, [injectedPrompt?.id])

  useEffect(() => {
    if (!pinnedToBottomRef.current) return
    scrollEndRef.current?.scrollIntoView({ behavior: isStreaming ? "auto" : "smooth", block: "end" })
  }, [activeThread?.messages.length, streamingMessage?.text, streamingMessage?.steps?.length, streamingMessage?.segments?.length, pendingApproval, pendingAssetApproval, isStreaming])

  useEffect(() => {
    const syncAllPrefs = () => {
      const nextByok = loadByokPreferences()
      setByokPrefs(nextByok)
      setImageGenPrefs(loadImageGenPreferences())
      void desktop.getSecretStatus(`byok.${nextByok.provider}.apiKey`).then(setByokHasKey)
    }
    window.addEventListener("focus", syncAllPrefs)
    window.addEventListener("storage", syncAllPrefs)
    window.addEventListener(IMAGE_GEN_PREFS_EVENT, syncAllPrefs)
    window.addEventListener(BYOK_PREFS_EVENT, syncAllPrefs)
    return () => {
      window.removeEventListener("focus", syncAllPrefs)
      window.removeEventListener("storage", syncAllPrefs)
      window.removeEventListener(IMAGE_GEN_PREFS_EVENT, syncAllPrefs)
      window.removeEventListener(BYOK_PREFS_EVENT, syncAllPrefs)
    }
  }, [desktop])

  useEffect(() => {
    if (!lightboxImage) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setLightboxImage(null)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [lightboxImage])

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
          segments: [],
        })
        setPendingApproval(null)
        setPendingAssetApproval(null)
        setSelectedAssetIds([])
        setEditingAssetId(null)
        return
      }
      if (event.type === "text-delta") {
        setStreamingMessage((prev) => (prev && prev.id === event.messageId ? applyStreamingTextDelta(prev, event.delta) : prev))
        return
      }
      if (event.type === "step-update") {
        setStreamingMessage((prev) => (prev && prev.id === event.messageId ? applyStreamingStepUpdate(prev, event.step) : prev))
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
      if (event.type === "asset-approval-required") {
        setPendingAssetApproval({
          approvalRequestId: event.approvalRequestId,
          batchId: event.batchId,
          sessionId: event.sessionId,
          packageId: event.packageId,
          folderPath: event.folderPath,
          items: event.items,
        })
        setSelectedAssetIds(event.items.map((item) => item.assetId))
        setEditingAssetId(null)
        setEditingAssetPrompt("")
        return
      }
      if (event.type === "asset-approval-updated") {
        setPendingAssetApproval((prev) => (
          prev && prev.approvalRequestId === event.approvalRequestId
            ? { ...prev, items: event.items }
            : prev
        ))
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
        setPendingAssetApproval(null)
        setSelectedAssetIds([])
        setEditingAssetId(null)
        if (event.type === "turn-error") {
          lastTurnErroredRef.current = true
          setChatError(event.error)
          if (lastOutgoingRef.current) {
            const snapshot = lastOutgoingRef.current
            setFailedDraft({
              prompt: snapshot.prompt,
              attachments: snapshot.attachments,
              handoffRef: snapshot.handoffRef,
            })
          }
        }
      }
    })
    return unsubscribe
  }, [desktop, onCanvasSync])

  const closeSessionPopover = () => {
    const el = sessionPopoverRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null
    try {
      el?.hidePopover?.()
    } catch {
      // Ignore if already closed or unsupported.
    }
  }

  const loadThread = async (threadId: string) => {
    closeSessionPopover()
    if (!threadId) {
      setActiveThread(null)
      setChatError("")
      return
    }
    const loaded = await desktop.getChatThread(summary.session.canonicalProjectPath, threadId)
    setActiveThread(loaded)
    setChatError("")
    setRecentlyArchived(null)
  }

  const handleArchiveThread = async (target: ChatThreadSummary, archived: boolean) => {
    if (isStreaming || archivingThreadId) return
    setArchivingThreadId(target.threadId)
    setChatError("")
    try {
      const updated = await desktop.archiveChatThread(summary.session.canonicalProjectPath, target.threadId, archived)
      await refreshThreads()
      if (archived) {
        if (activeThread?.threadId === target.threadId) {
          setActiveThread(null)
          closeSessionPopover()
        }
        setRecentlyArchived({ threadId: target.threadId, title: target.title || "未命名对话" })
        setChatNotice(`已归档会话「${target.title || "未命名对话"}」，可在会话列表「已归档」中随时查看或恢复。`)
      } else {
        if (activeThread?.threadId === target.threadId && updated) {
          setActiveThread(updated)
        }
        if (recentlyArchived?.threadId === target.threadId) {
          setRecentlyArchived(null)
        }
        setThreadFilter("active")
        setChatNotice(`已恢复会话「${target.title || "未命名对话"}」至进行中列表。`)
      }
    } catch (error) {
      setChatError(error instanceof Error ? error.message : String(error))
    } finally {
      setArchivingThreadId("")
    }
  }

  const requestDeleteThread = (target: ChatThreadSummary) => {
    closeSessionPopover()
    setPendingDeleteThread(target)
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

  const sendMessage = async (
    overrideText?: string,
    overrideOptions?: { attachments?: AgentAttachment[]; handoffRef?: AgentHandoffRef | null },
  ) => {
    const text = (overrideText ?? prompt).trim()
    if (!text || isStreaming || externalBusy) return
    const currentPrefs = loadByokPreferences()
    setByokPrefs(currentPrefs)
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
    setRecentlyArchived(null)
    setFailedDraft(null)
    lastTurnErroredRef.current = false
    const outgoingAttachments = overrideOptions?.attachments ? [...overrideOptions.attachments] : [...attachments]
    const outgoingHandoff = overrideOptions?.handoffRef !== undefined ? overrideOptions.handoffRef : (handoffRef ?? null)
    const optimisticId = `local_${Date.now()}`
    lastOutgoingRef.current = {
      prompt: text,
      attachments: outgoingAttachments,
      handoffRef: outgoingHandoff,
      optimisticId,
    }
    if (overrideText === undefined) setPrompt("")
    if (!overrideOptions?.attachments) setAttachments([])
    if (outgoingHandoff && overrideOptions?.handoffRef === undefined) onClearHandoff?.()

    // Optimistically show user message while awaiting stream start.
    const optimisticUser: ChatMessage = {
      id: optimisticId,
      role: "user",
      text,
      createdAt: new Date().toISOString(),
      contextRef,
      ...(outgoingHandoff ? { handoffRef: outgoingHandoff } : {}),
      ...(outgoingAttachments.length ? { attachments: outgoingAttachments.map((att) => ({ name: att.name, mimeType: att.mimeType, dataUrl: `data:${att.mimeType};base64,${att.dataBase64}` })) } : {}),
    }
    pinnedToBottomRef.current = true
    setPinnedToBottom(true)
    setActiveThread((prev) => prev
      ? { ...prev, messages: [...prev.messages, optimisticUser], messageCount: prev.messages.length + 1 }
      : { threadId: "", projectPath: summary.session.canonicalProjectPath, title: text.slice(0, 42), updatedAt: optimisticUser.createdAt, messageCount: 1, messages: [optimisticUser] })

    try {
      const latestImagePrefs = loadImageGenPreferences()
      setImageGenPrefs(latestImagePrefs)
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
        handoffRef: outgoingHandoff,
        attachments: outgoingAttachments,
        provider: currentPrefs.provider,
        model: currentPrefs.model,
        baseUrl: currentPrefs.baseUrl || undefined,
        visionEnabled: currentPrefs.visionEnabled,
        cliExecutable: cliProfile?.command?.trim() || undefined,
        cliModel: cliProfile?.model?.trim() || undefined,
        imageGen: toDesktopImageGenClientConfig(latestImagePrefs, currentPrefs),
        assetInsertMode: latestImagePrefs.assetInsertMode,
      })
      setActiveThread(updated)
      await refreshThreads()
      if (!lastTurnErroredRef.current) {
        lastOutgoingRef.current = null
        setFailedDraft(null)
      }
    } catch (error) {
      setStreamingMessage(null)
      setStreamingThreadId("")
      setChatError(error instanceof Error ? error.message : String(error))
      setFailedDraft({
        prompt: text,
        attachments: outgoingAttachments,
        handoffRef: outgoingHandoff,
      })
      // Remove unsaved optimistic user message so retrying will not duplicate it.
      setActiveThread((prev) => {
        if (!prev) return null
        const remaining = prev.messages.filter((msg) => msg.id !== optimisticId)
        if (remaining.length === 0 && !prev.threadId) return null
        return { ...prev, messages: remaining, messageCount: remaining.length }
      })
      // Preserve draft in composer when user hasn't started typing something else.
      setPrompt((curr) => (curr.trim() ? curr : text))
      if (outgoingAttachments.length > 0) {
        setAttachments((curr) => (curr.length > 0 ? curr : outgoingAttachments))
      }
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
      setChatNotice(
        res.restoredMode === "native-checkpoint"
          ? `已撤回该轮修改并瞬时还原草稿（当前 rev ${res.summary.session.revision}）。`
          : `已撤回该轮修改并还原草稿（回放 ${res.replayedCount} 次前置事务，当前 rev ${res.summary.session.revision}）。`,
      )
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

  const toggleAssetInsertMode = () => {
    const latest = loadImageGenPreferences()
    const nextMode: AssetInsertMode = latest.assetInsertMode === "confirm" ? "auto" : "confirm"
    const updated: ImageGenPreferences = { ...latest, assetInsertMode: nextMode }
    saveImageGenPreferences(updated)
    setImageGenPrefs(updated)
  }

  const toggleAssetSelection = (assetId: string) => {
    setSelectedAssetIds((prev) => (
      prev.includes(assetId) ? prev.filter((id) => id !== assetId) : [...prev, assetId]
    ))
  }

  const handleRegeneratePendingItem = async (assetId: string, nextPrompt: string) => {
    if (!pendingAssetApproval || regeneratingAssetId) return
    const trimmed = nextPrompt.trim()
    if (!trimmed) return
    setRegeneratingAssetId(assetId)
    setChatError("")
    try {
      const res = await desktop.regeneratePendingAsset({
        approvalRequestId: pendingAssetApproval.approvalRequestId,
        assetId,
        prompt: trimmed,
      })
      if (!res.ok) {
        setChatError(`单张重抽失败：${res.error}`)
        return
      }
      setPendingAssetApproval((prev) => (prev ? { ...prev, items: res.items } : prev))
      setSelectedAssetIds((prev) => {
        const replaced = prev.map((id) => (id === assetId ? res.item.assetId : id))
        return replaced.includes(res.item.assetId) ? replaced : [...replaced, res.item.assetId]
      })
      setEditingAssetId(null)
      setEditingAssetPrompt("")
    } catch (error) {
      setChatError(error instanceof Error ? error.message : String(error))
    } finally {
      setRegeneratingAssetId(null)
    }
  }

  const respondAssetApproval = async (action: "approve" | "skip") => {
    if (!pendingAssetApproval) return
    await desktop.resolveAgentAssetApproval(
      pendingAssetApproval.approvalRequestId,
      action === "approve"
        ? { action: "approve", selectedAssetIds }
        : { action: "skip" },
    )
    setPendingAssetApproval(null)
    setSelectedAssetIds([])
    setEditingAssetId(null)
  }

  const displayedMessages = [
    ...(activeThread?.messages ?? []),
    ...(streamingMessage ? [streamingMessage] : []),
  ]

  const activeThreads = threads.filter((item) => !item.archivedAt)
  const archivedThreads = threads
    .filter((item) => Boolean(item.archivedAt))
    .sort((a, b) => (b.archivedAt ?? b.updatedAt).localeCompare(a.archivedAt ?? a.updatedAt))
  const visibleThreads = threadFilter === "archived" ? archivedThreads : activeThreads

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-x-hidden">
      {/* Chat Header */}
      <div className="flex shrink-0 items-center justify-between gap-1.5 border-b px-2.5 py-2">
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            popoverTarget={sessionPopoverId}
            disabled={isStreaming}
            aria-label={`切换或管理对话会话：${activeThread?.threadId ? activeThread.title : "新建对话"}`}
            title="切换、归档或删除对话会话"
            className="flex h-7 max-w-44 min-w-0 items-center gap-1.5 rounded-md border bg-background px-2 text-xs text-foreground transition-colors hover:bg-accent disabled:opacity-50"
          >
            {activeThread?.archivedAt ? (
              <Archive className="size-3 shrink-0 text-amber-500" aria-hidden="true" />
            ) : null}
            <span className="truncate">
              {activeThread?.threadId ? activeThread.title : "新建对话"}
            </span>
            {activeThread?.threadId ? (
              <span className="shrink-0 text-[10px] text-muted-foreground">({activeThread.messageCount})</span>
            ) : archivedThreads.length > 0 ? (
              <span className="shrink-0 text-[10px] text-muted-foreground">({activeThreads.length}/{archivedThreads.length})</span>
            ) : null}
            <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          </button>

          {/* Session Manager Popover (native top-layer light-dismiss + CSS Anchor Positioning) */}
          <div
            id={sessionPopoverId}
            ref={sessionPopoverRef}
            popover="auto"
            className="maker-anchored-popover w-76 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border bg-popover p-0 text-popover-foreground shadow-2xl"
          >
            <div className="flex items-center justify-between gap-1 border-b bg-muted/30 px-2.5 py-2">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-pressed={threadFilter === "active"}
                  onClick={() => setThreadFilter("active")}
                  className={`inline-flex min-h-6 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                    threadFilter === "active"
                      ? "bg-primary/15 text-primary"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground"
                  }`}
                >
                  <span>进行中</span>
                  <span className="text-[10px] opacity-80">{activeThreads.length}</span>
                </button>
                <button
                  type="button"
                  aria-pressed={threadFilter === "archived"}
                  onClick={() => setThreadFilter("archived")}
                  className={`inline-flex min-h-6 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                    threadFilter === "archived"
                      ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground"
                  }`}
                >
                  <Archive className="size-3" aria-hidden="true" />
                  <span>已归档</span>
                  <span className="text-[10px] opacity-80">{archivedThreads.length}</span>
                </button>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-[11px]"
                disabled={isStreaming}
                onClick={() => {
                  closeSessionPopover()
                  setActiveThread(null)
                  setChatError("")
                  setRecentlyArchived(null)
                }}
              >
                <MessageSquarePlus className="size-3" aria-hidden="true" />
                <span>新建</span>
              </Button>
            </div>

            <div className="max-h-72 overflow-y-auto p-1.5">
              {visibleThreads.length === 0 ? (
                <p className="px-3 py-6 text-center text-xs text-muted-foreground">
                  {threadFilter === "archived" ? "暂无已归档会话" : "暂无进行中会话，发送消息即可自动创建"}
                </p>
              ) : (
                <ul className="space-y-1">
                  {visibleThreads.map((item) => {
                    const isCurrent = activeThread?.threadId === item.threadId
                    const isArchived = Boolean(item.archivedAt)
                    const isBusy = archivingThreadId === item.threadId
                    const labelTitle = item.title || "未命名对话"
                    return (
                      <li
                        key={item.threadId}
                        className={`group flex items-center gap-1 rounded-lg border px-1.5 py-1 transition-colors ${
                          isCurrent
                            ? "border-primary/40 bg-primary/10"
                            : "border-transparent hover:border-border/70 hover:bg-accent/70"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => void loadThread(item.threadId)}
                          title={labelTitle}
                          className="min-w-0 flex-1 py-0.5 text-left"
                        >
                          <div className="truncate text-xs font-medium text-foreground">{labelTitle}</div>
                          <div className="mt-0.5 flex items-center gap-2 text-[10px] text-muted-foreground">
                            <span>{item.messageCount} 条消息</span>
                            <span>{formatThreadTime(isArchived ? (item.archivedAt ?? item.updatedAt) : item.updatedAt)}</span>
                          </div>
                        </button>
                        <div className="flex shrink-0 items-center gap-0.5">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-6 min-h-6 min-w-6 text-muted-foreground hover:text-foreground"
                            disabled={isStreaming || isBusy}
                            title={isArchived ? "恢复至进行中" : "归档会话"}
                            aria-label={isArchived ? `取消归档会话「${labelTitle}」` : `归档会话「${labelTitle}」`}
                            onClick={() => void handleArchiveThread(item, !isArchived)}
                          >
                            {isBusy ? (
                              <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                            ) : isArchived ? (
                              <ArchiveRestore className="size-3.5" aria-hidden="true" />
                            ) : (
                              <Archive className="size-3.5" aria-hidden="true" />
                            )}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-6 min-h-6 min-w-6 text-muted-foreground hover:text-destructive"
                            disabled={isStreaming || isBusy}
                            title="删除会话"
                            aria-label={`删除会话「${labelTitle}」`}
                            onClick={() => requestDeleteThread(item)}
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                          </Button>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7 shrink-0"
            title="新建对话"
            aria-label="新建对话"
            disabled={isStreaming}
            onClick={() => {
              setActiveThread(null)
              setChatError("")
              setRecentlyArchived(null)
            }}
          >
            <MessageSquarePlus className="size-3.5" />
          </Button>
          {activeThread?.threadId ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
                title={activeThread.archivedAt ? "取消归档当前对话" : "归档当前对话"}
                aria-label={activeThread.archivedAt ? "取消归档当前对话" : "归档当前对话"}
                disabled={isStreaming || archivingThreadId === activeThread.threadId}
                onClick={() => void handleArchiveThread(activeThread, !activeThread.archivedAt)}
              >
                {archivingThreadId === activeThread.threadId ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                ) : activeThread.archivedAt ? (
                  <ArchiveRestore className="size-3.5" aria-hidden="true" />
                ) : (
                  <Archive className="size-3.5" aria-hidden="true" />
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7 shrink-0 text-muted-foreground hover:text-destructive"
                title="删除当前对话"
                aria-label="删除当前对话"
                disabled={isStreaming}
                onClick={() => requestDeleteThread(activeThread)}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </>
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
              onClick={() => onOpenSettings()}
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

      {/* Archived Thread Banner */}
      {activeThread?.threadId && activeThread.archivedAt ? (
        <div role="status" className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-800 dark:text-amber-200">
          <span className="flex min-w-0 items-center gap-1.5">
            <Archive className="size-3.5 shrink-0 text-amber-500" aria-hidden="true" />
            <span className="truncate">此会话已归档，发送新消息将自动恢复。</span>
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-6 px-2 text-[10px]"
              disabled={isStreaming || archivingThreadId === activeThread.threadId}
              onClick={() => void handleArchiveThread(activeThread, false)}
            >
              <ArchiveRestore className="size-3" aria-hidden="true" />取消归档
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[10px] text-destructive hover:text-destructive"
              disabled={isStreaming}
              onClick={() => requestDeleteThread(activeThread)}
            >
              <Trash2 className="size-3" aria-hidden="true" />删除
            </Button>
          </div>
        </div>
      ) : null}

      {/* External MCP active lock banner (suppressed while our own turn is streaming via external CLI) */}
      {externalBusy && !isStreaming ? (
        <div role="status" className="flex shrink-0 items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
          <ShieldAlert className="size-4 shrink-0 text-amber-400" aria-hidden="true" />
          <span>外部 MCP Agent 正在操作当前工程，内置对话已临时锁定以防冲突。</span>
        </div>
      ) : null}

      {/* Message Feed */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={feedScrollRef} onScroll={handleFeedScroll} className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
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
              isStreaming={Boolean(streamingMessage && msg.id === streamingMessage.id)}
              canRollback={!isStreaming && !externalBusy && Boolean(msg.checkpointId)}
              canRetryUser={!isStreaming && !externalBusy && msg.role === "user" && Boolean(msg.text.trim())}
              rollingBack={Boolean(msg.checkpointId && rollingBackId === msg.checkpointId)}
              onRollback={(checkpointId) => void handleRollbackTurn(checkpointId)}
              onRetryUser={(text) => void sendMessage(text)}
              onQuoteUser={(text) => {
                setPrompt(text)
                window.requestAnimationFrame(() => composerInputRef.current?.focus())
              }}
              onCopyText={copyChatText}
              onOpenExternalUrl={(url) => void desktop.openExternalUrl(url)}
              onPreviewImage={(src, title) => setLightboxImage({ src, title })}
              onJumpToComponent={onJumpToComponent}
            />
          ))
        )}

        {/* Inline Generated Asset Approval Card while Agent Turn is paused (Stage & Confirm mode) */}
        {pendingAssetApproval ? (
          <div role="region" aria-label="待选 AI 素材确认卡" className="rounded-xl border border-sky-500/50 bg-sky-500/10 p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <p className="flex items-center gap-1.5 font-semibold text-sky-800 dark:text-sky-200">
                <Sparkles className="size-3.5 text-sky-600 dark:text-sky-300" aria-hidden="true" />
                挑选要入包的 AI 素材（{selectedAssetIds.length}/{pendingAssetApproval.items.length}）
              </p>
              <Badge variant="outline" className="h-4 border-sky-500/40 px-1.5 font-mono text-[9px] text-sky-800 dark:text-sky-200">
                {pendingAssetApproval.folderPath}
              </Badge>
            </div>
            <p className="mt-1 text-[11px] text-muted-foreground">
              确认后仅写入当前未保存草稿（绝不直写磁盘），可勾选采用或对单张改词重抽。
            </p>
            <div className="mt-2.5 grid grid-cols-2 gap-2">
              {pendingAssetApproval.items.map((item) => {
                const checked = selectedAssetIds.includes(item.assetId)
                const isEditing = editingAssetId === item.assetId
                const isRegen = regeneratingAssetId === item.assetId
                return (
                  <div
                    key={item.assetId}
                    className={`rounded-lg border p-1.5 transition ${
                      checked ? "border-sky-400/60 bg-card/90" : "border-border/60 bg-card/40 opacity-65"
                    }`}
                  >
                    <div
                      className="maker-checkerboard relative flex h-24 items-center justify-center overflow-hidden rounded border border-border"
                    >
                      <img src={item.previewDataUrl} alt={item.name} className="max-h-full max-w-full object-contain" />
                      <label className="absolute right-1 top-1 flex cursor-pointer items-center rounded bg-background/85 p-0.5 shadow">
                        <input
                          type="checkbox"
                          aria-label={`选择采用 ${item.name}`}
                          checked={checked}
                          onChange={() => toggleAssetSelection(item.assetId)}
                        />
                      </label>
                      {isRegen ? (
                        <div className="absolute inset-0 flex items-center justify-center bg-background/70">
                          <Loader2 className="size-4 animate-spin text-sky-600 dark:text-sky-300" />
                        </div>
                      ) : null}
                    </div>
                    <div className="mt-1.5 flex items-center justify-between gap-1">
                      <span className="truncate font-mono text-[10px] font-medium" title={item.name}>{item.name}</span>
                      <span className="shrink-0 font-mono text-[9px] text-muted-foreground">{item.width}×{item.height}</span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-1">
                      <div className="flex flex-wrap gap-1">
                        <Badge variant="outline" className="h-4 px-1 text-[9px]">{item.category}</Badge>
                        {item.appliedScale9Grid ? (
                          <Badge variant="secondary" className="h-4 px-1 text-[9px]">9-slice</Badge>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        disabled={Boolean(regeneratingAssetId)}
                        onClick={() => {
                          if (isEditing) {
                            setEditingAssetId(null)
                          } else {
                            setEditingAssetId(item.assetId)
                            setEditingAssetPrompt(item.prompt)
                          }
                        }}
                        className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] text-sky-700 hover:bg-sky-500/20 disabled:opacity-50 dark:text-sky-300"
                        title="修改提示词并重抽这一张"
                      >
                        <RotateCcw className="size-2.5" />重抽
                      </button>
                    </div>
                    {isEditing ? (
                      <div className="mt-1.5 space-y-1 border-t pt-1.5">
                        <textarea
                          rows={2}
                          value={editingAssetPrompt}
                          onChange={(event) => setEditingAssetPrompt(event.target.value)}
                          placeholder="微调提示词…"
                          className="w-full resize-none rounded border bg-background px-1.5 py-1 text-[10px] outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        />
                        <div className="flex justify-end gap-1">
                          <Button type="button" size="sm" variant="ghost" className="h-5 px-1.5 text-[10px]" onClick={() => setEditingAssetId(null)}>
                            取消
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            className="h-5 px-2 text-[10px]"
                            disabled={!editingAssetPrompt.trim() || Boolean(regeneratingAssetId)}
                            onClick={() => void handleRegeneratePendingItem(item.assetId, editingAssetPrompt)}
                          >
                            重新生成
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                className="h-7 px-2.5 text-[11px]"
                disabled={selectedAssetIds.length === 0 || Boolean(regeneratingAssetId)}
                onClick={() => void respondAssetApproval("approve")}
              >
                采用已选 ({selectedAssetIds.length}) 并继续
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-[11px]"
                disabled={Boolean(regeneratingAssetId)}
                onClick={() => {
                  const allIds = pendingAssetApproval.items.map((i) => i.assetId)
                  setSelectedAssetIds((prev) => (prev.length === allIds.length ? [] : allIds))
                }}
              >
                {selectedAssetIds.length === pendingAssetApproval.items.length ? "取消全选" : "全选"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-[11px]"
                disabled={Boolean(regeneratingAssetId)}
                onClick={() => void respondAssetApproval("skip")}
              >
                跳过素材继续
              </Button>
            </div>
          </div>
        ) : null}

        {/* Inline Save Approval Card while Agent Turn is paused */}
        {pendingApproval ? (
          <div role="alert" className="rounded-xl border border-amber-500/50 bg-amber-500/10 p-3 text-xs">
            <p className="font-semibold text-amber-800 dark:text-amber-200">AI 请求将改动写入工程磁盘</p>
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
                <p className="font-semibold text-amber-800 dark:text-amber-200">外部 Agent 请求写入工程磁盘</p>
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
          <div role="status" className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/10 p-2 text-xs text-emerald-800 dark:text-emerald-200">
            <span className="min-w-0 flex-1">{chatNotice}</span>
            {recentlyArchived ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-6 shrink-0 px-2 text-[11px]"
                disabled={isStreaming || archivingThreadId === recentlyArchived.threadId}
                onClick={() => {
                  const target = threads.find((t) => t.threadId === recentlyArchived.threadId) ?? {
                    threadId: recentlyArchived.threadId,
                    projectPath: summary.session.canonicalProjectPath,
                    title: recentlyArchived.title,
                    updatedAt: new Date().toISOString(),
                    messageCount: 0,
                    archivedAt: new Date().toISOString(),
                  }
                  void handleArchiveThread(target, false)
                }}
              >
                <ArchiveRestore className="size-3" aria-hidden="true" />撤销归档
              </Button>
            ) : null}
          </div>
        ) : null}

        {chatError ? (
          <div role="alert" className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive">
            <p className="break-words">{chatError}</p>
            {failedDraft && !isStreaming && !externalBusy ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-6 px-2 text-[11px]"
                  onClick={() => {
                    const retry = failedDraft
                    setPrompt("")
                    setAttachments([])
                    void sendMessage(retry.prompt, {
                      attachments: retry.attachments,
                      handoffRef: retry.handoffRef,
                    })
                  }}
                >
                  <RefreshCw className="size-3" />重试发送
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-[11px] text-foreground/80"
                  onClick={() => {
                    setPrompt(failedDraft.prompt)
                    if (failedDraft.attachments.length > 0) setAttachments(failedDraft.attachments)
                    window.requestAnimationFrame(() => composerInputRef.current?.focus())
                  }}
                >
                  回填到输入框
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
        <div ref={scrollEndRef} />
        </div>
        {!pinnedToBottom && displayedMessages.length > 0 ? (
          <button
            type="button"
            onClick={() => scrollToBottom("smooth")}
            className="absolute bottom-2.5 right-3 z-10 inline-flex items-center gap-1 rounded-full border border-border bg-card/95 px-2.5 py-1 text-[11px] font-medium text-foreground shadow-lg backdrop-blur transition-colors hover:border-sky-400/60 hover:bg-accent"
          >
            <ArrowDown className="size-3 text-sky-400" aria-hidden="true" />
            {isStreaming ? "查看最新回复" : "回到底部"}
          </button>
        ) : null}
      </div>

      {/* Bottom Composer */}
      <div className="shrink-0 border-t bg-card/80 p-2.5">
        {figmaUrlInputOpen && onSubmitFigmaUrl ? (
          <div className="mb-2 flex items-center gap-1.5 rounded-lg border border-violet-500/40 bg-violet-500/10 p-1.5">
            <input
              type="url"
              value={figmaUrlDraft}
              onChange={(event) => setFigmaUrlDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && figmaUrlDraft.trim()) {
                  event.preventDefault()
                  onSubmitFigmaUrl(figmaUrlDraft.trim())
                  setFigmaUrlDraft("")
                  setFigmaUrlInputOpen(false)
                } else if (event.key === "Escape") {
                  setFigmaUrlInputOpen(false)
                }
              }}
              placeholder="粘贴 https://www.figma.com/design/...?node-id=... 链接"
              className="h-7 min-w-0 flex-1 rounded border bg-background px-2 text-[11px] outline-none focus-visible:ring-1 focus-visible:ring-ring"
              autoFocus
            />
            <Button
              type="button"
              size="sm"
              className="h-7 px-2 text-[11px]"
              disabled={!figmaUrlDraft.trim()}
              onClick={() => {
                if (!figmaUrlDraft.trim()) return
                onSubmitFigmaUrl(figmaUrlDraft.trim())
                setFigmaUrlDraft("")
                setFigmaUrlInputOpen(false)
              }}
            >
              解析
            </Button>
            <Button type="button" size="icon" variant="ghost" className="size-7" aria-label="关闭链接输入" onClick={() => setFigmaUrlInputOpen(false)}>
              <X className="size-3" />
            </Button>
          </div>
        ) : null}
        {/* Context, Design Hand-off & Attachment Chips */}
        {(contextRef || handoffRef || attachments.length > 0) ? (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            {handoffRef ? (
              <span className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-violet-500/45 bg-violet-500/15 px-2 py-0.5 text-[11px] text-violet-800 dark:text-violet-200">
                <FileCode2 className="size-3 shrink-0 text-violet-600 dark:text-violet-300" aria-hidden="true" />
                <span className="truncate">
                  {handoffRef.name} · {handoffRef.boardName} ({Math.round(handoffRef.width)}×{Math.round(handoffRef.height)} · {handoffRef.assetCount}切图/{handoffRef.textCount}文本)
                </span>
                {onClearHandoff ? (
                  <button type="button" aria-label="移除设计交付包" onClick={onClearHandoff} className="hover:text-foreground">
                    <X className="size-3" />
                  </button>
                ) : null}
              </span>
            ) : null}
            {contextRef ? (
              <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-800 dark:text-sky-200">
                <span className="truncate">
                  @{contextRef.componentName}{contextRef.nodeId ? ` / ${contextRef.nodeName ?? contextRef.nodeId}` : ""}
                </span>
                <button type="button" aria-label="移除选中上下文" onClick={onClearContext} className="hover:text-foreground">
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
          ref={composerInputRef}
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
              if (isStreaming || externalBusy) return
              void sendMessage()
            }
          }}
          disabled={externalBusy}
          rows={3}
          placeholder={
            externalBusy
              ? "等待外部 MCP Agent 操作结束…"
              : isStreaming
                ? "AI 正在回复中，你可以继续草拟下一句指令…"
                : "描述修改需求（Enter 发送，Shift+Enter 换行，支持粘贴参考图）…"
          }
          className="w-full resize-none rounded-lg border bg-background px-2.5 py-2 text-xs leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        />

        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-1.5 text-[11px] text-muted-foreground"
              disabled={externalBusy || isStreaming}
              onClick={() => fileInputRef.current?.click()}
            >
              <ImagePlus className="size-3.5" />参考图
            </Button>
            {onPickDesignSource ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-1.5 text-[11px] text-muted-foreground"
                disabled={externalBusy || isStreaming}
                title="导入本地 PSD / Figma (.fig) 设计稿并提取给 AI 按需拼装"
                onClick={onPickDesignSource}
              >
                <FileCode2 className="size-3.5" />设计稿
              </Button>
            ) : null}
            {onSubmitFigmaUrl ? (
              <Button
                type="button"
                variant={figmaUrlInputOpen ? "secondary" : "ghost"}
                size="sm"
                className="h-7 gap-1 px-1.5 text-[11px] text-muted-foreground"
                disabled={externalBusy || isStreaming}
                title="粘贴 Figma Frame 链接通过官方 REST API 直拉高保真切图与参考图"
                onClick={() => setFigmaUrlInputOpen((prev) => !prev)}
              >
                <Link2 className="size-3.5" />Figma
              </Button>
            ) : null}
            {imageGenPrefs.enabled ? (
              <Button
                type="button"
                variant={imageGenPrefs.assetInsertMode === "confirm" ? "secondary" : "ghost"}
                size="sm"
                className="h-7 gap-1 px-1.5 text-[11px] text-sky-700 dark:text-sky-300"
                disabled={externalBusy || isStreaming}
                title={`AI 位图生图已开启（${getImageGenProviderPreset(imageGenPrefs.provider).shortName}，单轮上限 ${imageGenPrefs.maxImagesPerTurn} 张）。点击切换「自动入包 / 先选再入」。`}
                onClick={toggleAssetInsertMode}
              >
                <Sparkles className="size-3" />
                {imageGenPrefs.assetInsertMode === "confirm" ? "先选再入" : "自动入包"}
              </Button>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-1.5 text-[11px] text-muted-foreground"
                disabled={externalBusy || isStreaming}
                title="SVG 矢量切图已内置可用；点击打开「设置 → 图像生成」启用 AI 位图生图"
                onClick={() => onOpenSettings("image-gen")}
              >
                <Sparkles className="size-3" />AI生图
              </Button>
            )}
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
              className="ml-auto h-7 shrink-0 px-2.5 text-xs"
              onClick={() => void desktop.abortChatTurn(streamingThreadId)}
            >
              <Square className="size-3" />停止
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              className="ml-auto h-7 shrink-0 px-2.5 text-xs"
              disabled={externalBusy || !prompt.trim()}
              onClick={() => void sendMessage()}
            >
              <Send className="size-3" />发送
            </Button>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={Boolean(pendingDeleteThread)}
        title="删除对话记录？"
        description={`将永久移除会话「${pendingDeleteThread?.title || "未命名对话"}」中的 ${pendingDeleteThread?.messageCount ?? 0} 条消息记录。`}
        detail="工程当前的草稿与磁盘文件不受影响，但对话上下文与本会话检查点索引将无法恢复。"
        confirmLabel="确认删除"
        confirmVariant="destructive"
        busy={deletingThread}
        onCancel={() => setPendingDeleteThread(null)}
        onConfirm={async () => {
          if (!pendingDeleteThread?.threadId) return
          const target = pendingDeleteThread
          setDeletingThread(true)
          try {
            await desktop.deleteChatThread(summary.session.canonicalProjectPath, target.threadId)
            if (activeThread?.threadId === target.threadId) {
              setActiveThread(null)
            }
            if (recentlyArchived?.threadId === target.threadId) {
              setRecentlyArchived(null)
            }
            await refreshThreads()
            setPendingDeleteThread(null)
            setChatNotice(`已删除会话「${target.title || "未命名对话"}」。`)
          } finally {
            setDeletingThread(false)
          }
        }}
      />

      {lightboxImage ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`预览原图：${lightboxImage.title}`}
          onClick={() => setLightboxImage(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6 backdrop-blur-xs"
        >
          <div
            onClick={(event) => event.stopPropagation()}
            className="flex max-h-[90vh] max-w-[90vw] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl"
          >
            <div className="flex items-center justify-between gap-3 border-b border-border px-3 py-2 text-xs">
              <span className="truncate font-medium text-foreground">{lightboxImage.title}</span>
              <Button type="button" size="icon" variant="ghost" className="size-6" aria-label="关闭原图预览" onClick={() => setLightboxImage(null)}>
                <X className="size-3.5" />
              </Button>
            </div>
            <div className="overflow-auto p-4">
              <img src={lightboxImage.src} alt={lightboxImage.title} className="max-h-[78vh] max-w-[84vw] object-contain" />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function ChatBubble({
  message,
  isStreaming,
  canRollback,
  canRetryUser,
  rollingBack,
  onRollback,
  onRetryUser,
  onQuoteUser,
  onCopyText,
  onOpenExternalUrl,
  onPreviewImage,
  onJumpToComponent,
}: {
  message: ChatMessage
  isStreaming: boolean
  canRollback: boolean
  canRetryUser: boolean
  rollingBack: boolean
  onRollback: (checkpointId: string) => void
  onRetryUser: (text: string) => void
  onQuoteUser: (text: string) => void
  onCopyText: (value: string, label: string) => void
  onOpenExternalUrl: (url: string) => void
  onPreviewImage: (src: string, title: string) => void
  onJumpToComponent: (target: { packageId: string; componentId: string; mode?: "viewer" | "player"; artifactId?: string }) => void
}) {
  const [copied, setCopied] = useState(false)
  const isUser = message.role === "user"
  const blocks = !isUser ? buildChatDisplayBlocks(message) : []

  const handleCopyBubble = () => {
    if (!message.text) return
    onCopyText(message.text, "消息内容")
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1400)
  }

  return (
    <div className={`group/bubble space-y-1.5 ${isUser ? "pl-5" : ""}`}>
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
          {message.handoffRef ? (
            <Badge variant="outline" className="h-4 border-violet-500/45 bg-violet-500/15 px-1 text-[10px] text-violet-800 dark:text-violet-200">
              设计稿:{message.handoffRef.boardName}
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {message.text ? (
            <button
              type="button"
              onClick={handleCopyBubble}
              title="复制整条消息"
              className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/bubble:opacity-100"
            >
              {copied ? <Check className="size-2.5 text-emerald-400" /> : <Copy className="size-2.5" />}
              {copied ? "已复制" : "复制"}
            </button>
          ) : null}
          {isUser && canRetryUser ? (
            <>
              <button
                type="button"
                onClick={() => onQuoteUser(message.text)}
                title="引用到输入框编辑"
                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/bubble:opacity-100"
              >
                编辑
              </button>
              <button
                type="button"
                onClick={() => onRetryUser(message.text)}
                title="使用此提示重新发送"
                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/bubble:opacity-100"
              >
                <RefreshCw className="size-2.5" />重发
              </button>
            </>
          ) : null}
          {!isUser && canRollback && message.checkpointId ? (
            <button
              type="button"
              disabled={rollingBack}
              onClick={() => onRollback(message.checkpointId!)}
              title="将未保存草稿精确撤回到本轮 AI 修改前的检查点"
              className="inline-flex shrink-0 items-center gap-1 rounded border border-border/70 px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:border-amber-500/60 hover:bg-amber-500/10 hover:text-amber-700 disabled:opacity-50 dark:hover:text-amber-200"
            >
              <RotateCcw className={`size-2.5 ${rollingBack ? "animate-spin" : ""}`} aria-hidden="true" />
              {rollingBack ? "回退中…" : "撤回本轮修改"}
            </button>
          ) : null}
        </div>
      </div>

      {/* User Message: Attachments + Text */}
      {isUser ? (
        <>
          {message.attachments?.length ? (
            <div className="flex flex-wrap gap-1.5">
              {message.attachments.map((att, idx) => (
                <button
                  key={`${att.name}:${idx}`}
                  type="button"
                  onClick={() => onPreviewImage(att.dataUrl, att.name)}
                  title={`点击放大查看 ${att.name}`}
                  className="overflow-hidden rounded-md border transition-colors hover:border-sky-400"
                >
                  <img src={att.dataUrl} alt={att.name} className="max-h-24 object-contain" />
                </button>
              ))}
            </div>
          ) : null}
          {message.text ? (
            <div className="whitespace-pre-wrap break-words rounded-xl bg-primary px-3 py-2 text-xs leading-relaxed text-primary-foreground">
              {message.text}
            </div>
          ) : null}
        </>
      ) : blocks.length > 0 ? (
        /* Assistant Message: Chronological Interleaved Segments (Text <-> Tool Commands & Outputs) */
        <div className="space-y-2">
          {blocks.map((block) => (
            block.kind === "text" ? (
              <div
                key={block.key}
                className="rounded-xl border bg-card px-3 py-2 text-xs leading-relaxed text-card-foreground"
              >
                <ChatMarkdown
                  content={block.text}
                  onCopyText={onCopyText}
                  onOpenExternalUrl={onOpenExternalUrl}
                />
              </div>
            ) : (
              <ToolStepSegmentBlock
                key={block.key}
                steps={block.steps}
                isStreaming={isStreaming}
                onPreviewImage={onPreviewImage}
                onJumpToComponent={onJumpToComponent}
              />
            )
          ))}
        </div>
      ) : isStreaming ? (
        <div className="flex items-center gap-1.5 rounded-xl border bg-card px-3 py-2 text-xs leading-relaxed text-muted-foreground">
          <Loader2 className="size-3 shrink-0 animate-spin text-blue-400" aria-hidden="true" />
          <span>正在思考并调用工具…</span>
        </div>
      ) : null}
    </div>
  )
}

function StepScreenshotCard({
  step,
  onPreviewImage,
  onJumpToComponent,
}: {
  step: AgentToolStep
  onPreviewImage: (src: string, title: string) => void
  onJumpToComponent: (target: { packageId: string; componentId: string; mode?: "viewer" | "player"; artifactId?: string }) => void
}) {
  if (!step.screenshotDataUrl) return null
  return (
    <div className="group relative inline-block overflow-hidden rounded-lg border bg-stage-frame text-left transition-colors hover:border-blue-400">
      <button
        type="button"
        onClick={() => step.targetComponent ? onJumpToComponent(step.targetComponent) : onPreviewImage(step.screenshotDataUrl!, step.label)}
        title={step.targetComponent ? "点击将中央画布跳转到此组件" : "点击放大查看原图"}
        className="block text-left"
      >
        <img src={step.screenshotDataUrl} alt={step.label} className="max-h-28 max-w-44 object-contain" />
        <div className="border-t bg-card/90 px-2 py-1 text-[10px] text-muted-foreground group-hover:text-foreground">
          {step.label}
        </div>
      </button>
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation()
          onPreviewImage(step.screenshotDataUrl!, step.label)
        }}
        title="放大查看原图"
        aria-label={`放大查看 ${step.label}`}
        className="absolute right-1 top-1 rounded bg-background/85 p-1 text-muted-foreground opacity-0 shadow transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
      >
        <Maximize2 className="size-3" />
      </button>
    </div>
  )
}

function ToolStepSegmentBlock({
  steps,
  isStreaming,
  onPreviewImage,
  onJumpToComponent,
}: {
  steps: AgentToolStep[]
  isStreaming: boolean
  onPreviewImage: (src: string, title: string) => void
  onJumpToComponent: (target: { packageId: string; componentId: string; mode?: "viewer" | "player"; artifactId?: string }) => void
}) {
  const runningStep = steps.find((step) => step.status === "running" || step.status === "awaiting_approval")
  const errorCount = steps.filter((step) => step.status === "error").length
  const doneCount = steps.filter((step) => step.status === "done").length
  const [expanded, setExpanded] = useState(() => isStreaming || steps.length <= 6 || errorCount > 0)

  if (steps.length === 1) {
    return (
      <div className="rounded-lg border border-border/80 bg-muted/35 px-2.5 py-2 text-[11px]">
        <ToolStepRow
          step={steps[0]!}
          onPreviewImage={onPreviewImage}
          onJumpToComponent={onJumpToComponent}
        />
      </div>
    )
  }

  const collapsedScreenshots = !expanded ? steps.filter((step) => Boolean(step.screenshotDataUrl)) : []

  return (
    <div className="space-y-1.5">
      <div className="rounded-lg border border-border/80 bg-muted/35 px-2.5 py-1.5 text-[11px]">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex w-full items-center gap-1.5 text-left text-muted-foreground hover:text-foreground"
        >
          {expanded ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />}
          {runningStep ? (
            <Loader2 className="size-3 shrink-0 animate-spin text-blue-400" />
          ) : errorCount > 0 ? (
            <AlertCircle className="size-3 shrink-0 text-destructive" />
          ) : (
            <CheckCircle2 className="size-3 shrink-0 text-emerald-500" />
          )}
          <span className="min-w-0 flex-1 truncate font-medium">
            {runningStep
              ? `${runningStep.label}… (${doneCount}/${steps.length})`
              : errorCount > 0
                ? `已执行 ${steps.length} 个命令（${errorCount} 项失败）`
                : `已执行 ${steps.length} 个命令`}
          </span>
        </button>
        {expanded ? (
          <ol className="mt-2 space-y-2 border-t border-border/60 pt-2">
            {steps.map((step, idx) => (
              <li key={step.id} className="border-l border-border/70 pl-2">
                <ToolStepRow
                  index={idx + 1}
                  step={step}
                  onPreviewImage={onPreviewImage}
                  onJumpToComponent={onJumpToComponent}
                />
              </li>
            ))}
          </ol>
        ) : null}
      </div>
      {collapsedScreenshots.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {collapsedScreenshots.map((step) => (
            <StepScreenshotCard
              key={step.id}
              step={step}
              onPreviewImage={onPreviewImage}
              onJumpToComponent={onJumpToComponent}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}

function ToolStepRow({
  index,
  step,
  onPreviewImage,
  onJumpToComponent,
}: {
  index?: number
  step: AgentToolStep
  onPreviewImage: (src: string, title: string) => void
  onJumpToComponent: (target: { packageId: string; componentId: string; mode?: "viewer" | "player"; artifactId?: string }) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const displayOutput = step.outputSummary
    ? summarizeToolStepOutput(step.outputSummary, {
      toolName: step.toolName,
      isError: step.status === "error",
    })
    : ""
  const inputText = step.inputSummary?.trim() ?? ""
  const previewLine = displayOutput || inputText
  const hasDetails = Boolean(inputText || displayOutput || step.toolName)
  const summaryTone = step.status === "error" ? "text-destructive/90" : "text-muted-foreground"

  return (
    <div className="space-y-1 text-[10px]">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => hasDetails && setExpanded((prev) => !prev)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          title={hasDetails ? (expanded ? "收起命令与输出详情" : "展开查看命令参数与输出") : undefined}
        >
          {step.status === "running" ? (
            <Loader2 className="size-3 shrink-0 animate-spin text-blue-400" aria-hidden="true" />
          ) : step.status === "error" ? (
            <AlertCircle className="size-3 shrink-0 text-destructive" aria-hidden="true" />
          ) : step.status === "awaiting_approval" ? (
            <ShieldAlert className="size-3 shrink-0 text-amber-500" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="size-3 shrink-0 text-emerald-500" aria-hidden="true" />
          )}
          {index !== undefined ? (
            <span className="shrink-0 font-mono text-[9px] text-muted-foreground">#{index}</span>
          ) : null}
          <span className="truncate font-medium text-foreground">{step.label}</span>
          {hasDetails ? (
            expanded
              ? <ChevronDown className="size-2.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              : <ChevronRight className="size-2.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : null}
        </button>
        <Badge
          variant={step.status === "error" ? "destructive" : step.status === "awaiting_approval" ? "secondary" : "outline"}
          className="h-4 shrink-0 px-1 text-[9px]"
        >
          {step.status === "done" ? "完成" : step.status === "running" ? "进行中" : step.status === "awaiting_approval" ? "待审批" : "失败"}
        </Badge>
      </div>

      {!expanded && previewLine ? (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          title={previewLine}
          className={`block w-full truncate pl-4 text-left font-mono ${summaryTone} hover:underline`}
        >
          {!displayOutput && inputText ? `▸ ${inputText}` : previewLine}
        </button>
      ) : null}

      {expanded ? (
        <div className="space-y-1 pl-4">
          <div className="rounded border border-border/60 bg-background/70 px-2 py-1 font-mono text-[10px]">
            <div className="flex items-center gap-1 text-[9px] text-muted-foreground">
              <Terminal className="size-2.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{step.toolName}</span>
            </div>
            {inputText ? (
              <p className="mt-0.5 whitespace-pre-wrap break-all text-foreground/85">{inputText}</p>
            ) : null}
          </div>
          {displayOutput ? (
            <div className={`rounded border border-border/60 bg-background/70 px-2 py-1 font-mono text-[10px] whitespace-pre-wrap break-all ${summaryTone}`}>
              {displayOutput}
            </div>
          ) : null}
        </div>
      ) : null}

      {step.screenshotDataUrl ? (
        <div className="pl-4 pt-0.5">
          <StepScreenshotCard
            step={step}
            onPreviewImage={onPreviewImage}
            onJumpToComponent={onJumpToComponent}
          />
        </div>
      ) : null}
    </div>
  )
}
