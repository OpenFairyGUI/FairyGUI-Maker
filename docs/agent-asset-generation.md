# Agent UI 素材生成能力架构设计方案

> **文档状态：Phase A 与 Phase B 均已实现并验证**
> 本文沉淀 FairyGUI Maker 为 Agent 补充 UI 原材料生成能力的产品边界、双轨生产架构、统一暂存区（`GeneratedAssetStore`）、「全自动 / 先选再入」双模式交互、生图 Provider 接入与分阶段实施计划。底层工程边界继续遵循 [产品定位与技术架构](./architecture.md) 与 [桌面端产品与架构设计方案](./desktop.md)。

---

## 1. 背景、定位与边界

### 1.1 核心驱动场景

当前 FairyGUI Maker 已打通「已有切图 / PSD·Figma 交接包 → Agent 拼装 → 实时预览 → 发布验收 → 导出 `.fui`」的完整链路，但在面向 **Desktop 早期演示、独立开发者与游戏策划“一句话从 0 生成好看的游戏 UI”** 场景时，仍存在原材料缺口：

- 空工程或新活动界面缺乏通用切图时，Agent 只能使用 FairyGUI 基础 `GGraph` 拼接几何白盒，视觉表现力不足；
- 改版过程中临时缺少 1–2 个局部图标、角标或活动头图时，流程被迫中断等待美术切图。

### 1.2 定位与明确非目标

- **目标定位**：初期主要服务 **高保真原型 / 占位切图 / 活动 Banner 与背景图 / 简单道具与功能图标**，并确保与既有工程资产的**无损替换闭环**（后续美术产出正式精稿后，通过 `slice-import` 同名替换保护一键保留原 `resourceId` 更新像素，零破坏既有组件结构与布局）。
- **明确非目标**：
  - 不追求替代专业 UI 美术直接产出复杂雕花九宫格终稿或重度统一画风的整套商业皮肤；
  - 不在 Electron 安装包中捆绑数百 MB 的本地深度学习抠图模型；
  - 不绕过 OpenFairyGUI Backend 的未保存草稿、Revision 校验与 Save Grant 安全门禁——**生成素材绝不直接写入用户磁盘工程目录**；
  - 不违反 `ui-authoring` 与工程 UI 规范卡（`ProjectUiSpec`）的「复用优先」原则：工程中已有可用通用包组件或切图时必须优先复用，仅在确缺素材或用户明确要求生成时调用生图。

---

## 2. 双轨素材生产策略

游戏 UI 原材料按结构属性拆为两条互补轨道，避免用昂贵且不可控的文生图模型硬画需要精确对称和九宫格拉伸的几何控件：

| 轨道 | 工具名 | 适用素材 | 技术实现 | 特点与成本 |
|---|---|---|---|---|
| **轨道 A：矢量光栅化（Phase A）** | `generate_svg_asset` | 弹窗底板、按钮三态底框、卡片容器、进度条槽、分割线、角标、简洁扁平/科幻图标 | 受约束 SVG 安全清洗 → `@resvg/resvg-js` 光栅化 → `sharp` 规整 → `detectScale9GridFromRgba` 自动九宫格探测 | **零额外 API Key**、毫秒级出图、天然真透明通道、像素精准、跨所有 LLM（含 Anthropic / DeepSeek / 本地 Ollama）与外部 MCP 客户端通用 |
| **轨道 B：AI 位图生图（Phase B）** | `generate_image_asset` | 活动 Banner、弹窗氛围头图、卡池/页面背景、宝箱/金币/徽章等拟物或手绘图标 | 独立图像 Provider（OpenAI Images / Google Gemini Image / OpenAI-Compatible）→ 轻量后处理（尺寸规整 / 透明底兜底 / trim） | 补齐矢量难以表达的插画与质感；1 张活动弹窗通常只需 2–3 张 AI 位图搭配若干 SVG 控件底板即可达到高演示质感 |

---

## 3. 总体架构：统一暂存区驱动双模式

「全自动入包」与「先选再入」共享完全同一套服务端暂存区 `GeneratedAssetStore`（存放在 Maker 私有 `dataDir/generated-assets/`，与 `DesignHandoffStore` 保持同等隔离）与 `applySliceImport` 入草稿通道，区别仅在于**是否挂起内置 Agent 回合等待用户在右栏确认**：

```mermaid
flowchart LR
    Agent["Agent 请求生成素材 (SVG / AI位图)"] --> Pipe["安全校验 + 渲染/生图 + sharp后处理 + 九宫格探测"]
    Pipe --> Store["私有暂存区 GeneratedAssetStore (dataDir/generated-assets)"]
    Store --> Mode{"入包模式 (用户可切)"}
    Mode -->|"全自动入包"| Import["applySliceImport 写入未保存草稿 (/ai_generated/)"]
    Mode -->|"先选再入 (挂起回合)"| Card["右栏对话流内联确认卡 (预览 / 单张重抽 / 勾选)"]
    Card -->|"确认采用"| Import
    Import --> Compose["Agent 获稳定 resourceId 拼装 UI 并热刷新画布"]
    Compose --> Micro["微检视器原地重生成 或 美术同名拖入无损替换"]
```

### 3.1 私有暂存区模型（`GeneratedAssetMeta`）

每条生成记录原子落盘于 `<dataDir>/generated-assets/<assetId>/`（`meta.json` + `asset.png` + 可选 `source.svg`），保留上限（默认最近 200 条）自动按时间淘汰旧记录，避免 `dataDir` 无限增长：

- `assetId`: `gen_<12位随机hex>`
- `batchId?`: 批量生图时的批次标识（供 Phase B 内联确认卡聚合展示）
- `sourceKind`: `"svg-raster" | "ai-bitmap"`
- `category`: `"panel" | "button" | "icon" | "banner" | "background" | "decoration" | "other"`
- `name`: 规范化后的安全 `.png` 文件名
- `folderPath`: 目标包内虚拟目录，默认 `"/ai_generated/"`（与工程正式美术目录隔离）
- `width` / `height` / `byteLength` / `sha256` / `hasAlpha`
- `suggestedScale9Grid` / `appliedScale9Grid`: `[x, y, width, height] | null`
- `description?` / `prompt?` / `svgSource?` / `provider?` / `model?`: 溯源元数据（支撑微检视器「🔄 重生成此图」）
- `status`: `"staged" | "imported" | "discarded"`
- `importedTarget?`: `{ packageId, resourceId, name, path, action: "added" | "replaced" | "reused" }`

### 3.2 安全边界与工程护栏

1. **只读模式严格禁用**：`viewOnly` 模式下不注册任何素材生成或导入工具。
2. **SVG 安全清洗（防 XSS / SSRF / 本地文件读取 / DoS）**：
   - SVG 源码体积上限 `128 KiB`，必须包含有效根 `<svg>` 标签；
   - 拒绝 `<script>`、`<foreignObject>`、内联事件属性（`on*=`）、`javascript:` 协议，以及任何指向 `http://` / `https://` / `file://` / `data:`（除安全内联颜色外禁止外部图片嵌入）的 `href` / `xlink:href` / `url(...)`（允许 `#id` 内部渐变/滤镜/裁剪引用）；
   - `@resvg/resvg-js` 禁用系统字体扫描（`loadSystemFonts: false`），避免跨机器漂移和耗时抖动。
3. **像素尺寸与配额限制**：
   - 输出宽高限定 `16..2048 px`，单张 PNG 上限遵循 `slice-import` 约束（`<= 16 MiB`）；
   - Phase B 内置单轮 AI 位图生图默认配额上限（默认最多 6 张/轮，设置可调），防止模型循环失控消耗额度。
4. **草稿隔离与可回退**：
   - 写入工程一律经 `applySliceImport` 执行 `openfairygui_backend` 内存事务，不触碰磁盘 `.fairy` 文件；
   - 自动继承桌面端「单轮 Checkpoint 回退」「丢弃草稿零污染」与「Save Grant 审批落盘」。

---

## 4. MCP 工具契约与 Desktop Host 接口

### 4.1 Phase A 工具（本阶段落地）

#### `generate_svg_asset`
- **用途**：将受约束 SVG 光栅化为真透明 PNG，自动规整尺寸与探测九宫格，记录于 `GeneratedAssetStore`，默认直接写入目标包未保存草稿（或通过 `stageOnly: true` 仅暂存）。
- **核心入参**：
  - `sessionId`、`expectedRevision`、`packageId`（当 `stageOnly: true` 时可选）
  - `name`（自动规范为 `.png`）、`svg`、`width`（16–2048）、`height`（16–2048）
  - `category`（默认 `"other"`；`panel`/`button` 默认自动探测九宫格）
  - `folderPath`（默认 `"/ai_generated/"`）
  - `description?`（用途与视觉摘要，记录元数据）
  - `scale9`: `"auto" | "none" | [x, y, w, h]`（可选）
  - `trimTransparent`: `boolean`（默认 `false`，图标需要紧凑边界时可开启）
  - `conflictPolicy`: `"replace" | "reuse-exact" | "rename"`（默认 `"replace"`，方便同名迭代并保留 `resourceId`）
  - `stageOnly`: `boolean`（默认 `false`）
- **返回**：
  - `structuredContent`: `{ ok, assetId, status, action, revision?, packageId?, resourceId?, name, path, width, height, sha256, hasAlpha, suggestedScale9Grid, appliedScale9Grid, reusedFrom? }`
  - `content`: JSON 文本 + 生成的 `image/png` 预览（供支持视觉的模型自检边缘与九宫格效果）。

#### `import_generated_assets`
- **用途**：将私有暂存区中已生成（`staged`）的一批 `assetId` 按指定冲突策略与九宫格配置批量写入未保存草稿。供外部客户端分步确认或 Phase B 内联确认卡底层复用。

### 4.2 Phase B 工具、外部 MCP 协同与双模式挂起协议

#### `import_image_assets`（面向自带生图能力的外部 Agent，如 Antigravity / `agy`）
- **用途**：允许自带生图能力（如 `image-generator` / Nano Banana）的外部 Agent 将本地生成的 1–10 张 PNG/JPG/WebP 图片经 Maker 统一工程化后处理（`sharp` 解码校验 + 精准尺寸规整 + 轻量洪泛去背 + `trim` + 自动九宫格探测 + 登记 `GeneratedAssetStore` 溯源）安全导入 `/ai_generated/` 未保存草稿。
- **安全边界**：`viewOnly` 模式不注册；拒绝非图像文件、超大文件（>16 MiB）以及读取 Maker 私有数据目录（`assertNotPrivateMakerPath`），仅输出重新编码的干净 PNG 到内存会话。

#### `generate_image_asset`（内置双模式 + 外部 `/mcp` 热同步）
- **内置 Agent（`agent-runner.ts`）**：仅当启用图像生成时动态注册，支持单轮配额护栏与 `auto` / `confirm`（右栏内联确认卡 + 单张重抽）双模式。
- **外部 `/mcp` 客户端（Claude Code / Codex / Cursor 等）**：通过 `host.desktop.setHostImageGenConfig` 实时热同步桌面端「设置 → 图像生成」的配置（含 `safeStorage` 解密后的内存态密钥，无需重启桌面端或重连 MCP）。若桌面端未配置则直接返回友好错误指引优先使用宿主生图 + `import_image_assets` 或前往设置页开启。
- **支持批量请求**：接收 `items: Array<{ name, prompt, category, width, height, transparent?, scale9?, folderPath? }>`（单次 1–6 张），鼓励 Agent 一次提交本页所需全部位图，减少「先选再入」模式下的打断次数。
- **双模式流转**：
  - **全自动入包（`auto`）**：生成并后处理完成后直接经 `importAssetsToSession` 写入未保存草稿，返回全部 `resourceId` 与缩略图，Agent 立刻继续拼装并热刷新画布。
  - **先选再入（`confirm`）**：工具先将批次资产落入暂存区（`status: "staged"`），`DesktopAgentService` 复用与 `save_approval_required` 相同的挂起/唤醒机制，通过 SSE 推送 `asset-approval-required` 事件在**右栏对话流中渲染内联确认卡**。用户可在卡片内：
    - 预览每张缩略图（带棋盘格透明背景预览）、尺寸与建议九宫格；
    - 勾选/取消采用某张图；
    - 对不满意的单张图微调提示词并点击「重抽」（仅刷新该项暂存图，不重启整个回合）；
    - 点击「采用已选并继续」或「跳过素材继续」唤醒 Agent 回合。
- **用户开关位置**：
  - 右栏对话输入框工具条提供轻量模式切换胶囊：`素材入包: 自动 / 先选再入`（默认 SVG 始终直入，开关主要控制 AI 位图；可在设置中改为对 SVG 也生效）。

### 4.3 Desktop Host 扩展接口（`host.desktop.*`）

核心服务全部留在 `src/server/`，Electron 仅经 IPC 转发：
- Phase A：`listGeneratedAssets`、`getGeneratedAsset`、`getGeneratedAssetImage`、`deleteGeneratedAsset`、`importGeneratedAssets`
- Phase B：`getImageGenConfig` / `saveImageGenConfig`、`testImageGenConnection`、`resolveAssetApproval`、`regenerateGeneratedAsset`（直接触发重绘并按 `replace` 策略原地替换包内同 `resourceId` 像素）

---

## 5. Phase B 生图 Provider 与透明底后处理方案

### 5.1 首期 3 类 Provider（与主对话模型解耦）

密钥沿用 [DesktopSecretStore](../src/desktop/secret-store.ts)（Windows DPAPI / macOS Keychain），设置页提供独立的「图像生成」配置区块，并支持**「沿用主对话模型 API Key」**一键复用：

1. **OpenAI Images**：支持 `gpt-image-1` / `gpt-image-1-mini` / 自定义模型名，支持原生 `background: "transparent"` 与透明 PNG 输出（图标类首选）。
2. **Google Gemini Image / Imagen**：复用 `@ai-sdk/google` 生态，支持 Gemini 原生图像输出（及可选参考图输入做风格对齐）与高速生成，适合 Banner/头图/插画与道具图标。
3. **OpenAI-Compatible Images API（`/v1/images/generations`）**：一套标准兼容协议覆盖 OpenRouter、NewAPI、OneAPI、阿里百炼、火山方舟、智谱及企业内网生图网关。

*(后续 Phase C 可通过统一 `ImageGenerationProvider` 接口扩展本地 ComfyUI Workflow 或自定义 HTTP/MCP 资产源。)*

### 5.2 轻量透明底后处理（零重型模型依赖）

- 若 Provider 原生支持真透明（如 OpenAI `background: "transparent"`），直接使用返回的 Alpha 通道，再经 `sharp` 规整尺寸与可选 `trim`。
- 若 Provider 仅输出不透明 RGB 图且请求用途为需要透明底的 `icon` / `decoration`：
  - 系统自动在提示词尾部追加隔离约束（如单色纯白/纯黑均匀背景、主体居中且无边缘投影裁切）；
  - 后端利用 `sharp` 采样四角背景色，执行**边缘连通洪泛去背（color-key flood-fill）+ 1px 羽化去杂边 + 自动 trim**，保证零安装包体积膨胀的同时满足原型与简单图标的透明贴合需求。
- `banner` / `background` 类素材天然不需要透明底，直接按目标比例裁切/缩放至精准目标尺寸。

---

## 6. 分阶段实施与验收清单

### Phase A：统一暂存区 + SVG 矢量切图闭环（已完成）
- [x] 新增 [src/server/generated-assets.ts](../src/server/generated-assets.ts)：实现 `GeneratedAssetStore`（原子落盘、LRU 清理）、SVG 安全校验器、`@resvg/resvg-js` + `sharp` 光栅化与自动九宫格探测、`importAssetsToSession` 以及 MCP 工具 `generate_svg_asset` / `import_generated_assets`。
- [x] 接入 [src/server/host.ts](../src/server/host.ts)：初始化 `GeneratedAssetStore`，在 `createMcpServer` 中注册工具，并在 `host.desktop` 暴露查询/读取/导入/删除接口。
- [x] 接入 [src/agent-catalog.ts](../src/agent-catalog.ts) 与 [src/server/agent-runner.ts](../src/server/agent-runner.ts)：补充工具中文标签、画布热刷新同步（`session-updated`）以及桌面端 System Prompt 中的「复用优先 + 缺图用 `generate_svg_asset`」指引。
- [x] 更新 [.agents/skills/use-fairygui-maker/SKILL.md](../.agents/skills/use-fairygui-maker/SKILL.md) 简明说明 `generate_svg_asset` 的适用边界。
- [x] 新增单元与端到端测试 [test/generated-assets.test.ts](../test/generated-assets.test.ts)：覆盖 SVG 安全拦截（脚本/外链/超大）、光栅化尺寸精度、自动九宫格识别、同名替换保留 `resourceId`、`stageOnly` + `import_generated_assets` 流程、内置 Agent E2E 从空工程生成底板与图标并组装组件（且丢弃草稿零残留）。

### Phase B：AI 位图生图 + 双模式内联确认卡 + 原地重抽（已完成）
- [x] 新增 [src/server/image-providers.ts](../src/server/image-providers.ts)：实现 OpenAI Images、Google Gemini Image / Imagen、OpenAI-Compatible 三类 Provider 适配、0 费用连通性测试与轻量边缘洪泛去背后处理。
- [x] 扩展 [src/server/generated-assets.ts](../src/server/generated-assets.ts) 与 [src/server/agent-runner.ts](../src/server/agent-runner.ts)：注册 `generate_image_asset`（批量）、增加单轮生图配额保护、实现 `auto` / `confirm` 双模式与 `asset-approval-required` / `asset-approval-updated` 挂起唤醒及单张重抽。
- [x] 扩展 [src/desktop/ipc-contract.ts](../src/desktop/ipc-contract.ts)、[src/desktop/main.ts](../src/desktop/main.ts) 与 [src/desktop/preload.ts](../src/desktop/preload.ts)：透传图像生成配置（密钥仅存 `safeStorage`，支持一键沿用主对话模型密钥）、审批决策、确认卡重抽与原地重生成接口。
- [x] 扩展前端 UI：
  - [src/web/components/desktop-dialogs.tsx](../src/web/components/desktop-dialogs.tsx)：设置页新增「图像生成」页签（支持沿用主模型 Key + 0 费用连通性测试 + 默认入包模式 + 单轮配额）；
  - [src/web/components/desktop-chat-panel.tsx](../src/web/components/desktop-chat-panel.tsx)：输入框工具条新增「自动入包 / 先选再入」模式切换胶囊 + 对话流内联「待选素材确认卡」（透明棋盘格预览、勾选、改词重抽）；
  - [src/web/components/desktop-micro-inspector.tsx](../src/web/components/desktop-micro-inspector.tsx) 与 [src/web/desktop-studio.tsx](../src/web/desktop-studio.tsx)：对图片节点反查生成溯源并提供「🔄 重生成此图 / 原地替换（保留 resourceId）」。
- [x] 补充测试 [test/image-providers.test.ts](../test/image-providers.test.ts)：覆盖边缘洪泛去背、三类 Provider 协议与连通性、双模式流转、单轮配额拦截、确认卡单张重抽与微检视器原地重生成替换。
