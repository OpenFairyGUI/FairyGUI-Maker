# Changelog

本项目处于开发初期，版本节奏与兼容边界参见 [README.md](./README.md) 与 [docs/release-checklist.md](./docs/release-checklist.md)。

## Unreleased

## 0.3.0

> 同时分发 **Windows (`x64`) / macOS (`arm64` & `x64`)** 桌面端 Studio 安装包与 `@openfairygui/fairygui-maker@0.3.0` npm CLI 的实验里程碑版本（项目仍处于早期实验阶段，暂不能用于生产环境，使用前请备份 `.fairy` 工程）。当前 macOS 安装包仍采用 ad-hoc 签名，首次打开请按 Release Notes 或官网下载页指引解除 Gatekeeper 隔离属性。

### 核心新增与变更（自 `0.2.0` 以来）
- **升级 OpenFairyGUI `0.16.0` 与统一编译预览运行时（Compiled-Preview Rollout）**：
  - 全线升级 `@openfairygui/core` / `backend` / `functions` / `mcp` / `preview-kit` 至 `0.16.0` 并移除旧版兼容垫片。
  - Viewer 全面切换至基于 `@openfairygui/functions` `compileComponentPreview()` 的实时内存编译预览链路（服务端支持 Host 快照、自定义 Runtime、单文档锁与跨 revision WebP/SVG LRU 媒体缓存，纯浏览器本地目录绑定同样内置客户端编译预览），与 Player 共用 `fgui-package-runtime.ts` 原生 `UIPackage.addPackage/createObject` 语义。
  - 彻底退役旧版 UAM 渲染器（`viewer-runtime.ts` 净减 `2,553` 行，`viewerRuntime` 产物缩减 `80.8%`：`75.07 kB → 14.44 kB`），显式追踪 `ownedTextures` 并在 `setup_afterAdd` 后同步隐式 `GearText`/`GearIcon` 默认值，重渲染时重置单次纹理预算计数。
- **官方竖版旗舰示例工程《摸鱼大魔王》（`SlackerSquadDemo`）与双示例体系**：
  - 新增 `750×1334` 竖版粗墨线放置 RPG 示例工程（`examples/slacker-squad-demo`，8 包 59 组件、314 条中/英/日三语文案、Spine 4.1.24 实时骨骼、3 组 MovieClip 特效、BMFont、5 组 WAV 音效及 `App/GameShell` 五页签可点切屏总装壳，0 Craft Lint 警告、`750×1624` / `750×1206` 零溢出）。
  - 桌面端启动页、electron-builder 打包、冒烟测试与官网同步升级为横竖双示例展示（含 16 张原生 LayaAir Player 实拍图、离线 `slacker-squad-demo.zip` 与 FairyGUI Editor Online 在线交互预览）。
- **桌面端 Studio 发布验收台与工作台体验打磨**：
  - 将「发布态」升级为只读真包验收台：展示产物新鲜/过期状态、文件与图集构成弹窗、差异对比与导出入口，并在切页时保留当前组件选中状态。
  - 修复启动页全高滚动布局、强制右侧 AI 对话栏最小宽度与底部工具条换行（彻底解决发送按钮裁切）、加固可拖拽面板布局持久化（v2）、串行化 `render-session` 语义命令并清空交互 outbox；打开工程时优先定位 `App/GameShell` 或 `Main` 入口组件。
  - 收紧多分辨率画板卡片宽度与渲染图对齐、自动换行标题栏并去除重复尺寸文案，并将画布缩放按钮组（`[-]` / `%` / `[+]`）固定为不拆行分组。
- **官网实拍图更新与 npm OIDC 发布链路**：
  - 基于新版统一编译预览构建重拍官网及 README 共用的全部 7 张 `1680×960` 桌面端 Studio 实拍图，并对齐 GitHub 主页与官网双示例展示。
  - 移除 `release.yml` 废弃的 `NPM_TOKEN` 环境变量，全面采用 npm OIDC Trusted Publishing。

## 0.2.0

> 首个同时分发 **Windows (`x64`) / macOS (`arm64` & `x64`)** 桌面端 Studio 安装包与 `@openfairygui/fairygui-maker@0.2.0` npm CLI 的正式实验里程碑版本（项目仍处于早期实验阶段，使用前请备份 `.fairy` 工程）。当前 macOS 安装包仍采用 ad-hoc 签名，首次打开请按 Release Notes 或官网下载页指引解除 Gatekeeper 隔离属性。

### 核心新增（自 `0.2.0-rc.2` 以来）
- **LayaAir 3.4.4 Spine 3.7–4.2 多版本实时运行时**：
  - 在 `public/viewer-runtime/` 打包 LayaAir `3.4.4` 官方 `laya.spine.js`（MIT）与 `spine-core-3.7..4.2.js`（完整保留 Esoteric Software Spine Runtimes License 声明），新增 `src/runtime/spine-runtime.ts` 实现纯内存 `SpineTemplet` 构建、沙箱 CSP 下按需隔离加载与同画布多版本共存渲染。
  - Viewer 与 Player 均实现 `GLoader3D` 真实 `Laya.SpineSkeleton` 渲染、Viewer `gearAni` 控制器实时换肤/切动作、Player 发布包 `.atlas`/`.atlas.txt` 与多页纹理自动预加载，并在资源缺失或损坏时平滑降级到占位框与明确诊断。
- **桌面端 Studio 体验与工程治理全面增强**：
  - 新增应用内更新检查器、UI 工艺体检（Craft Linter，含位图字体 `disableTrim` 与组件名冗余 `.xml` 护栏）、多语言 `i18n` / `branch` / 全屏画布预览、资源治理裁剪、客户端绑定代码生成与对话分段/历史归档/删除中止能力。
  - 内置官方 7 屏 56 组件示例工程《果冻消消乐》（`examples/jelly-match-demo`，含三语、`en` 分支、Spine 与配套签到 PSD，并清理历史 `.xml.xml` 冗余文件名）。
- **渲染内核与预览体验加固**：
  - 接入 `@openfairygui/preview-kit@0.15.0`，强化 Pick 拾取遮罩/滚动区域裁剪与 `ResizeObserver` 同步，支持超大固定分辨率舞台 `showall` 缩放适配与 32 MiB 会话预算对齐；升级 OpenFairyGUI 依赖至 `0.14.0`。
  - 新增三层 MCP 护栏（含 `preflight_transaction` / `apply_transaction` 自动剥离误填的组件尾缀 `.xml`）、Viewer 交付失步自动恢复，以及二进制发布前浮点几何与 `int16` 清洗。
- **桌面打包瘦身与官网发布流水线**：
  - 移除 `@napi-rs/canvas` 依赖并将 Figma/PSD 合成迁移至 `sharp` + `@resvg/resvg-js`，新增 Windows `afterPack` 精简钩子（移除无用 `dxcompiler.dll`）与最小化运行时依赖打包校验。
  - 对齐品牌橙色主题、补充官网中英文示例展示与在线交互编辑器弹窗，并新增 Cloudflare Pages 官网自动部署工作流。
- **发布门禁修复**：
  - 修复无头渲染器启动期 `state_version_conflict` 竞态，以及 Maker Host 缺失 `/favicon.svg` 静态路由导致的浏览器门禁 404 诊断。

> 包含此前 `0.2.0-rc.1` 与 `0.2.0-rc.2` 的全部桌面端 Studio、三端打包流水线、内置 BYOK/CLI Agent Runner、Design Hand-off 与外部媒体资源能力（详见下方历史候选版记录）。

## 0.2.0-rc.2 (Pre-release · Desktop Preview)

> 首个完成全链路自动打包与资产上传验证的 **Windows (`x64`) / macOS (`arm64` & `x64`)** 桌面端预览候选版（GitHub Pre-release，暂不发布 npm `latest`）。修复 `v0.2.0-rc.1` 自动化上传作业缺少 `--repo` 参数与 `SHA256SUMS.txt` 跨平台换行归一化问题，并在上传前执行 `sha256sum -c` 自检。当前 macOS 包采用 ad-hoc 签名，首次打开请按 Release Notes 或官网下载页指引解除 Gatekeeper 隔离属性。

- （包含自 `0.1.2` 以来的全部桌面端、Design Hand-off、AI 素材生成与运行时升级变更，详见下方 `0.2.0-rc.1` 说明）

## 0.2.0-rc.1 (Pre-release · Desktop Preview · Superseded by `0.2.0-rc.2`)

> 首个包含 **Windows (`x64`) 与 macOS (`arm64` / `x64`)** 桌面端预构建安装包的早期预览候选版（GitHub Pre-release，暂不发布 npm `latest`）。当前 macOS 包采用 ad-hoc 签名，首次打开请按 Release Notes 或官网下载页指引解除 Gatekeeper 隔离属性。

### 新增功能
- **桌面端 Studio（Electron 45 Phase 1–3）**：
  - 提供极简项目启动页、新建 `.fairy` 工程向导与三栏画布工作台（组件/图层/体检 + 编辑预览/发布态/前后对比/多画板 + AI 对话与内联审批）。
  - 根治浏览器目录授权与外部无头浏览器探测摩擦：支持系统原生目录选择器动态授权工程根、内置隐藏 `BrowserWindow` 离屏渲染与 `safeStorage` 系统级密钥加密（Windows DPAPI / macOS Keychain 异步加解密）。
  - 补齐设计师高频工具：画布 `🎯 选元素`（iframe `pick-mode`）、`📌 多点批注`、状态矩阵与多分辨率多画板平铺、极简属性急救微调（方向键 1px / 10px）、伪本地化/大数值溢出压测、半透明参考图叠加、工程 UI 规范卡、单轮 Checkpoint 回退、批量拖入切图（SHA-256 查重与同名替换保护）及一键导出 `.fui` 到游戏项目目录（保护 Unity `.meta`）。
  - 桌面端交互打磨：窗口状态记忆、快捷跳转、Markdown 对话渲染、轻提示反馈、视觉基线对比面板与 prerelease 兼容的更新检查器。
- **Windows / macOS 三端桌面分发流水线**：
  - 新增桌面端三端图标生成管线（`build/icon.png` / `icon.ico` / `icon.icns`）与 `build/entitlements.mac.plist`，支持 Windows NSIS / Portable 与 macOS `arm64` / `x64` APFS DMG / ZIP 打包及 `SHA256SUMS.txt` 校验清单自动汇总上传。
  - 打包脚本按目标平台与架构强校验 `@img/sharp-*`、`@resvg/resvg-js-*`、`@napi-rs/canvas-*` 原生插件，并在 CI 中对真实解包后的可执行文件执行启动、IPC、MCP 与原生渲染冒烟。
- **内置 Agent Runner 与外部客户端生态**：
  - 基于 Vercel AI SDK + MCP `InMemoryTransport` 内置 BYOK 对话引擎，支持云端 API（Anthropic、OpenAI、Google Gemini、OpenRouter、DeepSeek、阿里云百炼、智谱 GLM、Moonshot/Kimi、火山方舟、自定义网关）与本地离线模型（Ollama、LM Studio、vLLM/SGLang、llama.cpp/LocalAI）。
  - 支持直接驱动 5 款本机 CLI 引擎（Claude Code、Codex、Antigravity `agy`、OpenCode、Cursor Agent），并支持一键探测与配置 9 款外部 MCP 客户端及同步 `use-fairygui-maker` 全局 Skill。
- **设计源解析插件体系与 Design Hand-off**：
  - 落地独立 Node 子进程隔离的 `DesignSourcePlugin v1` 协议与官方内置 `psd-importer` / `figma-importer` 插件。
  - 新增 `DesignHandoffStore`、`fairygui-maker handoff` CLI 与 MCP 工具（`list_design_handoffs`、`inspect_design_handoff`、`import_handoff_assets`），支持已有大工程增量拼页与 `Common` 通用包复用。
- **Agent UI 素材生成与外部媒体资源**：
  - 新增双轨素材生产与私有暂存区 `GeneratedAssetStore`：轨道 A（`generate_svg_asset` / `import_generated_assets`，零额外 API Key + 自动九宫格探测）与轨道 B（`generate_image_asset` / `import_image_assets`，支持 OpenAI / Gemini / OpenAI-Compatible 生图及洪泛去背）。
  - 支持「全自动入包 / 先选再入（内联确认卡 + 单张重抽）」双模式与微检视器原地重生成替换。
  - 新增外部媒体资源导入与预览支持（音效、`bitmap-font`、`movieclip`、`spine` 及 `GLoader3D` 占位预览）。
- **官方产品与文档站（`website/`）**：基于 Astro Starlight 构建中英双语文档与桌面端下载站。

### 升级与架构改进
- 升级 OpenFairyGUI 依赖至 `0.13.1`（`@openfairygui/core` / `backend` / `functions` / `mcp`），并修复 Antigravity MCP 兼容性。
- 升级内嵌 Viewer / Player 运行时底座：LayaAir `3.3.10 → 3.4.4`，抽离统一的 `captureStageToPngBlob`（适配 `drawToRenderTexture2D` 并保留 `drawToCanvas` 兼容），修复按钮 pivot 缩放、组件 Relations 语义与交互出站队列竞态。
- 强化安全与质量门禁：新增 `webcontents-safe` 导航与弹窗隔离、生产依赖安全审计零漏洞，以及 Host 线级 iframe 凭证隔离校验。
- 新增画布 `sourceRevision` 热同步与 MCP 文本镜像回显，优化 `maker-paths` 配置与锁目录收拢（`<dataDir>/config/` 与 `<dataDir>/locks/`）。
- 扩展 Agent 评测套件至 9 项任务，并在 Workbench 新增只读视觉基线审查页与路由按需加载。
- 精简与收口仓库文档体系（整合 `docs/architecture.md`、`docs/design-import.md`、`README.md` / `README.en.md`、`CONTRIBUTING.md`），清理过时历史提案。

## 0.1.2

- 首个按发布检查清单验收的早期实验 npm 包（`@openfairygui/fairygui-maker`），建立完整的「Agent 修改 → 保存 → `publish_artifact` → Player 验收」主线。
- 落地 Host 自管无头渲染、`--allow-save` 按工程预授权普通保存、Agent 视觉基线（`save_visual_baseline` / `compare_visual_baseline` / `list_visual_baselines`）、`run_ui_scenario` 连续 UI 场景验收及自动化 Agent 任务评测框架。
- 完备隔离与工程边界：不透明源 iframe（`credentialless` + nonce 绑定 MessageChannel）、有界上传管线、运行时资源与内存门禁、Host Save Grant 独立审批与 Artifact 内容寻址存储。
