# FairyGUI Maker

> 面向 FairyGUI 的 AI 原生本地工作台与 Agent 工具集：提供零终端门槛桌面端、实时画布预览、设计稿 Hand-off、AI 素材生成、本地 MCP 与原生发布验收。

[简体中文](./README.md) · [English](./README.en.md) · [官网与在线示例](https://maker.fairygui.dev/) · [OpenFairyGUI 生态](https://fairygui.dev/)

> [!WARNING]
> **项目处于开发初期，暂不能用于实际项目开发或生产环境。** 当前仅供实验评估、原型验证与参与开发。功能完整性、兼容性和工作流仍在演进，接口与数据格式可能调整；请仅在测试工程或已备份的工程副本上试用。

FairyGUI Maker 建立在 [OpenFairyGUI](https://github.com/OpenFairyGUI/OpenFairyGUI) 之上。OpenFairyGUI 提供无头工程读写、UAM、事务、发布和 Backend Runtime；FairyGUI Maker 在其上构建了**桌面端 Studio**、本地 Host、Streamable HTTP MCP、CLI 与可复用 Agent Skill。

FairyGUI Maker 不是另一个完整编辑器，也不是 FairyGUI 官方产品。“FairyGUI”名称、Logo 及相关品牌标识的权利归其权利人所有；官方产品与信息请访问 [FairyGUI 官网](https://fairygui.com/)。

## 核心工作流

人和 Agent 共用同一套稳定 ID、revision 与 render session。无论通过桌面端内置对话，还是通过外部 Coding Agent（MCP / CLI），所有修改都在未保存内存会话中完成、先预览验收、再经明确授权落盘：

| 目标 | 推荐入口 | 持久化边界 |
|---|---|---|
| 日常可视化改 UI / 多画板审阅 / 导出 `.fui` | **桌面端 Studio**（内置 BYOK / 本地模型对话） | 修改留在未保存会话；点击「批准保存」才写磁盘，导出 `.fui` 仅限人工点击且保护 `.meta` |
| 已有大工程增量拼页（`.psd` / `.fig` / Figma URL） | 桌面端拖入 或 `handoff extract` + MCP | 暂存于私有 `design-handoffs/`；仅按需导入新切图至未保存草稿，优先复用 `Common` |
| 补齐原型切图、底板或图标 | `generate_svg_asset` / `generate_image_asset` / `import_image_assets` | 暂存于私有 `generated-assets/`，写入未保存草稿 `/ai_generated/`（可设自动/先选再入） |
| 外部 Agent 检查、编辑与保存工程 | OpenFairyGUI Backend MCP 会话 | 每次保存校验 `expectedRevision`，需所有者授权（桌面端内联审批或 `--allow-save`） |
| 预览尚未发布的组件 | Viewer（桌面画布 / 无头渲染 / 浏览器） | 仅修改 render session 内存，不写工程、不生成 `.fui` |
| 发布已保存工程并验收真实运行时 | `publish_artifact` → 原生 LayaAir Player | 只写 Maker 私有数据目录，Artifact 不可变；支持 `run_ui_scenario` 与视觉基线回归 |
| 检查工程资源健康度 | 桌面端「资源体检」/ `inspect_project_assets` | 固定 revision 只读分析（引用、断链、未使用、重复、冲突），仅供参考 |

> Viewer 仅呈现未发布工程态，不能作为发布结果的证明；最终 `.fui` / `_fui.bytes` 行为须在 Player 中验证。

## 快速开始

以下步骤仅供本地实验评估，请使用独立测试目录或已备份的工程副本。

### 方式一：桌面端 Studio（推荐设计师 / 策划 / 综合试用）

桌面端采用 Electron 薄壳内置 Host 与离屏 Chromium 渲染器，无需单独安装 Node.js 或配置浏览器路径：

- **预构建包**：从 [GitHub Releases](https://github.com/OpenFairyGUI/FairyGUI-Maker/releases) 下载对应平台产物（Windows `x64` NSIS 安装版 / Portable 便携版，macOS `arm64` / `x64` DMG 与 ZIP，均附 `SHA256SUMS.txt`）。当前早期预览版 macOS 包使用 ad-hoc 签名，首次拖入 `/Applications` 后若遇 Gatekeeper 拦截，请先执行 `xattr -cr "/Applications/FairyGUI Maker.app"` 后再打开。
- **源码运行**：克隆仓库后执行 `pnpm install --frozen-lockfile && pnpm dev:desktop`（详见 [CONTRIBUTING](./CONTRIBUTING.md)）。

启动后三步开跑：
1. 在启动页一键点击 **「体验官方示例工程（《果冻消消乐》）」**（内置于 [`examples/jelly-match-demo/`](./examples/jelly-match-demo/)，含 7 屏 56 组件、三语 `i18n/`、`en` 分支、Spine 与配套签到 PSD），或选择/拖入本地 `.fairy` 工程目录 / 新建空白工程。
2. 在「设置」配置云端 BYOK 模型（Anthropic / OpenAI / Gemini / DeepSeek / 通义千问 / OpenRouter / 自定义中转）或本地模型（Ollama / LM Studio / vLLM 等），API Key 经系统钥匙串/DPAPI（Electron `safeStorage`）加密保存；也可直接调用本机已安装的 Claude Code / Codex / Antigravity (`agy`) / OpenCode / Cursor Agent CLI。
3. 使用三栏画布（组件/图层/体检 + 实时编辑预览/发布态/前后对比/多画板 + AI 对话与内联保存审批）完成修改，确认后「保存并发布验证」或一键导出 `.fui` 到游戏客户端目录。

> 顶栏 **「外部 MCP」** 支持一键探测并写入 **Claude Code、Codex、Cursor、Antigravity、Windsurf、VS Code (Copilot)、OpenCode、Cline、Roo Code** 共 9 款客户端配置，并可一键同步 `use-fairygui-maker` 全局 Agent Skill。

### 方式二：CLI 与无头 MCP Host（适合开发者 / 自动化评测）

npm 包名为 `@openfairygui/fairygui-maker`，CLI 命令为 `fairygui-maker`，需要 Node.js `>=22.18`（当前版本 `0.2.0`；源码构建可使用 `pnpm cli -- ...`）：

```powershell
$env:FAIRYGUI_MAKER_TOKEN = "replace-with-at-least-24-characters"
npx @openfairygui/fairygui-maker@0.2.0
```

服务默认监听 `127.0.0.1:3847`，输出 Workbench URL 与 MCP 端点 `http://127.0.0.1:3847/mcp`。常用参数：

```powershell
npx @openfairygui/fairygui-maker@0.2.0 --port 3900
npx @openfairygui/fairygui-maker@0.2.0 --data-dir E:\FairyGUI\maker-data      # 等价 FAIRYGUI_MAKER_DATA_DIR
npx @openfairygui/fairygui-maker@0.2.0 --allow-save E:\Projects\MyFairyGUI     # 仅本次进程预授权指定工程普通保存
npx @openfairygui/fairygui-maker@0.2.0 --headless-browser msedge               # chrome | msedge | chromium；或 --no-headless
npx @openfairygui/fairygui-maker@0.2.0 view E:\Projects\MyFairyGUI             # 只读快照预览模式（不注册写工具）
```

- **工作目录边界**：完整模式下 Backend 仅允许访问启动目录及其子目录，并自动排除 Maker 数据目录及其祖先工程；若启动目录就是工程本身，请通过 `--data-dir` 将私有数据目录放到工程外。
- **无头渲染**：CLI 启动的 Host 默认在没有打开的浏览器页面时自动调用本机 Chrome/Edge 加载 Viewer/Player；桌面端则直接复用内嵌隐藏窗口，无需探测外部浏览器。

## 连接外部 Agent 与 Skill

Maker 只对外暴露一个 Streamable HTTP MCP 端点 `/mcp`，鉴权头为 `Authorization: Bearer <启动令牌>`（请存放于私密环境变量，切勿提交到仓库）。桌面端用户可直接在顶栏「外部 MCP」一键写入；手动配置示例如下：

**Codex**（`~/.codex/config.toml` 或已信任项目的 `.codex/config.toml`，字段以 [Codex MCP 文档](https://developers.openai.com/codex/mcp/) 为准）：

```toml
[mcp_servers.fairygui_maker]
url = "http://127.0.0.1:3847/mcp"
bearer_token_env_var = "FAIRYGUI_MAKER_TOKEN"
required = true
tool_timeout_sec = 60
```

**Claude Code**（使用 `--scope local` 避免令牌写入仓库级配置，详见 [Claude Code MCP 文档](https://docs.anthropic.com/en/docs/claude-code/mcp)）：

```powershell
claude mcp add --transport http --scope local fairygui-maker http://127.0.0.1:3847/mcp --header "Authorization: Bearer $env:FAIRYGUI_MAKER_TOKEN"
```

### MCP 工具分组

完整模式除 OpenFairyGUI Backend 工具外，共注册 **23 个** Maker 高层工具（`view` 只读模式仅注册其中 **14 个**只读/预览/基线工具）：

| 分组 | 工具 |
|---|---|
| 会话预览与发布 | `open_session_preview`、`publish_artifact` |
| Viewer 与资源分析 | `list_viewer_components`、`render_component_preview`、`inspect_project_assets` |
| Player 与发布包 | `list_artifact_components`、`open_artifact_player`、`render_artifact_component` |
| Render Session 与场景 | `update_render_session`、`set_render_view`、`get_render_observation`、`capture_render_screenshot`、`run_ui_scenario` |
| 视觉基线回归 | `save_visual_baseline`、`compare_visual_baseline`、`list_visual_baselines` |
| Design Hand-off | `list_design_handoffs`、`inspect_design_handoff`、`import_handoff_assets` |
| AI UI 素材生成 | `generate_svg_asset`、`import_generated_assets`、`import_image_assets`、`generate_image_asset` |

### Agent Skill

仓库同版本维护唯一通用 Skill：[`.agents/skills/use-fairygui-maker/SKILL.md`](./.agents/skills/use-fairygui-maker/SKILL.md)（[`.claude/skills/use-fairygui-maker/SKILL.md`](./.claude/skills/use-fairygui-maker/SKILL.md) 为轻量转发入口）。

在其他工程安装时，可通过桌面端「外部 MCP → 同步 Skill」一键安装，或直接复制安装包内的 `.agents/skills/use-fairygui-maker` 目录（包含 `references/` 与 `agents/`）到目标工程的 `.agents/skills/use-fairygui-maker` 或 `.claude/skills/use-fairygui-maker`。

## 安全与兼容边界

- **本地绑定与沙箱**：Host 仅绑定 `127.0.0.1` 并校验 Host/Origin/Bearer；Viewer 与 Player 运行在不透明源隔离 iframe（`sandbox="allow-scripts"` + `credentialless` + CSP），无法访问 Host Cookie、审批令牌或目录句柄。
- **保存授权（Host Save Grant）**：未授权的 `save_session` / `materialize_session` 返回 `save_approval_required` 而不写盘。桌面端通过内联审批卡与主进程受控 IPC 放行；CLI 模式由所有者在 Dashboard 用独立 `FAIRYGUI_MAKER_APPROVAL_TOKEN` 验证后批准单次或本次会话普通保存（`force: true`、显式 `targetPath` 与 `materialize` 始终单次确认）。
- **设计源导入边界**：面向已有大工程增量拼页请使用桌面端内置 PSD/Figma 插件与 `fairygui-maker handoff` 工作流（见 [设计源解析插件与 Hand-off](./docs/design-source-plugins.md)）；旧版整稿离线导入 CLI（`import` / `reimport`）已冻结维护（见 [设计源导入（已冻结）](./docs/design-import.md)）。
- **兼容基线**：

| 项目 | 当前基线 |
|---|---|
| Node.js / pnpm | Node.js `>=22.18`（CI 覆盖 Node 22 / 24）；pnpm `10.14.0` |
| OpenFairyGUI | `@openfairygui/core` / `backend` / `functions` / `mcp` `0.14.0` |
| 桌面壳 | Electron 45（内置 Node 24 与 Chromium，打包排除 `playwright-core`） |
| 渲染 Runtime | 冻结的 LayaAir `3.4.4`（含 Spine `3.7–4.2` 运行时）+ FairyGUI Web Runtime（Viewer 协议 v7） |
| 浏览器（Web Workbench 模式） | 稳定版 Chrome / Edge（目录绑定依赖 File System Access API） |

## 升级与卸载

```powershell
npx -y @openfairygui/fairygui-maker@0.2.0 --version
npm install --global @openfairygui/fairygui-maker@0.2.0
npm uninstall --global @openfairygui/fairygui-maker
```

卸载不会自动删除 `--data-dir`、`.fairygui-maker` 或桌面端 `userData/maker-data`，确认不再需要 Artifact 与视觉基线后可手动清理。

## 文档导航

- [参与开发与本地构建](./CONTRIBUTING.md)：源码开发、桌面端构建、`pnpm test` / `test:browser` / `test:memory` 与 Golden 更新约定
- [核心架构与协议契约](./docs/architecture.md)：Host、桌面壳、Viewer/Player 双链路、Render Session 协议 v7、保存授权、隔离与预算、Artifact 存储及全部 REST/MCP 接口
- [桌面端产品与架构基线](./docs/desktop.md)：三栏画布工作台、内置 BYOK/本地模型 Runner、多画板、批量切图与快捷导出 `.fui`
- [设计源解析插件与 Design Hand-off](./docs/design-source-plugins.md)：子进程隔离 `DesignSourcePlugin v1` 协议、PSD/Figma 内置插件与增量复用工作流
- [Agent UI 素材生成方案](./docs/agent-asset-generation.md)：双轨素材生产（`generate_svg_asset` + AI 位图生图）、双模式入包审批与原地重抽
- [外部媒体资源与运行时升级方案](./docs/external-media-assets.md)：LayaAir `3.4.4` 升级（已完成）及音效/位图字体/序列帧/Spine 路线图
- [设计源导入（已冻结）](./docs/design-import.md)：旧版整稿 `import` / `reimport` CLI、Bundle v1、ImportDocument v1 与三方合并规范
- [Agent 任务评测](./docs/agent-evals.md)：`pnpm eval:agent` 评测任务、隔离判定与各版本实测记录
- [发布检查清单](./docs/release-checklist.md) · [变更日志](./CHANGELOG.md) · [第三方声明](./THIRD_PARTY_NOTICES.md) · [MIT License](./LICENSE)

## 相关项目

- [OpenFairyGUI](https://github.com/OpenFairyGUI/OpenFairyGUI)（官网：[fairygui.dev](https://fairygui.dev/)）：无头 FairyGUI 工程工具链、SDK、CLI 与 MCP 内核
- [FairyGUI Editor Online](https://github.com/OpenFairyGUI/FairyGUI-Editor-Online)（在线体验：[editor.fairygui.dev](https://editor.fairygui.dev/)）：浏览器端 FairyGUI 工程编辑器
- [FairyGUI 官网](https://fairygui.com/)：FairyGUI 官方桌面编辑器与游戏引擎 SDK
