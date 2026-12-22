# FairyGUI Maker 产品定位与技术架构

> **项目状态：开发初期，暂不能用于实际项目开发或生产环境。** 本文描述目标定位与当前架构，仅供实验评估和参与项目开发；具体能力与限制见 [README](../README.md#当前状态与边界)。

## 1. 项目定位

FairyGUI Maker 不是另一个 FairyGUI 编辑器，而是建立在 OpenFairyGUI 之上的 Agent 优先、本地优先产品与工具层，目标工作流包括：

- 让 Agent 打开、检查、修改并保存 FairyGUI 工程。
- 导入并管理 FairyGUI 工程的真实发布产物。
- 由 Player 检查和回放 `.fui`、`_fui.bytes`、图集及相关发布资源。
- 提供可复用的 Agent Skills，固化工程编辑、发布预览和问题诊断流程。

OpenFairyGUI 继续作为无界面的工程 SDK 和自动化内核；FairyGUI Maker 负责用户界面、Agent 工作流和产物生命周期。两者保持独立项目和独立发布节奏。

Maker Workbench 只是 FairyGUI Maker 的浏览器交付界面；Maker Host、MCP、CLI 和 Skills 同样属于产品本体，Agent 不应被限定为只能通过 Workbench 使用 Maker。

Maker Workbench 及其 Dashboard、Viewer、Player、Asset Manager 模块边界、浏览器渲染会话和已确认的前后端技术栈，单独记录在 [FairyGUI Maker Workbench 架构与技术栈基线](./workbench.md)。

## 2. 与 OpenFairyGUI 的边界

| 项目 | 负责内容 | 不负责内容 |
|---|---|---|
| OpenFairyGUI | 工程读写、UAM、事务、二进制协议、发布流程、后端会话与底层 MCP 适配 | Viewer 产品界面、Agent 工作流编排、Skills、预览服务生命周期 |
| FairyGUI Maker | 本地工作区、面向任务的 MCP 工具、发布产物管理、Viewer、Skills 和用户确认流程 | 重新定义 UAM、事务协议、二进制格式或发布算法 |

FairyGUI Maker 应直接复用以下公开能力，不复制其实现：

- `@openfairygui/core`：工程模型、UAM 和二进制协议。
- `@openfairygui/backend`：有状态工程会话、revision 检查和协调保存。
- `@openfairygui/mcp`：backend 能力的基础 MCP 映射。

最终对 Agent 只暴露一个 FairyGUI Maker MCP 服务。Maker 在内部组合 OpenFairyGUI 的能力，并补充发布、产物和预览工具，避免出现两套重叠的事务或工程 API。

## 3. MCP 传输决策

`0.1.x` 只实现 Streamable HTTP。Viewer/Player 需要浏览器与 Agent 连接同一 Host、共享 renderer 和 render session，因此 CLI 启动单个 localhost Host 进程并提供：

- `/mcp`：Streamable HTTP MCP。
- `/`：React Maker Workbench Dashboard。
- `/api/status`、`/api/sessions`、`/api/projects`、`/api/import-drafts`、`/api/artifacts`：状态、项目与持久导入草稿接口。
- `/projects/:projectId/viewer`：工程态 Viewer 入口。
- `/artifacts/:artifactId/player`：发布态 Player 入口。

本地服务只绑定 `127.0.0.1`，校验 Host、Origin 和不少于 24 字符的 bearer token。完整模式把 backend 文件访问限制在启动命令的当前目录；`view <project-path>` 模式只保存指定目录的不可变快照，并完全不注册 backend 工程写工具。Host 最多保留 32 个 MCP session，每个 render session 最多缓存 256 个 request ID。远程部署、stdio 与 stdio-to-Host 桥接均未实现；若未来增加远程模式，还必须另行设计身份认证、授权、限流和租户隔离。

持久数据默认位于启动目录的 `.fairygui-maker`（桌面端默认为 Electron `userData/maker-data`），也可以用 `--data-dir` 或 `FAIRYGUI_MAKER_DATA_DIR` 指向明确的私有目录。相对路径始终以 Host 启动目录为基准，不跟随浏览器工程目录变化。配置文件统一收拢在 `<dataDir>/config/`（自动兼容并迁移旧根目录配置），工程会话锁与 `.coordination` 目录统一收拢在 `<dataDir>/locks/`，避免在用户工程父目录下散落隐藏锁文件或协调目录。

## 4. 当前架构

第一版保持单项目、两个运行入口，不提前拆分多个 npm 包：

```text
FairyGUI-Maker/
├─ src/server/                Node Host、MCP、Artifact Store、Render Broker
├─ src/web/                   React Maker Workbench、Project Source Client、Renderer Client
├─ src/runtime/               Viewer 与 Player 的独立 iframe runtime
├─ src/viewer-protocol.ts     共用的 render session/runtime 协议（v7）
├─ src/runtime-channel.ts     不透明源 iframe 的 nonce/MessageChannel 握手
├─ src/artifact-protocol.ts   Artifact manifest 与 Player source 契约
├─ .agents/skills/            通用/Codex Agent Skill
├─ .claude/skills/            Claude Skill 兼容入口
├─ scripts/fairygui-maker.mjs npm CLI 入口
├─ dist/server/               Node Host 发行构建
├─ dist/web/                  Workbench 发行构建
└─ docs/                      产品与协议文档
```

运行关系如下：

```text
Viewer: Dashboard read-only binding -> Project Source Client -> UAM ViewerScene -> viewer-runtime
Player: published folder import -> Artifact Store -> parent validates bytes -> MessageChannel -> player-runtime / UIPackage

Agent -> Maker MCP -> Render Session Broker -> Renderer Client -> MessageChannel -> selected runtime
Workbench controls -> REST -> same Render Session Broker
```

Node Host 是项目记录、import draft、render session 和发布产物的所有者。设计源先复制进 data dir；Parse、Plan 和 Compile 只更新带 revision 的 Draft，Materialize 才通过临时目录写入用户指定的新目录。Draft 的 Visual Evidence 复用同页 Viewer Capture，由浏览器原生 Canvas 生成 Pixel Diff，Host 只持久化经过 PNG 尺寸与 revision 校验的 Reference、Capture、Diff 和原始指标；是否接受差异由 fixture 或人工审查决定，不存在全局相似度阈值。Draft 可在 Host 重启后恢复，过期或损坏的 Draft 会在启动时清理。交互式工程绑定仍由浏览器 Project Source Client 按需读取；用户授权的 `FileSystemDirectoryHandle` 只保存在同源浏览器，不发送给 Host、Agent 或 runtime iframe。自动化 `view` 则由 Host 在启动时读取唯一显式目录并保存只读内存快照，Agent 只能按相对路径读取该快照。两种来源都用 `sourceRevision` 绑定 renderer；源 revision 改变后旧 renderer 和 render session 立即失效。Host 重启时重新校验 Artifact manifest、文件大小、SHA-256、整体 digest 和包目录，并清理不能恢复的中断导入目录；不一致的 Artifact 不载入但也不会被自动删除。

批次 18 的 Host/CLI Compiler 接受严格校验的 `FairyBuildPlanV2`：源结构、图片字节和 imageBindings 绑定内容摘要，Planner/Compiler 各有显式版本；诊断从源和当前计划重新计算。首次生成使用分角色的确定性 8 位 ID，重导入优先复用 State v2 的旧映射；旧计划只能显式重建，不能自动套用新源。身份范围、版本兼容与回归证据见 [Workbench 批次 18](./workbench.md#213-确定性-plannercompiler批次-18)。

T4 的本地 `reimport --dry-run` / `--apply <planDigest>` 复用这些身份与 Backend 事务、独占锁、暂存目录提交；工程和源生成基线同时更新，不新增 Host/MCP 保存入口。字段所有权、双边冲突、PSD 身份和故障恢复边界见 [安全重导入](./reimport.md)。

Viewer 工程绑定固定为只读。浏览器按需读取当前工程，用 OpenFairyGUI UAM 构建所选组件的 `ViewerScene` 依赖闭包，再传给隔离 iframe 直接构造 FairyGUI 对象；这个过程不调用发布流程、不生成 `.fui`、不写回项目目录，也不生成持久 artifact。完整模式下单独存在的 OpenFairyGUI backend session 才能在 revision 检查和明确 save 后写工程。Agent 对 Viewer 的数据驱动只修改 render session 临时状态。

批次 14 将浏览器和 CLI 的快照规则收敛到 `src/project-snapshot.ts`：复用 Core ProjectReader 确定依赖，默认排除隐藏/敏感/构建路径，读取前限制容量，读取后复核字节和目录索引，以内容摘要固定 UAM 与源文件集合。浏览器使用 `POST /api/projects/:id/refresh` 做身份与旧 sourceRevision CAS，再注册新 Renderer；项目移除清理 Host 记录、快照、分析及旧会话，Workbench 清理对应 IndexedDB handle，不触碰源文件。详细限制和非目标见 [Workbench 批次 14](./workbench.md#29-revision-与快照隐私批次-14)。

## 5. MCP 能力设计

现有 OpenFairyGUI backend 工具继续负责底层会话能力：

- 打开和关闭工程会话。
- 读取工程与 capability 快照。
- 使用 `sessionId + expectedRevision` 执行 UAM 事务。
- 保存或物化工程。

Maker 只补充面向用户任务的高层工具（完整模式共 16 个，`view` 模式 14 个；统一返回 JSON `content` 与 `structuredContent`，截图同时附带 `image/png`）。Viewer、Artifact-first Player、自动发布、无头渲染与视觉回归已落地，组成当前主线「Agent 修改 → 保存 → 自动发布 → Player 验收」：

| 工具 | 用途 |
|---|---|
| `open_session_preview` | 为显式 Backend 会话 revision 创建只读 Viewer 来源（不保存、不请求 Save Grant）；编辑或保存会使旧 renderer 失效 |
| `publish_artifact` | Host 用 `@openfairygui/functions` 的 `publishNode` 发布一个已保存、无未保存修改的 Backend 会话，固定 LayaAir profile，跳过工程插件与代码生成，输出导入 Artifact Store（`verification.source: host-published`） |
| Artifact REST import | 导入用户选择的真实发布目录，验证二进制包、依赖和必要文件并固化快照（`verification.source: client-declared`） |
| `list_viewer_components` | 列出 Viewer 工程、稳定入口和 package/component ID；传入 `projectId` 且启用无头渲染时可自动连接 Host/会话预览 |
| `inspect_project_assets` | 查询固定工程 revision 的资源健康摘要，或指定资源的 incoming/outgoing 引用 |
| `open_artifact_player` | 确保发布态回放会话，返回 Player URL 和当前 render session（启用无头渲染时自动连接） |
| `list_artifact_components` | 分页列出发布包摘要，或指定 `artifactId` 分页读取其包、组件和可预览入口 |
| `render_artifact_component` | 在 Player 中通过原生 `UIPackage` 渲染指定组件，可同时截图（启用无头渲染时自动连接） |
| `render_component_preview` | 在 Viewer 中渲染指定组件并返回截图或预览元数据（启用无头渲染时自动连接 Host/会话预览） |
| `update_render_session` | 以稳定对象 ID 更新白名单临时属性，或驱动 Controller、Transition 与控件语义事件 |
| `set_render_view` | 使用独立 viewStateVersion 修改缩放、背景和视口 |
| `get_render_observation` | 读取当前对象树、控件状态、Controller page、可用 Transition 与近期交互 |
| `capture_render_screenshot` | 获取实际捕获时 semanticStateVersion/viewStateVersion 对应的 Canvas PNG |
| `run_ui_scenario` | 复用 Broker 串联临时语义操作、条件等待、断言和一次 PNG 捕获，按步骤报告失败与已执行结果 |
| `save_visual_baseline` | 截取 Viewer/Player 当前画面存为 `suite/key` 视觉基线；覆盖已有基线须带 `replace: true` 与原因 |
| `compare_visual_baseline` | 逐像素比对当前画面与基线，返回差异指标、差异 PNG 与环境差异字段（不修改已存基线） |
| `list_visual_baselines` | 列出已存视觉基线的 revision、原因、环境、来源与最近一次比对结果 |

工程态工具应返回 `projectId`、稳定 package/component ID 和 Viewer URL；发布态工具返回 `artifactId`、manifest URI 或 Player URL。两类工具都不应把整个工程或全部发布资源编码进单次 MCP 响应。

所有有副作用的 backend 工具必须：

- 对输入路径和工作区边界进行验证。
- 返回明确的变更摘要和诊断。
- 在覆盖文件、保存工程或删除产物前允许宿主请求用户确认。
- 继续使用 OpenFairyGUI 的 revision 和错误 envelope，不在 Maker 中重写语义。

## 6. Viewer、Player 与发布产物

发布字节组成内容寻址的 `ArtifactBlob`；每次导入产生独立 `ArtifactImportRecord`，同内容不重复存储字节，也不复用旧来源。导入完成、Host 重启和每次文件请求都验证实际内容；短 ID 复用前比较完整摘要。磁盘 v2 envelope 将 Blob 与首条记录原子提交，后续记录单独落盘，旧 v1 只读兼容。API 的 manifest 是 Blob 与某次记录的投影（默认最近一次，可用 `?importId=` 指定）：

```json
{
  "schemaVersion": 1,
  "importId": "import_<uuid>",
  "artifactId": "artifact_<digest-prefix>",
  "name": "发布目录名称",
  "digest": "sha256...",
  "createdAt": "2026-08-01T00:00:00.000Z",
  "runtimeProfile": "layaair-3.3.10/fairygui",
  "source": { "kind": "published-folder" },
  "files": [],
  "packages": [],
  "playerUrl": "http://127.0.0.1:3847/artifacts/artifact_xxx/player"
}
```

Artifact 列表只返回计数摘要，来源历史与组件目录有独立分页接口；文件 API 返回经过校验的同一份字节快照，不暴露先校验后重读的文件句柄。具体提交点、兼容格式、错误与单 Host/断电边界见 [Workbench 批次 17](./workbench.md#212-artifact-持久化语义批次-17)。

Viewer 与 Player 是两条独立渲染链路：

| 维度 | Viewer | Player |
|---|---|---|
| 稳定来源 | `projectId + sourceRevision` | `artifactId + digest` |
| 渲染输入 | 当前工程所选组件的 UAM `ViewerScene` 依赖闭包 | manifest、`.fui` / `_fui.bytes`、图集和发布资源 |
| runtime | `viewer-runtime.ts` 直接构造 FairyGUI 对象 | `player-runtime.ts` 通过原生 `UIPackage` 注册包并创建组件 |
| 行为语义 | Maker 的 UAM 交互适配层；不推断工程中未表达的业务脚本 | 发布 runtime 的原生 Controller、Gear、Transition 和控件行为 |
| 持久化边界 | 不发布、不生成 artifact、不写回工程 | Artifact 内容寻址且不可变；运行态更新不改写 Artifact |

两者共用 Host Render Session Broker、协议 v7、父页面 HTTP 交付循环（`renderer-delivery.ts`）、MessagePort 请求与命令转发（`renderer-frame.ts`）、白名单 operation、observation、人工交互上报和 PNG capture；工程 Scene 编译、Artifact 校验加载及两种 iframe renderer 实现保持独立，不互相降级。Workbench 控件与 Agent 经过同一个 Broker；MessageChannel 仅供 Renderer 内部使用，语义版本与视图版本独立校验。按需整理范围与自动化替代入口见 [Workbench 批次 20](./workbench.md#215-按需整理批次-20)。Player 在原有通道内先 `prepare-artifact` 注册所选包依赖闭包，由原生解析器返回资源文件名，再 `render-artifact` 转移对应资源；`unload-artifact` 统一处理失败回收，不增加 Host RPC 或修改 Artifact 持久化格式。详见 [T3 压力验收](./memory-stress.md)。

第一种视觉 runtime 固定为 LayaAir 3.3.10 与配套 FairyGUI Web runtime，并运行在不透明源 iframe（`sandbox="allow-scripts"`，Host 同时提供 CSP sandbox）。Viewer iframe 只接收 Project Source Client 编译的结构化 `ViewerScene` 及所选组件依赖资产，不获得目录句柄或整个工程。Maker 自己维护 Viewer 的 UAM Scene compiler 和直接对象构造；FairyGUI Editor Online 只作为工程态 Canvas 行为与视觉效果的参考。Player 父页面按 manifest 有界读取、校验并转移 Artifact 字节，独立 runtime 调用原生 `fgui.UIPackage.addPackage/createObject`；两种 iframe 都不获得 Host Cookie、MCP/审批 token 或 Source/API 访问权限。父窗口/来源/一次性 nonce 绑定、Blob Worker、主动内容下载响应头和实际浏览器验证见 [Workbench 批次 16](./workbench.md#211-iframe-隔离批次-16)。压缩 `.fui` 在浏览器中用标准 `DecompressionStream('deflate-raw')` 解压后加载，不恢复旧 `RawInflate` 生成物。

Viewer 的“只读”只约束工程目录：Button、TextInput、List/Tree、ComboBox、Slider、Scroll 和 Controller/Transition 都可修改当前 render session 的内存状态。人类输入与 Agent 的 `dispatch-event`、`set-controller-page`、`play-transition` 进入同一个 UAM 交互适配层，并由 `observe` 返回对象树、控件值和 Controller page；任何变化都不写回 `.fairy`。未被 UAM 表达的业务脚本、网络请求和宿主逻辑不在 Viewer 中推断或执行，发布后行为仍以 Player 为准。

首个 RC 的浏览器基线为当前稳定版 Chrome 和 Edge，自动发布门禁使用 Chromium。交互式目录授权依赖 File System Access API，Firefox 与 Safari 尚未进入支持范围。第一版不同时适配 Unity、LayaBox 和 Cocos Creator 的运行环境，也不承诺像素级还原所有自定义扩展；后续只根据真实产物扩展兼容范围。

## 7. Skills 边界

`use-fairygui-maker` Skill 只描述 Agent 应怎样组合现有工具，不承载工程解析、发布或事务逻辑。`.agents` 保存唯一完整指南；`.claude` 只转向这份通用指南，避免两套契约漂移。Skill 与 Maker MCP 同仓库、同 npm tarball 版本化，确保工具名称、只读边界、revision 和截图协议一致。

创建或改版 UI 时，入口按需加载 [UI 制作参考](../.agents/skills/use-fairygui-maker/references/ui-authoring.md)，将复用、状态、布局和动效需求映射到设计选择及验收结果。参考中的通用 FairyGUI 原则与 Maker 执行流程分开描述；精确操作契约仍由安装版本的 OpenFairyGUI 提供，列表虚拟化等运行时集成能力不因加入 Skill 而成为新的 Maker API。三个案例用于检查结构复用、状态切换和布局/动效结果，不代替实际保存回读或渲染验证。

## 8. 实施顺序

### 阶段 1：localhost Host 与入口（已完成）

- 单进程 localhost Host。
- Streamable HTTP MCP 与共享 BackendRuntime。
- Host、MCP 连接和工程会话状态 API。
- Maker Workbench Dashboard 和 Viewer Web 入口。
- Host、Origin 和访问令牌校验。

### 阶段 2：工程态 Viewer 闭环（第一版已完成）

- Dashboard 只读目录授权与工程绑定。
- 原始工程读取、UAM `ViewerScene` 依赖闭包和隔离 Canvas runtime。
- 图片、位图字体、MovieClip、Controller/Gear、Transition 的工程态呈现。
- Viewer 结构树、Button/Controller/Gear/Transition 与常用控件交互、Agent 语义更新和 PNG 截图。

### 阶段 3：发布态 Player（Artifact-first 第一版已完成）

- Dashboard / Player 手动授权并导入真实发布目录。
- 持久 artifact 目录、文件 digest、manifest、包依赖与组件目录。
- 原生 `.fui` / `_fui.bytes` 回放、Agent 语义操作、观察、人工交互上报与截图。
- 已通过 `run_ui_scenario` 提供有界的连续 UI 验收；场景回执与当前 render session 同生命周期，不编辑或保存工程。
- `publish_artifact` 把已保存的 Backend 会话发布成 Artifact，Agent 可在同一 MCP 服务内完成「修改 → 保存 → 发布 → Player 验收」。发布在 Maker 私有数据目录的临时目录中进行，发布前后都核对会话仍是同一个已保存 revision；保存后在 Maker 之外对工程文件的改动不会被检测。
- CLI 默认启用 Host 自管无头浏览器，支持失效后自动重建页面、有界 LRU 与空闲 TTL 回收；`--allow-save` 支持按工程预授权普通保存；`save_visual_baseline` / `compare_visual_baseline` / `list_visual_baselines` 提供 Agent 自主视觉回归；真实 Agent 任务评测记录于 [Agent 任务评测](./agent-evals.md)。
- 持久 ScreenshotRef 暂不实现。

### 阶段 4：远程或云端

只有出现明确需求时再增加远程身份认证、持久任务、对象存储和多租户隔离。

## 9. 第一版非目标

- 不复制或分叉 OpenFairyGUI 的 UAM、事务和发布实现。
- 不把受限 restore 当作常规编辑流程。
- 不建立第二套通用插件系统。
- 不同时支持多种 Viewer runtime。
- 不在没有多客户端需求时引入数据库、队列或常驻守护进程。

## 10. 参考资料

- [Model Context Protocol：Transports](https://modelcontextprotocol.io/specification/draft/basic/transports)
- [Model Context Protocol：Tools](https://modelcontextprotocol.io/specification/draft/server/tools)
- [Model Context Protocol：Resources](https://modelcontextprotocol.io/specification/draft/server/resources)
- [MCP TypeScript SDK：Server Guide](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/server.md)
- [OpenFairyGUI](https://github.com/OpenFairyGUI/OpenFairyGUI)
