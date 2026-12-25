import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { access, constants as fsConstants, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import {
  EXTERNAL_CLI_CATALOG,
  getAgentToolLabel,
  getExternalCliMeta,
  normalizeMakerToolName,
  type ExternalCliEngineId,
  type McpClientId,
} from "../agent-catalog"
import { appendAssistantTextDelta, upsertAssistantToolStep } from "../agent-message-segments"
import { summarizeToolStepOutput } from "../agent-step-summary"
import type {
  AgentCanvasSyncEvent,
  AgentEngine,
  AgentEventSink,
  AgentToolStep,
  ChatMessage,
  ChatThread,
  ChatTurnInput,
  DesktopAgentService,
} from "./agent-runner"

export type { ExternalCliEngineId }

export type ExternalCliEngineStatus = {
  id: ExternalCliEngineId
  name: string
  shortName: string
  command: string
  resolvedCommand?: string
  available: boolean
  version?: string
  supportsDynamicMcp: boolean
  supportsResume: boolean
  supportsModelFlag: boolean
  supportsImageAttachments: boolean
  linkedMcpClientId?: string
  modelPlaceholder: string
  note: string
}

export type ExternalCliSpawnRequest = {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  stdinText?: string
}

export type ExternalCliSpawnedProcess = {
  stdout: AsyncIterable<string>
  stderr: AsyncIterable<string>
  waitExit: () => Promise<number | null>
  kill: () => void
}

export type ExternalCliSpawner = (request: ExternalCliSpawnRequest) => ExternalCliSpawnedProcess

export type LinkedMcpClientCheckResult = {
  configured: boolean
  endpointMatches: boolean
  tokenMatches: boolean
  configMatches?: boolean
  configIssue?: string
  configPath: string
}

export type LinkedMcpClientChecker = (clientId: McpClientId) => Promise<LinkedMcpClientCheckResult | null>

export type LinkedMcpClientSyncer = (clientId: McpClientId) => Promise<{ ok: boolean; error?: string; message?: string }>

function normalizeAgyPermissionPath(fsPath: string): string {
  const resolved = path.resolve(fsPath).replaceAll("\\", "/")
  return process.platform === "win32" ? resolved.replace(/^[A-Za-z]:/, "") : resolved
}

async function isFileExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolves a CLI command on PATH preferring native executables (.exe) over batch shims (.cmd/.bat)
 * on Windows so `spawn(..., { shell: false })` preserves quoted arguments cleanly.
 */
export async function resolveCliExecutable(command: string): Promise<{ resolved: string; needsShell: boolean } | null> {
  const trimmed = command.trim()
  if (!trimmed) return null
  const hasPathSep = trimmed.includes("/") || trimmed.includes("\\")
  if (hasPathSep) {
    if (await isFileExecutable(trimmed)) {
      const ext = path.extname(trimmed).toLowerCase()
      return { resolved: trimmed, needsShell: process.platform === "win32" && (ext === ".cmd" || ext === ".bat") }
    }
    return null
  }

  const pathEnv = process.env.PATH ?? process.env.Path ?? ""
  const dirs = pathEnv.split(path.delimiter).filter(Boolean)
  const exts = process.platform === "win32"
    ? [".exe", ".com", ".cmd", ".bat"]
    : [""]

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, trimmed.endsWith(ext) ? trimmed : `${trimmed}${ext}`)
      if (await isFileExecutable(candidate)) {
        return {
          resolved: candidate,
          needsShell: process.platform === "win32" && (ext === ".cmd" || ext === ".bat"),
        }
      }
    }
  }
  return null
}

function defaultSpawner(request: ExternalCliSpawnRequest): ExternalCliSpawnedProcess {
  const ext = path.extname(request.command).toLowerCase()
  const useShell = process.platform === "win32" && (ext === ".cmd" || ext === ".bat" || (!ext && !request.command.includes("\\") && !request.command.includes("/")))
  const child = spawn(request.command, request.args, {
    cwd: request.cwd,
    env: request.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: useShell,
    windowsHide: true,
  })
  if (request.stdinText !== undefined && child.stdin) {
    child.stdin.on("error", () => undefined)
    child.stdin.write(request.stdinText, "utf-8")
    child.stdin.end()
  } else {
    child.stdin?.end()
  }
  const toLineStream = (stream: NodeJS.ReadableStream | null): AsyncIterable<string> => ({
    async *[Symbol.asyncIterator]() {
      if (!stream) return
      let buffer = ""
      for await (const chunk of stream) {
        buffer += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8")
        let idx = buffer.indexOf("\n")
        while (idx !== -1) {
          yield buffer.slice(0, idx)
          buffer = buffer.slice(idx + 1)
          idx = buffer.indexOf("\n")
        }
      }
      if (buffer.trim()) yield buffer
    },
  })
  const exitPromise = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(-1))
    child.once("close", (code) => resolve(code))
  })
  return {
    stdout: toLineStream(child.stdout),
    stderr: toLineStream(child.stderr),
    waitExit: () => exitPromise,
    kill: () => {
      try {
        child.kill("SIGTERM")
      } catch {
        // Ignore already-exited child.
      }
    },
  }
}

async function probeCliCommandAsync(command: string, timeoutMs = 2_500): Promise<{ available: boolean; version?: string; resolvedCommand?: string }> {
  const resolvedInfo = await resolveCliExecutable(command)
  if (!resolvedInfo) return { available: false }

  return await new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let settled = false
    const done = (result: { available: boolean; version?: string; resolvedCommand?: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(resolvedInfo.resolved, ["--version"], {
        stdio: ["ignore", "pipe", "pipe"],
        shell: resolvedInfo.needsShell,
        windowsHide: true,
      })
    } catch {
      done({ available: false })
      return
    }

    const timer = setTimeout(() => {
      try { child.kill("SIGTERM") } catch { /* ignore */ }
      done({ available: false })
    }, timeoutMs)

    child.stdout?.on("data", (chunk) => {
      if (stdout.length < 512) stdout += Buffer.from(chunk).toString("utf-8")
    })
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 512) stderr += Buffer.from(chunk).toString("utf-8")
    })
    child.once("error", () => done({ available: false }))
    child.once("close", (code) => {
      if (code === 0) {
        const firstLine = (stdout || stderr).trim().split(/\r?\n/)[0]?.trim()
        done({ available: true, version: firstLine || undefined, resolvedCommand: resolvedInfo.resolved })
      } else {
        done({ available: false })
      }
    })
  })
}

export async function detectExternalCliEngines(
  customCommands?: Partial<Record<ExternalCliEngineId, string>>,
): Promise<ExternalCliEngineStatus[]> {
  return await Promise.all(
    EXTERNAL_CLI_CATALOG.map(async (item): Promise<ExternalCliEngineStatus> => {
      const override = customCommands?.[item.id]?.trim()
      const candidates = override ? [override] : [...item.commands]
      for (const candidate of candidates) {
        const probed = await probeCliCommandAsync(candidate)
        if (probed.available) {
          return {
            id: item.id,
            name: item.name,
            shortName: item.shortName,
            command: candidate,
            resolvedCommand: probed.resolvedCommand,
            available: true,
            version: probed.version,
            supportsDynamicMcp: item.supportsDynamicMcp,
            supportsResume: item.supportsResume,
            supportsModelFlag: item.supportsModelFlag,
            supportsImageAttachments: item.supportsImageAttachments,
            linkedMcpClientId: item.linkedMcpClientId,
            modelPlaceholder: item.modelPlaceholder,
            note: item.note,
          }
        }
      }
      return {
        id: item.id,
        name: item.name,
        shortName: item.shortName,
        command: override || item.defaultCommand,
        available: false,
        supportsDynamicMcp: item.supportsDynamicMcp,
        supportsResume: item.supportsResume,
        supportsModelFlag: item.supportsModelFlag,
        supportsImageAttachments: item.supportsImageAttachments,
        linkedMcpClientId: item.linkedMcpClientId,
        modelPlaceholder: item.modelPlaceholder,
        note: item.note,
      }
    }),
  )
}

function classifyCanvasSyncFromTool(canonicalToolName: string): AgentCanvasSyncEvent["kind"] | undefined {
  if (
    canonicalToolName === "openfairygui_backend_apply_transaction"
    || canonicalToolName === "open_session_preview"
    || canonicalToolName === "import_handoff_assets"
    || canonicalToolName === "generate_svg_asset"
    || canonicalToolName === "import_generated_assets"
    || canonicalToolName === "import_image_assets"
    || canonicalToolName === "slice_sprite_sheet_assets"
    || canonicalToolName === "generate_image_asset"
    || canonicalToolName === "import_sound_assets"
    || canonicalToolName === "generate_sfx_asset"
    || canonicalToolName === "import_bitmap_font"
    || canonicalToolName === "build_bitmap_font"
    || canonicalToolName === "import_movieclip_asset"
    || canonicalToolName === "build_movieclip_asset"
    || canonicalToolName === "import_spine_bundle"
  ) {
    return "session-updated"
  }
  if (canonicalToolName === "openfairygui_backend_save_session") {
    return "session-saved"
  }
  if (canonicalToolName === "render_component_preview") {
    return "preview-rendered"
  }
  if (canonicalToolName === "publish_artifact") {
    return "artifact-published"
  }
  return undefined
}

function summarizeUnknown(value: unknown, limit = 180): string {
  if (value === undefined || value === null) return ""
  const text = typeof value === "string" ? value : JSON.stringify(value)
  const compact = text.replace(/\s+/g, " ").trim()
  return compact.length > limit ? `${compact.slice(0, limit)}…` : compact
}

function unwrapCliToolName(rawName: string, params: unknown): string {
  const normalized = rawName.trim()
  if (normalized !== "call_mcp_tool" && !normalized.endsWith(":call_mcp_tool")) return rawName
  let record: Record<string, unknown> | null = null
  if (params && typeof params === "object" && !Array.isArray(params)) {
    record = params as Record<string, unknown>
  } else if (typeof params === "string" && params.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(params)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        record = parsed as Record<string, unknown>
      }
    } catch {
      // Ignore malformed JSON strings.
    }
  }
  if (!record) return rawName
  const inner = typeof record.ToolName === "string"
    ? record.ToolName
    : (typeof record.toolName === "string" ? record.toolName : "")
  return inner.trim() || rawName
}

export function buildExternalCliPrompt(
  input: ChatTurnInput,
  options: {
    hasNativeResume: boolean
    priorMessages: ChatMessage[]
    attachmentPaths: string[]
  },
): string {
  const pkgList = input.packages.map((pkg) => `- ${pkg.name} (packageId: ${pkg.id}, components: ${pkg.componentCount})`).join("\n")
  const contextLine = input.contextRef
    ? `当前画布聚焦：${input.contextRef.packageName}(${input.contextRef.packageId})/${input.contextRef.componentName}(${input.contextRef.componentId})${input.contextRef.nodeId ? ` -> 节点 ${input.contextRef.nodeName ?? input.contextRef.nodeId} (id=${input.contextRef.nodeId}, type=${input.contextRef.nodeType ?? "GObject"})` : ""}`
    : "尚未聚焦具体节点"
  const handoffLine = input.handoffRef
    ? `附带设计交付包：handoffId=${input.handoffRef.handoffId}（来源=${input.handoffRef.name}，画板=${input.handoffRef.boardName}，boardId=${input.handoffRef.boardId}，${Math.round(input.handoffRef.width)}×${Math.round(input.handoffRef.height)}）。请先调用 inspect_design_handoff 读取精确坐标/文案与参考图，优先复用通用包组件，仅用 import_handoff_assets 按需导入专属切图。`
    : ""

  const historyLines: string[] = []
  if (!options.hasNativeResume && options.priorMessages.length > 0) {
    const recent = options.priorMessages.slice(-6)
    historyLines.push("", "最近对话上下文（供衔接）：")
    for (const msg of recent) {
      const roleLabel = msg.role === "user" ? "用户" : "助手"
      const snippet = msg.text.replace(/\s+/g, " ").trim().slice(0, 320)
      if (snippet) historyLines.push(`- ${roleLabel}：${snippet}`)
    }
  }

  const attachmentLines: string[] = []
  if (options.attachmentPaths.length > 0) {
    attachmentLines.push("", "用户附带的参考图（临时本地文件路径，可直接查看）：")
    for (const imgPath of options.attachmentPaths) {
      attachmentLines.push(`- ${imgPath}`)
    }
  }

  const makerImageGenHint = input.imageGenConfig?.enabled
    ? "- 若当前宿主本身无内置生图能力，可直接调用 `fairygui-maker` 的 `generate_image_asset`（桌面端已配置好生图模型，单批 1–6 张）生成位图并写入 `/ai_generated/` 草稿。"
    : "- 若当前宿主无内置生图能力且需位图插画，可提示用户在桌面端「设置 → 图像生成」启用后调用 `generate_image_asset`。"

  return [
    "你正在作为 FairyGUI Maker 桌面端的外部 CLI 引擎协助修改当前已打开的 FairyGUI 工程。",
    "【最高优先级约束 — 工程操作仅走 fairygui-maker MCP，位图生图可调用宿主生图能力】",
    "- 查询、修改、导入素材和预览当前 FairyGUI 工程仅允许调用名为 `fairygui-maker` 的 MCP 工具（核心预加载工具如 `openfairygui_backend_get_capabilities`、`openfairygui_backend_get_project_outline`、`openfairygui_backend_query_entity`、`generate_svg_asset`、`import_image_assets`、`open_session_preview`、`render_component_preview`、`get_render_observation`，以及按需懒加载的 `openfairygui_backend_preflight_transaction`、`openfairygui_backend_apply_transaction`、`generate_image_asset`、`import_generated_assets`、`import_handoff_assets` 等；通过 `call_mcp_tool` 调用懒加载工具时请指定 `ServerName: \"fairygui-maker\"`，且 `Arguments` 中只传工具 schema 定义的业务字段，勿混入 `toolSummary`）。",
    "- 严禁调用任何其他无关 MCP 插件（如 `agy-fast`、`browser-bridge`、`chrome-devtools` 等），忽略全局代码搜索类插件规则；严禁使用 shell 命令或文件工具直接搜索、读取或改写磁盘上的 `.fairy` / XML 文件。",
    "【视觉原材料分层纪律（避免从零建页全画成廉价矢量）】",
    "- 优先复用工程中已有的 `Common` 通用包组件与图片资源；切勿重复造轮子。",
    "- 场景/首页氛围背景图、主视觉立绘、活动 Banner、拟物/手绘道具与主界面核心入口图标：**不要用 SVG 硬画**；若当前宿主自带图像生成能力（例如 Antigravity 的 `image-generator` / Nano Banana），**允许且优先调用宿主生图能力**生成本地 PNG（图标类请在提示词要求居中主体 + 纯白均匀无投影背景），单图调用 `import_image_assets` 导入草稿（支持 `removeInteriorHoles: true` 清理戒指/挂环等封闭内孔白底与自动去白边）；若是多图标网格雪碧图（如 4×4 道具表、3×3 技能表），**必须调用 `slice_sprite_sheet_assets`** 一次切分为独立小散图入包并直接将 `uiUrl` 绑定到 `GButton.icon` / `GearIcon` / `GList item.icon`，**严禁导入整张大图再用 `mask` 遮罩组件伪切图，也严禁在按钮上悬浮同级 Loader 或同位置叠放多个 `gearDisplay` Loader**。",
    makerImageGenHint,
    "- 仅弹窗底框、按钮多态底板、卡片容器、进度条槽、分割线、角标及极简线性功能小图标（关闭/返回/齿轮）使用 `generate_svg_asset`（注意九宫格非重复装饰避开拉伸带，同组按钮勿混排不透明矩形缩略图与透明图标）。",
    "- 扩展媒体资源工具（全部走草稿会话事务，切勿手写二进制文件）：按钮/弹窗/领奖音效调用 `generate_sfx_asset` 或 `import_sound_assets`（主交互请挂上轻量反馈音效，避免全工程 0 音效）；战力/倒计时/价格艺术数字调用 `build_bitmap_font`（建议覆盖 `0-9,+,-,.,/,:,%` 且渲染 `fontSize <= glyphSize × 1.25`）或 `import_bitmap_font`；扫光/星芒/金币序列帧调用 `build_movieclip_asset` 或 `import_movieclip_asset`；美术 Spine 资产包调用 `import_spine_bundle`（自动校验 `.atlas` + 纹理并提取 `animations`/`skins` 后再绑 `GLoader3D`）。",
    "- 游戏首页/复杂界面推荐出图节奏：先规划约 1 张全屏氛围背景 + 1–2 张主视觉/活动 Banner + 3–5 个核心入口或货币拟物图标（多图标成套时用网格表 + `slice_sprite_sheet_assets` 切散图，切勿把 1024+ 大图塞进常驻 `Common` 包），其余框架与按钮用 `generate_svg_asset` + 可编辑文本组件拼装。",
    "【UI 交互轴心、原生控件与关联布局纪律（新建/改版必守）】",
    "- 轴心精准作用域：仅对真正参与缩放/旋转的对象（按钮优先 `extensionType: \"Button\"` + `downEffect: 2`、推荐 `downEffectValue: 0.94–0.96`，或 `GearSize` / `Transition` 目标）设置 `pivot: { x: 0.5, y: 0.5 }, pivotAsAnchor: false`；普通静态文本、分割线与已放置的按钮实例保持默认 `(0, 0)`，严禁批量给所有静态节点刷 `0.5,0.5`。",
    "- 原生控件防踩坑：`GSlider` 的 `grip` 必须关联到 `bar`/`bar_v`（水平 `Right_Right` / 垂直 `Bottom_Bottom`），严禁绑父容器 `\"\"` 否则原生发布后滑块手柄卡死；普通点击按钮使用默认 `mode: \"Common\"`，仅 Tab/复选框用 `Radio`/`Check` 且必须为 `button` 控制器配置选中态视觉 Gear（禁止靠外部细线敷衍）；`GList(overflow=scroll)` 自带裁切严禁外层套 `mask`，多列数据拆独立列节点禁止空格硬拼；同级子节点 `name` 保持唯一以兼容 `getChild` 与代码生成；单行固定框数值/标题优先开启 `autoSize: 3 (Shrink)`。",
    "- 关联布局（Relations）默认配齐：先定初始 `position`/`size` 再挂 `relations`（`targetNodeId: \"\"` 指父容器，兄弟关联填节点 `id` 而非名称）；拉伸宽高必须用 `Width(14)` / `Height(15)` / `Size(24)`（切勿照搬 CSS 写成 `Left_Left(0)+Right_Right(6)`）；大面板严禁除底板外全挂无意义 `Left_Left+Top_Top`；全屏无九宫格场景/主视觉背景用 `Center_Center(3)+Middle_Middle(10)` 避免变形，弹窗遮罩用 `Size(24)` + `touchable: true`，居中弹窗用 `Center_Center(3)+Middle_Middle(10)`，四角 HUD 与关闭按钮锚定对应边缘（`usePercent: false`）。",
    "- 交付前自检、响应式与多语言治理工具：新建或大改前可先调 `get_project_ui_spec` 读取工程规范卡；完成后务必调 `lint_component_craft` 与 `audit_project_footprint` 排查控件/布局/显存缺陷，并调 `audit_responsive_layout`（或 `set_render_view({ fitMode: \"fullscreen\" })`）验证 2340×1080 全面屏与 1024×768 4:3 无 HUD 碰撞；含滑块、位图字体、遮罩的交付需经 `publish_artifact` 在原生 Player 复核；多语言走 `extract_project_strings` → `save_locale_strings` → `set_render_view({ view: { locale, branch } })` 闭环。",
    `已打开工程上下文：sessionId=${input.sessionId}, projectId=${input.projectId}, revision=${input.revision}`,
    `工程包列表：\n${pkgList || "- （空）"}`,
    contextLine,
    ...(handoffLine ? [handoffLine] : []),
    "修改后请调用 open_session_preview 和 render_component_preview 刷新桌面端画布；除非用户明确要求保存，否则保持未保存草稿。",
    ...(input.uiSpecMarkdown?.trim() ? ["", input.uiSpecMarkdown.trim()] : []),
    ...historyLines,
    ...attachmentLines,
    "",
    "用户需求：",
    input.prompt,
  ].join("\n")
}

type ParsedExternalCliStep = {
  id: string
  toolName: string
  label: string
  status: AgentToolStep["status"]
  summary?: string
  outputSummary?: string
}

type ParsedExternalCliStepResult = {
  id: string
  status: AgentToolStep["status"]
  outputSummary?: string
}

export type ParsedExternalCliEvent = {
  textDelta?: string
  finalText?: string
  sessionId?: string
  step?: ParsedExternalCliStep
  steps?: ParsedExternalCliStep[]
  stepResult?: ParsedExternalCliStepResult
  stepResults?: ParsedExternalCliStepResult[]
  mutatedSession?: boolean
  canvasSyncKind?: AgentCanvasSyncEvent["kind"]
  errorMessage?: string
}

/**
 * Parses NDJSON/JSONL output emitted by:
 * - Claude Code CLI (`--output-format stream-json`)
 * - Codex CLI (`exec --json`)
 * - Antigravity CLI (`agy --input-format stream-json --output-format stream-json`)
 * - OpenCode CLI (`run --format json`)
 * - Cursor Agent CLI (`-p --output-format stream-json --stream-partial-output`)
 * normalizing text deltas, tool lifecycles, session IDs, and canvas sync hints.
 */
export function parseExternalCliLine(line: string): ParsedExternalCliEvent {
  const trimmed = line.trim()
  if (!trimmed) return {}
  if (!trimmed.startsWith("{")) {
    return { textDelta: `${trimmed}\n` }
  }
  try {
    const obj = JSON.parse(trimmed) as Record<string, any>
    const sessionId = typeof obj.conversation_id === "string"
      ? obj.conversation_id
      : (typeof obj.session_id === "string"
        ? obj.session_id
        : (typeof obj.sessionID === "string"
          ? obj.sessionID
          : (typeof obj.thread_id === "string"
            ? obj.thread_id
            : (typeof obj.step_update?.conversation_id === "string"
              ? obj.step_update.conversation_id
              : (typeof obj.result?.conversation_id === "string" ? obj.result.conversation_id : undefined)))))

    // 0. Antigravity CLI (`agy --output-format stream-json`) events (`event: "init" | "step_update" | "result" | "error"`)
    if (typeof obj.event === "string") {
      if (obj.event === "init") {
        return sessionId ? { sessionId } : {}
      }
      if (obj.event === "step_update" && obj.step_update && typeof obj.step_update === "object") {
        const su = obj.step_update as Record<string, any>
        const textDelta = typeof su.text_delta === "string" && su.text_delta ? su.text_delta : undefined
        if (su.step_type === "tool" || su.tool_info || su.tool_name) {
          const rawName = String(su.tool_name ?? su.tool_info?.name ?? "mcp_tool")
          const effectiveName = unwrapCliToolName(rawName, su.tool_info?.parameters)
          const canonical = normalizeMakerToolName(effectiveName)
          const syncKind = classifyCanvasSyncFromTool(canonical)
          const hasError = Boolean(su.tool_info?.error)
          const isDone = su.state === "DONE" || su.state === "COMPLETED"
          const status: AgentToolStep["status"] = hasError ? "error" : (isDone ? "done" : "running")
          const stepId = su.step_index !== undefined ? `agy_step_${su.step_index}` : `cli_${randomUUID()}`
          const outputSummary = isDone || hasError
            ? summarizeToolStepOutput(su.tool_info?.error?.message ?? su.tool_info?.error ?? su.tool_info?.output, {
              toolName: canonical,
              isError: hasError,
            })
            : undefined
          return {
            ...(sessionId ? { sessionId } : {}),
            ...(textDelta ? { textDelta } : {}),
            step: {
              id: stepId,
              toolName: canonical,
              label: getAgentToolLabel(effectiveName, "CLI · "),
              status,
              summary: summarizeUnknown(su.tool_info?.parameters),
              ...(outputSummary ? { outputSummary } : {}),
            },
            ...(syncKind ? { canvasSyncKind: syncKind } : {}),
            mutatedSession: syncKind === "session-updated" || syncKind === "session-saved",
          }
        }
        if (textDelta) return { ...(sessionId ? { sessionId } : {}), textDelta }
        return sessionId ? { sessionId } : {}
      }
      if (obj.event === "result" && obj.result && typeof obj.result === "object") {
        const res = obj.result as Record<string, any>
        if (typeof res.status === "string" && res.status !== "SUCCESS") {
          return {
            ...(sessionId ? { sessionId } : {}),
            errorMessage: summarizeUnknown(res.error ?? `Antigravity CLI 执行状态：${res.status}`, 400),
          }
        }
        if (typeof res.response === "string") {
          return { ...(sessionId ? { sessionId } : {}), finalText: res.response }
        }
        return sessionId ? { sessionId } : {}
      }
      if (obj.event === "error") {
        return {
          ...(sessionId ? { sessionId } : {}),
          errorMessage: summarizeUnknown(obj.message ?? obj.error ?? "Antigravity CLI 执行出错", 400),
        }
      }
      return sessionId ? { sessionId } : {}
    }

    // 1. Session init events (Claude / Cursor / Gemini / Codex / OpenCode)
    if (
      (obj.type === "system" && obj.subtype === "init")
      || obj.type === "init"
      || obj.type === "thread.started"
      || obj.type === "step_start"
    ) {
      return sessionId ? { sessionId } : {}
    }

    // 2. Claude Code & Cursor assistant message blocks
    if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
      let text = ""
      const collectedSteps: ParsedExternalCliStep[] = []
      let syncKind: AgentCanvasSyncEvent["kind"] | undefined
      let mutatedSession = false
      for (const block of obj.message.content) {
        if (block?.type === "text" && typeof block.text === "string") text += block.text
        if (block?.type === "tool_use" && typeof block.name === "string") {
          const canonical = normalizeMakerToolName(block.name)
          const blockSync = classifyCanvasSyncFromTool(canonical)
          if (blockSync) syncKind = blockSync
          if (blockSync === "session-updated" || blockSync === "session-saved") mutatedSession = true
          collectedSteps.push({
            id: String(block.id ?? `cli_${randomUUID()}`),
            toolName: canonical,
            label: getAgentToolLabel(block.name, "CLI · "),
            status: "running",
            summary: summarizeUnknown(block.input),
          })
        }
      }
      if (collectedSteps.length > 0) {
        return {
          ...(sessionId ? { sessionId } : {}),
          ...(text ? { textDelta: text } : {}),
          step: collectedSteps[0],
          ...(collectedSteps.length > 1 ? { steps: collectedSteps } : {}),
          ...(syncKind ? { canvasSyncKind: syncKind } : {}),
          mutatedSession,
        }
      }
      if (text) return { ...(sessionId ? { sessionId } : {}), textDelta: text }
      return sessionId ? { sessionId } : {}
    }

    // 3. Claude Code user message carrying tool_result blocks (completes earlier running tool_use steps)
    if (obj.type === "user" && Array.isArray(obj.message?.content)) {
      const results: ParsedExternalCliStepResult[] = []
      for (const block of obj.message.content) {
        if (block?.type === "tool_result" && block.tool_use_id) {
          results.push({
            id: String(block.tool_use_id),
            status: block.is_error ? "error" : "done",
            outputSummary: summarizeToolStepOutput(block.content, { isError: Boolean(block.is_error) }),
          })
        }
      }
      if (results.length > 0) {
        return {
          ...(sessionId ? { sessionId } : {}),
          stepResult: results[0],
          ...(results.length > 1 ? { stepResults: results } : {}),
        }
      }
      return sessionId ? { sessionId } : {}
    }

    // 4. Claude streaming delta
    if (obj.type === "content_block_delta" && typeof obj.delta?.text === "string") {
      return { ...(sessionId ? { sessionId } : {}), textDelta: obj.delta.text }
    }

    // 5. Generic message events (`{ type: "message", role: "assistant", content: "...", delta: true }`)
    if (obj.type === "message") {
      if (obj.role && obj.role !== "assistant") return sessionId ? { sessionId } : {}
      const text = typeof obj.content === "string"
        ? obj.content
        : (typeof obj.text === "string" ? obj.text : "")
      if (text) return { ...(sessionId ? { sessionId } : {}), textDelta: text }
      return sessionId ? { sessionId } : {}
    }

    // 6. OpenCode (`part`) and generic top-level `tool_use` / `tool_result` events
    if (obj.type === "tool_use") {
      if (obj.part && typeof obj.part === "object") {
        // OpenCode CLI `opencode run --format json`
        const rawName = String(obj.part.tool ?? "mcp_tool")
        const canonical = normalizeMakerToolName(rawName)
        const syncKind = classifyCanvasSyncFromTool(canonical)
        const statusRaw = String(obj.part.state?.status ?? "completed")
        const status: AgentToolStep["status"] = statusRaw === "error" || statusRaw === "failed"
          ? "error"
          : (statusRaw === "running" || statusRaw === "pending" ? "running" : "done")
        return {
          ...(sessionId ? { sessionId } : {}),
          step: {
            id: String(obj.part.callID ?? obj.part.id ?? `cli_${randomUUID()}`),
            toolName: canonical,
            label: getAgentToolLabel(rawName, "CLI · "),
            status,
            summary: summarizeUnknown(obj.part.state?.input),
            outputSummary: summarizeToolStepOutput(obj.part.state?.output ?? obj.part.state?.title, {
              toolName: canonical,
              isError: status === "error",
            }),
          },
          ...(syncKind ? { canvasSyncKind: syncKind } : {}),
          mutatedSession: syncKind === "session-updated" || syncKind === "session-saved",
        }
      }
      // Generic top-level tool_use fallback
      const rawName = String(obj.tool_name ?? obj.name ?? "mcp_tool")
      const canonical = normalizeMakerToolName(rawName)
      const syncKind = classifyCanvasSyncFromTool(canonical)
      return {
        ...(sessionId ? { sessionId } : {}),
        step: {
          id: String(obj.tool_id ?? obj.id ?? `cli_${randomUUID()}`),
          toolName: canonical,
          label: getAgentToolLabel(rawName, "CLI · "),
          status: "running",
          summary: summarizeUnknown(obj.parameters ?? obj.input),
        },
        ...(syncKind ? { canvasSyncKind: syncKind } : {}),
        mutatedSession: syncKind === "session-updated" || syncKind === "session-saved",
      }
    }

    if (obj.type === "tool_result") {
      const id = String(obj.tool_id ?? obj.tool_use_id ?? obj.id ?? "")
      if (!id) return sessionId ? { sessionId } : {}
      const isErr = obj.status === "error" || obj.status === "failed" || Boolean(obj.is_error)
      return {
        ...(sessionId ? { sessionId } : {}),
        stepResult: {
          id,
          status: isErr ? "error" : "done",
          outputSummary: summarizeToolStepOutput(obj.output ?? obj.result ?? obj.error, { isError: isErr }),
        },
      }
    }

    // 7. OpenCode CLI text event (`{ type: "text", part: { text: "..." } }`)
    if (obj.type === "text") {
      const text = typeof obj.part?.text === "string"
        ? obj.part.text
        : (typeof obj.text === "string" ? obj.text : "")
      if (text) return { ...(sessionId ? { sessionId } : {}), textDelta: text }
      return sessionId ? { sessionId } : {}
    }

    // 8. Cursor Agent CLI tool_call event (`{ type: "tool_call", subtype: "requested"|"started"|"completed", ... }`)
    if (obj.type === "tool_call") {
      const id = String(obj.tool_call_id ?? obj.call_id ?? obj.id ?? `cli_${randomUUID()}`)
      const rawName = String(obj.name ?? obj.tool_name ?? obj.tool_call?.name ?? "mcp_tool")
      const canonical = normalizeMakerToolName(rawName)
      const syncKind = classifyCanvasSyncFromTool(canonical)
      const isCompleted = obj.subtype === "completed" || obj.subtype === "result"
      const isError = Boolean(obj.is_error || obj.error)
      if (isCompleted && !obj.name && !obj.tool_name) {
        return {
          ...(sessionId ? { sessionId } : {}),
          stepResult: {
            id,
            status: isError ? "error" : "done",
            outputSummary: summarizeToolStepOutput(obj.result ?? obj.output ?? obj.error, { isError }),
          },
        }
      }
      return {
        ...(sessionId ? { sessionId } : {}),
        step: {
          id,
          toolName: canonical,
          label: getAgentToolLabel(rawName, "CLI · "),
          status: isCompleted ? (isError ? "error" : "done") : "running",
          summary: summarizeUnknown(obj.arguments ?? obj.input),
          ...(isCompleted
            ? { outputSummary: summarizeToolStepOutput(obj.result ?? obj.output ?? obj.error, { toolName: canonical, isError }) }
            : {}),
        },
        ...(syncKind ? { canvasSyncKind: syncKind } : {}),
        mutatedSession: syncKind === "session-updated" || syncKind === "session-saved",
      }
    }

    // 9. Codex CLI `item.started` / `item.completed` events
    if ((obj.type === "item.started" || obj.type === "item.completed") && obj.item) {
      if (obj.item.type === "agent_message" && typeof obj.item.text === "string" && obj.type === "item.completed") {
        return { ...(sessionId ? { sessionId } : {}), textDelta: obj.item.text }
      }
      if (obj.item.type === "mcp_tool_call" || obj.item.type === "tool_call") {
        const rawName = String(obj.item.tool ?? obj.item.name ?? "mcp_tool")
        const canonical = normalizeMakerToolName(rawName)
        const syncKind = classifyCanvasSyncFromTool(canonical)
        const completed = obj.type === "item.completed"
        return {
          ...(sessionId ? { sessionId } : {}),
          step: {
            id: String(obj.item.id ?? `cli_${randomUUID()}`),
            toolName: canonical,
            label: getAgentToolLabel(rawName, "CLI · "),
            status: completed ? (obj.item.error ? "error" : "done") : "running",
            summary: summarizeUnknown(obj.item.arguments ?? obj.item.input),
            ...(completed
              ? { outputSummary: summarizeToolStepOutput(obj.item.result ?? obj.item.error, { toolName: canonical, isError: Boolean(obj.item.error) }) }
              : {}),
          },
          ...(syncKind ? { canvasSyncKind: syncKind } : {}),
          mutatedSession: syncKind === "session-updated" || syncKind === "session-saved",
        }
      }
      if (obj.item.type === "command_execution") {
        const completed = obj.type === "item.completed"
        const isError = Boolean(obj.item.error || (typeof obj.item.exit_code === "number" && obj.item.exit_code !== 0))
        return {
          ...(sessionId ? { sessionId } : {}),
          step: {
            id: String(obj.item.id ?? `cli_${randomUUID()}`),
            toolName: "command_execution",
            label: "CLI · 执行命令",
            status: completed ? (isError ? "error" : "done") : "running",
            summary: summarizeUnknown(obj.item.command),
            ...(completed
              ? { outputSummary: summarizeToolStepOutput(obj.item.aggregated_output ?? obj.item.output ?? obj.item.error, { isError }) }
              : {}),
          },
        }
      }
      return sessionId ? { sessionId } : {}
    }

    // 10. Final result & error events
    if (obj.type === "result") {
      if (obj.is_error || obj.status === "error") {
        return {
          ...(sessionId ? { sessionId } : {}),
          errorMessage: summarizeUnknown(obj.error ?? obj.result ?? "外部 CLI 返回执行错误", 400),
        }
      }
      if (typeof obj.result === "string") {
        return { ...(sessionId ? { sessionId } : {}), finalText: obj.result }
      }
      return sessionId ? { sessionId } : {}
    }

    if (obj.type === "turn.failed" || obj.type === "error") {
      const msg = typeof obj.error === "string"
        ? obj.error
        : (typeof obj.error?.message === "string"
          ? obj.error.message
          : (typeof obj.message === "string" ? obj.message : ""))
      if (msg) return { ...(sessionId ? { sessionId } : {}), errorMessage: msg }
    }

    return sessionId ? { sessionId } : {}
  } catch {
    return { textDelta: `${trimmed}\n` }
  }
}

async function detectOpenCodeMcpV1Style(): Promise<boolean> {
  const homeDir = os.homedir()
  const configDir = process.env.XDG_CONFIG_HOME
    ? path.join(process.env.XDG_CONFIG_HOME, "opencode")
    : path.join(homeDir, ".config", "opencode")
  for (const file of ["opencode.json", "opencode.jsonc"]) {
    try {
      const raw = await readFile(path.join(configDir, file), "utf-8")
      const parsed = JSON.parse(raw) as { mcp?: Record<string, unknown> }
      if (parsed?.mcp && typeof parsed.mcp === "object" && !("servers" in parsed.mcp)) {
        return Object.values(parsed.mcp).some((val) => val && typeof val === "object")
      }
    } catch {
      // Ignore absent or non-JSONC file; default to v2 schema.
    }
  }
  return false
}

export class ExternalCliAgentEngine implements AgentEngine {
  readonly id: ExternalCliEngineId
  readonly kind = "external-cli" as const
  private readonly activeProcs = new Map<string, () => void>()

  constructor(
    engineId: ExternalCliEngineId,
    private readonly deps: {
      dataDir: string
      getMcpEndpoint: () => { url: string; token: string }
      threadStore: Pick<DesktopAgentService, "getThread" | "saveThreadExternal">
      createCheckpoint?: (input: {
        projectPath: string
        sessionId: string
        threadId: string
        turnMessageId: string
        label: string
      }) => Promise<{ checkpointId: string; beforeRevision: number } | null>
      getCurrentRevision?: (sessionId: string) => number | null
      checkLinkedMcpClient?: LinkedMcpClientChecker
      syncLinkedMcpClient?: LinkedMcpClientSyncer
      spawner?: ExternalCliSpawner
    },
  ) {
    this.id = engineId
  }

  abortTurn(threadId: string) {
    const killer = this.activeProcs.get(threadId)
    if (killer) {
      killer()
      this.activeProcs.delete(threadId)
    }
  }

  private async resolveCommandForSpawn(overrideCommand?: string): Promise<string> {
    const meta = getExternalCliMeta(this.id)
    if (overrideCommand?.trim()) return overrideCommand.trim()
    if (this.deps.spawner) return meta.defaultCommand
    for (const candidate of meta.commands) {
      const resolved = await resolveCliExecutable(candidate)
      if (resolved) return resolved.resolved
    }
    return meta.defaultCommand
  }

  async runTurn(input: ChatTurnInput, sink: AgentEventSink, externalSignal?: AbortSignal): Promise<ChatThread> {
    const threadId = input.threadId || `thread_${randomUUID()}`
    const existing = input.threadId ? await this.deps.threadStore.getThread(input.projectPath, input.threadId) : null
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
      engineId: this.id,
    }

    const priorMessages = existing?.messages ?? []
    const priorCliSessionId = existing?.cliSessions?.[this.id]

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
        title: input.prompt.trim().slice(0, 42) || "外部 CLI 协作会话",
        updatedAt: now,
        messageCount: 1,
        messages: [userMessage],
      }
    if (thread.archivedAt === undefined) delete thread.archivedAt

    await this.deps.threadStore.saveThreadExternal(thread)
    const checkpoint = await this.deps.createCheckpoint?.({
      projectPath: input.projectPath,
      sessionId: input.sessionId,
      threadId,
      turnMessageId: assistantMessage.id,
      label: input.prompt.trim().slice(0, 60),
    }).catch(() => null)

    sink({ type: "turn-start", threadId, assistantMessageId: assistantMessage.id })

    const mcp = this.deps.getMcpEndpoint()
    const tempDir = path.join(this.deps.dataDir, "external-cli-tmp")
    await mkdir(tempDir, { recursive: true })
    const tempFilesToClean: string[] = []
    let stderrText = ""
    let aborted = false
    let capturedCliSessionId = priorCliSessionId

    try {
      const meta = getExternalCliMeta(this.id)
      // Pre-flight check & auto-sync for CLIs that rely on persistent user MCP config rather than dynamic per-run injection.
      if (!meta.supportsDynamicMcp && meta.linkedMcpClientId && this.deps.checkLinkedMcpClient) {
        const mcpState = await this.deps.checkLinkedMcpClient(meta.linkedMcpClientId).catch(() => null)
        const configStale = mcpState && (!mcpState.configured || !mcpState.endpointMatches || !mcpState.tokenMatches || mcpState.configMatches === false)
        if (configStale) {
          if (this.deps.syncLinkedMcpClient) {
            const syncRes = await this.deps.syncLinkedMcpClient(meta.linkedMcpClientId).catch((err) => ({
              ok: false as const,
              error: err instanceof Error ? err.message : String(err),
            }))
            if (!syncRes.ok) {
              throw new Error(`自动同步 ${meta.shortName} 的 MCP 配置失败（${mcpState.configPath}）：${syncRes.error ?? "未知错误"}。请打开顶栏「外部 MCP」手动写入后重试。`)
            }
            const syncStep: AgentToolStep = {
              id: `cli_sync_${randomUUID()}`,
              toolName: "sync_linked_mcp",
              label: `自动同步 ${meta.shortName} MCP 配置`,
              status: "done",
              inputSummary: mcpState.configPath,
              outputSummary: syncRes.message ?? "已自动更新端口、令牌与工具加载策略",
            }
            upsertAssistantToolStep(assistantMessage, syncStep)
            sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: syncStep })
          } else {
            const reason = !mcpState.configured
              ? `尚未写入 ${meta.shortName} 的 MCP 配置`
              : (!mcpState.endpointMatches
                ? "MCP 端口地址已变更"
                : (!mcpState.tokenMatches
                  ? "MCP 访问令牌已变更"
                  : (mcpState.configIssue ?? "MCP 工具配置已过期")))
            throw new Error(`${reason}（${mcpState.configPath}）。请先点击顶栏「外部 MCP」一键写入/同步该客户端配置后重试。`)
          }
        }
      }

      // Materialize reference image attachments to private temporary files for CLI agents.
      const attachmentPaths: string[] = []
      for (const att of input.attachments ?? []) {
        const ext = att.mimeType.includes("jpeg") || att.mimeType.includes("jpg")
          ? ".jpg"
          : (att.mimeType.includes("webp") ? ".webp" : ".png")
        const filePath = path.join(tempDir, `ref-${randomUUID()}${ext}`)
        await writeFile(filePath, Buffer.from(att.dataBase64, "base64"), { mode: 0o600 })
        tempFilesToClean.push(filePath)
        attachmentPaths.push(filePath)
      }

      const canResume = Boolean(meta.supportsResume && priorCliSessionId)
      const promptText = buildExternalCliPrompt(input, {
        hasNativeResume: canResume,
        priorMessages,
        attachmentPaths,
      })

      const command = await this.resolveCommandForSpawn(input.cliExecutable)
      const cliModel = input.cliModel?.trim() || undefined
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        FAIRYGUI_MAKER_MCP_TOKEN: mcp.token,
      }

      let args: string[]
      let stdinPayload = promptText
      let spawnCwd = input.projectPath
      switch (this.id) {
        case "claude-cli": {
          const mcpConfigPath = path.join(tempDir, `claude-mcp-${randomUUID()}.json`)
          tempFilesToClean.push(mcpConfigPath)
          const mcpConfig = {
            mcpServers: {
              "fairygui-maker": {
                type: "http",
                url: mcp.url,
                headers: {
                  Authorization: "Bearer ${FAIRYGUI_MAKER_MCP_TOKEN}",
                  "X-Maker-Internal-Cli": "claude-cli",
                },
              },
            },
          }
          await writeFile(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), { encoding: "utf-8", mode: 0o600 })
          const allowedTools = attachmentPaths.length > 0 ? "mcp__fairygui-maker,Read" : "mcp__fairygui-maker"
          args = [
            "-p",
            "--output-format", "stream-json",
            "--verbose",
            "--mcp-config", mcpConfigPath,
            "--allowedTools", allowedTools,
            ...(cliModel ? ["--model", cliModel] : []),
            ...(canResume ? ["--resume", priorCliSessionId!] : []),
          ]
          break
        }
        case "codex-cli": {
          const mcpTable = `{url=${JSON.stringify(mcp.url)},bearer_token_env_var="FAIRYGUI_MAKER_MCP_TOKEN",http_headers={"X-Maker-Internal-Cli"="codex-cli"},required=true,default_tools_approval_mode="approve",tool_timeout_sec=180}`
          const execSubcommand = canResume ? ["exec", "resume", priorCliSessionId!] : ["exec"]
          args = [
            "-c", 'approval_policy="never"',
            "-c", `mcp_servers.fairygui_maker=${mcpTable}`,
            ...execSubcommand,
            "--skip-git-repo-check",
            "--json",
            ...(cliModel ? ["-m", cliModel] : []),
            ...attachmentPaths.flatMap((imgPath) => ["-i", imgPath]),
            "-",
          ]
          break
        }
        case "agy-cli": {
          const settingsPath = path.join(tempDir, `agy-settings-${randomUUID()}.json`)
          const agyWorkspaceDir = path.join(tempDir, "agy-workspace")
          await mkdir(agyWorkspaceDir, { recursive: true })
          tempFilesToClean.push(settingsPath)
          const homeDir = os.homedir()
          const allowRules = [
            "mcp(fairygui-maker/*)",
            "mcp(fairygui_maker/*)",
            `read_file(${normalizeAgyPermissionPath(path.join(homeDir, ".gemini", "antigravity", "mcp"))})`,
            `read_file(${normalizeAgyPermissionPath(path.join(homeDir, ".gemini", "antigravity-cli", "mcp"))})`,
            `read_file(${normalizeAgyPermissionPath(path.join(homeDir, ".gemini", "config", "skills", "use-fairygui-maker"))})`,
            `read_file(${normalizeAgyPermissionPath(path.join(homeDir, ".agents", "skills", "use-fairygui-maker"))})`,
          ]
          if (attachmentPaths.length > 0) {
            allowRules.push(`read_file(${normalizeAgyPermissionPath(tempDir)})`)
          }
          const agySettings = {
            toolPermission: "request-review",
            permissions: {
              allow: allowRules,
              deny: [
                "write_file(*)",
                "command(*)",
              ],
            },
          }
          await writeFile(settingsPath, JSON.stringify(agySettings, null, 2), { encoding: "utf-8", mode: 0o600 })
          // Run in an isolated empty workspace directory so agy does not invoke codebase search plugins on disk files.
          spawnCwd = agyWorkspaceDir
          args = [
            "--input-format", "stream-json",
            "--output-format", "stream-json",
            "--disable-slash-commands",
            "--settings", settingsPath,
            ...(cliModel ? ["--model", cliModel] : []),
            ...(canResume ? ["--conversation", priorCliSessionId!] : []),
          ]
          stdinPayload = `${JSON.stringify({ event: "user", message: { content: promptText } })}\n`
          break
        }
        case "opencode-cli": {
          const serverEntry = {
            type: "remote",
            url: mcp.url,
            oauth: false,
            enabled: true,
            headers: {
              Authorization: "Bearer {env:FAIRYGUI_MAKER_MCP_TOKEN}",
              "X-Maker-Internal-Cli": "opencode-cli",
            },
          }
          const isV1 = await detectOpenCodeMcpV1Style()
          env.OPENCODE_CONFIG_CONTENT = JSON.stringify(
            isV1
              ? { mcp: { "fairygui-maker": serverEntry } }
              : { mcp: { servers: { "fairygui-maker": serverEntry } } },
          )
          args = [
            "run",
            "--format", "json",
            ...(cliModel ? ["-m", cliModel] : []),
            ...(canResume ? ["--session", priorCliSessionId!] : []),
            ...attachmentPaths.flatMap((imgPath) => ["--file", imgPath]),
            "请严格按标准输入中的工程上下文与需求，通过 fairygui-maker MCP 工具完成任务。",
          ]
          break
        }
        case "cursor-cli": {
          args = [
            "-p",
            "--output-format", "stream-json",
            "--stream-partial-output",
            "--approve-mcps",
            "--trust",
            ...(cliModel ? ["--model", cliModel] : []),
            ...(canResume ? ["--resume", priorCliSessionId!] : []),
          ]
          break
        }
      }

      const spawner = this.deps.spawner ?? defaultSpawner
      const proc = spawner({
        command,
        args,
        cwd: spawnCwd,
        env,
        stdinText: stdinPayload,
      })

      const killProc = () => {
        aborted = true
        proc.kill()
      }
      this.activeProcs.set(threadId, killProc)
      if (externalSignal) {
        if (externalSignal.aborted) killProc()
        else externalSignal.addEventListener("abort", killProc, { once: true })
      }

      const stderrTask = (async () => {
        for await (const line of proc.stderr) {
          if (stderrText.length < 2000) stderrText += `${line}\n`
        }
      })()

      let fallbackFinalText = ""
      let streamErrorMessage = ""
      for await (const line of proc.stdout) {
        const parsed = parseExternalCliLine(line)
        if (parsed.sessionId) {
          capturedCliSessionId = parsed.sessionId
        }
        if (parsed.textDelta) {
          appendAssistantTextDelta(assistantMessage, parsed.textDelta)
          sink({ type: "text-delta", threadId, messageId: assistantMessage.id, delta: parsed.textDelta })
        }
        if (parsed.finalText) {
          fallbackFinalText = parsed.finalText
        }
        const parsedSteps = parsed.steps ?? (parsed.step ? [parsed.step] : [])
        for (const parsedStep of parsedSteps) {
          const step: AgentToolStep = {
            id: parsedStep.id,
            toolName: parsedStep.toolName,
            label: parsedStep.label,
            status: parsedStep.status,
            inputSummary: parsedStep.summary ?? "",
            ...(parsedStep.outputSummary ? { outputSummary: parsedStep.outputSummary } : {}),
          }
          const idx = assistantMessage.steps!.findIndex((s) => s.id === step.id)
          const mergedStep: AgentToolStep = idx === -1
            ? step
            : (() => {
              const prev = assistantMessage.steps![idx]!
              const keepPrevIdentity = step.toolName === "call_mcp_tool" && prev.toolName !== "call_mcp_tool"
              return {
                ...prev,
                ...step,
                ...(keepPrevIdentity ? { toolName: prev.toolName, label: prev.label } : {}),
                inputSummary: step.inputSummary || prev.inputSummary,
              }
            })()
          upsertAssistantToolStep(assistantMessage, mergedStep)
          sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: mergedStep })
        }
        const parsedStepResults = parsed.stepResults ?? (parsed.stepResult ? [parsed.stepResult] : [])
        for (const parsedResult of parsedStepResults) {
          const idx = assistantMessage.steps!.findIndex((s) => s.id === parsedResult.id)
          if (idx !== -1) {
            const updated: AgentToolStep = {
              ...assistantMessage.steps![idx]!,
              status: parsedResult.status,
              ...(parsedResult.outputSummary ? { outputSummary: parsedResult.outputSummary } : {}),
            }
            upsertAssistantToolStep(assistantMessage, updated)
            sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: updated })
          }
        }
        if (parsed.canvasSyncKind) {
          sink({ type: "canvas-sync", threadId, sync: { kind: parsed.canvasSyncKind, projectId: input.projectId } })
        } else if (parsed.mutatedSession) {
          sink({ type: "canvas-sync", threadId, sync: { kind: "session-updated", projectId: input.projectId } })
        }
        if (parsed.errorMessage) {
          streamErrorMessage = parsed.errorMessage
        }
      }

      await stderrTask
      const exitCode = await proc.waitExit()

      // Finalize any dangling running steps on clean completion.
      for (let i = 0; i < assistantMessage.steps!.length; i += 1) {
        if (assistantMessage.steps![i]!.status === "running") {
          assistantMessage.steps![i] = { ...assistantMessage.steps![i]!, status: exitCode === 0 ? "done" : "error" }
          sink({ type: "step-update", threadId, messageId: assistantMessage.id, step: assistantMessage.steps![i]! })
        }
      }

      if (!assistantMessage.text.trim() && fallbackFinalText) {
        appendAssistantTextDelta(assistantMessage, fallbackFinalText)
        sink({ type: "text-delta", threadId, messageId: assistantMessage.id, delta: fallbackFinalText })
      }

      if (aborted) {
        throw new Error("用户已停止外部 CLI 执行。")
      }
      if (exitCode !== 0 && !assistantMessage.text.trim()) {
        const detail = streamErrorMessage || stderrText.trim()
        throw new Error(`外部 CLI (${command}) 退出码 ${exitCode}${detail ? `：${detail}` : ""}`)
      }
      if (streamErrorMessage && !assistantMessage.text.trim()) {
        throw new Error(streamErrorMessage)
      }

      if (capturedCliSessionId) {
        thread.cliSessions = { ...(thread.cliSessions ?? {}), [this.id]: capturedCliSessionId }
      }

      const afterRev = this.deps.getCurrentRevision?.(input.sessionId)
      if (checkpoint && afterRev !== null && afterRev !== undefined && afterRev > checkpoint.beforeRevision) {
        assistantMessage.checkpointId = checkpoint.checkpointId
        sink({ type: "canvas-sync", threadId, sync: { kind: "session-updated", projectId: input.projectId, revision: afterRev } })
      }

      thread.messages.push(assistantMessage)
      thread.messageCount = thread.messages.length
      thread.updatedAt = new Date().toISOString()
      await this.deps.threadStore.saveThreadExternal(thread)
      sink({ type: "turn-done", threadId, message: assistantMessage })
      return thread
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      assistantMessage.error = message
      if (!assistantMessage.text.trim()) {
        appendAssistantTextDelta(
          assistantMessage,
          aborted ? "已停止本次外部 CLI 执行。" : `外部 CLI 执行失败：${message}`,
        )
      }
      if (capturedCliSessionId) {
        thread.cliSessions = { ...(thread.cliSessions ?? {}), [this.id]: capturedCliSessionId }
      }
      const afterRev = this.deps.getCurrentRevision?.(input.sessionId)
      if (checkpoint && afterRev !== null && afterRev !== undefined && afterRev > checkpoint.beforeRevision) {
        assistantMessage.checkpointId = checkpoint.checkpointId
      }
      thread.messages.push(assistantMessage)
      thread.messageCount = thread.messages.length
      thread.updatedAt = new Date().toISOString()
      await this.deps.threadStore.saveThreadExternal(thread)
      sink({ type: "turn-error", threadId, messageId: assistantMessage.id, error: message })
      return thread
    } finally {
      this.activeProcs.delete(threadId)
      await Promise.allSettled(tempFilesToClean.map((filePath) => rm(filePath, { force: true })))
    }
  }
}
