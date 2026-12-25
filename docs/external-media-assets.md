# FairyGUI Maker 外部媒体资源与运行时升级方案

> 状态：Phase 1–4 及 LayaAir 3.4.4 Spine 运行时（3.7–4.2 多版本实时骨骼渲染）均已落地
> 范围：LayaAir 3.4.4 运行时升级（含 `laya.spine.js` + `spine-core-3.7..4.2.js`）+ 音效（Sound）+ 位图字体（BitmapFont / `.fnt`）+ 序列帧（MovieClip / `.jta`）+ Spine 资源包（`SpineResource` + `GLoader3D` 实渲染）+ Agent / Skill / 桌面端导入衔接

---

## 1. 背景与架构边界

FairyGUI Maker 当前已经打通了图片切图导入（`slice-import`）、矢量/AI 位图生成（`generate_svg_asset` / `generate_image_asset` / `import_image_assets`）与组件事务装配。但在真实游戏 UI 演示与团队协作中，仍缺少四类核心非静图资源：

1. **按钮与界面音效（`Sound`）**：点击、切页、弹窗、领奖等交互反馈；
2. **艺术数字与位图字体（`BitmapFont` / `.fnt`）**：战力数字、伤害飘字、倒计时、货币计数；
3. **序列帧特效（`MovieClip` / `.jta`）**：扫光、星芒、金币旋转、微动效；
4. **Spine 立绘与骨骼特效（`SpineResource` / `GLoader3D`）**：美术产出的 `.json`/`.skel` + `.atlas` + `.png` 成套资源。

### 1.1 三层职责划分（不做「全插件化」，也不做「纯 Skill 裸写文件」）

| 层次 | 承担内容 | 覆盖范围 |
| :--- | :--- | :--- |
| **核心内置确定性工具（`src/server/` + MCP）** | 二进制编解码、多文件依赖校验、图集排版、元数据提取、Backend 内存会话入包事务（严格遵守 Revision 与 Save Grant） | `Sound`、`BitmapFont`、`MovieClip`、`Spine` 数据包导入与打包 |
| **Agent + Skill** | 设计意图决策、素材风格规划、从零生成字符图/帧图/基础音效、组件装配（`GButton.sound` / `GTextField.font` / `GMovieClip` / `GLoader3D` / `Transition`） | 全部四类资源的编排与使用规范 |
| **实时 Spine 骨骼渲染运行时（`public/viewer-runtime/` + `src/runtime/spine-runtime.ts`）** | 基于 LayaAir 3.4.4 官方 `laya.spine.js`（MIT）与 `spine-core-3.7..4.2.js`（保留完整 Esoteric Spine Runtimes License 声明）实现多版本隔离按需加载与 Viewer/Player 双向实时骨骼渲染 | `GLoader3D` 实时播放、换肤、`gearAni` 与缺图降级占位 |

---

## 2. Phase 1：LayaAir 运行时升级（`3.3.10 → 3.4.4`）

### 2.1 目标与来源
- 将 Viewer / Player 运行时底座从 `LayaAir 3.3.10` 升级至本地已验证的 `LayaAir 3.4.4`（`laya.core.js` + `laya.webgl_2D.js`），保留 MIT 许可证声明并使用 `esbuild` 做无副作用压缩（将未压缩的 2.7 MB 控制回 ~1 MB 以内）。
- `fairygui.js` 继续保留上游 `FairyGUI-Editor-Online` 冻结版本（其引用的 27 个核心 `Laya.*` 符号在 LayaAir 3.4.4 中均保持兼容）。
- 同步将 `PLAYER_RUNTIME_PROFILE` 从 `"layaair-3.3.10/fairygui"` 升级为 `"layaair-3.4.4/fairygui"`。

### 2.2 关键破坏性变更适配
- `LayaAir 3.4.4` 移除了 `Sprite.drawToCanvas()`，改为 `Sprite.drawToRenderTexture2D(...)` + `RenderTexture2D.getData / getDataAsync`；
- 在 `src/runtime/platform.ts` 抽离统一的 `captureStageToPngBlob(width, height)` 辅助函数，同时服务 `viewer-runtime.ts` 与 `player-runtime.ts`：
  - 先 `flushRuntimeFrame()` 确保 WebGL 帧就绪；
  - 使用 `Laya.stage.drawToRenderTexture2D(width, height, 0, 0, null, true, false, clearColor)` 渲染到离屏 `RenderTexture2D`（或按需垂直翻转校正 WebGL 坐标系）；
  - 通过 `getData` / `getDataAsync` 回读 RGBA 像素写入离屏 2D `<canvas>` 并输出 PNG `Blob`，同时及时 `destroy()` 释放 `RenderTexture2D`，避免内存泄漏。

### 2.3 锁文件与发布门禁更新
- 更新 `vendor-runtime.lock.json`：支持按文件记录精确上游来源（`layabox/LayaAir@3.4.4` 与 `OpenFairyGUI/FairyGUI-Editor-Online`）、`byteLength`、`sha256`、`license: "MIT"`；
- 更新 `scripts/verify-release-inputs.mjs`、`THIRD_PARTY_NOTICES.md` 及测试断言；
- 阶段验收：`pnpm verify:runtime`、`pnpm typecheck`、`pnpm test`、`pnpm test:browser` 全绿。

---

## 3. Phase 2：演示高频三件套（音效 + 位图字体 + 序列帧）

三类工具均通过 `OpenFairyGuiBackendRuntime` 的 UAM Transaction（`addResource` / `replaceResourceBytes` / `setFontResourceProps` / `setMovieClipResourceProps`）写入当前内存会话，不绕过 Revision 与 Save Grant；同时注册到**外部 `/mcp`** 与**内置 Agent 工具集**。

### 3.1 音频资源（`src/server/sound-assets.ts`）
- **`import_sound_assets`**：
  - 支持批量导入 `.mp3` / `.wav` / `.ogg`（本地文件路径或 base64/Buffer）；
  - 魔数与格式校验（WAV RIFF/WAVE、OGG `OggS`、MP3 ID3/frame sync）、单文件上限（默认 8 MiB）、基础元数据探测（WAV 精确采样率/声道/时长，MP3/OGG 估算或声明）；
  - 默认落入 `/audio/`，支持 `replace` / `reuse-exact` / `rename` 冲突策略，写入 `UamGenericAssetResource(kind: "sound")`；
  - 返回 `resourceId`、`uiUrl`（`ui://<pkgId><resId>`）、`durationMs`、`format`。
- **`generate_sfx_asset`**：
  - 零外部依赖的确定性 WAV 合成器，内置 6 类高频游戏 UI 交互音效预设：`click`（轻脆按键）、`confirm`（确认双音）、`cancel`（取消低落音）、`toggle`（开关切换）、`popup`（弹窗轻扬）、`reward`（领奖和弦叮咚）、`error`（错误提醒）；
  - 支持调节 `pitch`（音高倍率 `0.5..2.0`）、`durationMs`、`volume`，输出 16-bit PCM 22050Hz 单声道短音频（每个仅 5–25 KB），默认落入 `/ai_generated/audio/`；
  - 便于演示/零到一生成界面时立即给按钮、弹窗、领奖反馈挂上真实音效。

### 3.2 位图字体（`src/server/bitmap-font-assets.ts`）
- **`import_bitmap_font`**（已有外部素材）：
  - 支持导入 AngelCode BMFont 文本 `.fnt` + 关联图集 `.png`（单页图集自动写入同包 `ImageResource` 并设置 `FontResource.metadata.textureId`），以及 FairyGUI 散图型 `.fnt` + 关联字符图片；
  - 解析 `fontSize` / `lineHeight` / `glyphCount` / 支持字符集，校验所有引用的图集或散图均存在，写入 `FontResource` 并返回 `uiUrl` 与 `characters`。
- **`build_bitmap_font`**（散图 / Agent 从零生成一键打包）：
  - 支持三种字符输入来源（可按需混用）：
    1. **显式字符映射**：`glyphs: [{ char, filePath? | svg? | resourceId?, xoffset?, yoffset?, xadvance? }]`；
    2. **字符散图目录 / 文件列表**：自动从文件名推导字符（如 `0.png..9.png`、`plus.png`、`minus.png`、`dot.png`、`percent.png`、`colon.png`、`comma.png`）；
    3. **等距网格图切分（Sprite Sheet）**：传入一张 AI 生成的字符表图片 + `characters: "0123456789+-"` + `columns` / `rows`（可选去底色与自动裁白边），自动切出每个字符的透明字形；
  - 使用 `sharp` 将全部字形按行打包成单张紧凑 RGBA 图集 PNG（自动留 2px padding 防采样渗色），生成 FairyGUI 兼容的标准 `.fnt` 文本（`info face=... size=...`、`common lineHeight=...`、`char id=... x=... y=... width=... height=... xoffset=... yoffset=... xadvance=...`）；
  - 同步写入 `ImageResource`（`<fontName>_atlas.png`）与 `FontResource`（`<fontName>.fnt`，`metadata.textureId = atlasImageId`、`tint`、`autoScale`、`fontSize`、`lineHeight`、`xAdvance`）；
  - Viewer (`prepareBitmapFont`) 与 Player 均原生支持此格式，无需修改渲染器即可所见即所得，且 `publish_artifact` 自动打包关联图集。

### 3.3 序列帧动画（`src/server/movieclip-assets.ts`）
- **确定性 JTA v102 二进制编码器（`encodeJta`）**：
  - 严格对齐 `@openfairygui/core` 的 `parseJta` 协议：Big-Endian `FILE_MARK`（UTF-8 带 `uint16` 长度前缀）、`version = 102`、`fps`、3 字节保留、`boundsOrigin(4B)` + `boundsWidth(u16)` + `boundsHeight(u16)`、`speed(u8)`、`repeatDelay(u8)`、`swing(i8)`、`frameCount(i16)`、每帧 `(delay, rectX, rectY, rectWidth, rectHeight, textureIndex)`、`textureCount(i16)`、每张纹理 `(rawLen: i32, pngBytes)`；
  - 相同像素内容（按 SHA-256 去重）的重复帧自动复用 `textureIndex`，压缩 `.jta` 体积；
  - 单元测试强制执行 `parseJta(encodeJta(...))` 与 `deriveMovieClipModelFromJta(...)` 双向校验。
- **`import_movieclip_asset`**（已有外部素材）：
  - 模式 A：直接导入现成 `.jta` 文件（经 `parseJta` 校验并提取 `dimensions` / `interval` / `repeatDelay` / `swing` / `frames`）；
  - 模式 B：导入一组序列帧图片文件（按自然序排序如 `fx_01..08.png`）；
  - 模式 C：导入单张 Sprite Sheet 网格图（指定 `columns` × `rows`、可选 `frameCount`、`removeBackground`、`trimTransparent`）；
  - 模式 B/C 自动统一对齐画布并裁剪透明边计算 `rectX/rectY`，编码为 `.jta` 写入 `UamMovieClipResource`（默认 `/fx/` 或 `/ai_generated/fx/`）。
- **`build_movieclip_asset`**（Agent 从零生成打包）：
  - 接收多帧 `svgFrames: string[]`（或单张生成图 + 网格切分）+ `width` / `height` / `fps` / `swing` / `repeatDelay` / per-frame `delay`；
  - 通过 `@resvg/resvg-js` 栅格化每帧 SVG → 裁透明边计算偏移 → `encodeJta` → 写入 `UamMovieClipResource`，Viewer / Player 立即播放。

---

## 4. Phase 3：Spine 立绘 / 特效包协作闭环（`src/server/spine-assets.ts` + Viewer 占位渲染）

### 4.1 `import_spine_bundle`
- **输入支持**：主骨骼文件路径（`.json` 或 `.skel`）、可选显式 `atlasPath` / `texturePaths`，或直接传入所在目录自动发现配套文件；
- **成套依赖校验**：
  - 定位配套 `.atlas` / `.atlas.txt`（支持 `<name>.atlas`、`<name>-pma.atlas` 等 Spine 常见命名）；
  - 解析 `.atlas` 文件头中的纹理页文件名（如 `hero.png`、`hero2.png`），校验所有声明的 `.png` 文件实际存在且为有效图片；缺失时返回明确缺页清单，绝不写入半成品；
- **元数据解析**：
  - `.json`：解析 `skeleton.spine` 版本、`width`、`height`、`x` / `y`（换算 FairyGUI 锚点 `anchorX = -x`、`anchorY = y + height` 或保留显式覆盖）、完整 `animations: string[]`、`skins: string[]`；
  - `.skel`：解析二进制头部 Spine 版本字符串（兼容 3.x / 4.x varint/utf8 头部），尺寸与锚点支持从头部/参数推导并允许显式覆盖；
- **标准 FairyGUI 入包**：
  - 在同包同目录下依次写入：
    1. 每个纹理页 `.png` → `ImageResource`（设置 `dimensions`、`sourceBytes`）；
    2. `.atlas` → `MiscResource`（`file: "<base>.atlas"`、`sourceBytes`）；
    3. `.json` / `.skel` → `SpineResource`（`file`、`dimensions`、`metadata: { requireIds: [atlasId, ...textureIds], atlasNames: [atlasBase], anchorX, anchorY, spineVersion, animations, skins }`）；
  - `@openfairygui/functions` 发布器会自动沿 `requireIds` 带出全部 `.atlas` 与 `.png`，确保导出的 `.fui` 在 Laya / Unity / Cocos / Unreal 中直接可用；
  - 返回 `resourceId`、`uiUrl`、`width`、`height`、`anchor`、`spineVersion`、`animations`、`skins`、`requiredResources`。

### 4.2 Viewer / Player `GLoader3D` 实时 Spine 骨骼渲染与降级占位
- 静态打包 LayaAir 3.4.4 的 `laya.spine.js` 与 `spine-core-3.7.js` ~ `spine-core-4.2.js`（默认随入口预加载 `4.2`，其余版本按需以匿名隔离 `<script>` 动态载入），在 `src/runtime/spine-runtime.ts` 中提供纯内存 `SpineTemplet` 构建（不绕过沙箱 CSP 与预算校验）与多版本同画布共存切换；
- 在 `src/runtime/viewer-runtime.ts` 中对有效 Spine 资源直接创建原生 `fgui.GLoader3D` + `Laya.SpineSkeleton`，支持 `align` / `vAlign` / `fill` / `autoSize` / `animationName` / `skinName` / `playing` / `frame` / `loop` / `color` 与 `gearAni` 控制器实时换肤切动作；
- 在 `src/runtime/player-runtime.ts` 中自动发现已发布 Artifact 内 Spine 配套的 `.atlas`/`.atlas.txt` 与纹理页并预解码到 `UIPackage` `PackageItem.templet`；
- 当引用资源缺失、外部 URL、DragonBones 或骨骼/纹理损坏时，继续回退到结构化深色占位框并发出明确 `ViewerDiagnostic` 诊断。

---

## 5. Phase 4：Skill、Agent 提示词与桌面端导入衔接

1. **工具注册同步**：
   - 将 `import_sound_assets`、`generate_sfx_asset`、`import_bitmap_font`、`build_bitmap_font`、`import_movieclip_asset`、`build_movieclip_asset`、`import_spine_bundle` 统一注册到：
     - 外部 `/mcp`（[host.ts](file:///d:/Coding/FairyGUI-Maker/src/server/host.ts) / 独立注册函数）；
     - 内置 Agent（[agent-runner.ts](file:///d:/Coding/FairyGUI-Maker/src/server/agent-runner.ts)）；
     - 工具目录与外部 CLI 白名单（[agent-catalog.ts](file:///d:/Coding/FairyGUI-Maker/src/agent-catalog.ts)、[external-cli-engine.ts](file:///d:/Coding/FairyGUI-Maker/src/server/external-cli-engine.ts)、[mcp-installer.ts](file:///d:/Coding/FairyGUI-Maker/src/desktop/mcp-installer.ts)）。
2. **Skill 升级**：
   - 更新 `.agents/skills/use-fairygui-maker/SKILL.md`、`.agents/skills/use-fairygui-maker/references/ui-authoring.md`（并同步 `.claude/skills/use-fairygui-maker/`）；
   - 明确演示页的媒体资源配比指南（艺术数字位图字体用于战力/倒计时/价格、轻量 SVG 序列帧用于扫光/星芒/金币、程序化音效用于主按钮与领奖反馈、Spine 包必须先导入拿真实 `animations`/`skins` 再绑 `GLoader3D`）。
3. **桌面端资产导入入口扩展**：
   - 在桌面端资产导入服务与前端入口支持一键导入音频（`.mp3/.wav/.ogg`）、位图字体（`.fnt` + `.png`）、序列帧（`.jta` 或多张 PNG）、Spine 资源包（`.json/.skel` + `.atlas` + `.png`）。

---

## 6. 验证策略

- **Phase 1**：`pnpm verify:runtime`、`pnpm typecheck`、`pnpm test`、`pnpm test:browser`（重点验证 LayaAir 3.4.4 下 Viewer/Player 渲染与 `capture` PNG 截图非空且无 WebGL 报错）。
- **Phase 2**：新增 `test/external-media-assets.test.ts`，覆盖：
  - WAV/MP3/OGG 导入校验 + `generate_sfx_asset` 合法 RIFF/WAVE 头 + 入包保存；
  - BMFont `.fnt` 导入 + SVG/散图/网格图 `build_bitmap_font` + `@openfairygui/functions` 发布不缺图；
  - `encodeJta` / `parseJta` 双向无损校验 + 序列帧/SVG/SpriteSheet 打 `.jta` + 发布校验；
  - 通过 Playwright 在 Viewer 中渲染真实打包的位图字体与 MovieClip。
- **Phase 3**：新增 Spine 测试夹具（合成合法 `.json` + `.atlas` + `.png` 与 `.skel` 头部测试），覆盖成套校验、缺纹理报错、`requireIds`/`atlasNames` 正确性、发布产物包含附属文件、以及 Viewer `GLoader3D` 占位渲染与诊断。
- **Phase 4**：`pnpm build`、`pnpm build:desktop`、`pnpm test`、`pnpm test:browser` 全量通过。
