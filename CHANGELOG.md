# Changelog

本项目处于开发初期，版本节奏与兼容边界参见 [README.md](./README.md) 与 [docs/release-checklist.md](./docs/release-checklist.md)。

## Unreleased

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
