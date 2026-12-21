# FairyGUI Maker 桌面端产品与架构设计方案

> **文档状态：设计基线（`desktop` 分支规划文档，尚未进入正式实施验收）**
> 本文沉淀 FairyGUI Maker 从「CLI + 本地浏览器 Workbench」演进为「桌面端为主形态」的产品定位、主界面与交互流、设计师核心能力、内置 Agent Runner 选型及 Phase 1 工程改造清单。底层协议与既有边界继续参考 [产品定位与技术架构](./architecture.md)、[Workbench 架构基线](./workbench.md) 与 [会话预览](./session-preview.md)。

---

## 1. 背景、定位与核心边界

### 1.1 为什么转向桌面端为主形态

当前 `0.1.x` 的「CLI + 本地 HTTP 服务 + 浏览器 Workbench」形态适合验证底层协议与 Agent 评测，但在对外展示和面向真实游戏团队试用时存在结构性摩擦：

1. **浏览器文件授权割裂**：浏览器 `File System Access API` 的 `FileSystemDirectoryHandle` 无法转换为 Node 可用的绝对路径，导致工程入口被迫分裂为「浏览器只读句柄 / CLI `view` 不可变快照 / Backend `cwd` 会话」三套机制，限制在 Chrome/Edge 且频繁出现 `project_permission_required` 与 `browser_required`。
2. **外部无头浏览器探测别扭**：`playwright-core` 依赖探测用户机器已安装的 Chrome/Edge，用户环境差异会导致启动失败或跨机器像素基线漂移。
3. **入门门槛与目标用户错位**：配置 Node `>=22.18`、两套随机 Token、CLI 工作目录、手动编辑 MCP 配置及拷贝 Skill，对不碰终端的游戏 UI 设计师和策划几乎构成硬阻断。

参考 OpenDesign（本地优先、画布驱动、人机协同的桌面端 AI 设计工作台）的产品范式，同时紧扣 FairyGUI 游戏 UI 工程的强结构特征（`.fairy`、UAM、Relations、Controller/Gear、Transition、`.fui`），FairyGUI Maker 将调整为**以桌面端作为主要对外展示与早期试用形态**。

### 1.2 目标用户优先级

| 优先级 | 目标角色 | 核心诉求 | 桌面端承载方式 |
|---|---|---|---|
| **P1（第一优先级）** | 不碰终端与 Node 的游戏 UI 设计师 / 游戏策划 | 零配置安装包、打开工程即看画布、内置 BYOK 对话框改 UI、可视化验收、一键导出 `.fui` 到游戏工程 | 桌面启动器 + 三栏画布工作台 + 内置 BYOK Agent 对话 + 设计师高频辅助工具 |
| **P2（第二优先级）** | 已使用 Claude Code / Codex / Cursor / Antigravity 的程序与 TA | 零配置接入本地 MCP、在终端/IDE 驱动修改的同时用桌面端看实时画布、原生审批与视觉对比 | 后台保留同一套 `/mcp` 服务 + 顶栏一键配置外部 Agent + 画布自动跟随与系统通知审批 |

### 1.3 架构红线（坚持不变的原则）

- **不重造完整 FairyGUI 编辑器**：桌面端定位是 AI 原生协作工作台，只补齐设计师最高频的闭环与救急能力，不复制重型编辑器全套功能。
- **核心业务留在 `src/server/`**：Electron 只做薄壳与原生能力桥接，严禁把 UAM、事务、渲染调度或发布逻辑写死进桌面主进程。
- **CLI 与自动评测零退化**：保持纯 Node Headless 启动能力，`pnpm test`、`pnpm test:memory`、`pnpm eval:agent` 继续脱离桌面端运行。
- **Viewer 与 Player 严格分离**：编辑预览（Viewer，读取未保存工程态）与发布态验收（Player，读取真实 `.fui` / `_fui.bytes` 原生运行时）继续保持独立链路、不互相降级。
- **安全边界不倒退**：Viewer/Player 继续运行在不透明源隔离 iframe 中；工程写盘必须经过 Revision 校验与所有者确认；导出 `.fui` 到外部游戏项目目录仅限人手点击触发，不向 AI/MCP 暴露。

---

## 2. 桌面端主界面与核心交互流

### 2.1 心智模型转换：将工程概念翻译为设计师语言

底层协议与状态边界完全保留，但界面层摒弃“6 路由开发者控制台”的割裂形态，收拢为以**当前工程与核心画布**为中心的工作台：

| 现有工程概念 | 桌面端呈现方式 |
|---|---|
| Dashboard 目录授权 + Backend 会话 | **打开工程文件夹即进入工作台**，预览与编辑统一来源 |
| `open_session_preview`（未保存预览） | 画布默认 **「编辑预览」** 视图 + 顶栏 `● 有未保存修改` 状态胶囊 |
| Host Save Grant（保存授权密钥） | 顶栏与对话流内联的 **「批准保存 / 丢弃草稿」** 按钮，不再抄写终端密钥 |
| `publish_artifact` + Player | 画布顶部 **「发布态」** 视图切换 + 一键 **「保存并发布验证」** |
| Visual Baselines + Pixel Diff | 画布顶部 **「前后对比」** 视图切换（滑块 / 并排 / 差异热图） |
| Asset Manager | 左栏 **「资源体检」** 页签（支持将问题项一键交给 AI 排查） |
| Local MCP Server | 顶栏右上角安静的 **「外部 MCP」** 状态入口（服务 P2，不干扰 P1） |

### 2.2 入口层：极简项目启动器（Launcher）

未打开工程时展示轻量启动页，不展示底层 Host 监控指标：

- 主操作：**「打开 FairyGUI 工程文件夹」**（调用系统原生目录选择器，支持直接拖入 `.fairy` 文件或工程目录）。
- 主区域：**最近打开的工程卡片**（工程名、上次打开时间、路径、点击直达工作台）。
- 顶角入口：`⚙ 模型设置`（首次未配置 BYOK API Key 时给出轻量引导）+ `🔌 外部 MCP`（P2 快捷入口）。

### 2.3 主界面骨架：三栏画布工作台

```text
┌──────────────────────────────────────────────────────────────────────────────────────────┐
│ [📂 MyGameUI ▾]     [● 未保存预览 (2处改动) │ 丢弃草稿 │ 保存并发布验证 ▾]   [🔌MCP] [⚙] │ 顶栏 44px
├───────────────────────┬────────────────────────────────────────────┬─────────────────────┤
│ 左栏: 工程与结构      │ 中央: 核心画布区 (Stage)                   │ 右栏: AI 协作对话   │
│ (240–300px 可折叠)    │ (自适应主视野)                             │ (340–420px 可折叠)  │
│                       │ ┌────────────────────────────────────────┐ │ [新对话] [模型 ▾]   │
│ [组件] [图层] [体检]  │ │ 视图: [编辑预览] [发布态] [前后对比]   │ │                     │
│                       │ │ 工具: [🖱交互] [🎯选元素] [📌批注]     │ │ 对话流:             │
│ 🔍 搜索包或组件...    │ │ 画板: [单画板] [状态矩阵] [多分辨率]   │ │ 👤 "把领取按钮加宽 │
│ ▼ Common (12)         │ │ 状态: [Controller ▾][Page ▾] [▶动效]   │ │    做成三种状态"  │
│   ▫ ButtonPrimary     │ │ 视口: [1920×1080 ▾] [100% ▾] [参考层]  │ │                     │
│ ▼ Activity (8)        │ ├────────────────────────────────────────┤ │ 🤖 执行摘要 (可展开)│
│   ▸ RewardPanel   ●   │ │                                        │ │  ✓ 复用 Button... │
│   ▫ TaskCard      ●   │ │          [ FairyGUI 实时画布 ]         │ │  ✓ 新增状态页     │
│                       │ │                                        │ │  ✓ 已刷新画布     │
│ (支持拖入切图到包)    │ │   · 🖱交互: 真实控件点击/滚动/测试     │ │  [📷 预览缩略图]  │
│                       │ │   · 🎯选元素: 悬停高亮，点击带入对话   │ │  ┌──────────────┐ │
│                       │ │   · 📌批注: 多点打标批量发给 AI 修复   │ │  │ 改动 2 个组件│ │
│                       │ │                                        │ │  │ [批准保存]   │ │
│                       │ │                                        │ │  │ [保存并发布] │ │
│                       │ └────────────────────────────────────────┘ │  └──────────────┘ │
│                       │ 底部状态栏: 来源(预览/发布) · 节点数 · 导出│ ┌─────────────────┐ │
│                       │                                            │ │ @Reward/btn_ok ×│ │
│                       │                                            │ │ 描述修改需求... │ │
│                       │                                            │ │ [🖼贴图][🎯][发送]│ │
│                       │                                            │ └─────────────────┘ │
└───────────────────────┴────────────────────────────────────────────┴─────────────────────┘
```

#### 各区域职责与交互要点

- **顶栏（全局状态与安全锚点）**：
  - 左侧：工程切换器（切换最近工程 / 返回启动页 / 在资源管理器中打开目录）。
  - 中间：**变更状态胶囊**——无改动显示 `已同步磁盘`；只要存在未保存会话改动即高亮 `● 有未保存修改`，提供 **「丢弃草稿」** 与 **「保存并发布验证」**（下拉提供「仅保存到磁盘」与「导出 `.fui` 到游戏工程」）。
  - 右侧：`🔌 外部 MCP`（一键配置 Claude Code / Codex / Cursor）与 `⚙ 设置`（模型、导出配置、UI 规范卡）。
- **左栏（工程、层级与体检）**：
  - **组件**：复用 `ViewerComponentList`，被当前未保存会话改动的组件显示圆点标记（`●`）；支持直接拖入本地切图文件/文件夹到目标包。
  - **图层**：展示当前画布组件的 `objectTree`，点击节点与画布高亮双向联动，右键支持「添加到对话上下文」。
  - **体检**：收纳原 Asset Manager（断链、未使用、重复资源、名称冲突），支持一键把问题项发给右侧 AI 处理。
- **中央画布（融合 Viewer / Player / Diff / 多画板）**：
  - **三视图切换**：`编辑预览`（Viewer 未保存态）、`发布态`（Player 原生 `.fui` 态，存在未保存改动时明确提示当前为上次发布产物）、`前后对比`（滑块 / 并排 / 差异热图）。
  - **三操作模式**：`🖱 交互`（默认控件交互）、`🎯 选元素`（悬停高亮边界与名称，点击将 `package / component / objectId / 当前 Controller 页` 以 `@标签` 带入对话框）、`📌 批注`（在画布打多个锚点批注并批量提交 AI 修改）。
  - **状态与视口工具栏**：集成 `RenderStateControls`（Controller Page 切换 + Transition 播放）、常用游戏分辨率预设（如 `1920×1080`、`2340×1080`、`1280×720`、`750×1334`）、参考图叠加与安全区开关。
- **右栏（AI 协作对话）**：
  - 工具调用默认折叠为人类可读步骤摘要，展开才显示底层方法名与参数（兼顾 P1 易读与 P2 排障）。
  - 对话中内联展示预览/验收截图缩略图，点击可将中央画布直接同步到对应组件与状态。
  - 输入框支持粘贴/拖入参考图、显示已选中的 `@组件/@元素` 上下文胶囊，并提供新手空态快捷指令。

### 2.4 三条核心交互闭环

```mermaid
flowchart LR
    Open["打开 .fairy 工程"] --> Pick["画布选组件 / 🎯选元素 / 贴参考图"]
    Pick --> Edit["AI 在未保存会话执行 UAM 事务"]
    Edit --> Live["画布热刷新编辑预览 / 多画板检查"]
    Live --> Decision{"满意当前草稿?"}
    Decision -->|"继续微调"| Pick
    Decision -->|"放弃"| Discard["丢弃草稿 (工程零污染)"]
    Decision -->|"满意"| Approve["点击保存并发布验证"]
    Approve --> Player["自动发布 .fui 并在 Player 验收"]
    Player --> Export["人手一键导出 .fui 到游戏项目目录"]
```

1. **闭环 A（P1 改现有 UI）**：选组件 → `🎯 选元素` 带入 `@组件/元素` → 提需求 → AI 在未保存会话修改并自动热刷新画布 → 设计师切 Controller / 多画板检查并继续微调 → 满意点「保存并发布验证」（不满意点「丢弃草稿」零污染回退）→ 一键导出 `.fui` 到客户端目录。
2. **闭环 B（P1 策划/美术起新稿）**：拖入新切图或贴入白板草图/参考图 → AI 遵循工程 UI 规范卡复用通用包资源生成新组件草稿 → 设计师在画布切多分辨率检查 Relations 自适应 → 微调并保存。
3. **闭环 C（P2 外部 Agent 协作）**：顶栏一键写入外部 MCP 配置 → 在 Claude Code / Codex / Cursor 终端改工程 → 桌面端画布自动跟随刷新最新预览；外部 Agent 触发保存审批时，桌面端直接弹出系统通知与顶栏审批条放行。

### 2.5 关键交互机制约定

- **画布精准选元素（`pick-mode`）**：在 `viewer-runtime` 与 `player-runtime` 隔离 iframe 内新增轻量命中检测模式，利用 FairyGUI/Laya 自身显示列表做精准命中（兼容嵌套组件、缩放、滚动画布与 Controller 状态），仅通过既有 `MessageChannel` 回传 `{ objectId, bounds }`，不破坏 iframe 沙箱隔离。
- **草稿回退层级**：Phase 1/2 首发支持「整轮丢弃草稿」（重开磁盘会话零成本）；V1.1 补齐「对话单轮回退（Checkpoint）」，在每轮 AI 修改前记录草稿检查点，允许只撤回改坏的最后一轮。
- **内置对话与外部 MCP 互斥**：同一工程正被外部 MCP 活跃操作时，右栏内置对话输入框自动临时锁定并提示「外部 Agent 正在操作当前工程」，同时流式呈现外部修改动态，避免双边并发写冲突。

---

## 3. 设计师核心刚需能力规格

### 3.1 批量导入切图

- **触发方式**：支持将多张 `PNG / JPG / WebP` 或整个切图文件夹直接拖入左栏指定包目录，或直接拖入右侧 AI 对话框。
- **导入预检清单**：
  1. **同名替换保护**：自动检测包内同名图片，默认保留原 `resourceId` 与既有组件引用仅更新字节；若新旧分辨率不一致，高亮预警可能影响九宫格或现有布局。
  2. **跨包内容查重**：计算 SHA-256 摘要，提示与 `Common` 等通用包中已存在的完全相同资源，引导复用而非冗余入库。
  3. **快捷资产预设**：支持批量设置九宫格（Scale-9）参数、按文件名序列（如 `fx_01..08.png`）一键合成 `MovieClip`。
- **直连 AI 制作**：预检弹窗提供「仅导入工程」与「导入并让 AI 用这批切图制作界面」两个动作，后者自动把新资源的稳定 `resourceId` 与缩略图注入对话框上下文。

### 3.2 多画板同时平铺看（Board View）

面向游戏 UI 高频审阅场景，画布提供 3 种多画板模式：

1. **状态矩阵平铺（首发）**：一键将当前组件选定 Controller 的所有 Page 横向平铺（如未达成 / 可领取 / 已领取 / 已结束），一次扫完所有状态切面。
2. **多分辨率自适应平铺（首发）**：一键将当前组件同步平铺到 `1920×1080 (16:9)`、`2340×1080 (全面屏)`、`1024×768 (4:3)` 等预设画板上，直观抓出 Relations 拉伸错位与安全区裁切。
3. **关联页面自由平铺（V1.1）**：将入口图标、主面板、二级弹窗、Toast 等多个组件自由拖放排布在同一张可缩放/平移的画板上核对全局视觉一致性。

> **混合渲染架构（规避 WebGL 上下文上限）**：
> 浏览器单页 WebGL 上下文通常限制在 8–16 个，不能为每个画板同时常驻一个 LayaAir iframe。桌面端采用 **「1 个活跃实时画板 + N 个高清快照画板」**：
> - 未激活画板由共享离屏渲染器依次渲染并缓存高清 PNG 平铺展示（数十个画板仍保持流畅平移缩放）；
> - 点击/双击某个画板时，原地无缝切换为实时可交互 LayaAir iframe（支持控件交互、播放动效与 `🎯 选元素`），切离时自动回写最新快照；
> - AI 更新草稿或保存工程后，受影响的画板自动按需排队重绘。

### 3.3 快捷导出 `.fui` 到游戏项目目录

明确区分 **「内部发布验收（`publish_artifact` → 私有 Artifact Store → LayaAir Player）」** 与 **「导出到游戏项目目录（`export-game`）」**：

- **导出配置（Export Profile，按工程持久化）**：
  - **目标目录**：通过原生目录选择器绑定客户端工程的 UI 输出目录（如 `D:\GameClient\Assets\Bundle\UI`）。
  - **目标引擎**：默认读取 `.fairy` 工程自身的发布配置（支持 `Unity` / `LayaBox` / `Cocos Creator` 等，复用 `@openfairygui/functions` 的 `resolvePublishOptions` 与 `publishNode`）。
  - **导出范围**：默认 **「仅导出本次改动的包」**（秒级更新），下拉支持「导出全部包」；可选「保存后自动导出」。
- **安全底线**：
  1. **严禁 AI/MCP 自动触发**：仅允许用户在桌面端手动点击导出，防止 Agent 误写客户端工程目录。
  2. **保护目标目录原生文件（特别是 Unity `.meta`）**：先在私有暂存目录运行 `publishNode` 生成产物并做路径边界校验，再以「仅按实际产出文件精准写入/更新」的方式同步到目标目录，**绝不清空目标目录或删除无关文件**。
- **操作反馈**：导出完成后弹出轻提示（如 `已导出 Activity 包，更新 3 个文件 · [打开目录]`）。

### 3.4 设计师高频增效能力（V1.1 衔接）

| 能力 | 解决痛点 | 实现机制 |
|---|---|---|
| **极简属性急救微调** | 图标差 2px、微调文案或透明度不想等 LLM 跑一轮 | 选元素后浮出 6 项高频微型属性卡（`X/Y/W/H` 含方向键 `1px` / `Shift+10px` 微调、文本、颜色/透明度、显隐、九宫格），直发毫秒级 Backend 事务写入同一未保存草稿，更新 revision 供 AI 后续继续编辑 |
| **多语言 & 极端数值压力测试** | 中文正常但切外语爆框、大数值撑裂布局 | 复用 `update_render_session` 临时渲染态（不污染工程），一键切换 `1.5× 伪本地化长文本` / `大数值 999,999,999` / `空文本`，标红疑似溢出文本框并支持一键发给 AI 修复 |
| **参考图叠加与安全区** | 美术需按高保真效果图描图对像素、查刘海屏安全区 | 画布叠加可调透明度的参考图（Onion Skin，复用既有对比叠加能力）+ 主流刘海屏/全面屏安全区辅助框 |
| **工程 UI 规范卡（`DESIGN.md` 理念）** | AI 重复造轮子、不复用通用包模板导致风格跑偏 | 维护一份按工程绑定的轻规范页（通用包、弹窗/按钮模板清单、色板/字号、禁用规则），内置 Agent 每轮自动挂载 |

---

## 4. 内置 Agent Runner 技术选型与实现架构

### 4.1 模型接入策略（BYOK 优先）

面向早期试用阶段的游戏 UI 设计师与策划，默认采用 **BYOK（Bring Your Own Key）**：用户在桌面端设置页填入自有 API Key 或公司内网大模型中转 URL 即可开箱使用，无需安装任何终端 CLI 工具。设置页提供 4 个一级预设：

- **模型提供方（云端 BYOK 与本地模型分页独立管理）**：设置页划分为「云端 API / 本地模型 / 本机 CLI / 应用与更新」四页签主从布局，支持连通性测试与一键 `GET /models` 模型探测：
  - **云端 API（BYOK）**：官方原生 SDK（`Anthropic`、`OpenAI`、`Google Gemini`，支持原生视觉与可选中转 URL）、云端聚合与国产模型（`OpenRouter`、`DeepSeek`、`阿里云百炼 / 通义千问`、`智谱 GLM`、`Moonshot / Kimi`、`火山方舟 / 豆包`）与 `自定义云端 / 企业网关`（NewAPI / LiteLLM / 内网中转）。
  - **本地模型（离线免密钥）**：独立页签管理 `Ollama`、`LM Studio`、`vLLM / SGLang`、`llama.cpp / LocalAI` 与 `自定义本地服务`，支持一键探测本机已加载模型列表，密钥项折叠为可选。
- **外部 MCP 客户端一键接入与 Skill 同步**：支持 **Claude Code、Codex、Cursor、Antigravity (App / IDE / agy CLI)、Windsurf、VS Code (Copilot)、OpenCode、Cline、Roo Code** 共 9 种客户端一键写入、端口/令牌一致性校验、批量同步与安全移除；桌面端 MCP 令牌经 `safeStorage` 持久化加密，重启无需重配；并支持一键安装/更新 `use-fairygui-maker` 全局 Agent Skill（含 `~/.gemini/config/skills` 等）。
- **可选外部 CLI 引擎适配器**：支持在右栏对话中直接驱动本机 **Claude Code CLI、Codex CLI、Antigravity CLI (`agy`)、OpenCode CLI、Cursor Agent CLI**（异步并行探测、令牌经环境变量零泄露传递、多轮会话续接、参考图附件传递、工具中文步骤归一化与单轮回退）。

所有 API Key 通过 Electron `safeStorage`（Windows DPAPI / macOS Keychain）加密落盘，绝不明文写入工程目录或日志。

### 4.2 框架选型对比与决策

| 候选方案 | 代表实现 | 评估结论 |
|---|---|---|
| **Vercel AI SDK + 自研薄编排层** | `ai` (v7.x) + `@ai-sdk/anthropic` / `openai` / `google` / `openai-compatible` | **✅ 首选**：原生支持 Node 22/24 与 **Zod v4**（与当前 `package.json` 零冲突）；内置 `ToolLoopAgent` / `streamText`、Hono SSE 流式输出及自定义 OpenAI-Compatible Provider；同时保留 100% 编排控制权（审批挂起、多模态降级、截图驱逐、画布联动） |
| **轻量 Agent Harness** | `@mariozechner/pi-ai` / `pi-agent-core` | 备选：轻量灵活，但 React 流式前后端胶水与 MCP 适配需自行维护更多样板代码 |
| **现成 Coding Agent SDK** | `@anthropic-ai/claude-agent-sdk` / `@opencode/sdk` | **❌ 不作默认引擎**：前者绑定 Claude 生态无法满足国内 BYOK/自定义中转，且两者内置 bash/文件读写工具容易绕过 OpenFairyGUI Backend 的 Revision 与 Save Grant 安全门禁（留待 Phase 3 作为 P2 可选外部引擎扩展） |
| **裸写多厂商原生 SDK Loop** | 手写 Anthropic / OpenAI / Gemini SDK 循环 | **❌ 不推荐**：流式事件归一、工具调用纠错、Prompt Caching 与多模态工具返回适配维护成本高 |

### 4.3 核心通信架构：MCP `InMemoryTransport` 直连

内置 Runner（`src/server/agent-runner.ts`）位于 `src/server/` 内，通过 `@modelcontextprotocol/sdk` 原生提供的 **`InMemoryTransport.createLinkedPair()`** 直接连接到现有 `createServer()`，无需重复注册工具，也不走本地 HTTP 暴露 Token：

```mermaid
flowchart LR
    UI["React 右栏对话面板"] <-->|"SSE 事件流 / REST"| Runner["src/server/agent-runner.ts (Vercel AI SDK)"]
    Runner <-->|"MCP Client <-> InMemoryTransport"| MCP["Maker McpServer (createServer)"]
    MCP --> Backend["OpenFairyGUI Backend + Save Grants"]
    MCP --> Broker["Render Session Broker (Viewer / Player)"]
    MCP --> Publish["Session Publisher & Visual Baselines"]
    Broker -.->|"工具完成即热刷新"| Stage["中央画布 / 多画板"]
```

此设计同时保证：**内置 Agent 与外部 Claude Code/Codex 共享完全唯一的工具契约与安全门禁**，且 `agent-runner.ts` 脱离 Electron 可直接复用 [scripts/agent-evals.ts](../scripts/agent-evals.ts) 评测不同 BYOK 模型在真实 FairyGUI 任务上的通过率。

### 4.4 五项 FairyGUI 专属工程实现细节

1. **Save Grant 挂起与自动恢复**
   - Runner 拦截 MCP 工具返回的 `save_approval_required`，不把冷冰冰的错误交回 LLM，而是将当前回合挂起为 `awaiting_approval`，向右栏推送内联审批卡（改动摘要 + `[批准保存]` / `[保存并发布验证]` / `[先不保存]`）。
   - 用户点击批准后，Electron 主进程直接授予一次性（或本会话）Save Grant，通知 Runner **原参数自动重放该次保存**并继续完成后续回复或发布验收。
2. **多模态画布截图「三档兼容降级」**
   - **档位 A（原生多模态工具结果）**：Anthropic / Gemini / OpenAI Responses API，直接将 `image/png` 附着在工具输出中供模型视觉自检。
   - **档位 B（OpenAI-Compatible 视觉桥接）**：针对不支持 `role: "tool"` 夹带图片的兼容视觉模型/中转站，工具仅返回文本摘要，Runner 紧跟注入一条内部 `user` 图片消息承载压缩画布截图。
   - **档位 C（纯文本模型兜底）**：关闭视觉开关或模型无视觉能力时，仅提供结构化 `observation.objectTree`、包围盒与校验诊断，并在 UI 提示切换视觉模型可提升排版质量。
3. **上下文瘦身与成本控制**
   - 发给模型的截图先经 `sharp` 限制分辨率（如最长边 `<= 1280px`）；对话历史中**仅保留最近 2–3 张原图**，更早轮次的截图在请求模型时自动替换为占位描述（右栏 UI 仍保留本地缩略图供人回看）。
   - 拼装**桌面端专用精简 System Prompt**（剥离 CLI/Token/浏览器授权等外部说明，动态注入当前工程、`@组件/@元素` 上下文与工程 UI 规范卡），按需暴露 `ui-authoring.md` 参考；对支持的模型显式启用 **Prompt Caching**。
4. **工具级实时驱动画布热刷新**
   - 不等待整轮文本回答结束：每当 `apply_transaction`、`open_session_preview` 或 `render_component_preview` 完成，即触发 Host 事件通知中央画布刷新当前组件与多画板快照，让用户实时看到 UI 变化过程。
5. **零数据库持久化与可扩展引擎接口**
   - 延续项目零数据库原则，对话记录、单轮 Checkpoint 与预览缩略图以 JSON/图片文件存放在 `--data-dir/chat-sessions/` 下。
   - 对 UI 层暴露统一抽象接口 `AgentEngine`（`kind: "builtin-api" | "external-cli"`），MVP 仅实现 `BuiltInApiEngine`，后续可平滑挂载 `ClaudeCodeCliEngine` / `CodexCliEngine` 而不改动前端交互层。

---

## 5. Phase 1 桌面端工程架构与改造清单

### 5.1 桌面壳选型：Electron（不选 Tauri）

- **渲染与视觉基线一致性**：Viewer/Player 依赖 LayaAir 3.3.10 WebGL/Canvas、`DecompressionStream` 与不透明源 iframe。Tauri 在 macOS 使用 WKWebView、Windows 使用 WebView2，会破坏跨平台 WebGL 表现和视觉回归像素一致性；Electron 固定 Chromium 彻底消除环境差异。
- **Node 生态零摩擦**：服务端全栈依赖 Node.js（`@openfairygui/backend`、Hono、MCP、`sharp`、`@resvg/resvg-js`），选用 **Electron v44/v45**（内置 Node 24 与 Chromium）无需维护 Rust + Node 双 Sidecar。

### 5.2 目录结构规划（同仓新增，不拆 Monorepo）

`electron` 与 `electron-builder` 仅放在 `devDependencies`，保持 `@openfairygui/fairygui-maker` npm 包精简纯净：

```text
FairyGUI-Maker/
├─ src/
│  ├─ server/                  # 核心 Host（保持零 Electron 依赖）
│  │  ├─ host.ts               # [改] 支持 webDist、动态工程根授权、桌面端保存审批钩子
│  │  ├─ backend-files.ts      # [改] 增加桌面端动态工程白名单校验，保留 dataDir 隔离
│  │  ├─ desktop-projects.ts   # [新] 统一打开本地工程服务（一步就绪 Viewer + Backend + 资产分析）
│  │  ├─ export-game.ts        # [新] 快捷导出 .fui 到游戏项目目录（基于 publishNode，保护 .meta）
│  │  └─ agent-runner.ts       # [Phase 2] 内置 BYOK Agent Runner（Vercel AI SDK + InMemoryTransport）
│  ├─ desktop/                 # [新] Electron 薄壳
│  │  ├─ main.ts               # 单实例锁、窗口管理、托管 startMakerHost、IPC 路由
│  │  ├─ preload.ts            # 最小安全 contextBridge API
│  │  ├─ electron-headless.ts  # 隐藏 BrowserWindow 实现 HeadlessBrowserInstance
│  │  ├─ secret-store.ts       # 基于 safeStorage 的 API Key 加密存取
│  │  └─ mcp-installer.ts      # 探测并一键写入 Claude Code / Codex / Cursor MCP 配置
│  ├─ web/                     # React 工作台
│  │  ├─ lib/desktop-bridge.ts # [新] 桌面能力桥接（原生目录选择 / 原生审批），保留浏览器降级
│  │  ├─ studio-layout.tsx     # [新] 欢迎启动页 + 三栏工作台骨架
│  │  └─ ...                   # 渐进复用 Viewer / Player / Visual Baselines / Asset Manager
│  └─ runtime/                 # 隔离 iframe 运行时（Phase 1 零改动，Phase 2 扩展 pick-mode）
├─ vite.desktop.config.ts      # [新] 打包 src/desktop/main.ts 与 preload.ts -> dist/desktop/
└─ electron-builder.yml        # [新] Windows NSIS + 绿色便携版打包配置
```

### 5.3 进程边界与两大核心痛点改造点

1. **窗口加载与隔离保持**
   - 主进程以 `app.getPath("userData")` 作为默认 `dataDir`（与任意用户工程目录天然物理隔离），内嵌启动 `startMakerHost`（优先端口 `3847`，冲突自动顺延动态端口）。
   - 主进程通过 `session.defaultSession.cookies.set(...)` 自动注入 Host HttpOnly Cookie，主窗口直接加载 `http://127.0.0.1:<port>/`——既避开自定义 `app://` 协议的 CORS/CSP 麻烦，又原封不动保留不透明源 iframe 沙箱。
   - `approvalToken` 仅保存在主进程内存中；用户在界面确认保存时经受控 IPC 通知主进程授权 `saveGrants`。
2. **动态工程目录授权（根治浏览器文件授权痛点）**
   - 改造 `src/server/host.ts` 中启动时写死 `allowedProjectRoots: [process.cwd()]` 的限制，改为支持由桌面主进程在用户通过系统原生目录选择器选定 `.fairy` 目录后动态注册授权根，并统一经过 `src/server/backend-files.ts` 的真实路径与 `dataDir` 重叠防护检查。
   - 通过 `src/server/desktop-projects.ts` 一次性完成 `.fairy` 校验、Backend 会话打开与 Viewer 预览源绑定，桌面模式下完全跳过 `showDirectoryPicker` 与 IndexedDB 目录句柄。
3. **内置隐藏渲染窗（根治无头浏览器痛点）**
   - `src/desktop/electron-headless.ts` 实现 [src/server/headless-browser.ts](../src/server/headless-browser.ts) 中既有的 `HeadlessBrowserInstance` 契约，并直接通过 `StartMakerHostOptions.headless.launchBrowser` 注入 `startMakerHost`。
   - 桌面安装包打包时排除 `playwright-core`，零外部浏览器依赖。

### 5.4 Phase 1 分步改造清单

- **Step 1.1：Electron 最小骨架 + 打包冒烟（风险前置）**
  - [x] 新增 `vite.desktop.config.ts`、`electron-builder.yml` 及 `dev:desktop` / `build:desktop` / `package:win` 脚本。
  - [x] 为 `StartMakerHostOptions` 增加 `webDist?: string`，适配 Electron 打包后的静态资源路径。
  - [x] 尽早打出一版 Windows 便携包冒烟，验证内嵌 Host、LayaAir WebGL 画布、以及 `sharp` / `@resvg/resvg-js` 在打包产物中正常运行。
- **Step 1.2：根治两大痛点（原生选工程 + 隐藏渲染窗 + 原生审批）**
  - [x] 改造 `host.ts` 与 `backend-files.ts` 支持动态授权工程根目录，新增 `src/server/desktop-projects.ts` 统一工程打开流与最近工程记录。
  - [x] 实现 `src/desktop/electron-headless.ts` 替换外部 Chrome/Edge 探测，跑通离屏 Viewer/Player 渲染与截图闭环。
  - [x] 实现主进程 IPC 桥接 Save Grant，桌面端点击按钮直接放行普通保存或单次确认。
- **Step 1.3：主界面重构为「启动页 + 三栏工作台」+ P2 外部 MCP 一键接入**
  - [x] 实现极简欢迎启动页（原生选目录、拖拽 `.fairy` 目录、最近工程卡片）。
  - [x] 落地 `src/web/desktop-studio.tsx` 三栏工作台（顶栏变更状态胶囊、左栏组件/图层/体检、中央统一画布、右栏审批与外部 Agent 活动侧栏并预留 Phase 2 对话位）。
  - [x] 实现 `src/desktop/mcp-installer.ts`，支持一键探测并写入 Claude Code / Codex / Cursor MCP 配置。
- **Step 1.4：两项高频设计师基础能力落地**
  - [x] 实现 `src/server/export-game.ts`（快捷导出 `.fui` 到游戏项目目录，支持 Export Profile、仅导出改动包、保护 `.meta`）。
  - [x] 实现批量拖入切图入库（SHA-256 跨包查重 + 同名替换保留 ID 与尺寸变化预警）。

### 5.5 提前标红的 4 个 Electron 实战暗坑

1. **pnpm 软链接与 `electron-builder` 打包冲突**：打包前先用 `pnpm deploy --prod <stagingDir>` 生成干净的扁平生产依赖目录，再交给 `electron-builder` 封装，避免漏打依赖或软链接异常。
2. **`sharp` 与 `@resvg/resvg-js` 的 `asarUnpack`**：两者虽为 N-API 预编译包，但 `.node` 原生库不能从 `.asar` 内直接加载，必须在 `electron-builder.yml` 中将 `@img/**`、`sharp/**`、`@resvg/**` 配入 `asarUnpack`。
3. **隐藏渲染窗必须关闭后台节流**：`BrowserWindow({ show: false })` 默认启用后台节流会导致 LayaAir `requestAnimationFrame` 暂停与渲染超时，必须显式设置 `webPreferences.backgroundThrottling: false`。
4. **单实例锁防 `dataDir` 并发冲突**：一个 `dataDir` 仅允许单个 Host 写入，主进程必须使用 `app.requestSingleInstanceLock()`，重复启动时唤醒已有窗口而非拉起第二个争抢实例。

---

## 6. 阶段路线图总览

| 阶段 | 核心交付 | 覆盖用户 | 验收标准 |
|---|---|---|---|
| **Phase 1：桌面工作台骨架（✅ 已完成）** | Electron 薄壳（首发 Windows 安装包/便携版）、原生选工程、隐藏渲染窗替换 Playwright、三栏画布工作台、一键外部 MCP、快捷导出 `.fui`、批量拖入切图 | P2 立即可用；P1 可预览、导图与导出 | 零 Node/零浏览器依赖双击启动；完整跑通外部 Agent 改工程 → 画布自动刷新 → 一键审批 → 发布验收 → 导出游戏目录；既有 `pnpm test` / `pnpm eval:agent` 全绿 |
| **Phase 2：内置 AI 协作闭环（✅ 已完成，MVP 对外展示版）** | `src/server/agent-runner.ts`（Vercel AI SDK + `InMemoryTransport` + BYOK 设置与加密存储）、右栏流式对话与内联审批卡、画布 `🎯 选元素`（iframe `pick-mode`）、多画板平铺（状态矩阵 + 多分辨率矩阵）、半透明参考图叠加 | **P1 游戏 UI 设计师/策划正式可用** | 设计师仅填 API Key 即可跑通「导入切图/贴参考图 → AI 修改草稿 → 多状态/多分辨率平铺验收 → 保存并导出到游戏工程」全闭环 |
| **Phase 3：日常生产打磨（✅ 已完成）** | 极简属性急救微调（方向键移 1px）、多语言/大数值溢出压力测试与安全区辅助框、工程 UI 规范卡（`DESIGN.md` 理念）、对话单轮回退（Checkpoint）、自由多组件拼板与多点批注、可选外部 CLI 引擎适配器（Claude Code / Codex CLI）、macOS 打包公证配置与版本更新检查 | P1 & P2 深度日常使用 | 覆盖高频微调与多轮迭代防呆场景，形成完整对外分发与版本升级闭环 |
