export type AgentProviderId =
  | "anthropic"
  | "openai"
  | "google"
  | "openrouter"
  | "deepseek"
  | "qwen"
  | "zhipu"
  | "moonshot"
  | "volcengine"
  | "openai-compatible"
  | "ollama"
  | "lmstudio"
  | "vllm"
  | "llamacpp"
  | "local-custom"

export type AgentProviderSdkKind = "anthropic" | "openai" | "google" | "openai-compatible"

export type AgentProviderCategory = "official" | "cloud" | "local"

export type AgentProviderPreset = {
  id: AgentProviderId
  name: string
  shortName: string
  category: AgentProviderCategory
  sdk: AgentProviderSdkKind
  defaultBaseUrl: string
  baseUrlPlaceholder: string
  defaultModel: string
  modelPlaceholder: string
  suggestedModels: readonly string[]
  requiresApiKey: boolean
  defaultVision: boolean
  visionTransport: "native" | "bridge"
  note: string
}

export const AGENT_PROVIDER_PRESETS: readonly AgentProviderPreset[] = [
  {
    id: "anthropic",
    name: "Anthropic (Claude)",
    shortName: "Claude",
    category: "official",
    sdk: "anthropic",
    defaultBaseUrl: "",
    baseUrlPlaceholder: "留空使用官方地址，或填写兼容中转 Base URL",
    defaultModel: "claude-sonnet-4-5",
    modelPlaceholder: "例如：claude-sonnet-4-5",
    suggestedModels: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5"],
    requiresApiKey: true,
    defaultVision: true,
    visionTransport: "native",
    note: "支持原生工具结果多模态视觉自检与 Anthropic Prompt Caching",
  },
  {
    id: "openai",
    name: "OpenAI",
    shortName: "OpenAI",
    category: "official",
    sdk: "openai",
    defaultBaseUrl: "",
    baseUrlPlaceholder: "留空使用官方地址，或填写兼容中转 Base URL",
    defaultModel: "gpt-5",
    modelPlaceholder: "例如：gpt-5",
    suggestedModels: ["gpt-5", "gpt-5-mini", "gpt-4.1", "o3"],
    requiresApiKey: true,
    defaultVision: true,
    visionTransport: "native",
    note: "原生 OpenAI SDK，支持多模态视觉自检与可选自定义中转地址",
  },
  {
    id: "google",
    name: "Google (Gemini)",
    shortName: "Gemini",
    category: "official",
    sdk: "google",
    defaultBaseUrl: "",
    baseUrlPlaceholder: "留空使用官方地址，或填写兼容中转 Base URL",
    defaultModel: "gemini-2.5-pro",
    modelPlaceholder: "例如：gemini-2.5-pro",
    suggestedModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
    requiresApiKey: true,
    defaultVision: true,
    visionTransport: "native",
    note: "原生 Gemini SDK，适合高分辨率界面截图自检与长上下文工程分析",
  },
  {
    id: "openrouter",
    name: "OpenRouter (多模型聚合)",
    shortName: "OpenRouter",
    category: "cloud",
    sdk: "openai-compatible",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    baseUrlPlaceholder: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-sonnet-4.5",
    modelPlaceholder: "例如：anthropic/claude-sonnet-4.5",
    suggestedModels: [
      "anthropic/claude-sonnet-4.5",
      "google/gemini-2.5-pro",
      "openai/gpt-5",
      "deepseek/deepseek-chat-v3",
    ],
    requiresApiKey: true,
    defaultVision: true,
    visionTransport: "bridge",
    note: "单把 API Key 切换 Claude / Gemini / GPT / DeepSeek 等主流模型",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    shortName: "DeepSeek",
    category: "cloud",
    sdk: "openai-compatible",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    baseUrlPlaceholder: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    modelPlaceholder: "例如：deepseek-chat",
    suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
    requiresApiKey: true,
    defaultVision: false,
    visionTransport: "bridge",
    note: "高性价比中文推理与代码生成（默认关闭视觉，使用对象树坐标自检）",
  },
  {
    id: "qwen",
    name: "阿里云百炼 / 通义千问 (Qwen)",
    shortName: "Qwen",
    category: "cloud",
    sdk: "openai-compatible",
    defaultBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    baseUrlPlaceholder: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-vl-max",
    modelPlaceholder: "例如：qwen-vl-max 或 qwen3-coder-plus",
    suggestedModels: ["qwen-vl-max", "qwen3-coder-plus", "qwen-max"],
    requiresApiKey: true,
    defaultVision: true,
    visionTransport: "bridge",
    note: "兼容 DashScope OpenAI 协议，VL 模型支持画布视觉桥接自检",
  },
  {
    id: "zhipu",
    name: "智谱 GLM (BigModel)",
    shortName: "GLM",
    category: "cloud",
    sdk: "openai-compatible",
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    baseUrlPlaceholder: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-4.6v",
    modelPlaceholder: "例如：glm-4.6v 或 glm-4.5",
    suggestedModels: ["glm-4.6v", "glm-4.5", "glm-4.5-air"],
    requiresApiKey: true,
    defaultVision: true,
    visionTransport: "bridge",
    note: "支持 GLM 视觉与文本模型直连，适配国产合规环境",
  },
  {
    id: "moonshot",
    name: "Moonshot / Kimi",
    shortName: "Kimi",
    category: "cloud",
    sdk: "openai-compatible",
    defaultBaseUrl: "https://api.moonshot.cn/v1",
    baseUrlPlaceholder: "https://api.moonshot.cn/v1",
    defaultModel: "kimi-k2.5",
    modelPlaceholder: "例如：kimi-k2.5",
    suggestedModels: ["kimi-k2.5", "moonshot-v1-auto"],
    requiresApiKey: true,
    defaultVision: true,
    visionTransport: "bridge",
    note: "长上下文工具调用表现稳定，支持视觉模型桥接",
  },
  {
    id: "volcengine",
    name: "火山方舟 / 豆包 (Ark)",
    shortName: "火山方舟",
    category: "cloud",
    sdk: "openai-compatible",
    defaultBaseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    baseUrlPlaceholder: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModel: "",
    modelPlaceholder: "填写推理接入点 ID（如 ep-...）或模型名称",
    suggestedModels: [],
    requiresApiKey: true,
    defaultVision: true,
    visionTransport: "bridge",
    note: "企业常用字节火山方舟接入点，支持豆包/DeepSeek 等托管模型",
  },
  {
    id: "openai-compatible",
    name: "自定义云端 / 企业网关",
    shortName: "自定义网关",
    category: "cloud",
    sdk: "openai-compatible",
    defaultBaseUrl: "",
    baseUrlPlaceholder: "例如：https://api.studio.internal/v1",
    defaultModel: "",
    modelPlaceholder: "填写网关模型 ID",
    suggestedModels: [],
    requiresApiKey: false,
    defaultVision: true,
    visionTransport: "bridge",
    note: "自由对接公司内部大模型中转、NewAPI、OneAPI 或 LiteLLM 网关（免鉴权内网可留空密钥）",
  },
  {
    id: "ollama",
    name: "Ollama",
    shortName: "Ollama",
    category: "local",
    sdk: "openai-compatible",
    defaultBaseUrl: "http://127.0.0.1:11434/v1",
    baseUrlPlaceholder: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen2.5-coder:14b",
    modelPlaceholder: "例如：qwen2.5-coder:14b 或 llama3.2-vision",
    suggestedModels: ["qwen2.5-coder:14b", "qwen3:14b", "llama3.2-vision"],
    requiresApiKey: false,
    defaultVision: false,
    visionTransport: "bridge",
    note: "本机 Ollama 离线运行，支持一键探测本机已拉取模型，工程数据不出内网",
  },
  {
    id: "lmstudio",
    name: "LM Studio",
    shortName: "LM Studio",
    category: "local",
    sdk: "openai-compatible",
    defaultBaseUrl: "http://127.0.0.1:1234/v1",
    baseUrlPlaceholder: "http://127.0.0.1:1234/v1",
    defaultModel: "",
    modelPlaceholder: "点击右侧「探测模型」或填写已加载模型 ID",
    suggestedModels: [],
    requiresApiKey: false,
    defaultVision: false,
    visionTransport: "bridge",
    note: "连接本机 LM Studio Local Server（默认端口 1234），免 API Key",
  },
  {
    id: "vllm",
    name: "vLLM / SGLang",
    shortName: "vLLM",
    category: "local",
    sdk: "openai-compatible",
    defaultBaseUrl: "http://127.0.0.1:8000/v1",
    baseUrlPlaceholder: "http://127.0.0.1:8000/v1",
    defaultModel: "",
    modelPlaceholder: "点击右侧「探测模型」或填写 served-model-name",
    suggestedModels: [],
    requiresApiKey: false,
    defaultVision: false,
    visionTransport: "bridge",
    note: "连接局域网或本机部署的 vLLM / SGLang 高吞吐推理服务",
  },
  {
    id: "llamacpp",
    name: "llama.cpp / LocalAI",
    shortName: "llama.cpp",
    category: "local",
    sdk: "openai-compatible",
    defaultBaseUrl: "http://127.0.0.1:8080/v1",
    baseUrlPlaceholder: "http://127.0.0.1:8080/v1",
    defaultModel: "",
    modelPlaceholder: "填写模型名或点击「探测模型」获取",
    suggestedModels: [],
    requiresApiKey: false,
    defaultVision: false,
    visionTransport: "bridge",
    note: "连接 llama-server 或 LocalAI 兼容端点，轻量零依赖",
  },
  {
    id: "local-custom",
    name: "自定义本地服务",
    shortName: "本地兼容",
    category: "local",
    sdk: "openai-compatible",
    defaultBaseUrl: "",
    baseUrlPlaceholder: "例如：http://127.0.0.1:9000/v1",
    defaultModel: "",
    modelPlaceholder: "填写模型 ID",
    suggestedModels: [],
    requiresApiKey: false,
    defaultVision: false,
    visionTransport: "bridge",
    note: "任意本机或局域网 OpenAI 兼容推理端点（如 Jan、TabbyAPI、MLX 等）",
  },
] as const

const PROVIDER_MAP = new Map<AgentProviderId, AgentProviderPreset>(
  AGENT_PROVIDER_PRESETS.map((preset) => [preset.id, preset]),
)

export function isAgentProviderId(value: unknown): value is AgentProviderId {
  return typeof value === "string" && PROVIDER_MAP.has(value as AgentProviderId)
}

export function getAgentProviderPreset(id: AgentProviderId): AgentProviderPreset {
  return PROVIDER_MAP.get(id) ?? AGENT_PROVIDER_PRESETS[0]!
}

export type ExternalCliEngineId =
  | "claude-cli"
  | "codex-cli"
  | "agy-cli"
  | "opencode-cli"
  | "cursor-cli"

export type ExternalCliCatalogItem = {
  id: ExternalCliEngineId
  name: string
  shortName: string
  commands: readonly string[]
  defaultCommand: string
  supportsDynamicMcp: boolean
  supportsResume: boolean
  supportsModelFlag: boolean
  supportsImageAttachments: boolean
  linkedMcpClientId?: McpClientId
  modelPlaceholder: string
  note: string
}

export const EXTERNAL_CLI_CATALOG: readonly ExternalCliCatalogItem[] = [
  {
    id: "claude-cli",
    name: "Claude Code CLI",
    shortName: "Claude CLI",
    commands: ["claude"],
    defaultCommand: "claude",
    supportsDynamicMcp: true,
    supportsResume: true,
    supportsModelFlag: true,
    supportsImageAttachments: true,
    linkedMcpClientId: "claude",
    modelPlaceholder: "留空用默认，如 sonnet / opus",
    note: "复用本机 Claude Code 订阅，动态挂载本地 MCP 并支持多轮会话续接",
  },
  {
    id: "codex-cli",
    name: "Codex CLI",
    shortName: "Codex CLI",
    commands: ["codex"],
    defaultCommand: "codex",
    supportsDynamicMcp: true,
    supportsResume: true,
    supportsModelFlag: true,
    supportsImageAttachments: true,
    linkedMcpClientId: "codex",
    modelPlaceholder: "留空用默认，如 gpt-5-codex / o3",
    note: "复用本机 OpenAI Codex CLI，经环境变量安全传令牌并支持原生参考图输入",
  },
  {
    id: "agy-cli",
    name: "Antigravity CLI (agy)",
    shortName: "Antigravity CLI",
    commands: ["agy"],
    defaultCommand: "agy",
    supportsDynamicMcp: false,
    supportsResume: true,
    supportsModelFlag: true,
    supportsImageAttachments: true,
    linkedMcpClientId: "antigravity",
    modelPlaceholder: "留空用默认，如 gemini-4-neon-high / gemini-4-hydrogen-medium",
    note: "复用本机 Antigravity CLI (agy)，共享「外部 MCP」中写入的 Antigravity 配置，支持 --conversation 多轮续接与流式 JSON",
  },
  {
    id: "opencode-cli",
    name: "OpenCode CLI",
    shortName: "OpenCode",
    commands: ["opencode"],
    defaultCommand: "opencode",
    supportsDynamicMcp: true,
    supportsResume: true,
    supportsModelFlag: true,
    supportsImageAttachments: true,
    linkedMcpClientId: "opencode",
    modelPlaceholder: "留空用默认，如 anthropic/claude-sonnet-4-5",
    note: "复用本机 OpenCode 多模型终端 Agent，经 OPENCODE_CONFIG_CONTENT 零侵入挂载 MCP",
  },
  {
    id: "cursor-cli",
    name: "Cursor Agent CLI",
    shortName: "Cursor CLI",
    commands: ["agent", "cursor-agent"],
    defaultCommand: "agent",
    supportsDynamicMcp: false,
    supportsResume: true,
    supportsModelFlag: true,
    supportsImageAttachments: true,
    linkedMcpClientId: "cursor",
    modelPlaceholder: "留空用默认，如 claude-4-sonnet / gpt-5",
    note: "复用本机 Cursor Agent CLI（依赖「外部 MCP」中已同步的 Cursor 配置）",
  },
] as const

const EXTERNAL_CLI_MAP = new Map<ExternalCliEngineId, ExternalCliCatalogItem>(
  EXTERNAL_CLI_CATALOG.map((item) => [item.id, item]),
)

export function isExternalCliEngineId(value: unknown): value is ExternalCliEngineId {
  return typeof value === "string" && EXTERNAL_CLI_MAP.has(value as ExternalCliEngineId)
}

export function getExternalCliMeta(id: ExternalCliEngineId): ExternalCliCatalogItem {
  return EXTERNAL_CLI_MAP.get(id) ?? EXTERNAL_CLI_CATALOG[0]!
}

export type McpClientId =
  | "claude"
  | "codex"
  | "cursor"
  | "antigravity"
  | "windsurf"
  | "vscode"
  | "opencode"
  | "cline"
  | "roo-code"

export type McpClientCategory = "ide" | "cli" | "extension"

export type AgentSkillTargetId = "agents" | "claude" | "codex" | "antigravity" | "cursor"

export type ImageGenProviderId = "openai" | "google" | "openai-compatible"

export type AssetInsertMode = "auto" | "confirm"

export type ImageGenProviderPreset = {
  id: ImageGenProviderId
  name: string
  shortName: string
  defaultBaseUrl: string
  baseUrlPlaceholder: string
  defaultModel: string
  modelPlaceholder: string
  suggestedModels: readonly string[]
  requiresApiKey: boolean
  supportsNativeTransparency: boolean
  linkedChatProviders: readonly AgentProviderId[]
  note: string
}

export const IMAGE_GEN_PROVIDER_PRESETS: readonly ImageGenProviderPreset[] = [
  {
    id: "openai",
    name: "OpenAI Images",
    shortName: "OpenAI",
    defaultBaseUrl: "",
    baseUrlPlaceholder: "留空使用官方地址，或填写兼容中转 Base URL",
    defaultModel: "gpt-image-1",
    modelPlaceholder: "例如：gpt-image-1 / gpt-image-1-mini",
    suggestedModels: ["gpt-image-1", "gpt-image-1-mini", "dall-e-3"],
    requiresApiKey: true,
    supportsNativeTransparency: true,
    linkedChatProviders: ["openai"],
    note: "gpt-image 系列原生支持真透明背景（transparent PNG），道具图标与 UI 贴图一步到位",
  },
  {
    id: "google",
    name: "Google Gemini Image",
    shortName: "Gemini Image",
    defaultBaseUrl: "",
    baseUrlPlaceholder: "留空使用官方地址，或填写 Gemini 中转 Base URL",
    defaultModel: "gemini-2.5-flash-image",
    modelPlaceholder: "例如：gemini-2.5-flash-image / imagen-3.0-generate-002",
    suggestedModels: ["gemini-2.5-flash-image", "gemini-3.1-flash-image-preview", "imagen-3.0-generate-002"],
    requiresApiKey: true,
    supportsNativeTransparency: false,
    linkedChatProviders: ["google"],
    note: "支持 Gemini 原生生图（Nano Banana 系列）与 Imagen，出图快、构图与氛围表现优秀",
  },
  {
    id: "openai-compatible",
    name: "OpenAI 兼容生图网关",
    shortName: "兼容网关",
    defaultBaseUrl: "",
    baseUrlPlaceholder: "例如：https://openrouter.ai/api/v1 或中转站 / 火山 / 百炼兼容端点",
    defaultModel: "gpt-image-1",
    modelPlaceholder: "填写网关图像模型 ID",
    suggestedModels: ["gpt-image-1", "flux-schnell", "doubao-seedream-3-0-t2i-250415"],
    requiresApiKey: false,
    supportsNativeTransparency: false,
    linkedChatProviders: ["openai-compatible", "openrouter", "qwen", "volcengine", "zhipu"],
    note: "标准 /images/generations 协议，兼容 OpenRouter / NewAPI / OneAPI / 火山 / 百炼 / 企业内网网关",
  },
] as const

const IMAGE_GEN_PROVIDER_MAP = new Map<ImageGenProviderId, ImageGenProviderPreset>(
  IMAGE_GEN_PROVIDER_PRESETS.map((preset) => [preset.id, preset]),
)

export function isImageGenProviderId(value: unknown): value is ImageGenProviderId {
  return typeof value === "string" && IMAGE_GEN_PROVIDER_MAP.has(value as ImageGenProviderId)
}

export function getImageGenProviderPreset(id: ImageGenProviderId): ImageGenProviderPreset {
  return IMAGE_GEN_PROVIDER_MAP.get(id) ?? IMAGE_GEN_PROVIDER_PRESETS[0]!
}

export const AGENT_TOOL_LABELS: Record<string, string> = {
  openfairygui_backend_get_capabilities: "读取后端能力清单",
  openfairygui_backend_open_session: "打开工程会话",
  openfairygui_backend_get_session: "读取会话状态",
  openfairygui_backend_get_project_outline: "读取工程包与组件目录",
  openfairygui_backend_query_entity: "查询组件与节点属性",
  openfairygui_backend_query_entities: "批量查询实体属性",
  openfairygui_backend_query_display_nodes: "筛选组件显示节点",
  openfairygui_backend_search_display_nodes: "跨组件搜索显示节点",
  openfairygui_backend_query_resource_references: "查询资源引用关系",
  openfairygui_backend_read_session_state: "读取完整工程模型",
  openfairygui_backend_validate_session: "校验工程结构完整性",
  openfairygui_backend_preflight_transaction: "预检修改事务影响",
  openfairygui_backend_apply_transaction: "修改工程草稿",
  openfairygui_backend_save_session: "保存工程到磁盘",
  openfairygui_backend_materialize_session: "物化工程目录",
  openfairygui_backend_close_session: "关闭工程会话",
  open_session_preview: "同步草稿预览",
  list_viewer_components: "获取画布组件列表",
  render_component_preview: "渲染编辑预览画布",
  publish_artifact: "发布原生 .fui 验收产物",
  list_artifact_components: "获取发布包组件列表",
  open_artifact_player: "打开原生 Player",
  render_artifact_component: "在原生 Player 渲染验收",
  update_render_session: "更新画布交互状态",
  set_render_view: "调整画布视口与缩放",
  get_render_observation: "读取画布对象树与状态",
  capture_render_screenshot: "捕获画布截图",
  run_ui_scenario: "执行连续 UI 交互验收",
  inspect_project_assets: "检查工程资源健康度",
  save_visual_baseline: "保存视觉回归基线",
  compare_visual_baseline: "比对视觉回归基线",
  list_visual_baselines: "查看视觉基线列表",
  list_design_handoffs: "查看暂存设计稿交付包",
  inspect_design_handoff: "读取设计稿结构与参考图",
  import_handoff_assets: "按需导入设计稿专属切图",
  generate_svg_asset: "生成矢量 UI 切图",
  import_generated_assets: "导入暂存生成素材",
  import_image_assets: "导入本地生成图片到草稿",
  slice_sprite_sheet_assets: "切分网格雪碧图并导入散图",
  generate_image_asset: "AI 生成界面素材图",
  import_sound_assets: "导入音效文件到草稿",
  generate_sfx_asset: "合成 UI 交互音效",
  import_bitmap_font: "导入 BMFont 位图字体",
  build_bitmap_font: "打包艺术数字位图字体",
  import_movieclip_asset: "导入或打包序列帧动画",
  build_movieclip_asset: "从多帧 SVG 生成序列帧",
  import_spine_bundle: "导入 Spine 骨骼资源包",
  lint_component_craft: "执行 UI 工艺与布局体检",
  audit_project_footprint: "审计工程显存与资源结构",
  audit_responsive_layout: "多分辨率自适应碰撞体检",
  get_project_ui_spec: "读取工程 UI 规范卡",
  extract_project_strings: "提取工程多语言词条",
  save_locale_strings: "保存多语言翻译词条",
  list_project_locales: "查看工程语言包与分支",
  dedupe_duplicate_assets: "合并重复资源并重写引用",
  prune_unused_assets: "安全清理未用闲置资源",
  read_ui_authoring_guide: "查阅 FairyGUI UI 制作规范",
}

/**
 * Strips client-specific MCP tool prefixes (e.g. `mcp__fairygui-maker__`, `fairygui-maker:`, `fairygui_maker/`)
 * so external CLI tool events map cleanly to canonical Maker tool names and Chinese labels.
 */
export function normalizeMakerToolName(rawName: string): string {
  const trimmed = rawName.trim()
  if (!trimmed) return ""
  const stripped = trimmed
    .replace(/^mcp__[^_]+(?:-[^_]+)*__/i, "")
    .replace(/^mcp_(?:fairygui[-_]?maker|maker)_/i, "")
    .replace(/^(?:fairygui[-_]?maker|maker)[.:/_-]+/i, "")
  return stripped || trimmed
}

export function getAgentToolLabel(rawName: string, fallbackPrefix = ""): string {
  const normalized = normalizeMakerToolName(rawName)
  if (AGENT_TOOL_LABELS[normalized]) return AGENT_TOOL_LABELS[normalized]!
  return fallbackPrefix ? `${fallbackPrefix}${normalized || rawName}` : (normalized || rawName)
}
