# FairyGUI Maker 设计源解析插件与 Design Hand-off 架构与协议规范

> **文档状态：设计基线（架构与协议规范 v1，待按阶段实施）**
> 本文定义 FairyGUI Maker 桌面端内置/可扩展的「设计源解析插件体系（Design Source Importer Plugins）」、PSD 离线合成引擎技术选型与保真边界、Figma 双模式解析规格，以及面向内置 Agent 与外部 MCP 的「Design Hand-off」消费协议。既有底座约束继续以 [产品定位与技术架构](./architecture.md)、[桌面端设计方案](./desktop.md)、[Maker Import Bundle v1](./maker-import-bundle-v1.md)、[ImportDocument v1](./import-document-v1.md) 与 [导入语义与视觉保真](./import-fidelity.md) 为准。

---

## 1. 背景、定位与架构红线

### 1.1 为什么采用「桌面端内置解析插件 + Design Hand-off」

游戏研发团队的 UI 生产中，高保真设计稿通常在 **Photoshop (`.psd`)** 与 **Figma (`.fig` / 云端链接)** 之间并存。项目既有的 `src/design-import/` 链路面向“整稿离线编译生成全新 `.fairy` 工程”，而桌面端 [slice-import.ts](../src/server/slice-import.ts) 面向“人工手切散图入库”。两者之间存在明显断层：

1. **不做外部 PS/Figma 宿主插件作为主路径**：真实游戏团队中，策划与程序经常直接接收美术发来的 `.psd`/`.fig` 文件，本机往往未安装 Photoshop 或没有 Figma 编辑席位；外部宿主插件还面临 PS 老版本（CC 2019–2022）不兼容 UXP、Figma 插件审核分发、本地端口/CORS/防火墙摩擦等问题。
2. **不把设计稿直接机械编译进已有大工程**：生产中 90% 的高频需求是**在已有大型 `.fairy` 工程里增量拼装新页面/活动弹窗**。传统确定性一键导入器会把本应复用 `Common` 通用包的按钮、关闭叉号、底框重复导成散图，并产出缺乏 `Controller`、`GList`、`Relations` 的死板图层树，导致工程污染、返工成本极高。
3. **为什么要插件化（且官方核心内置）**：大体积 `.psd`（几 MB 至数百 MB）与 `.fig` 解析涉及重型渲染依赖和峰值内存风险。将解析器抽象为**独立子进程插件**，既能让官方 `psd-importer` 与 `figma-importer` 默认随桌面包内置（内网/断网开箱即用），又能实现崩溃隔离、内存用完即回收、按源独立更新，并向第三方或企业内部开放同一套协议扩展（MasterGo、Pixso、Sketch、公司自研格式、可选 PSB 插件等）。

### 1.2 核心场景优先级

| 优先级 | 目标场景 | 消费端 | 核心交付形态 |
|---|---|---|---|
| **P1（第一优先）** | **已有大型 `.fairy` 工程增量拼页**（复用 `Common` 通用包与工程 UI 规范卡） | **桌面端内置 Agent**（右栏对话框 + 画布参考层） | 拖入 `.psd`/`.fig` → 预检选画板 → 挂起至 Hand-off 暂存区 → Agent 读精确结构与整页真图 → 按需导入专属切图 → 复用 `Common` 拼组件并视觉自检 |
| **P2（第二优先）** | 外部 Coding Agent 驱动增量拼页 | **CLI / MCP**（Claude Code / Codex / Cursor 等） | 复用完全相同的 `src/server/` Hand-off 工具集，零重复契约 |
| **P3（后续演进）** | 全新项目整稿导入后由 Agent 二次重构 | 现有 `design-import` 编译器 + 桌面端内置 Agent | 插件输出的底层 Bundle 100% 兼容 `Maker Import Bundle v1`，可直接进入既有编译链路生成初始工程，再由 Agent 抽离组件与补全交互 |

### 1.3 架构红线

1. **核心与插件零 Electron 依赖**：插件运行于独立 Node 子进程，不依赖 Electron 隐藏渲染窗执行批处理合成；桌面端内置 Agent、外部 MCP、纯 Node CLI 与 `pnpm eval:agent` 评测共享同一套解析与消费内核。
2. **不发明第二套设计中间模型**：插件底层产物必须严格遵循既有的 [Maker Import Bundle v1](./maker-import-bundle-v1.md) 与 [ImportDocument v1](./import-document-v1.md)；Hand-off 所需的参考图与辅助元数据作为外层侧车文件附着，不修改或破坏 Bundle v1 校验器。
3. **工程零污染与按需入库**：设计稿提取后先进入 `--data-dir/design-handoffs/` 只读暂存区，**绝不自动向 `.fairy` 工程写入任何切图**；只有 Agent 调用 `import_handoff_assets`（底层复用 `slice-import.ts`）进入当前未保存 Backend 会话，且工程落盘继续受 Revision 与 Save Grant 安全门禁保护。
4. **进程隔离与资源硬预算**：所有解析与离屏合成在独立子进程内完成，执行文件体积、解码像素、超时与路径边界校验；解析异常或 OOM 不影响桌面主进程及当前未保存草稿，提取结束后子进程退出彻底回收内存。
5. **官方内置开箱即用 + 开放扩展一致**：内置插件与外部安装插件走同一套 `DesignSourcePlugin v1` 协议；外部插件默认隔离且需用户显式启用。
6. **诚实保真与工程化兜底**：绝不伪造离线渲染完美性；逐图层显式标注 `fidelity` 等级，并为超出离线能力边界的极端特效提供明确兜底操作（复用 `Common`、组级合并烘焙、从整页参考图反抠、单图替换）。

---

## 2. 总体架构与端到端数据流

```mermaid
flowchart LR
    Src["设计源输入<br/>.psd / .fig / Figma URL / 第三方格式"] --> Reg["Plugin Host Manager<br/>(src/design-plugins/)"]

    subgraph Worker["独立 Node 子进程 (进程与内存隔离)"]
        P1["@maker-plugin/psd-importer<br/>(默认内置)"]
        P2["@maker-plugin/figma-importer<br/>(默认内置)"]
        P3["第三方/企业外部插件<br/>(--data-dir/plugins/)"]
    end

    Reg -->|"Stage 1: inspect (轻扫描)<br/>Stage 2: extract (按需烘焙)"| Worker
    Worker -->|"输出 Design Hand-off Pack v1<br/>(Bundle v1 + reference.png + handoff-meta.json)"| Store["DesignHandoffStore<br/>(--data-dir/design-handoffs/)"]

    Store --> UI["桌面端预检抽屉 & 右栏对话卡"]
    Store -.->|"自动挂载"| Onion["中央画布半透明参考层"]
    Store -.->|"P3: 整稿编译复用"| LegacyImport["既有 design-import 编译器"]

    UI --> Runner["内置 Agent Runner<br/>(InMemoryTransport)"]
    Ext["外部 Agent (P2)<br/>Claude Code / Codex"] --> MCP["Maker McpServer (/mcp)"]
    Runner --> MCP

    MCP --> T1["inspect_design_handoff<br/>(精简结构树 + 坐标/文案 + 参考图)"]
    MCP --> T2["import_handoff_assets<br/>(委托 slice-import 按需入库)"]
    MCP --> T3["openfairygui_backend_*<br/>(复用 Common 组件搭建 UI)"]
    T3 --> Preview["Viewer 实时预览 vs reference.png 自检"]
```

核心分层职责如下：

- **`src/design-plugins/`（插件宿主与官方内置插件）**：负责插件发现、清单校验、子进程拉起与熔断管理、以及 `psd-importer` / `figma-importer` 两个内置实现。
- **`src/server/design-handoff.ts`（`DesignHandoffStore`）**：负责管理暂存设计交付包（验证完整性、生成面向 LLM 的压缩结构投影、跨包 SHA-256 查重线索、LRU 清理），并在 `McpServer` 注册统一工具。
- **`src/server/slice-import.ts`（既有增量切图入库内核）**：被 `import_handoff_assets` 直接复用，保证同一套图片尺寸探测、九宫格配置、SHA-256 查重与未保存会话 `addResource` 事务逻辑。
- **`src/web/`（桌面预检与对话联动）**：提供轻量设计稿选区与预检抽屉、右栏设计稿上下文胶囊、以及一键同步 `reference.png` 到画布参考层。

---

## 3. 设计源解析插件协议 v1（`DesignSourcePlugin v1`）

### 3.1 插件清单 `plugin.json`

每个内置或外部解析插件是一个独立目录，根目录包含严格校验的 `plugin.json`：

```json
{
  "schemaVersion": 1,
  "id": "maker.builtin.psd",
  "name": "Photoshop (PSD) Importer",
  "version": "1.0.0",
  "kind": "builtin",
  "runtime": "node-child-process",
  "entry": "./dist/worker.mjs",
  "inputs": {
    "extensions": [".psd"],
    "urlPatterns": []
  },
  "capabilities": {
    "boardSelection": true,
    "groupMergeOverride": true,
    "cropFromReference": true,
    "autoScale9Detect": true,
    "offlineCapable": true
  },
  "requiredSecrets": [],
  "limits": {
    "maxInputBytes": 536870912,
    "inspectTimeoutMs": 30000,
    "extractTimeoutMs": 120000
  }
}
```

字段约束：

- `id`：匹配 `/^[a-z0-9][a-z0-9._-]{2,63}$/`，全宿主唯一；`maker.builtin.*` 前缀仅允许内置插件使用。
- `entry`：必须为插件目录内的安全相对路径（经 `realpath` 校验，禁止路径穿越与越界软链接）。
- `inputs.extensions`：小写带点扩展名数组（如 `[".psd"]`、`[".fig"]`）；`inputs.urlPatterns`：可选受控主机前缀列表（如 `["https://www.figma.com/file/", "https://www.figma.com/design/"]`）。
- `requiredSecrets`：声明式凭据键列表（如 `["plugin.figma.pat"]`）。宿主仅在用户已授权配置该密钥时，通过受控请求载荷注入对应插件子进程，**禁止外部插件读取宿主 `env` 中的 Maker Token、Approval Token 或任意 BYOK API Key**。

### 3.2 发现、加载与信任边界

1. **扫描路径**：
   - 内置目录：`<appResources>/design-plugins/`（开发态为 `dist-plugins/`），默认启用。
   - 用户扩展目录：`<dataDir>/plugins/`，仅识别符合 `plugin.json` v1 校验的目录；**新增外部插件默认处于未启用状态**，须由用户在桌面端「设置 → 设计源插件」显式开启后才允许执行。
2. **环境隔离**：
   - 子进程通过 `child_process.spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "pipe"], env: minimalEnv })` 拉起（Electron 打包态设置 `ELECTRON_RUN_AS_NODE=1`）。
   - `minimalEnv` 仅保留系统最小路径与区域变量，**彻底剥离**主进程环境变量中的所有密钥与服务令牌。
3. **写盘隔离**：
   - `inspect` 阶段插件只允许向 Host 分配的 `previewDir` 写入缩略/参考预览图；
   - `extract` 阶段插件只允许向 Host 分配的独占 `outDir` 写入产物；
   - 完成后由 Host 对 `outDir` 做路径边界、SHA-256、文件总字节与 `Maker Import Bundle v1` 严格验收，通过后才原子提交进 `DesignHandoffStore`。

### 3.3 子进程通信协议（NDJSON over `stdio`）

宿主与插件子进程通过 `stdin/stdout` 逐行交换 UTF-8 JSON（NDJSON）；`stderr` 仅用于结构化诊断日志并按上限截断。所有请求带唯一 `requestId`；宿主可通过 `plugin.cancel` 或超时 `SIGTERM` → `SIGKILL` 强制中止任务。

#### 方法 1：`plugin.health`

检测插件版本、原生依赖就绪状态（如 `@napi-rs/canvas` 是否加载成功）与可用输入模式。

#### 方法 2：`plugin.inspect`（第一阶段：低内存轻扫描）

用于桌面端秒级展示画板列表、整页参考预览与保真告警，**不解码全部单层切图字节**。

请求示例：

```json
{
  "requestId": "req-01",
  "method": "plugin.inspect",
  "params": {
    "source": { "kind": "file", "path": "D:/Art/SignInPopup.psd" },
    "previewDir": "C:/Users/.../temp/inspect-01",
    "secrets": {}
  }
}
```

响应结果：

```json
{
  "requestId": "req-01",
  "ok": true,
  "result": {
    "documentName": "SignInPopup",
    "sourceKind": "psd",
    "sourceSha256": "64-hex...",
    "boards": [
      {
        "boardId": "psd:1001",
        "name": "七日签到弹窗",
        "width": 960,
        "height": 640,
        "previewPath": "previews/psd_1001.png",
        "previewSource": "psd-composite",
        "nodeCount": 42,
        "textCount": 9,
        "estimatedSliceCount": 14,
        "warningsCount": 2
      }
    ],
    "treeSummary": [
      {
        "id": "psd:1001",
        "name": "七日签到弹窗",
        "kind": "frame",
        "bounds": { "x": 0, "y": 0, "width": 960, "height": 640 },
        "visible": true,
        "fidelity": "composited",
        "fidelityReasons": [],
        "suggestedAction": "keep",
        "children": []
      }
    ],
    "diagnostics": []
  }
}
```

#### 方法 3：`plugin.extract`（第二阶段：按选区精准提取与烘焙）

仅对用户勾选的画板与覆盖策略解码像素、执行离屏合成烘焙并输出完整 Hand-off Pack。

请求示例：

```json
{
  "requestId": "req-02",
  "method": "plugin.extract",
  "params": {
    "source": { "kind": "file", "path": "D:/Art/SignInPopup.psd" },
    "outDir": "C:/Users/.../temp/extract-02",
    "selection": {
      "boardIds": ["psd:1001"],
      "mergeNodeIds": ["psd:1045"],
      "ignoreNodeIds": ["psd:1099"],
      "rasterizeNodeIds": ["psd:1012"],
      "cropFromReferenceNodeIds": ["psd:1066"]
    },
    "options": {
      "pixelRatio": 1,
      "autoTrim": true,
      "detectScale9": true,
      "respectNamingTags": true
    },
    "secrets": {}
  }
}
```

响应结果返回 `outDir` 内生成摘要（`bundleManifestPath`、`handoffMetaPath`、统计信息与诊断）。**单次 `extract` 完成后，宿主默认结束该工作子进程，确保数百 MB 像素缓冲立刻归还操作系统。**

#### 进度事件与标准错误码

- 进度事件（子进程主动向 `stdout` 推送）：`{ "event": "plugin.progress", "requestId": "req-02", "phase": "decode" | "composite" | "encode", "completed": 6, "total": 14, "message": "正在合成按钮发光组..." }`。
- 标准错误码：`UNSUPPORTED_SOURCE`、`SOURCE_TOO_LARGE`、`AUTH_REQUIRED`、`NETWORK_UNAVAILABLE`、`DECODE_FAILED`、`BUDGET_EXCEEDED`、`TIMEOUT`、`CANCELLED`、`PLUGIN_CRASHED`。

---

## 4. 标准化输出产物：`Design Hand-off Pack v1`

为了实现“**一套导出，既能给 Agent 增量拼页，也能直接走既有 `design-import` 全量编译**”，Hand-off Pack 以 [Maker Import Bundle v1](./maker-import-bundle-v1.md) 为内核，在外层附加参考图与侧车元数据：

```text
<dataDir>/design-handoffs/<handoffId>/
├── bundle/                       # 100% 严格符合 Maker Import Bundle v1（无额外文件）
│   ├── maker-import.json
│   ├── fixture.json
│   └── assets/
│       ├── 000001.png
│       └── 000002.png
├── references/                   # 每个导出画板的整页高清成品图
│   └── psd_1001.png
└── handoff-meta.json             # Hand-off 侧车元数据 v1
```

> **设计要点**：将标准 Bundle 放在独立的 `bundle/` 子目录，可保证既有 Bundle Reader 的“拒绝额外文件”约束继续 100% 生效，零侵入修改。

### `handoff-meta.json` 关键字段

```json
{
  "schemaVersion": 1,
  "handoffId": "ho_9f3a2c10",
  "plugin": {
    "id": "maker.builtin.psd",
    "version": "1.0.0"
  },
  "createdAt": "2026-12-20T01:00:00.000Z",
  "source": {
    "kind": "psd",
    "name": "SignInPopup.psd",
    "sha256": "64-hex..."
  },
  "boards": [
    {
      "boardId": "psd:1001",
      "name": "七日签到弹窗",
      "width": 960,
      "height": 640,
      "referencePath": "references/psd_1001.png",
      "referenceSource": "psd-composite"
    }
  ],
  "assetsMeta": {
    "assets/000001.png": {
      "assetId": "a_000001",
      "suggestedName": "bg_signin_panel.png",
      "width": 920,
      "height": 580,
      "byteLength": 48210,
      "sha256": "64-hex...",
      "hasAlpha": true,
      "suggestedScale9Grid": [48, 86, 824, 410],
      "usageCountInHandoff": 1
    }
  },
  "nodesMeta": {
    "psd:1012": {
      "sourceLayerName": "标题_七日豪礼",
      "fidelity": "composited",
      "fidelityReasons": ["PSD_ART_TEXT_RASTERIZED"],
      "textMode": "rasterized-art-text",
      "originalText": "七日豪礼",
      "blendMode": "normal",
      "componentHint": null
    }
  },
  "diagnostics": []
}
```

- `fidelity` 枚举固定为 4 级：
  - `exact`：源像素/文本/矢量无损保留；
  - `composited`：由离线合成引擎完成蒙版/剪贴/Tier 1 样式烘焙；
  - `approximated`：存在轻微近似（如混合模式独立切图、非标字重、色彩管理未验证）；
  - `degraded`：命中 Tier 3 红线特性，需提示用户/Agent 采取兜底策略。

---

## 5. 官方内置插件 #1：`@maker-plugin/psd-importer` 规格

### 5.1 技术选型决策

面向常规游戏 UI `.psd`（数 MB 至数百 MB，`.psb` 超大文档频率低）及项目“核心零 Electron 依赖、CLI/MCP 零退化”红线，锁定 **方案 A（独立 Node 子进程 + Skia 绑定）**：

| 组件 | 选型 | 职责 |
|---|---|---|
| PSD 二进制解析 | **`ag-psd`**（项目已内置 `31.x`） | 解析文档头、Artboard、图层树、文本 EngineData、矢量路径、`effects` Descriptor、蒙版、剪贴链与头部 `compositeImageData` |
| 2D 图形与矢量/模糊合成 | **`@napi-rs/canvas`**（Skia N-API 预编译） | 矢量形状/矢量蒙版光栅化、渐变填充、高斯模糊（投影/发光）、跨平台确定性 2D 合成 |
| 精准 PS 像素算子核 | **自研纯 TS TypedArray 合成核** | 补齐 Canvas2D 与 PS 数学公式差异：`fillOpacity` 与 `opacity` 分离、Layer Mask（含 `defaultColor`/`invert`/`density`）、剪贴链裁切、`Linear Dodge (Add)` 等 PS 混合模式、内外描边距离场、Auto Trim 与自动九宫格探测 |
| 色彩归一化与 PNG 编码 | **`sharp`**（项目已内置 `0.35.x`） | 16-bit/CMYK/ICC 转 8-bit sRGB、高速 PNG 压缩编码 |

> **为什么不选其他方案**：
> - 不选 Electron 隐藏窗 Canvas2D：数百 MB RGBA 像素跨 IPC 拷贝易 OOM，且强耦合 Electron 破坏 CLI/MCP 独立运行；
> - 不选 Python `psd-tools` Sidecar：独立运行时分发体积 80–150MB、易触发 Windows 安全软件误报且同样缺少完整 Layer Effects；
> - 不选纯 Rust 从零解析：开源 Rust PSD crate 对文本 EngineData 与 Effects Descriptor 支持远不如 `ag-psd` 成熟；未来如遇超大图性能瓶颈，仅将像素热点算子局部迁至 Rust/WASM 即可平滑演进。

### 5.2 离线合成能力分级边界

| 等级 | 覆盖特性 | 实现与输出策略 |
|---|---|---|
| **Tier 1（必须扎实达标）** | **1. 整页 Composite 真图** | `inspect` / `extract` 解除当前 `skipCompositeImageData: true`，优先直接读取 PSD 头部内嵌的 Photoshop 真实合成图作 `reference.png`（多画板或无兼容图时回退离线整页合成并标注 `referenceSource: "offline-rendered"`） |
| | **2. 像素蒙版 / 矢量蒙版 / 剪贴蒙版链** | 正确处理 `mask.defaultColor`（0/255）、`invert`、`userMaskDensity`、`disabled`；连续 `clipping: true` 上层按最底基底层 alpha 裁切合成 |
| | **3. `fillOpacity` 与 `opacity` 分离** | 严格区分填充不透明度（仅乘图层源内容）与图层总不透明度（作用于内容 + Effects 之后），保证空心发光框等 UI 写法不丢失 |
| | **4. 6 大高频 Layer Effects** | **Color Overlay、Gradient Overlay、Stroke（外/内/居中）、Drop Shadow、Outer/Inner Glow、Inner Shadow**；按效果半径自动向外扩边（Padding），烘焙后 Auto Trim 并回算精确 `x/y/w/h` 与 `trimOffset` |
| | **5. 核心混合模式** | `normal / multiply / screen / overlay / darken / lighten / color dodge / linear dodge (add) / hard light / soft light / difference / hue / saturation / color / luminosity`；对穿透组（`pass through`）内独立切出的加色/滤色层发出 `PSD_BLEND_ISOLATED_APPROXIMATED` 提示 |
| | **6. 文字双轨策略** | **普通 UI 文本**保留为可编辑 `ImportText`（将纯色描边/阴影参数传给 FairyGUI）；**艺术字**（渐变叠加/外发光/Warp 变形/多重特效）直接取 PSD 图层自身缓存的预渲染文字像素 + 补合成 Effects 输出高清 PNG，**不依赖本机安装商用字体**，同时在 `nodesMeta.originalText` 保留原文 |
| | **7. 智能对象与自动九宫格** | 智能对象优先提取 PS 写入图层的缓存像素；矩形底板 PNG 自动运行行列条带相似度扫描产出 `suggestedScale9Grid` |
| **Tier 2（尽力支持 + 明确提示）** | **单层剪贴调整层** | `Hue/Saturation`、`Brightness/Contrast`、`Levels`、`Invert`、`Color Balance`、`Solid/Gradient Fill` 作用于单层剪贴链时以 LUT/像素滤镜合成 |
| | **16-bit / CMYK / ICC** | 委托 `sharp` 归一化至 8-bit sRGB，仍记录色彩管理未校验提示 |
| | **组级合并烘焙与极简标记** | 支持预检抽屉手动勾选合并组，并默认识别零负担命名标记：`@merge`（整组合并烘焙 PNG）、`@ignore`（忽略标注/辅助层）、`@9`（强制启用九宫格检测） |
| **Tier 3（明确红线 + 兜底）** | **不承诺离线复现** | **Bevel & Emboss（斜面与浮雕）、复杂 Pattern Overlay、Satin（光泽）、Blend If（混合颜色带）、液化/Camera Raw 等复杂智能滤镜、跨全局多层调色调整栈、>2GB `.psb`** |
| | **工程化兜底策略** | 标为 `fidelity: "degraded"` 并提供 3 条兜底：① 若属通用元素，Agent 直接改用 `Common` 现有组件；② 预检抽屉支持「从整页 Composite 真图按该节点框反抠」；③ 支持单图层手动替换为美术导出的 PNG |

### 5.3 单节点/合并组离屏合成管线

```text
输入：图层原始像素 / Skia 光栅化矢量形状 / 艺术字缓存像素
  ├─ Step 1: 计算 Padding 扩展画布（依据 Stroke 宽度、Shadow offset+blur、Outer Glow size）
  ├─ Step 2: 应用像素蒙版 (Layer Mask) 与矢量蒙版 (Vector Mask)
  ├─ Step 3: 若为剪贴链基底层 → 依次按 PS 混合模式将上层剪贴图层以 base alpha 裁切合成
  ├─ Step 4: 按 PS 真实绘制顺序合成 Layer Effects：
  │          a) 底层外特效：Drop Shadow → Outer Glow
  │          b) 图层主体：主体像素 × fillOpacity → Color/Gradient Overlay → Inner Shadow → Inner Glow
  │          c) 描边层：Stroke (outside / center / inside)
  │          d) 全局不透明度：整体 × opacity
  ├─ Step 5: 若为合并组 → 自底向上按组内图层混合模式逐层合成
  └─ Step 6: Auto Trim 裁除全透明外框（回算精准 x/y/w/h 与 trimOffset）
             → 矩形底板运行自动九宫格探测 → sharp 编码 PNG → 内容 SHA-256 去重
```

### 5.4 两阶段内存预算

- **Stage 1 (`inspect`)**：调用 `readPsd(buf, { skipLayerImageData: true, skipCompositeImageData: false, skipThumbnail: true, skipLinkedFilesData: true })`，单层零像素解码，峰值内存受文件大小线性约束（百毫秒级返回预览与节点树）。
- **Stage 2 (`extract`)**：仅对勾选的 `boardIds` 子树解码像素并逐层释放临时 `Uint8ClampedArray`；单文件上限 512 MiB、单图边长 `<= 8,192 px`、累计解码上限 512 MiB；单次 `extract` 完成后工作子进程自动退出，确保操作系统即刻回收全部 Native Skia 与 Buffer 内存。

---

## 6. 官方内置插件 #2：`@maker-plugin/figma-importer` 规格

复用并演进现有 [figma-file.ts](../src/design-import/figma-file.ts)（`openfig-core` + `@resvg/resvg-js`），在**同一个桌面端内置插件**内提供双模式，均无需在 Figma 侧安装任何插件：

| 维度 | 模式 A：离线 `.fig` 解析（默认必选，断网/内网可用） | 模式 B：Figma Frame URL 直连（REST API，可选增强） |
|---|---|---|
| **用户输入** | 拖入本地 `.fig` 文件 | 粘贴 Figma 文件/节点分享链接（含 `fileKey` 与 `node-id`） |
| **凭据管理** | 无需任何凭据 | 在桌面端设置填一次 Figma Personal Access Token，经既有 [secret-store.ts](../src/desktop/secret-store.ts)（Electron `safeStorage`，键名 `plugin.figma.pat`）加密存储，仅透传给 `figma-importer` 子进程，绝不向 LLM/日志/外部 MCP 暴露 |
| **Stage 1 (`inspect`)** | 快速扫描 `.fig` 列出全部 `Page → Top-level Frame`、尺寸、组件/节点统计与轻量缩略预览 | 调用 Figma `GET /v1/files/:key/nodes` 拉取选中节点元数据与官方预览图 |
| **Stage 2 (`extract`)** | 仅提取勾选 Frame；用 `@napi-rs/canvas` + `@resvg/resvg-js` 补强复杂矢量、渐变与基础阴影烘焙，生成整页 `reference.png`（`referenceSource: "offline-rendered"`） | 调用 Figma `GET /v1/images/:key` 直接拉取**云端官方引擎渲染的 100% 保真 PNG 切图与整页 `reference.png`**（`referenceSource: "figma-cloud"`），并产出 `source.kind: "figma-rest"` 的标准 Bundle |
| **通用组件线索** | 保留源 `SYMBOL` / `COMPONENT_SET` 名称与 `variantProperties` 写入 `nodesMeta.componentHint` | 同左，额外保留远程 Team Library 组件名，辅助 Agent 精准匹配 `Common` 包组件 |

> **安全边界**：模式 B 仅允许请求官方白名单域名 `https://api.figma.com` 与 Figma 官方图片 CDN；遇网络隔离或未配 Token 时界面明确提示切回模式 A 离线 `.fig` 拖入。

---

## 7. 桌面端交互流与大型工程 `Common` 复用机制

### 7.1 桌面端增量拼页主交互流（P1）

1. **导入触发**：在已打开 `.fairy` 工程的桌面工作台中，将 `.psd` / `.fig` 直接拖入左栏、画布或右栏 AI 对话框（或点击对话框附带的「导入设计稿」入口并支持粘贴 Figma URL）。
2. **选区与预检抽屉**：Host 自动匹配插件执行 `inspect`，弹出轻量预检抽屉：
   - **左区（整页真图预览）**：展示 `reference.png`，悬停/点击右侧树节点时在真图上高亮对应边界框；
   - **右区（精简节点与告警控制）**：
     - 勾选本次目标画板/Frame（大文件默认仅选 1 个，防止无关图层淹没上下文）；
     - 顶部汇总告警胶囊（如 `2 个图层存在高级效果告警`）；
     - 任意文件夹/节点支持 4 项轻量覆盖动作：**保持默认 / 整体合并烘焙 PNG / 跳过（交由 AI 复用通用包）/ 从整页真图按框反抠**。
3. **投递至对话与画布联动**：点击 **「提取并交给 AI 拼装」**，执行 `extract` 落盘到 `DesignHandoffStore`：
   - 中央画布自动将 `reference.png` 载入既有「半透明参考层（Onion Skin）」待命，方便设计师随时滑透明度对像素；
   - 右栏输入框挂载设计稿上下文胶囊（如 `🎨 SignInPopup.psd · 960×640 · 14张切图 · 9段文本`），用户补充业务说明（目标包、复用要求、`Controller`/`GList`/`Relations` 意图）后发送。
4. **草稿零污染回退**：若对 AI 拼装结果不满意，点击顶栏「丢弃草稿」即可回退未保存的 Backend 会话（已由 `import_handoff_assets` 写入未保存会话的新切图一并撤销，磁盘工程零残留）。

### 7.2 大型老工程的「三层 `Common` 复用策略」

由于 PS/Figma 重新导出的 PNG 往往存在编码器或抗锯齿微差，**不能仅依赖 SHA-256 字节去重识别跨工程复用**。系统采用三层协同机制：

1. **Layer 1：字节级 SHA-256 精确去重**
   - 在 Hand-off 包内部消除同一页面重复元素（如列表里的多个相同货币图标、星级图标）；
   - 在 `import_handoff_assets` 阶段复用 [slice-import.ts](../src/server/slice-import.ts) 的跨包 SHA-256 查重，若当前工程已存在逐字节一致的图片，直接返回已有 `packageId/resourceId` 而不重复入库。
2. **Layer 2：工程 `Common` 目录摘要 + UI 规范卡 + 整页参考图语义匹配**
   - 依托桌面端已规划的工程 UI 规范卡（[desktop.md §3.4](./desktop.md#34-设计师高频增效能力v11-衔接)）与当前会话的 `Common` 包核心组件清单（组件名、尺寸、常见用途，如 `Common/BtnYellow (220×72)`、`Common/BtnClose (56×56)`、`Common/ItemSlot (108×108)`），随 `buildDesktopSystemPrompt` 提供给 Agent；
   - Agent 对照设计稿节点名、精确 `width × height` 与整页 `reference.png` 视觉外观，主动跳过通用元素对应的切图，改为直接创建指向 `Common` 组件的 `GComponent` 实例。
3. **Layer 3：工程级复用映射记忆（增量演进）**
   - 当用户或 Agent 确认过“源名称 / `componentHint` → `pkg://componentId`”的对应关系后，可按工程保存在 `--data-dir/project-prefs/<projectHash>.json`（不污染 `.fairy` 工程文件），下次同类设计稿预检时直接给出复用建议标签。

### 7.3 暂存生命周期管理

- Hand-off 产物持久化在 `<dataDir>/design-handoffs/<handoffId>/`，延续项目**零数据库原则**。
- 采用按时间 LRU 上限清理策略（默认保留最近 20 份或总容量上限 2 GiB，启动时清理中断的临时提取目录）。
- 删除 Hand-off 仅清理暂存目录，绝不影响已经通过 `import_handoff_assets` 并保存进 `.fairy` 工程的正式资源。

---

## 8. Agent / MCP 统一工具契约

工具统一注册在 `src/server/` 的 `McpServer` 中。**P1 阶段优先通过 `InMemoryTransport` 服务桌面内置 Agent（[agent-runner.ts](../src/server/agent-runner.ts)），P2 阶段以完全一致的契约开放给外部 `/mcp` 客户端与 CLI。**

### 8.1 工具清单

| 工具名 | 权限类别 | 核心职责 |
|---|---|---|
| `list_design_handoffs` | 只读 | 列出当前可用设计交付包摘要（`handoffId`、来源名、画板尺寸、切图/文本数、告警数、创建时间） |
| `inspect_design_handoff` | 只读 | 读取指定 Hand-off 的**压缩设计骨架**（精确坐标、宽高、文本与样式、切图 `assetId`、九宫格建议、保真告警、`Common` 查重线索），并按需附带整页 `reference.png` |
| `import_handoff_assets` | 会话内写（未落盘） | 仅将 Agent 选定的专属切图写入当前已打开的 Backend 会话指定包，底层委托 `slice-import.ts`，返回稳定 `resourceId` 与最新 `revision`；**不保存磁盘**，落盘继续走 Save Grant 审批 |

### 8.2 `inspect_design_handoff` 精简投影设计（控制上下文体积）

禁止把数千行原始 `fixture.json` 直接倾倒进模型上下文。`inspect_design_handoff` 支持参数：

```ts
{
  handoffId: string
  boardId?: string             // 默认取首个画板
  nodeId?: string              // 支持按子树钻取大页面
  maxDepth?: number            // 默认 6，防止深层嵌套撑爆上下文
  includeReferenceImage?: boolean // 默认 true（首调看整页参考图，走现有三档视觉降级与 sharp 限宽 <= 1280px）
  assetCursor?: string         // 切图清单分页游标，默认每页 50 项
}
```

返回的结构化节点仅保留拼装强相关字段：

```json
{
  "handoffId": "ho_9f3a2c10",
  "board": { "boardId": "psd:1001", "name": "七日签到弹窗", "width": 960, "height": 640, "referenceSource": "psd-composite" },
  "tree": {
    "id": "psd:1001",
    "name": "七日签到弹窗",
    "kind": "frame",
    "rect": [0, 0, 960, 640],
    "children": [
      {
        "id": "psd:1002",
        "name": "背景底板",
        "kind": "image",
        "rect": [20, 30, 920, 580],
        "assetId": "a_000001",
        "suggestedName": "bg_signin_panel.png",
        "suggestedScale9Grid": [48, 86, 824, 410],
        "fidelity": "composited",
        "exactMatchInProject": null
      },
      {
        "id": "psd:1010",
        "name": "说明文案",
        "kind": "text",
        "rect": [120, 140, 520, 32],
        "text": "连续登录7天领取限定外观",
        "font": { "family": "SourceHanSansCN-Medium", "size": 24, "color": "#fff4d6", "align": "center", "stroke": "#3a1e0a" },
        "fidelity": "exact"
      }
    ]
  },
  "assetsSummary": { "total": 14, "exactMatchesInProject": 2, "degradedNodes": 1 },
  "nextAssetCursor": null
}
```

> **多模态兼容**：`includeReferenceImage: true` 时返回 `image/png` 内容块，直接复用 [agent-runner.ts](../src/server/agent-runner.ts) 既有的三档视觉兼容策略（原生工具图像 / OpenAI-Compatible 视觉桥接 / 纯文本降级）与历史截图驱逐机制（`evictOldImagesFromMessages`）。

### 8.3 `import_handoff_assets` 参数与事务语义

```ts
{
  handoffId: string
  sessionId: string
  expectedRevision: number
  packageId: string
  folderPath?: string           // 默认 "/"
  items: Array<{
    assetId: string             // 来自 inspect_design_handoff
    targetName?: string         // 默认使用 suggestedName
    scale9Grid?: [number, number, number, number] | null
    conflictPolicy?: "reuse-exact" | "replace" | "rename" // 默认 "reuse-exact"
  }>
}
```

执行约束：
- 最多单次导入 50 张切图，单张字节校验延续 `slice-import.ts` 上限（16 MiB）；
- 全部校验通过后构造单批 `addResource` / 替换事务写入当前未保存 Backend 会话，返回每项映射 `{ assetId, status: "added" | "reused" | "replaced", packageId, resourceId, name, path }` 与新的 `revision`；
- 如遇 `expectedRevision` 过期，严格返回既有 revision 冲突错误，要求 Agent 重新获取最新会话状态。

### 8.4 内置 Agent System Prompt 增量纪律

当用户本轮消息附带 `handoffId` 时，`buildDesktopSystemPrompt` 自动注入以下四步拼装引导：

1. **先盘家底再看稿**：结合工程包列表、UI 规范卡与 `openfairygui_backend_get_project_outline` 确认可复用的 `Common` 组件与资源；
2. **精确读图不猜像素**：调用 `inspect_design_handoff` 读取节点精确坐标、字号、色值、文案与整页 `reference.png`；
3. **只导专属切图**：对按钮、关闭图标、通用底框等可复用元素直接实例化 `Common` 组件；仅将真正新增的专属背景/标题/角标通过 `import_handoff_assets` 入库（按需附带 `suggestedScale9Grid`）；
4. **工程化拼装与视觉闭环**：用规范的 `Controller`、`GList`、`Relations` 与可编辑文本组装组件，修改后调用 `open_session_preview` + `render_component_preview` 对照整页 `reference.png` 做位置与层次自检。

### 8.5 外部 CLI / MCP（P2）与整稿导入（P3）衔接

- **P2 外部 Agent**：在 CLI 增加 `fairygui-maker handoff extract <file.psd|file.fig> [--board <id>] [--data-dir <dir>]` 命令（或直接经桌面端提取获得 `handoffId`），Claude Code / Codex 即可通过同一套 `/mcp` 端点调用 `list_design_handoffs`、`inspect_design_handoff` 与 `import_handoff_assets`。
- **P3 新项目整稿导入**：由于 `<handoffDir>/bundle/` 100% 符合 `Maker Import Bundle v1`，桌面端「新建工程自设计稿」或 CLI `fairygui-maker import <handoffDir>/bundle --out <newProject>` 可直接零转换复用既有确定性编译链路，生成初始 `.fairy` 工程后再用桌面端打开交由 Agent 做组件抽离与交互完善。

---

## 9. 目录规划、安全与打包清单

### 9.1 源码目录规划（同仓演进，不拆 Monorepo）

```text
FairyGUI-Maker/
├─ src/
│  ├─ design-plugins/                  # [新] 插件协议、宿主与官方内置插件（零 Electron 依赖）
│  │  ├─ protocol.ts                   # plugin.json / NDJSON IPC / Hand-off Meta Zod Schema
│  │  ├─ registry.ts                   # 内置 + <dataDir>/plugins 发现、白名单与安全校验
│  │  ├─ host.ts                       # 子进程调度、超时/取消、stdout/stderr 截断与熔断
│  │  ├─ scale9-detect.ts              # 通用矩形底板自动九宫格探测算法
│  │  ├─ psd/                          # 内置插件 #1：@maker-plugin/psd-importer
│  │  │  ├─ plugin.json
│  │  │  ├─ worker.ts                  # 子进程入口 (inspect / extract)
│  │  │  ├─ compositor.ts              # Skia + PS 像素合成核 (蒙版/剪贴/6大特效/混合模式)
│  │  │  └─ naming-tags.ts             # @merge / @ignore / @9 规则解析
│  │  └─ figma/                        # 内置插件 #2：@maker-plugin/figma-importer
│  │     ├─ plugin.json
│  │     ├─ worker.ts                  # 子进程入口 (.fig 离线 + 可选 REST URL 双模式)
│  │     ├─ fig-offline.ts             # 两阶段选 Frame 与 Skia/Resvg 烘焙增强
│  │     └─ figma-rest.ts              # REST API 受控客户端
│  ├─ server/
│  │  ├─ design-handoff.ts             # [新] DesignHandoffStore、LLM 精简投影与 MCP 工具注册
│  │  ├─ api.ts                        # [改] 新增 /api/design-plugins 与 /api/design-handoffs 路由
│  │  ├─ agent-runner.ts               # [改] 支持附着 handoffId 上下文与 System Prompt 引导
│  │  └─ host.ts                       # [改] 挂载 DesignHandoffStore 与插件管理器
│  ├─ desktop/
│  │  └─ main.ts                       # [改] 为插件透传 safeStorage 中的受控密钥 (如 plugin.figma.pat)
│  └─ web/
│     ├─ components/
│     │  └─ design-handoff-drawer.tsx  # [新] 选画板/真图高亮/组级合并与告警兜底预检抽屉
│     └─ desktop-studio.tsx            # [改] 支持拖入 .psd/.fig、对话设计稿胶囊、自动挂参考层
└─ test/
   ├─ design-plugins/                  # [新] 插件协议、子进程熔断、PSD 合成金标图与九宫格单测
   └─ design-handoff.test.ts           # [新] Hand-off 存储、投影、按需入库与 Common 查重测试
```

### 9.2 Electron 打包与原生依赖注意事项

1. **`asarUnpack` 配置**：在 `electron-builder.yml` 中将 `@napi-rs/canvas` 及各平台原生二进制包（`@napi-rs/canvas-*`）与已有的 `sharp` / `@resvg` 一同加入 `asarUnpack`，确保打包后子进程加载 `.node` 正常。
2. **内置插件子进程入口构建**：在 `vite.server.config.ts`（或独立构建脚本）中将 `src/design-plugins/psd/worker.ts` 与 `src/design-plugins/figma/worker.ts` 编译为独立 ESM 入口并连同 `plugin.json` 打包进 `extraResources`（或 `dist/design-plugins/`），避免被单文件打包进主进程失去子进程入口路径。
3. **跨平台 Electron Node 子进程兼容**：在打包后的 Electron 环境下拉起子进程时，使用 `process.execPath` 配合 `env: { ELECTRON_RUN_AS_NODE: "1", ... }`，确保用户机器无需安装外部 Node.js。

### 9.3 安全红线核对表

- [ ] 插件子进程无法读取 Maker Bearer Token、Approval Token、BYOK LLM Key 或非自身声明的 `DesktopSecretStore` 键。
- [ ] `plugin.inspect` / `plugin.extract` 输入文件路径在宿主侧验证可读且拒绝指向 `dataDir` 内部敏感文件。
- [ ] 插件输出目录由宿主生成独占临时路径，提交前全量复核 `Bundle v1` 的相对路径、SHA-256 与体积预算，防止恶意外部插件路径穿越。
- [ ] Figma PAT 仅由 Electron `safeStorage` 加密存取，绝不出现在 `handoff-meta.json`、诊断消息、日志或发给 LLM 的任何字段中。
- [ ] 任何设计源插件均无权直接修改 `.fairy` 工程文件或触发保存/导出 `.fui`。

---

## 10. 分期实施路线图与验收标准

| 阶段 | 核心交付内容 | 验收标准 |
|---|---|---|
| **Phase A：插件底座 + Hand-off 桌面闭环（MVP）** | 1. 落地 `DesignSourcePlugin v1` 协议、子进程宿主与注册表；<br>2. 落地 `DesignHandoffStore`、`list_design_handoffs` / `inspect_design_handoff` / `import_handoff_assets`；<br>3. 先将既有 `psd-file.ts` / `figma-file.ts` 包装为初始内置插件跑通；<br>4. 桌面端落地拖入触发、预检抽屉、自动挂画布参考层与右栏设计稿对话胶囊 | 1. 在大型现有 `.fairy` 工程中拖入真实 `.psd`/`.fig`，选定单画板发送给内置 Agent；<br>2. Agent 能正确复用 `Common` 组件并仅按需导入专属切图，丢弃草稿后工程目录零残留；<br>3. 子进程超时/崩溃隔离单测通过，既有 `pnpm test` / `pnpm eval:agent` 零退化 |
| **Phase B：`@maker-plugin/psd-importer` 离线合成引擎** | 1. 引入 `@napi-rs/canvas` 与自研 PS 像素合成核；<br>2. 启用 PSD 头部 Composite 真图提取与两阶段惰性解码；<br>3. 完整实现 Tier 1（蒙版/剪贴/`fillOpacity`/6 大 Layer Effects/艺术字缓存像素/Auto Trim/自动九宫格探测）与 `@merge`/`@ignore`/`@9`；<br>4. 预检抽屉补齐组级合并烘焙与「从整页真图反抠」兜底 | 1. 建立覆盖蒙版、剪贴、空心发光框、渐变文字、按钮投影描边的 PSD 视觉回归语料库并通过像素比对；<br>2. 200MB 级多画板 PSD 在 `inspect` 阶段内存 `< 300 MB`，`extract` 结束子进程退出后主进程内存零增长；<br>3. Win/Mac 打包产物离线断网验证通过 |
| **Phase C：`@maker-plugin/figma-importer` 双模式升级** | 1. 离线 `.fig` 升级为两阶段选 Frame + Skia/Resvg 高清切图与整页参考图烘焙；<br>2. 新增可选 Figma Frame URL（REST API + `safeStorage` PAT）直连模式 | 1. 离线模式支持百 MB `.fig` 单选 1 个弹窗提取，内网断网可用；<br>2. 链接模式能拉取 Figma 云端官方渲染图与节点树，且日志/对话/落盘文件中零 PAT 泄露 |
| **Phase D：外部 MCP/CLI 开放与生态扩展** | 1. 向外部 `/mcp` 开放 Hand-off 工具，新增 `fairygui-maker handoff extract` CLI 命令；<br>2. 打通 `<handoffDir>/bundle/` 直连既有 `design-import` 整稿编译（P3）；<br>3. 桌面端补齐外部插件安装/启停管理页与第三方插件开发示例模板 | 1. Claude Code / Codex 可通过 MCP 独立完成一次 Hand-off 增量拼页；<br>2. 外部独立目录示例插件可免改主程序加载运行并受安全边界约束 |
