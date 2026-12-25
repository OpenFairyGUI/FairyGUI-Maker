import { createHash, randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createAnthropic } from "@ai-sdk/anthropic"
import { createGoogleGenerativeAI } from "@ai-sdk/google"
import { createOpenAI } from "@ai-sdk/openai"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import {
  generateText,
  isStepCount,
  jsonSchema,
  streamText,
  tool,
  type JSONSchema7,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from "ai"
import sharp from "sharp"
import { z } from "zod"

import { loadUiAuthoringGuide } from "./craft-and-i18n-tools"
import {
  AGENT_TOOL_LABELS,
  getAgentProviderPreset,
  type AgentProviderId,
  type AssetInsertMode,
  type ExternalCliEngineId,
} from "../agent-catalog"
import {
  appendAssistantTextDelta,
  upsertAssistantToolStep,
  type ChatMessageSegment,
} from "../agent-message-segments"
import { summarizeToolStepOutput } from "../agent-step-summary"
import { canonicalPathKey } from "./backend-files"
import {
  generatedAssetCategorySchema,
  generatedAssetConflictPolicySchema,
  generatedAssetScale9OptionSchema,
  type GeneratedAssetCategory,
  type GeneratedAssetConflictPolicy,
  type GeneratedAssetStore,
  type ImportGeneratedAssetsResult,
  type StagedImageBatchItem,
} from "./generated-assets"
import type { ImageGeneratorFn, ImageGenRuntimeConfig } from "./image-providers"

export type { AgentProviderId, ChatMessageSegment }

export type AgentModelConfig = {
  provider: AgentProviderId
  model: string
  apiKey: string
  baseUrl?: string
  visionEnabled: boolean
}

export type AgentAttachment = {
  name: string
  mimeType: string
  dataBase64: string
}

export type AgentContextRef = {
  packageId: string
  packageName: string
  componentId: string
  componentName: string
  nodeId?: string
  nodeName?: string
  nodeType?: string
}

export type AgentHandoffRef = {
  handoffId: string
  name: string
  sourceKind: string
  boardId: string
  boardName: string
  width: number
  height: number
  assetCount: number
  textCount: number
  warningCount: number
}

export type AgentToolStep = {
  id: string
  toolName: string
  label: string
  status: "running" | "done" | "error" | "awaiting_approval"
  inputSummary: string
  outputSummary?: string
  screenshotDataUrl?: string
  approvalRequestId?: string
  targetComponent?: { packageId: string; componentId: string; mode?: "viewer" | "player"; artifactId?: string }
}

export type ChatMessage = {
  id: string
  role: "user" | "assistant"
  text: string
  createdAt: string
  contextRef?: AgentContextRef | null
  handoffRef?: AgentHandoffRef | null
  attachments?: Array<{ name: string; mimeType: string; dataUrl: string }>
  steps?: AgentToolStep[]
  segments?: ChatMessageSegment[]
  error?: string
  checkpointId?: string
  engineId?: string
}

export type ChatThreadSummary = {
  threadId: string
  projectPath: string
  title: string
  updatedAt: string
  messageCount: number
  archivedAt?: string
}

export type ChatThread = ChatThreadSummary & {
  messages: ChatMessage[]
  cliSessions?: Partial<Record<ExternalCliEngineId, string>>
}

export type AgentCanvasSyncEvent = {
  kind: "session-updated" | "preview-rendered" | "artifact-published" | "session-saved"
  projectId?: string
  artifactId?: string
  packageId?: string
  componentId?: string
  revision?: number
  dirty?: boolean
}

export type AgentApprovalDecision = "approve" | "approve-session" | "approve-and-publish" | "reject"

export type PendingGeneratedAssetItem = {
  assetId: string
  name: string
  category: GeneratedAssetCategory
  prompt: string
  width: number
  height: number
  transparent: boolean
  backgroundRemoved: boolean
  suggestedScale9Grid: [number, number, number, number] | null
  appliedScale9Grid: [number, number, number, number] | null
  folderPath: string
  previewDataUrl: string
  conflictPolicy: GeneratedAssetConflictPolicy
}

export type AgentAssetApprovalDecision =
  | { action: "approve"; selectedAssetIds: string[] }
  | { action: "skip" }

export type AgentStreamEvent =
  | { type: "turn-start"; threadId: string; assistantMessageId: string }
  | { type: "text-delta"; threadId: string; messageId: string; delta: string }
  | { type: "step-update"; threadId: string; messageId: string; step: AgentToolStep }
  | {
    type: "approval-required"
    threadId: string
    messageId: string
    approvalRequestId: string
    sessionId: string
    revision: number
    operation: string
    projectPath: string
    sessionEligible: boolean
  }
  | {
    type: "asset-approval-required"
    threadId: string
    messageId: string
    approvalRequestId: string
    batchId: string
    sessionId: string
    packageId: string
    folderPath: string
    items: PendingGeneratedAssetItem[]
  }
  | {
    type: "asset-approval-updated"
    threadId: string
    messageId: string
    approvalRequestId: string
    items: PendingGeneratedAssetItem[]
  }
  | { type: "canvas-sync"; threadId: string; sync: AgentCanvasSyncEvent }
  | { type: "turn-done"; threadId: string; message: ChatMessage }
  | { type: "turn-error"; threadId: string; messageId: string; error: string }

export type AgentEventSink = (event: AgentStreamEvent) => void

export type ChatTurnInput = {
  threadId?: string
  projectPath: string
  projectId: string
  sessionId: string
  revision: number
  packages: Array<{ id: string; name: string; componentCount: number }>
  prompt: string
  contextRef?: AgentContextRef | null
  handoffRef?: AgentHandoffRef | null
  attachments?: AgentAttachment[]
  uiSpecMarkdown?: string
  cliExecutable?: string
  cliModel?: string
  modelConfig: AgentModelConfig
  imageGenConfig?: ImageGenRuntimeConfig | null
  assetInsertMode?: AssetInsertMode
}

export type AgentConnectionTestResult =
  | { ok: true; latencyMs: number; replyPreview: string }
  | { ok: false; latencyMs: number; error: string }

export type AgentProviderModelsResult =
  | { ok: true; models: string[] }
  | { ok: false; error: string }

export interface AgentEngine {
  readonly id: string
  readonly kind: "builtin-api" | "external-cli"
  runTurn(input: ChatTurnInput, sink: AgentEventSink, signal: AbortSignal): Promise<ChatThread>
}

const MAX_THREADS_PER_PROJECT = 30
const MAX_ARCHIVED_THREADS_PER_PROJECT = 100
const MAX_AGENT_STEPS = 24
const MAX_KEPT_HISTORY_IMAGES = 2
const MAX_SCREENSHOT_EDGE = 1280

const TOOL_LABELS = AGENT_TOOL_LABELS

const DESKTOP_HIDDEN_TOOLS = new Set([
  "openfairygui_backend_open_session",
  "openfairygui_backend_close_session",
  // Built-in runner provides its own step-emitting read_ui_authoring_guide and dual-mode generate_image_asset wrappers.
  "read_ui_authoring_guide",
  "generate_image_asset",
])

function projectHash(projectPath: string) {
  return createHash("sha256").update(canonicalPathKey(projectPath)).digest("hex").slice(0, 16)
}

function summarizeInput(input: unknown): string {
  if (!input || typeof input !== "object") return ""
  const text = JSON.stringify(input)
  return text.length > 260 ? `${text.slice(0, 260)}…` : text
}

function summarizeOutput(text: string, toolName?: string, isError?: boolean): string {
  return summarizeToolStepOutput(text, { toolName, isError, limit: 260 })
}

async function compressPngBase64(rawBase64: string): Promise<string> {
  try {
    const buffer = Buffer.from(rawBase64, "base64")
    const meta = await sharp(buffer).metadata()
    const width = meta.width ?? 0
    const height = meta.height ?? 0
    let pipeline = sharp(buffer)
    if (width > MAX_SCREENSHOT_EDGE || height > MAX_SCREENSHOT_EDGE) {
      pipeline = pipeline.resize({ width: MAX_SCREENSHOT_EDGE, height: MAX_SCREENSHOT_EDGE, fit: "inside", withoutEnlargement: true })
    }
    const out = await pipeline.png({ compressionLevel: 8 }).toBuffer()
    return out.toString("base64")
  } catch {
    return rawBase64
  }
}

async function readAuthoringGuide(): Promise<string> {
  return loadUiAuthoringGuide("all")
}

export function createLanguageModelFromConfig(config: AgentModelConfig): LanguageModel {
  const preset = getAgentProviderPreset(config.provider)
  const apiKey = config.apiKey.trim()
  if (preset.requiresApiKey && !apiKey) {
    throw new Error(`请先在右上角「模型设置」中配置 ${preset.name} 的 API Key。`)
  }
  const modelId = config.model.trim() || preset.defaultModel
  if (!modelId) throw new Error("请先在「模型设置」中填写模型 ID。")
  const baseURL = config.baseUrl?.trim() || preset.defaultBaseUrl || undefined
  switch (preset.sdk) {
    case "anthropic":
      return createAnthropic({ apiKey, baseURL })(modelId)
    case "google":
      return createGoogleGenerativeAI({ apiKey, baseURL })(modelId)
    case "openai":
      return createOpenAI({ apiKey, baseURL })(modelId)
    case "openai-compatible": {
      if (!baseURL) throw new Error(`使用 ${preset.name} 时，请先填写 Base URL。`)
      const headers = config.provider === "openrouter"
        ? {
          "HTTP-Referer": "https://github.com/OpenFairyGUI/FairyGUI-Maker",
          "X-Title": "FairyGUI Maker",
        }
        : undefined
      return createOpenAICompatible({
        name: config.provider,
        apiKey: apiKey || "not-required",
        baseURL,
        ...(headers ? { headers } : {}),
      }).chatModel(modelId)
    }
  }
}

export async function listAgentProviderModels(
  input: { provider: AgentProviderId; baseUrl?: string; apiKey?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<AgentProviderModelsResult> {
  const preset = getAgentProviderPreset(input.provider)
  const rawBase = (input.baseUrl?.trim() || preset.defaultBaseUrl || "").replace(/\/+$/, "")
  if (!rawBase) {
    return { ok: false, error: "请先填写服务地址（Base URL）再探测可用模型。" }
  }
  let parsedBase: URL
  try {
    parsedBase = new URL(rawBase)
    if (parsedBase.protocol !== "http:" && parsedBase.protocol !== "https:") {
      return { ok: false, error: "仅支持 http:// 或 https:// 协议的服务地址。" }
    }
  } catch {
    return { ok: false, error: "Base URL 格式无效，请检查后重试。" }
  }

  const headers: Record<string, string> = { Accept: "application/json" }
  const trimmedKey = input.apiKey?.trim()
  if (trimmedKey) headers.Authorization = `Bearer ${trimmedKey}`

  const extractIds = (payload: unknown): string[] => {
    if (!payload || typeof payload !== "object") return []
    const record = payload as { data?: unknown; models?: unknown }
    const ids = new Set<string>()
    if (Array.isArray(record.data)) {
      for (const item of record.data) {
        if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
          const id = (item as { id: string }).id.trim()
          if (id) ids.add(id)
        }
      }
    }
    if (Array.isArray(record.models)) {
      for (const item of record.models) {
        if (item && typeof item === "object") {
          const entry = item as { name?: unknown; model?: unknown; id?: unknown }
          const name = typeof entry.name === "string"
            ? entry.name.trim()
            : (typeof entry.model === "string" ? entry.model.trim() : (typeof entry.id === "string" ? entry.id.trim() : ""))
          if (name) ids.add(name)
        }
      }
    }
    return [...ids].slice(0, 120)
  }

  const endpoints = [`${rawBase}/models`]
  if (input.provider === "ollama") {
    endpoints.push(`${parsedBase.origin}/api/tags`)
  }

  let lastError = "未获取到模型列表。"
  for (const endpoint of endpoints) {
    try {
      const response = await fetchImpl(endpoint, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(5_000),
      })
      if (!response.ok) {
        lastError = `HTTP ${response.status}（${endpoint}）`
        continue
      }
      const json = await response.json()
      const models = extractIds(json)
      return { ok: true, models }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
  }
  return { ok: false, error: `无法连接模型服务：${lastError}` }
}

export async function testAgentModelConnection(
  config: AgentModelConfig,
  createModel: (config: AgentModelConfig) => LanguageModel = createLanguageModelFromConfig,
): Promise<AgentConnectionTestResult> {
  const started = Date.now()
  try {
    const model = createModel(config)
    const response = await generateText({
      model,
      prompt: "Reply with OK.",
      maxOutputTokens: 16,
      abortSignal: AbortSignal.timeout(15_000),
    })
    return {
      ok: true,
      latencyMs: Date.now() - started,
      replyPreview: response.text.trim().slice(0, 80) || "OK",
    }
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export function buildDesktopSystemPrompt(input: Pick<ChatTurnInput, "projectPath" | "projectId" | "sessionId" | "revision" | "packages" | "contextRef" | "handoffRef" | "modelConfig" | "uiSpecMarkdown" | "imageGenConfig" | "assetInsertMode">) {
  const pkgList = input.packages.map((pkg) => `- ${pkg.name} (packageId: ${pkg.id}, components: ${pkg.componentCount})`).join("\n")
  const contextLine = input.contextRef
    ? `用户当前聚焦上下文：Package=${input.contextRef.packageName} (${input.contextRef.packageId}), Component=${input.contextRef.componentName} (${input.contextRef.componentId})${input.contextRef.nodeId ? `, 选中节点=${input.contextRef.nodeName ?? input.contextRef.nodeId} (id=${input.contextRef.nodeId}, type=${input.contextRef.nodeType ?? "GObject"})` : ""}。`
    : "用户尚未在画布指定具体节点。"
  const handoffLines = input.handoffRef
    ? [
      "",
      "## 本轮附带的设计交付包（Design Hand-off）",
      `- handoffId: ${input.handoffRef.handoffId}（来源：${input.handoffRef.name} / ${input.handoffRef.sourceKind}）`,
      `- 选定画板：${input.handoffRef.boardName} (boardId=${input.handoffRef.boardId}, ${Math.round(input.handoffRef.width)}×${Math.round(input.handoffRef.height)})`,
      `- 概览：${input.handoffRef.assetCount} 张候选切图，${input.handoffRef.textCount} 段文本，${input.handoffRef.warningCount} 条保真告警`,
      "- 增量拼装工作流（严格遵守，避免污染工程）：",
      "  1. 先调用 openfairygui_backend_get_project_outline 核对已有通用包（如 Common）组件与工程 UI 规范卡。",
      `  2. 调用 inspect_design_handoff({ handoffId: "${input.handoffRef.handoffId}", boardId: "${input.handoffRef.boardId}", sessionId: "${input.sessionId}", includeReferenceImage: true }) 读取精确坐标、文案、切图 ID、九宫格建议、工程字节查重命中和整页参考图。`,
      "  3. 优先复用已有通用包组件（如通用按钮、关闭图标、道具格子、弹窗底框）；仅通过 import_handoff_assets 按需把本页真正新增的专属切图写入目标包（默认保留 conflictPolicy: \"reuse-exact\"）。",
      "  4. 使用规范的 Controller、GList、Relations 与可编辑文本搭建目标组件，完成后调用 open_session_preview + render_component_preview 对照整页参考图核对排版与视觉一致性。",
    ]
    : []
  const visionHint = input.modelConfig.visionEnabled
    ? "你可以查看渲染工具返回的画布截图来核对视觉排版、重叠、对齐与配色。"
    : "当前模型为纯文本模式（不含图片视觉自检），请重点依赖 get_render_observation 的对象树坐标尺寸与 query_entity 回读确认结果。"
  const aiImageRule = input.imageGenConfig?.enabled
    ? `   - 本轮已启用 AI 位图生图（generate_image_asset，单轮上限 ${Math.max(1, Math.min(20, input.imageGenConfig.maxImagesPerTurn ?? 6))} 张，当前模式：${input.assetInsertMode === "confirm" ? "先选再入——请尽量将本页所需的 Banner/氛围头图/道具图标合并在一次批量调用中生成，减少打断用户次数" : "全自动入包"}）：用 generate_svg_asset 制作结构性底板/按钮/卡片/进度条/分割线，用 generate_image_asset 专门制作活动 Banner、弹窗头图、背景插画与拟物/手绘道具图标。`
    : ""

  return [
    "你是 FairyGUI Maker 桌面端内置的游戏 UI 协作助手，服务游戏 UI 设计师与策划。",
    "请使用简洁、自然的中文向用户汇报方案与修改结果，隐藏冗长底层 JSON，仅在必要时提及关键组件名与改动点。",
    "",
    "## 当前已打开工程上下文（无需再次 open_session）",
    `- sessionId: ${input.sessionId}`,
    `- projectId: ${input.projectId}`,
    `- 当前已知 revision: ${input.revision}（每次写入前若不确定最新值，请先调用 openfairygui_backend_get_session 获取最新 revision）`,
    `- 工程包列表：\n${pkgList || "- （空）"}`,
    `- ${contextLine}`,
    ...handoffLines,
    ...(input.uiSpecMarkdown?.trim() ? ["", input.uiSpecMarkdown.trim()] : []),
    "",
    "## 严格工作纪律",
    "1. 始终使用工具返回的稳定 packageId / componentId / resourceId / nodeId，禁止凭显示名称臆造 ID。",
    "2. 修改 UI 前先用 openfairygui_backend_get_project_outline / query_entity 读取现状；新建或大改面板、状态、布局或动效前，先调用 read_ui_authoring_guide 查阅组件复用、轴心缩放与关联布局规范。",
    "   - 交互轴心、原生控件与关联布局铁律：",
    "     · 轴心精准作用域：仅对真正参与缩放/旋转的对象（`extensionType: \"Button\"` 且 `downEffect: 2` 推荐 `downEffectValue: 0.94–0.96`，或 `GearSize` / `Transition` 缩放旋转目标）设置 `pivot: { x: 0.5, y: 0.5 }, pivotAsAnchor: false`；普通静态文本、分割线与已放置的按钮实例保持默认 `(0, 0)`，禁止全页批量刷 `0.5,0.5`。",
    "     · 原生控件防踩坑：`GSlider` 的 `grip` 必须关联到 `bar`/`bar_v`（水平 `Right_Right` / 垂直 `Bottom_Bottom`），严禁绑父容器 `\"\"` 否则发布后手柄卡死；普通动作按钮用默认 `mode: \"Common\"`，仅 Tab/复选框用 `Radio`/`Check` 且必须配置 `button` 控制器的选中态视觉 Gear；`GList(overflow=scroll)` 自带裁切禁止外层再套 `mask`，多列数据拆独立列节点禁止用空格硬拼；同级子节点 `name` 保持唯一以保障 `getChild` 与代码生成。",
    "     · 关联布局（Relations）：先定初始坐标尺寸再挂 `relations`（`targetNodeId: \"\"` 指父容器）；拉伸宽高用 `Width(14)` / `Height(15)` / `Size(24)`，严禁误用 `[Left_Left(0), Right_Right(6)]`；大面板禁止除底板外全挂无意义 `Left_Left+Top_Top`；全屏无九宫格场景背景图改用 `Center_Center(3)+Middle_Middle(10)` 避免宽屏/4:3 变形，弹窗遮罩用 `Size(24)` + `touchable: true`，四角 HUD 锚定对应边缘。",
    "3. 优先复用工程已有通用包（如 Common）组件与图片资源；若从零起新界面或确缺弹窗底板、按钮底框、卡片、进度条、分割线、角标或简洁矢量图标，可调用 generate_svg_asset 生成真透明且带自动九宫格的 PNG 切图（默认落入 /ai_generated/，注意装饰元素避开九宫格拉伸带），避免整页只用单调 GGraph 白盒充当成稿；若是多图标网格雪碧图，必须调用 `slice_sprite_sheet_assets` 切为独立小散图并用 `uiUrl` 直接绑定 `GButton.icon` / `GearIcon` / `GList item.icon`，严禁导入整张大图再用 `mask` 遮罩组件伪切图，也严禁在按钮上覆盖悬浮同级 Loader 或同位置叠放多个 `gearDisplay` Loader。",
    ...(aiImageRule ? [aiImageRule] : []),
    "   - 音效、位图字体、序列帧与 Spine 媒体资源：按钮/领奖交互音效可用 generate_sfx_asset（click/confirm/cancel/toggle/popup/reward/error）或 import_sound_assets；战力/伤害/倒计时艺术数字可用 build_bitmap_font（SVG 字符、散图或字符网格图自动打包；建议包含 `0-9,+,-,.,/,:,%` 且渲染 `fontSize <= glyphSize × 1.25`）或 import_bitmap_font；扫光/星芒/金币特效可用 build_movieclip_asset（多帧 SVG）或 import_movieclip_asset（.jta/序列图/SpriteSheet）；美术提供的 Spine 包用 import_spine_bundle 导入后再按返回的真实 animations/skins 绑定到 GLoader3D。",
    "4. 用最小、清晰的 UAM 事务批量执行 openfairygui_backend_apply_transaction；修改后调用 `lint_component_craft` 做 UI 工艺体检（必要时调 `audit_project_footprint` 检查包体显存/孤岛屏/空发布配置），并调用 query_entity 回读关键字段及 open_session_preview + render_component_preview（带唯一 UUID requestId 与 capture: true）刷新画布；验证多分辨率自适应请调 `audit_responsive_layout`（自动检测 2340×1080 全面屏与 1024×768 4:3 下的 HUD 碰撞与出界）或 `set_render_view({ fitMode: \"fullscreen\" })`；多语言翻译走 extract_project_strings → save_locale_strings 闭环；治理重复或闲置切图先用 dedupe_duplicate_assets / prune_unused_assets（dryRun: true）预演再执行草稿事务。",
    "5. 默认把改动保持在未保存草稿中供设计师实时预览。只有当用户明确要求「保存」「落盘」或「发布验证」时才调用 openfairygui_backend_save_session；桌面端会自动向用户弹出保存确认卡，禁止向用户索要终端密钥或要求去 Dashboard 页面操作。",
    "6. 仅在保存成功后才可调用 publish_artifact 和 Player 渲染验收；Viewer 预览结果不能冒充原生 .fui 发布验收。",
    `7. ${visionHint}`,
  ].join("\n")
}

export function evictOldImagesFromMessages(messages: ModelMessage[], maxKeptImages = MAX_KEPT_HISTORY_IMAGES): ModelMessage[] {
  let kept = 0
  const reversed = [...messages].reverse().map((message): ModelMessage => {
    if (!Array.isArray(message.content)) return message
    if (message.role === "user") {
      const nextContent = [...message.content].reverse().map((part) => {
        if (part.type === "image" || (part.type === "file" && String(part.mediaType ?? "").startsWith("image/"))) {
          if (kept < maxKeptImages) {
            kept += 1
            return part
          }
          return { type: "text" as const, text: "[历史预览图已自动归档以节省上下文]" }
        }
        return part
      }).reverse()
      return { ...message, content: nextContent }
    }
    if (message.role === "tool") {
      const nextContent = [...message.content].reverse().map((part) => {
        if (part.type === "tool-result" && part.output.type === "content") {
          const nextValue = [...part.output.value].reverse().map((item) => {
            if (item.type === "file" && item.mediaType.startsWith("image/")) {
              if (kept < maxKeptImages) {
                kept += 1
                return item
              }
              return { type: "text" as const, text: "[历史预览图已自动归档以节省上下文]" }
            }
            return item
          }).reverse()
          return { ...part, output: { ...part.output, value: nextValue } }
        }
        return part
      }).reverse()
      return { ...message, content: nextContent }
    }
    return message
  })
  return reversed.reverse()
}

type PendingApproval = {
  resolve(decision: AgentApprovalDecision): void
  reject(error: Error): void
}

type PendingAssetApproval = {
  resolve(decision: AgentAssetApprovalDecision): void
  reject(error: Error): void
  threadId: string
  messageId: string
  sink: AgentEventSink
  imageGenConfig: ImageGenRuntimeConfig
  items: PendingGeneratedAssetItem[]
  signal: AbortSignal
}

function toPendingGeneratedAssetItem(staged: StagedImageBatchItem): PendingGeneratedAssetItem {
  return {
    assetId: staged.asset.assetId,
    name: staged.asset.name,
    category: staged.asset.category,
    prompt: staged.asset.prompt ?? "",
    width: staged.asset.width,
    height: staged.asset.height,
    transparent: staged.transparent,
    backgroundRemoved: staged.backgroundRemoved,
    suggestedScale9Grid: staged.asset.suggestedScale9Grid,
    appliedScale9Grid: staged.asset.appliedScale9Grid,
    folderPath: staged.asset.folderPath,
    previewDataUrl: staged.previewDataUrl,
    conflictPolicy: staged.conflictPolicy,
  }
}

const chatThreadSchema = z.object({
  threadId: z.string(),
  projectPath: z.string(),
  title: z.string(),
  updatedAt: z.string(),
  messageCount: z.number().int().nonnegative(),
  archivedAt: z.string().optional(),
  messages: z.array(z.any()),
  cliSessions: z.record(z.string(), z.string()).optional(),
})

export class DesktopAgentService implements AgentEngine {
  readonly id = "builtin-vercel-ai-sdk"
  readonly kind = "builtin-api" as const

  private readonly threadsRoot: string
  private readonly activeTurns = new Map<string, AbortController>()
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private readonly pendingAssetApprovals = new Map<string, PendingAssetApproval>()

  constructor(private readonly deps: {
    dataDir: string
    createMcpServer(): McpServer
    decideSaveApproval(approvalRequestId: string, decision: "approve" | "approve-session" | "reject" | "revoke"): unknown
    createModel?: (config: AgentModelConfig) => LanguageModel
    resolveUiSpecMarkdown?: (projectPath: string) => Promise<string>
    createTurnCheckpoint?: (input: {
      projectPath: string
      sessionId: string
      threadId: string
      turnMessageId: string
      label: string
    }) => Promise<{ checkpointId: string; beforeRevision: number } | null>
    getSessionRevision?: (sessionId: string) => number | null
    generatedAssets?: GeneratedAssetStore
    importGeneratedAssets?: (input: Parameters<GeneratedAssetStore["importAssetsToSession"]>[0]) => Promise<ImportGeneratedAssetsResult>
    generateImage?: ImageGeneratorFn
  }) {
    this.threadsRoot = path.join(deps.dataDir, "chat-sessions")
  }

  private threadDir(projectPath: string) {
    return path.join(this.threadsRoot, projectHash(projectPath))
  }

  private threadFile(projectPath: string, threadId: string) {
    const safeId = threadId.replace(/[^a-zA-Z0-9_-]/g, "")
    if (!safeId) throw new Error("Invalid threadId")
    return path.join(this.threadDir(projectPath), `${safeId}.json`)
  }

  async listThreads(projectPath: string): Promise<ChatThreadSummary[]> {
    const dir = this.threadDir(projectPath)
    const entries = await readdir(dir).catch(() => [])
    const summaries: ChatThreadSummary[] = []
    for (const file of entries) {
      if (!file.endsWith(".json")) continue
      try {
        const parsed = chatThreadSchema.safeParse(JSON.parse(await readFile(path.join(dir, file), "utf-8")))
        if (parsed.success) {
          summaries.push({
            threadId: parsed.data.threadId,
            projectPath: parsed.data.projectPath,
            title: parsed.data.title,
            updatedAt: parsed.data.updatedAt,
            messageCount: parsed.data.messageCount,
            ...(parsed.data.archivedAt ? { archivedAt: parsed.data.archivedAt } : {}),
          })
        }
      } catch {
        // Ignore corrupted thread files.
      }
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  async getThread(projectPath: string, threadId: string): Promise<ChatThread | null> {
    try {
      const raw = JSON.parse(await readFile(this.threadFile(projectPath, threadId), "utf-8"))
      const parsed = chatThreadSchema.safeParse(raw)
      return parsed.success ? (parsed.data as ChatThread) : null
    } catch {
      return null
    }
  }

  async setThreadArchived(projectPath: string, threadId: string, archived: boolean): Promise<ChatThread | null> {
    const existing = await this.getThread(projectPath, threadId)
    if (!existing) return null
    const updated: ChatThread = { ...existing }
    if (archived) {
      updated.archivedAt = existing.archivedAt ?? new Date().toISOString()
    } else {
      delete updated.archivedAt
    }
    await this.saveThread(updated)
    return updated
  }

  async deleteThread(projectPath: string, threadId: string): Promise<void> {
    this.abortTurn(threadId)
    await rm(this.threadFile(projectPath, threadId), { force: true }).catch(() => undefined)
  }

  async saveThreadExternal(thread: ChatThread): Promise<void> {
    await this.saveThread(thread)
  }

  async truncateThreadBeforeMessage(projectPath: string, threadId: string, assistantMessageId: string): Promise<ChatThread | null> {
    const existing = await this.getThread(projectPath, threadId)
    if (!existing) return null
    const index = existing.messages.findIndex((item) => item.id === assistantMessageId)
    if (index === -1) return existing
    // Drop the rolled-back assistant turn and its immediately preceding user prompt.
    const cutAt = index > 0 && existing.messages[index - 1]?.role === "user" ? index - 1 : index
    const nextMessages = existing.messages.slice(0, cutAt)
    const updated: ChatThread = {
      ...existing,
      messages: nextMessages,
      messageCount: nextMessages.length,
      updatedAt: new Date().toISOString(),
    }
    await this.saveThread(updated)
    return updated
  }

  private async saveThread(thread: ChatThread) {
    const dir = this.threadDir(thread.projectPath)
    await mkdir(dir, { recursive: true })
    const target = this.threadFile(thread.projectPath, thread.threadId)
    const temp = `${target}.${randomUUID()}.tmp`
    await writeFile(temp, JSON.stringify(thread, null, 2), "utf-8")
    await rename(temp, target)

    // Prune oldest active and archived threads independently so archiving preserves history.
    const all = await this.listThreads(thread.projectPath)
    const activeThreads = all.filter((item) => !item.archivedAt)
    const archivedThreads = all
      .filter((item) => Boolean(item.archivedAt))
      .sort((a, b) => (b.archivedAt ?? b.updatedAt).localeCompare(a.archivedAt ?? a.updatedAt))
    for (const stale of [...activeThreads.slice(MAX_THREADS_PER_PROJECT), ...archivedThreads.slice(MAX_ARCHIVED_THREADS_PER_PROJECT)]) {
      await rm(this.threadFile(thread.projectPath, stale.threadId), { force: true }).catch(() => undefined)
    }
  }

  async testConnection(config: AgentModelConfig): Promise<AgentConnectionTestResult> {
    return await testAgentModelConnection(config, this.deps.createModel ?? createLanguageModelFromConfig)
  }

  async listProviderModels(input: { provider: AgentProviderId; baseUrl?: string; apiKey?: string }): Promise<AgentProviderModelsResult> {
    return await listAgentProviderModels(input)
  }

  abortTurn(threadId: string) {
    const controller = this.activeTurns.get(threadId)
    if (controller) {
      controller.abort(new Error("用户已停止本次 AI 执行。"))
      this.activeTurns.delete(threadId)
    }
  }

  resolveApproval(approvalRequestId: string, decision: AgentApprovalDecision): boolean {
    const pending = this.pendingApprovals.get(approvalRequestId)
    if (!pending) return false
    this.pendingApprovals.delete(approvalRequestId)
    pending.resolve(decision)
    return true
  }

  resolveAssetApproval(approvalRequestId: string, decision: AgentAssetApprovalDecision): boolean {
    const pending = this.pendingAssetApprovals.get(approvalRequestId)
    if (!pending) return false
    this.pendingAssetApprovals.delete(approvalRequestId)
    pending.resolve(decision)
    return true
  }

  async regeneratePendingAsset(input: {
    approvalRequestId: string
    assetId: string
    prompt: string
  }): Promise<{ ok: true; item: PendingGeneratedAssetItem; items: PendingGeneratedAssetItem[] } | { ok: false; error: string }> {
    const pending = this.pendingAssetApprovals.get(input.approvalRequestId)
    if (!pending || !this.deps.generatedAssets) {
      return { ok: false, error: "当前素材确认会话已结束或不存在。" }
    }
    const index = pending.items.findIndex((item) => item.assetId === input.assetId)
    if (index === -1) {
      return { ok: false, error: `待确认列表中未找到素材：${input.assetId}` }
    }
    const target = pending.items[index]!
    const regenerated = await this.deps.generatedAssets.regenerateStagedAsset({
      assetId: input.assetId,
      prompt: input.prompt,
      transparent: target.transparent,
      scale9: target.appliedScale9Grid ?? "none",
      config: pending.imageGenConfig,
      signal: pending.signal,
      generator: this.deps.generateImage,
    })
    if (!regenerated.ok) {
      return { ok: false, error: regenerated.error.message }
    }
    const nextItem = toPendingGeneratedAssetItem(regenerated.item)
    pending.items[index] = nextItem
    const snapshot = [...pending.items]
    pending.sink({
      type: "asset-approval-updated",
      threadId: pending.threadId,
      messageId: pending.messageId,
      approvalRequestId: input.approvalRequestId,
      items: snapshot,
    })
    return { ok: true, item: nextItem, items: snapshot }
  }

  private waitForAssetApproval(
    approvalRequestId: string,
    meta: Omit<PendingAssetApproval, "resolve" | "reject">,
  ): Promise<AgentAssetApprovalDecision> {
    return new Promise<AgentAssetApprovalDecision>((resolve, reject) => {
      if (meta.signal.aborted) {
        reject(new Error("等待素材确认已取消。"))
        return
      }
      const onAbort = () => {
        this.pendingAssetApprovals.delete(approvalRequestId)
        reject(new Error("用户已取消等待素材确认。"))
      }
      meta.signal.addEventListener("abort", onAbort, { once: true })
      this.pendingAssetApprovals.set(approvalRequestId, {
        ...meta,
        resolve(decision) {
          meta.signal.removeEventListener("abort", onAbort)
          resolve(decision)
        },
        reject(error) {
          meta.signal.removeEventListener("abort", onAbort)
          reject(error)
        },
      })
    })
  }

  private waitForApproval(approvalRequestId: string, signal: AbortSignal): Promise<AgentApprovalDecision> {
    return new Promise<AgentApprovalDecision>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("等待保存审批已取消。"))
        return
      }
      const onAbort = () => {
        this.pendingApprovals.delete(approvalRequestId)
        reject(new Error("用户已取消等待保存审批。"))
      }
      signal.addEventListener("abort", onAbort, { once: true })
      this.pendingApprovals.set(approvalRequestId, {
        resolve(decision) {
          signal.removeEventListener("abort", onAbort)
          resolve(decision)
        },
        reject(error) {
          signal.removeEventListener("abort", onAbort)
          reject(error)
        },
      })
    })
  }

  async runTurn(input: ChatTurnInput, sink: AgentEventSink, externalSignal?: AbortSignal): Promise<ChatThread> {
    const threadId = input.threadId || `thread_${randomUUID()}`
    const existing = input.threadId ? await this.getThread(input.projectPath, input.threadId) : null
    const now = new Date().toISOString()

    const userAttachments = (input.attachments ?? []).map((att) => ({
      name: att.name,
      mimeType: att.mimeType,
      dataUrl: `data:${att.mimeType};base64,${att.dataBase64}`,
    }))
    const userMessage: ChatMessage = {
      id: `msg_${randomUUID()}`,
      role: "user",
      text: input.prompt,
      createdAt: now,
      contextRef: input.contextRef ?? null,
      ...(input.handoffRef ? { handoffRef: input.handoffRef } : {}),
      ...(userAttachments.length ? { attachments: userAttachments } : {}),
    }

    const assistantMessage: ChatMessage = {
      id: `msg_${randomUUID()}`,
      role: "assistant",
      text: "",
      createdAt: new Date().toISOString(),
      steps: [],
      segments: [],
    }

    const thread: ChatThread = existing
      ? {
        ...existing,
        archivedAt: undefined,
        updatedAt: now,
        messages: [...existing.messages, userMessage],
        messageCount: existing.messages.length + 1,
      }
      : {
        threadId,
        projectPath: path.resolve(input.projectPath),
        title: input.prompt.trim().slice(0, 42) || "新建 UI 协作会话",
        updatedAt: now,
        messageCount: 1,
        messages: [userMessage],
      }
    if (thread.archivedAt === undefined) delete thread.archivedAt

    await this.saveThread(thread)

    const turnCheckpoint = await this.deps.createTurnCheckpoint?.({
      projectPath: input.projectPath,
      sessionId: input.sessionId,
      threadId,
      turnMessageId: assistantMessage.id,
      label: input.prompt.trim().slice(0, 60),
    }).catch(() => null)
    const resolvedUiSpec = input.uiSpecMarkdown ?? await this.deps.resolveUiSpecMarkdown?.(input.projectPath).catch(() => "") ?? ""

    const turnAbort = new AbortController()
    this.activeTurns.set(threadId, turnAbort)
    const combinedSignal = externalSignal ? AbortSignal.any([externalSignal, turnAbort.signal]) : turnAbort.signal

    sink({ type: "turn-start", threadId, assistantMessageId: assistantMessage.id })

    const mcpServer = this.deps.createMcpServer()
    const mcpClient = new Client({ name: "fairygui-maker-desktop-agent", version: "1.0.0" })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    // Tier B (OpenAI-compatible vision) queues screenshots to inject as synthetic user messages in prepareStep.
    let pendingBridgeScreenshots: Array<{ caption: string; base64: string }> = []

    try {
      await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)])
      const listedTools = await mcpClient.listTools()
      const preset = getAgentProviderPreset(input.modelConfig.provider)
      const useNativeToolImages = input.modelConfig.visionEnabled && preset.visionTransport === "native"
      const useBridgeImages = input.modelConfig.visionEnabled && preset.visionTransport === "bridge"

      const tools: ToolSet = {
        read_ui_authoring_guide: tool({
          description: "查阅 FairyGUI UI 制作最佳实践（组件复用、Controller/Gear 状态、Relations 自适应布局、Transition 动效与验收示例）。新建或改版界面前建议调用。",
          inputSchema: jsonSchema({ type: "object", properties: {}, additionalProperties: false } satisfies JSONSchema7),
          execute: async () => {
            const stepId = `step_${randomUUID()}`
            const step: AgentToolStep = {
              id: stepId,
              toolName: "read_ui_authoring_guide",
              label: TOOL_LABELS.read_ui_authoring_guide!,
              status: "running",
              inputSummary: "",
            }
            upsertAssistantToolStep(assistantMessage, step)
            sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: { ...step } })
            const guide = await readAuthoringGuide()
            step.status = "done"
            step.outputSummary = `已加载 FairyGUI UI 制作参考（${guide.length} 字符）`
            upsertAssistantToolStep(assistantMessage, step)
            sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: { ...step } })
            return { text: guide }
          },
          toModelOutput: ({ output }) => ({ type: "text", value: (output as { text: string }).text }),
        }),
      }

      const imageGenConfig = input.imageGenConfig?.enabled ? input.imageGenConfig : null
      const assetInsertMode: AssetInsertMode = input.assetInsertMode === "confirm" ? "confirm" : "auto"
      let aiImagesGeneratedThisTurn = 0
      const maxAiImagesPerTurn = Math.max(1, Math.min(20, imageGenConfig?.maxImagesPerTurn ?? 6))

      if (imageGenConfig && this.deps.generatedAssets && this.deps.importGeneratedAssets) {
        const assetStore = this.deps.generatedAssets
        const importAssets = this.deps.importGeneratedAssets
        const imageAssetInputSchema = z.object({
          packageId: z.string().min(1).max(128).describe("目标 FairyGUI 包 ID（从工程包列表获取）"),
          folderPath: z.string().max(256).optional().describe("默认 /ai_generated/，与正式美术目录隔离"),
          items: z.array(z.object({
            name: z.string().min(1).max(160).describe("英文/简洁文件名（自动补 .png），如 banner_signin.png / icon_chest.png"),
            prompt: z.string().min(4).max(2_000).describe("详细的英文或中文画面描述（画风、主体、配色、构图，避免要求生成文字）"),
            category: generatedAssetCategorySchema.optional().describe("banner / background / icon / decoration / panel / button"),
            width: z.number().int().min(16).max(2048),
            height: z.number().int().min(16).max(2048),
            transparent: z.boolean().optional().describe("图标与悬浮装饰建议 true；Banner 与背景建议 false"),
            scale9: generatedAssetScale9OptionSchema.optional(),
            trimTransparent: z.boolean().optional(),
            conflictPolicy: generatedAssetConflictPolicySchema.optional(),
          })).min(1).max(6),
        })

        tools.generate_image_asset = tool({
          description: `使用已配置的 AI 图像模型批量生成游戏 UI 位图素材（适合活动 Banner、弹窗头图、背景插画与拟物/手绘道具图标；几何底板与按钮仍优先使用 generate_svg_asset）。单轮最多生成 ${maxAiImagesPerTurn} 张；请尽量合并同页所需素材在一次批量调用中生成。`,
          inputSchema: imageAssetInputSchema,
          execute: async (args) => {
            combinedSignal.throwIfAborted()
            const stepId = `step_${randomUUID()}`
            const step: AgentToolStep = {
              id: stepId,
              toolName: "generate_image_asset",
              label: TOOL_LABELS.generate_image_asset ?? "AI 生成界面素材图",
              status: "running",
              inputSummary: summarizeInput({ packageId: args.packageId, count: args.items.length, names: args.items.map((i) => i.name) }),
            }
            upsertAssistantToolStep(assistantMessage, step)
            sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: { ...step } })

            if (aiImagesGeneratedThisTurn + args.items.length > maxAiImagesPerTurn) {
              const remaining = Math.max(0, maxAiImagesPerTurn - aiImagesGeneratedThisTurn)
              const errPayload = {
                ok: false,
                error: {
                  code: "ai_image_turn_quota_exceeded",
                  message: `本轮 AI 位图生图配额上限为 ${maxAiImagesPerTurn} 张（已用 ${aiImagesGeneratedThisTurn} 张，剩余 ${remaining} 张）。请优先复用工程已有资源或使用 generate_svg_asset 替代结构底板。`,
                },
              }
              step.status = "error"
              step.outputSummary = errPayload.error.message
              sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: { ...step } })
              return { text: JSON.stringify(errPayload), imageBase64: null as string | null }
            }

            const batch = await assetStore.generateImageAssetsBatch({
              items: args.items,
              config: imageGenConfig,
              folderPath: args.folderPath,
              signal: combinedSignal,
              generator: this.deps.generateImage,
            })
            if (!batch.ok) {
              step.status = "error"
              step.outputSummary = batch.error.message
              sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: { ...step } })
              return { text: JSON.stringify(batch), imageBase64: null as string | null }
            }

            aiImagesGeneratedThisTurn += batch.items.length
            let pendingItems = batch.items.map(toPendingGeneratedAssetItem)
            let selectedIds = pendingItems.map((item) => item.assetId)

            if (assetInsertMode === "confirm") {
              const approvalRequestId = `asset_req_${randomUUID()}`
              step.status = "awaiting_approval"
              step.approvalRequestId = approvalRequestId
              step.outputSummary = `已生成 ${pendingItems.length} 张候选素材，等待用户在右侧确认卡挑选入包…`
              const approvalPromise = this.waitForAssetApproval(approvalRequestId, {
                threadId,
                messageId: assistantMessage.id,
                sink,
                imageGenConfig,
                items: pendingItems,
                signal: combinedSignal,
              })
              sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: { ...step } })
              sink({
                type: "asset-approval-required",
                threadId,
                messageId: assistantMessage.id,
                approvalRequestId,
                batchId: batch.batchId,
                sessionId: input.sessionId,
                packageId: args.packageId,
                folderPath: args.folderPath ?? "/ai_generated/",
                items: [...pendingItems],
              })

              const decision = await approvalPromise
              if (decision.action === "skip" || decision.selectedAssetIds.length === 0) {
                await assetStore.markDiscarded(pendingItems.map((item) => item.assetId))
                step.status = "done"
                step.outputSummary = "用户选择暂不采用本次生成的素材"
                sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: { ...step } })
                return {
                  text: JSON.stringify({
                    ok: true,
                    userSkipped: true,
                    imported: [],
                    message: "用户选择暂不采用本次生成的 AI 素材，请改用工程已有资源或 generate_svg_asset，或向用户确认调整思路。",
                  }),
                  imageBase64: null as string | null,
                }
              }
              selectedIds = decision.selectedAssetIds
              const selectedSet = new Set(selectedIds)
              const unselectedIds = pendingItems.filter((item) => !selectedSet.has(item.assetId)).map((item) => item.assetId)
              if (unselectedIds.length > 0) {
                await assetStore.markDiscarded(unselectedIds)
              }
              step.status = "running"
              step.outputSummary = `正在导入已选的 ${selectedIds.length} 张素材到工程草稿…`
              sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: { ...step } })
            }

            const selectedItems = pendingItems.filter((item) => selectedIds.includes(item.assetId))
            const latestRevision = this.deps.getSessionRevision?.(input.sessionId) ?? input.revision
            const imported = await importAssets({
              sessionId: input.sessionId,
              expectedRevision: latestRevision,
              packageId: args.packageId,
              folderPath: args.folderPath ?? "/ai_generated/",
              items: selectedItems.map((item) => ({
                assetId: item.assetId,
                targetName: item.name,
                folderPath: item.folderPath,
                scale9Grid: item.appliedScale9Grid,
                conflictPolicy: item.conflictPolicy,
              })),
            })

            if (!imported.ok) {
              step.status = "error"
              step.outputSummary = imported.error.message
              sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: { ...step } })
              return { text: JSON.stringify(imported), imageBase64: null as string | null }
            }

            const firstChosen = selectedItems[0]
            const firstRawBase64 = firstChosen?.previewDataUrl.split(",", 2)[1] ?? null
            const compressedPreview = firstRawBase64 ? await compressPngBase64(firstRawBase64) : null
            if (compressedPreview) {
              step.screenshotDataUrl = `data:image/png;base64,${compressedPreview}`
              if (useBridgeImages) {
                pendingBridgeScreenshots.push({ caption: `AI 生成素材预览 (${firstChosen?.name ?? ""})`, base64: compressedPreview })
              }
            }

            step.status = "done"
            step.outputSummary = `已入草稿 ${imported.summary.added + imported.summary.replaced} 张（新增 ${imported.summary.added} / 替换 ${imported.summary.replaced} / 复用 ${imported.summary.reused}）`
            sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: { ...step } })
            sink({
              type: "canvas-sync",
              threadId,
              sync: {
                kind: "session-updated",
                projectId: input.projectId,
                revision: imported.revision,
                dirty: true,
              },
            })

            const payload = {
              ok: true,
              mode: assetInsertMode,
              batchId: batch.batchId,
              packageId: imported.packageId,
              revision: imported.revision,
              summary: imported.summary,
              results: imported.results,
              ...(batch.errors.length > 0 ? { generationErrors: batch.errors } : {}),
            }
            return { text: JSON.stringify(payload), imageBase64: compressedPreview }
          },
          toModelOutput: ({ output }) => {
            const payload = output as { text: string; imageBase64: string | null }
            if (useNativeToolImages && payload.imageBase64) {
              return {
                type: "content",
                value: [
                  { type: "text", text: payload.text },
                  { type: "file", data: { type: "data", data: payload.imageBase64 }, mediaType: "image/png" },
                ],
              }
            }
            return { type: "text", value: payload.text }
          },
        })
      }

      const emitCanvasSync = (toolName: string, args: Record<string, unknown>, structured: Record<string, unknown> | undefined) => {
        if (!structured) return
        if (toolName === "openfairygui_backend_apply_transaction") {
          const backendRes = structured.backendResult as { ok?: boolean; data?: { revision?: number; dirty?: boolean } } | undefined
          if (backendRes?.ok) {
            sink({ type: "canvas-sync", threadId, sync: { kind: "session-updated", projectId: input.projectId, revision: backendRes.data?.revision, dirty: backendRes.data?.dirty } })
          }
        } else if (toolName === "openfairygui_backend_save_session") {
          const backendRes = structured.backendResult as { ok?: boolean; data?: { revision?: number; dirty?: boolean } } | undefined
          if (backendRes?.ok) {
            sink({ type: "canvas-sync", threadId, sync: { kind: "session-saved", projectId: input.projectId, revision: backendRes.data?.revision, dirty: false } })
          }
        } else if (toolName === "open_session_preview" && structured.ok) {
          const proj = structured.project as { projectId?: string } | undefined
          sink({ type: "canvas-sync", threadId, sync: { kind: "session-updated", projectId: proj?.projectId ?? input.projectId } })
        } else if (toolName === "render_component_preview" && structured.ok) {
          sink({
            type: "canvas-sync",
            threadId,
            sync: {
              kind: "preview-rendered",
              projectId: String(args.projectId ?? input.projectId),
              packageId: typeof args.packageId === "string" ? args.packageId : undefined,
              componentId: typeof args.componentId === "string" ? args.componentId : undefined,
            },
          })
        } else if (
          (toolName === "import_handoff_assets"
            || toolName === "generate_svg_asset"
            || toolName === "import_generated_assets"
            || toolName === "import_image_assets"
            || toolName === "slice_sprite_sheet_assets"
            || toolName === "generate_image_asset"
            || toolName === "import_sound_assets"
            || toolName === "generate_sfx_asset"
            || toolName === "import_bitmap_font"
            || toolName === "build_bitmap_font"
            || toolName === "import_movieclip_asset"
            || toolName === "build_movieclip_asset"
            || toolName === "import_spine_bundle")
          && structured.ok
          && typeof structured.revision === "number"
        ) {
          sink({
            type: "canvas-sync",
            threadId,
            sync: {
              kind: "session-updated",
              projectId: input.projectId,
              revision: structured.revision,
              dirty: true,
            },
          })
        } else if (toolName === "publish_artifact" && structured.ok) {
          const artifact = structured.artifact as { artifactId?: string } | undefined
          if (artifact?.artifactId) {
            sink({ type: "canvas-sync", threadId, sync: { kind: "artifact-published", artifactId: artifact.artifactId } })
          }
        }
      }

      for (const mcpTool of listedTools.tools) {
        if (DESKTOP_HIDDEN_TOOLS.has(mcpTool.name)) continue
        const schemaObj = (mcpTool.inputSchema && typeof mcpTool.inputSchema === "object"
          ? mcpTool.inputSchema
          : { type: "object", properties: {} }) as JSONSchema7

        tools[mcpTool.name] = tool({
          description: mcpTool.description ?? mcpTool.name,
          inputSchema: jsonSchema(schemaObj),
          execute: async (rawArgs) => {
            combinedSignal.throwIfAborted()
            const args = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>
            const stepId = `step_${randomUUID()}`
            const step: AgentToolStep = {
              id: stepId,
              toolName: mcpTool.name,
              label: TOOL_LABELS[mcpTool.name] ?? mcpTool.name,
              status: "running",
              inputSummary: summarizeInput(args),
            }
            upsertAssistantToolStep(assistantMessage, step)
            sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: { ...step } })

            let callResult = await mcpClient.callTool({ name: mcpTool.name, arguments: args })
            let structured = callResult.structuredContent as Record<string, unknown> | undefined

            // Save Grant pause/resume interception!
            if (mcpTool.name === "openfairygui_backend_save_session" || mcpTool.name === "openfairygui_backend_materialize_session") {
              const backendRes = structured?.backendResult as {
                ok?: boolean
                error?: {
                  code?: string
                  approval?: {
                    approvalRequestId: string
                    sessionId: string
                    revision: number
                    operation: string
                    canonicalProjectPath: string
                    sessionEligible: boolean
                  }
                }
              } | undefined

              if (backendRes?.ok === false && backendRes.error?.code === "save_approval_required" && backendRes.error.approval) {
                const approval = backendRes.error.approval
                step.status = "awaiting_approval"
                step.approvalRequestId = approval.approvalRequestId
                step.outputSummary = "等待用户在桌面端批准写入磁盘…"
                sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: { ...step } })
                sink({
                  type: "approval-required",
                  threadId,
                  messageId: assistantMessage.id,
                  approvalRequestId: approval.approvalRequestId,
                  sessionId: approval.sessionId,
                  revision: approval.revision,
                  operation: approval.operation,
                  projectPath: approval.canonicalProjectPath,
                  sessionEligible: approval.sessionEligible,
                })

                const decision = await this.waitForApproval(approval.approvalRequestId, combinedSignal)
                if (decision === "reject") {
                  this.deps.decideSaveApproval(approval.approvalRequestId, "reject")
                  step.status = "done"
                  step.outputSummary = "用户暂未批准保存，保持草稿态"
                  sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: { ...step } })
                  return {
                    text: JSON.stringify({
                      ok: false,
                      userDeclinedSave: true,
                      message: "用户选择暂不保存到磁盘，继续保持当前未保存草稿。请告知用户草稿已就绪。",
                    }),
                    imageBase64: null as string | null,
                  }
                }

                this.deps.decideSaveApproval(
                  approval.approvalRequestId,
                  decision === "approve-session" ? "approve-session" : "approve",
                )
                step.status = "running"
                step.outputSummary = "已获授权，正在执行保存…"
                sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: { ...step } })
                callResult = await mcpClient.callTool({ name: mcpTool.name, arguments: args })
                structured = callResult.structuredContent as Record<string, unknown> | undefined

                if (decision === "approve-and-publish") {
                  const savedRes = structured?.backendResult as { ok?: boolean; data?: { sessionId?: string; revision?: number } } | undefined
                  if (savedRes?.ok && savedRes.data?.sessionId && typeof savedRes.data.revision === "number") {
                    const published = await mcpClient.callTool({
                      name: "publish_artifact",
                      arguments: { sessionId: savedRes.data.sessionId, expectedRevision: savedRes.data.revision },
                    })
                    const pubStructured = published.structuredContent as Record<string, unknown> | undefined
                    emitCanvasSync("publish_artifact", {}, pubStructured)
                  }
                }
              }
            }

            const contentParts = (callResult.content ?? []) as Array<{ type: string; text?: string; data?: string; mimeType?: string }>
            const textOutput = contentParts
              .filter((part) => part.type === "text" && typeof part.text === "string")
              .map((part) => part.text!)
              .join("\n")
            const rawImage = contentParts.find((part) => part.type === "image" && typeof part.data === "string")
            const compressedImage = rawImage?.data ? await compressPngBase64(rawImage.data) : null

            if (compressedImage) {
              step.screenshotDataUrl = `data:image/png;base64,${compressedImage}`
              if (useBridgeImages) {
                pendingBridgeScreenshots.push({ caption: `${step.label} 渲染截图`, base64: compressedImage })
              }
            }
            if (typeof args.packageId === "string" && typeof args.componentId === "string") {
              step.targetComponent = {
                packageId: args.packageId,
                componentId: args.componentId,
                mode: mcpTool.name.includes("artifact") ? "player" : "viewer",
                artifactId: typeof args.artifactId === "string" ? args.artifactId : undefined,
              }
            }

            const isError = Boolean(callResult.isError)
            step.status = isError ? "error" : "done"
            step.outputSummary = summarizeOutput(textOutput || (isError ? "工具执行失败" : "完成"), mcpTool.name, isError)
            sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: { ...step } })
            emitCanvasSync(mcpTool.name, args, structured)

            return { text: textOutput || JSON.stringify(structured ?? { ok: !isError }), imageBase64: compressedImage }
          },
          toModelOutput: ({ output }) => {
            const payload = output as { text: string; imageBase64: string | null }
            if (useNativeToolImages && payload.imageBase64) {
              return {
                type: "content",
                value: [
                  { type: "text", text: payload.text },
                  { type: "file", data: { type: "data", data: payload.imageBase64 }, mediaType: "image/png" },
                ],
              }
            }
            return { type: "text", value: payload.text }
          },
        })
      }

      const model = (this.deps.createModel ?? createLanguageModelFromConfig)(input.modelConfig)
      const systemPrompt = buildDesktopSystemPrompt({ ...input, uiSpecMarkdown: resolvedUiSpec })

      // Build conversation history for the model from stored thread messages.
      const priorMessages: ModelMessage[] = []
      for (const msg of thread.messages) {
        if (msg.role === "user") {
          const parts: Array<{ type: "text"; text: string } | { type: "image"; image: string; mediaType?: string }> = []
          const ctxPrefix = msg.contextRef
            ? `[聚焦上下文: ${msg.contextRef.packageName}(${msg.contextRef.packageId})/${msg.contextRef.componentName}(${msg.contextRef.componentId})${msg.contextRef.nodeId ? ` -> 节点 ${msg.contextRef.nodeName ?? msg.contextRef.nodeId}(id=${msg.contextRef.nodeId}, type=${msg.contextRef.nodeType ?? "GObject"})` : ""}]\n`
            : ""
          const handoffPrefix = msg.handoffRef
            ? `[附带设计交付包: handoffId=${msg.handoffRef.handoffId}, 来源=${msg.handoffRef.name}, 画板=${msg.handoffRef.boardName}(boardId=${msg.handoffRef.boardId}, ${Math.round(msg.handoffRef.width)}x${Math.round(msg.handoffRef.height)})]\n`
            : ""
          parts.push({ type: "text", text: `${ctxPrefix}${handoffPrefix}${msg.text}` })
          if (input.modelConfig.visionEnabled && msg.attachments?.length) {
            for (const att of msg.attachments) {
              const base64 = att.dataUrl.split(",", 2)[1] ?? ""
              if (base64) parts.push({ type: "image", image: base64, mediaType: att.mimeType })
            }
          }
          priorMessages.push({ role: "user", content: parts })
        } else if (msg.role === "assistant" && msg.text.trim()) {
          priorMessages.push({ role: "assistant", content: msg.text })
        }
      }

      const result = streamText({
        model,
        system: input.modelConfig.provider === "anthropic"
          ? { role: "system", content: systemPrompt, providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } }
          : systemPrompt,
        messages: evictOldImagesFromMessages(priorMessages),
        tools,
        stopWhen: isStepCount(MAX_AGENT_STEPS),
        abortSignal: combinedSignal,
        onChunk: ({ chunk }) => {
          if (chunk.type === "text-delta" && chunk.text) {
            appendAssistantTextDelta(assistantMessage, chunk.text)
            sink({ type: "text-delta", threadId, messageId: assistantMessage.id, delta: chunk.text })
          }
        },
        prepareStep: ({ messages }) => {
          let nextMessages = evictOldImagesFromMessages(messages)
          if (pendingBridgeScreenshots.length > 0) {
            const bridgeParts: Array<{ type: "text"; text: string } | { type: "image"; image: string; mediaType: string }> = [
              { type: "text", text: "以下是刚才渲染工具生成的最新画布截图，请结合截图检查排版和视觉表现后继续：" },
            ]
            for (const shot of pendingBridgeScreenshots) {
              bridgeParts.push({ type: "text", text: shot.caption })
              bridgeParts.push({ type: "image", image: shot.base64, mediaType: "image/png" })
            }
            pendingBridgeScreenshots = []
            nextMessages = evictOldImagesFromMessages([...nextMessages, { role: "user", content: bridgeParts }])
          }
          return { messages: nextMessages }
        },
      })

      for await (const _delta of result.textStream) {
        // Text deltas are recorded and forwarded in strict producer order inside `onChunk`
        // so text segments stay chronologically aligned with interleaved tool executions.
      }

      const afterRev = this.deps.getSessionRevision?.(input.sessionId)
      if (turnCheckpoint && afterRev !== null && afterRev !== undefined && afterRev > turnCheckpoint.beforeRevision) {
        assistantMessage.checkpointId = turnCheckpoint.checkpointId
      }

      thread.messages.push(assistantMessage)
      thread.messageCount = thread.messages.length
      thread.updatedAt = new Date().toISOString()
      await this.saveThread(thread)
      sink({ type: "turn-done", threadId, message: assistantMessage })
      return thread
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      assistantMessage.error = errorMessage
      if (!assistantMessage.text.trim()) {
        appendAssistantTextDelta(
          assistantMessage,
          combinedSignal.aborted ? "已停止本次 AI 执行。" : `执行中断：${errorMessage}`,
        )
      }
      const afterRev = this.deps.getSessionRevision?.(input.sessionId)
      if (turnCheckpoint && afterRev !== null && afterRev !== undefined && afterRev > turnCheckpoint.beforeRevision) {
        assistantMessage.checkpointId = turnCheckpoint.checkpointId
      }
      thread.messages.push(assistantMessage)
      thread.messageCount = thread.messages.length
      thread.updatedAt = new Date().toISOString()
      await this.saveThread(thread)
      sink({ type: "turn-error", threadId, messageId: assistantMessage.id, error: errorMessage })
      return thread
    } finally {
      this.activeTurns.delete(threadId)
      await mcpClient.close().catch(() => undefined)
      await mcpServer.close().catch(() => undefined)
    }
  }
}
