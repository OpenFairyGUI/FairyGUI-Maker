<div align="center">
  <a href="https://maker.fairygui.dev/">
    <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/logo.svg" alt="FairyGUI Maker Logo" width="76" height="76" />
  </a>
  <h1>FairyGUI Maker</h1>
  <p>
    <strong>面向 FairyGUI 的 AI 原生本地工作台与 Agent 工具集</strong><br />
    设计师开箱即用零终端桌面端 Studio，开发者一键接入 9 款 MCP 客户端；在未保存草稿中实时迭代、经授权落盘，并在原生 LayaAir <code>3.4.4</code> Player 中完成发布验收。
  </p>

  <p>
    <a href="https://github.com/OpenFairyGUI/FairyGUI-Maker/releases/latest"><img src="https://img.shields.io/github/v/release/OpenFairyGUI/FairyGUI-Maker?include_prereleases&label=Release&color=f59e0b" alt="Latest Release" /></a>
    <a href="https://maker.fairygui.dev/download/"><img src="https://img.shields.io/badge/Desktop-Windows%20%7C%20macOS-2563eb" alt="Desktop Windows and macOS" /></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.18-339933" alt="Node.js >=22.18" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-0ea5e9" alt="MIT License" /></a>
    <a href="https://maker.fairygui.dev/"><img src="https://img.shields.io/badge/Website-maker.fairygui.dev-f69a24" alt="Official Website" /></a>
  </p>

  <p>
    <strong>简体中文</strong> ·
    <a href="./README.en.md">English</a> ·
    <a href="https://maker.fairygui.dev/">官网与文档</a> ·
    <a href="https://github.com/OpenFairyGUI/FairyGUI-Maker/releases/tag/v0.3.0">下载桌面端 v0.3.0</a> ·
    <a href="https://maker.fairygui.dev/showcase/">官方双示例工程</a> ·
    <a href="https://fairygui.dev/">OpenFairyGUI 生态</a>
  </p>

  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-hero-light.png" />
    <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-hero-dark.png" alt="FairyGUI Maker 桌面端 Studio 实拍：7 包 56 组件官方示例工程《果冻消消乐》（Main/MainPanel 1920×1080）与 LayaAir 3.4.4 实时画布" width="100%" />
  </picture>
  <p>
    <sub>真实桌面端 Studio 实拍（随 GitHub 深色 / 浅色主题自动切换）：7 包 56 组件官方示例工程《果冻消消乐》（<code>Main/MainPanel 1920×1080</code>，实时 LayaAir <code>3.4.4</code> 画布、资源体检与 AI 协作工作台）</sub>
  </p>
</div>

> [!WARNING]
> **项目处于开发初期，暂不能用于实际项目开发或生产环境。** 当前仅供实验评估、原型验证与参与开发。功能完整性、兼容性和工作流仍在演进，接口与数据格式可能调整；请仅在测试工程或已备份的工程副本上试用。

FairyGUI Maker 建立在 [OpenFairyGUI](https://github.com/OpenFairyGUI/OpenFairyGUI) 之上。OpenFairyGUI 提供无头工程读写、UAM、事务、发布和 Backend Runtime；FairyGUI Maker 在其上构建了**桌面端 Studio**、本地 Host、Streamable HTTP MCP、CLI 与可复用 Agent Skill。

FairyGUI Maker 不是另一个完整编辑器，也不是 FairyGUI 官方产品。“FairyGUI”名称、Logo 及相关品牌标识的权利归其权利人所有；官方产品与信息请访问 [FairyGUI 官网](https://fairygui.com/)。

---

## 桌面端 Studio：零终端门槛的 AI 协作工作台

桌面端基于 **Electron 45** 封装，内嵌 Maker Host、Node 24 与离屏 Chromium 渲染器——打开安装包即可直接拖入或打开本地 `.fairy` 工程，无需安装 Node.js、无需配置外部浏览器，也无需手动抄写启动令牌：

- **三栏画布工作台**：左栏聚焦包/组件/资源库/图层树/资源体检（支持批量拖入切图与跨包 SHA-256 查重）；中央画布集成 `编辑预览`（未保存草稿 Viewer）/ `发布态`（原生 LayaAir `3.4.4` Player）/ `前后对比`（滑块、并排、差异热图）以及 `交互` / `选元素` / `多点批注` 三模式；右栏内置 AI 对话、内联保存审批卡与单轮 Checkpoint 回退。
- **多画板平铺（Board View）**：支持**状态矩阵**（一键横铺 Controller 全部 Page）、**多分辨率自适应矩阵**（同步核对 `1920×1080`、`2340×1080`、`1280×720`、`1024×768`、`750×1334` 真拉伸 Relations）与**自由拼板**，单活跃渲染器 + 多离屏快照流畅缩放。
- **多模型 BYOK + 本地模型 + 本机 CLI 引擎**：云端支持 Anthropic / OpenAI / Gemini / DeepSeek / 通义千问 / OpenRouter / 自定义中转，本地支持 Ollama / LM Studio / vLLM / llama.cpp，并可直接驱动本机已安装的 Claude Code / Codex / Antigravity (`agy`) / OpenCode / Cursor Agent CLI；API Key 经系统级 Electron `safeStorage`（DPAPI / Keychain）加密存储。
- **设计师高频增效与完整媒体运行时**：内置极简属性微调（方向键 `1px` / `Shift+10px`）、多语言与极端数值溢出压测、工程 UI 规范卡（`ProjectUiSpec`）、**仅限人工点击且保护 Unity `.meta` 的快捷导出 `.fui`**，并在冻结版 LayaAir `3.4.4` 中完整支持位图字体（BMFont）、序列帧（MovieClip）、WAV/MP3/OGG 音效、多语言 `strings.xml` / UI Branch 与 **Spine `3.7–4.2` 多版本实时骨骼渲染**。

---

## 核心工作流与实机界面

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="https://maker.fairygui.dev/guides/design-handoff/">
        <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-handoff.png" alt="Design Hand-off 抽屉实拍：DailySignInPopup.psd 原生合成真图与 53 个图层保真结构" width="100%" />
      </a>
      <p><strong>1. 设计稿增量拼页（Design Hand-off）</strong></p>
      <p>拖入 <code>.psd</code> / <code>.fig</code> 或 Figma 链接，通过子进程隔离的内置插件输出坐标、文案、建议九宫格、跨包 SHA-256 查重与整页参考图；画布支持半透明参考层像素叠加，优先复用现有 <code>Common</code> 通用组件，绝不污染大型老工程。</p>
    </td>
    <td width="50%" valign="top">
      <a href="https://maker.fairygui.dev/guides/desktop-studio/">
        <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-multiboard.png" alt="多分辨率自适应矩阵实拍：MainPanel 同时平铺 5 种常见分辨率画板" width="100%" />
      </a>
      <p><strong>2. 多画板审阅与人机协作画布（Board View）</strong></p>
      <p>在同一画布里 🖱 交互测试、🎯 点选元素带入 <code>@包/组件/对象</code>、📌 多点批注批量改稿；一键展开「状态矩阵」与「多分辨率自适应矩阵」抓出 Relations 错位，并用极简微检视器完成 <code>1px</code> 急救微调。</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="https://maker.fairygui.dev/guides/asset-generation/">
        <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-resources.png" alt="桌面端资源面板实拍：《果冻消消乐》78 项切图、位图字体、音效与动效资产" width="100%" />
      </a>
      <p><strong>3. 双轨 AI 素材生产与资源体检</strong></p>
      <p>轨道 A（<code>generate_svg_asset</code>）零额外 API Key 毫秒级生成真透明 PNG + 自动九宫格；轨道 B（<code>generate_image_asset</code> / <code>import_image_assets</code>）支持 OpenAI / Gemini / 兼容网关与宿主桥接自动去背，隔离落入 <code>/ai_generated/</code> 便于美术同名无损替换（保留原 <code>resourceId</code>）。</p>
    </td>
    <td width="50%" valign="top">
      <a href="https://maker.fairygui.dev/guides/mcp-and-agents/">
        <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-mcp.png" alt="桌面端外部 MCP 客户端与 Agent Skill 一键配置弹窗实拍" width="100%" />
      </a>
      <p><strong>4. 一键接入 9 款外部 MCP 与原生 Player 验收</strong></p>
      <p>顶栏「外部 MCP」自动探测并写入 Claude Code、Codex、Cursor、Antigravity、Windsurf、VS Code Copilot、OpenCode、Cline、Roo Code 配置并同步 <code>use-fairygui-maker</code> Skill；保存前校验 <code>expectedRevision</code> 与 Host Save Grant，发布后在原生 LayaAir Player 完成场景与像素基线验收。</p>
    </td>
  </tr>
</table>

<details>
<summary>查看桌面端「设置 → AI 图像生成」界面实拍（支持自动入包 / 先选再入双模式）</summary>
<br />
<p align="center">
  <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-image-gen.png" alt="FairyGUI Maker 桌面端设置页 AI 图像生成配置实拍" width="88%" />
  <br />
  <sub>独立配置 OpenAI Images / Google Gemini Image / OpenAI 兼容网关，并自由切换「全自动入包」或「先选再入（内联确认卡 + 单张重抽）」策略</sub>
</p>
</details>

### 持久化与验证边界一览

人和 Agent 共用同一套稳定 ID、revision 与 render session。无论通过桌面端内置对话，还是通过外部 Coding Agent（MCP / CLI），所有修改都在未保存内存会话中完成、先预览验收、再经明确授权落盘：

| 目标 | 推荐入口 | 持久化边界 |
|---|---|---|
| 日常可视化改 UI / 多画板审阅 / 导出 `.fui` | **桌面端 Studio**（内置 BYOK / 本地模型对话） | 修改留在未保存会话；点击「批准保存」才写磁盘，导出 `.fui` 仅限人工点击且保护 `.meta` |
| 已有大工程增量拼页（`.psd` / `.fig` / Figma URL） | 桌面端拖入 或 `handoff extract` + MCP | 暂存于私有 `design-handoffs/`；仅按需导入新切图至未保存草稿，优先复用 `Common` |
| 补齐原型切图、底板或图标 | `generate_svg_asset` / `generate_image_asset` / `import_image_assets` | 暂存于私有 `generated-assets/`，写入未保存草稿 `/ai_generated/`（支持自动 / 先选再入） |
| 外部 Agent 检查、编辑与保存工程 | OpenFairyGUI Backend MCP 会话 | 每次保存校验 `expectedRevision`，需所有者授权（桌面端内联审批或 `--allow-save`） |
| 预览尚未发布的组件 | Viewer（桌面画布 / 无头渲染 / 浏览器） | 仅修改 render session 内存，不写工程、不生成 `.fui` |
| 发布已保存工程并验收真实运行时 | `publish_artifact` → 原生 LayaAir Player | 只写 Maker 私有数据目录，Artifact 不可变；支持 `run_ui_scenario` 与视觉基线回归 |
| 检查工程资源健康度 | 桌面端「资源体检」/ `inspect_project_assets` | 固定 revision 只读分析（引用、断链、未使用、重复、冲突），仅供参考 |

> Viewer 仅呈现未发布工程态，不能作为发布结果的证明；最终 `.fui` / `_fui.bytes` 行为须在 Player 中验证。

---

## 官方开源双示例工程（横版 + 竖版 · 原生 Player 实拍）

### 1. 横版休闲：《果冻消消乐》（`1920×1080` · 7 屏）

由 FairyGUI Maker 自身 100% 自举并验证完成的 7 屏休闲游戏 UI 标杆工程（[`examples/jelly-match-demo/`](./examples/jelly-match-demo/)）：包含 **7 包 · 56 组件 · 373 节点**、复用 `Common` 通用库、100% 中/英/日三语 `strings.xml` + `en` UI Branch、位图字体、MovieClip 序列帧、4 种 WAV 音效、Spine 骨骼以及同画风分层设计稿 `design_sources/DailySignInPopup.psd`。

- **[在 FairyGUI Editor Online 中在线交互浏览 ↗](https://editor.fairygui.dev/?asset=https%3A%2F%2Fmaker.fairygui.dev%2Fdemos%2Fjelly-match-demo.zip&format=zip&name=JellyMatchDemo&projectKey=fairygui-maker-jelly-match-demo-v02&pkg=Main&com=045rt18j)**（浏览器直接加载完整工程，零本地安装）
- **[前往官网查看双示例完整拆解 →](https://maker.fairygui.dev/showcase/)**
- **桌面端一键体验**：打开桌面端 Studio 启动页点击 **「果冻消消乐（官方示例）」** 卡片，自动生成本地可编辑副本并附带配套 PSD

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_01_MainPanel_zh.png" alt="《果冻消消乐》MainPanel 主大厅简体中文实拍" width="100%" />
      <sub><strong>主大厅（简体中文）</strong><br />BMFont · MovieClip · Spine · 九宫格</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_01b_MainPanel_enUS_branchEn.png" alt="《果冻消消乐》MainPanel 英文与 en UI Branch 实时切换实拍" width="100%" />
      <sub><strong>主大厅（en-US + en 分支）</strong><br /><code>strings.xml</code> + <code>UI Branch</code> 原生切换</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_02_DailySignInPopup_claimable.png" alt="《果冻消消乐》七日签到弹窗实拍" width="100%" />
      <sub><strong>七日签到（+ 配套 PSD）</strong><br />三态 Controller · ItemSlot 复用</sub>
    </td>
  </tr>
  <tr>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_04_ShopPopup_zh.png" alt="《果冻消消乐》商店与礼包弹窗实拍" width="100%" />
      <sub><strong>海岛商店与礼包</strong><br />活动 Banner · 稀有度卡槽</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_07_BattleHud_playing.png" alt="《果冻消消乐》局内战斗 HUD 对局态实拍" width="100%" />
      <sub><strong>局内战斗 HUD（对局态）</strong><br />棋盘安全区 · 位图字体步数</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_07b_BattleHud_victory.png" alt="《果冻消消乐》局内战斗 HUD 过关胜利态实拍" width="100%" />
      <sub><strong>战斗 HUD（过关胜利态）</strong><br />同组件 Controller 切换结算弹层</sub>
    </td>
  </tr>
</table>

<details>
<summary>展开查看其余 3 屏实拍（任务与成就 / 排行榜 / 系统设置）</summary>
<br />
<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_03_TaskPopup_daily.png" alt="《果冻消消乐》任务与成就弹窗实拍" width="100%" />
      <sub><strong>每日任务与成就</strong><br />GList · GProgressBar · 页签 Controller</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_05_RankPopup_weekly.png" alt="《果冻消消乐》排行榜弹窗实拍" width="100%" />
      <sub><strong>周榜与好友排行榜</strong><br />前三名皇冠卡 · 滚动列表 · 个人排名条</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_06_SettingsPopup.png" alt="《果冻消消乐》系统设置弹窗实拍" width="100%" />
      <sub><strong>系统与音效设置</strong><br />GSlider · ToggleSwitch · GComboBox · WAV 音效</sub>
    </td>
  </tr>
</table>
</details>

### 2. 竖版放置 RPG：《摸鱼大魔王》（`750×1334` · 五页签交互总装壳 + 9 大竖屏）

原创办公室摸鱼动物军团题材的粗墨线漫画风旗舰竖版放置 RPG 示例工程（[`examples/slacker-squad-demo/`](./examples/slacker-squad-demo/)）：采用 **「`Common` → 6 大解耦业务包 → `App/GameShell` 五页签总装壳」** 三层架构，包含 **8 包 · 59 组件**（`5 MB` ZIP，0 Craft 告警、0 冗余资源）、打开 `App/GameShell` 即可真点击切换底部 5 屏、100% 中/英/日三语（314 词条）、**实时 Spine `4.1.24` 骨骼（`slacker_mascot`）**、3 组 MovieClip 序列帧、5 种 WAV 音效、原生 `GSlider` / `ToggleSwitch` / `GComboBox` 控件与实测零碰撞的 `750×1624` 全面屏自适应 Relations。

- **[在 FairyGUI Editor Online 中在线交互浏览 ↗](https://editor.fairygui.dev/?asset=https%3A%2F%2Fmaker.fairygui.dev%2Fdemos%2Fslacker-squad-demo.zip&format=zip&name=SlackerSquadDemo&projectKey=fairygui-maker-slacker-squad-demo-v03&pkg=App&com=ssap0001)**（直开 `App/GameShell`，8 包 9 屏浏览器在线验货）
- **[前往官网查看 16 张竖版实拍拆解 →](https://maker.fairygui.dev/showcase/#slacker-squad-demo)**
- **桌面端一键体验**：在桌面端 Studio 启动页点击 **「摸鱼大魔王（竖版放置 RPG）」** 卡片即可克隆本地可编辑副本

<table>
  <tr>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_01_HomePanel_zh.png" alt="《摸鱼大魔王》HomePanel 天台挂机主战场实拍" width="100%" />
      <sub><strong>天台挂机主战场</strong><br />5 浮窗钮 · 三态战斗</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_02_HeroPanel_zh.png" alt="《摸鱼大魔王》HeroPanel 工位英雄养成实拍" width="100%" />
      <sub><strong>工位英雄养成</strong><br />6 位原创英雄 · GList 绑定</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_03_ChestPanel_ready.png" alt="《摸鱼大魔王》ChestPanel 疯狂开宝箱实拍" width="100%" />
      <sub><strong>疯狂开宝箱</strong><br />MovieClip 光晕 · 10 连弹层</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_04_SquadPopup_zh.png" alt="《摸鱼大魔王》SquadPopup 五人布阵弹窗实拍" width="100%" />
      <sub><strong>五人阵容布阵</strong><br />2+3 羁绊 · DialogFrame</sub>
    </td>
  </tr>
  <tr>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_06_TowerPanel_zh.png" alt="《摸鱼大魔王》TowerPanel 深夜摩天楼爬塔实拍" width="100%" />
      <sub><strong>深夜写字楼爬塔</strong><br />107F–110F · Boss 悬赏</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_07_WelfarePanel_checkin.png" alt="《摸鱼大魔王》WelfarePanel 福利中心七日签到实拍" width="100%" />
      <sub><strong>福利签到与双轨战令</strong><br />补齐第 5 页签 · 活动头图</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_05_EquipForgePopup_zh.png" alt="《摸鱼大魔王》EquipForgePopup 装备强化升星弹窗实拍" width="100%" />
      <sub><strong>装备强化与升星</strong><br />属性对比 · 升级爆发光效</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_09_SettingsPopup_zh.png" alt="《摸鱼大魔王》SettingsPopup 系统设置弹窗与实时 Spine 实拍" width="100%" />
      <sub><strong>系统设置 + Spine 4.1</strong><br />真滑块/开关/三语下拉框</sub>
    </td>
  </tr>
</table>

<details>
<summary>展开查看其余实拍状态（全服榜单 / 茶水间团本 / 主战场大招与胜利 Spine / 750×1624 全面屏）</summary>
<br />
<table>
  <tr>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_08_RankPopup_rank.png" alt="《摸鱼大魔王》RankAndClubPopup 全服战力排行榜实拍" width="100%" />
      <sub><strong>全服战力排行榜</strong><br />前三名领奖台 · 零冗余图集</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_08b_RankPopup_club.png" alt="《摸鱼大魔王》RankAndClubPopup 茶水间俱乐部团本实拍" width="100%" />
      <sub><strong>茶水间俱乐部</strong><br />团本 Boss 进度 · 成员贡献</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_01e_HomePanel_victory.png" alt="《摸鱼大魔王》HomePanel 闯关胜利弹层与 Spine 吉祥物实拍" width="100%" />
      <sub><strong>主战场胜利 + Spine</strong><br />GLoader3D 实时骨骼欢呼</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_01c_HomePanel_750x1624.png" alt="《摸鱼大魔王》HomePanel 750×1624 全面屏真拉伸实拍" width="100%" />
      <sub><strong>全面屏 750×1624</strong><br />零碰撞零断层 Relations</sub>
    </td>
  </tr>
</table>
</details>

---

## 快速开始

以下步骤仅供本地实验评估，请使用独立测试目录或已备份的工程副本。

### 方式一：桌面端 Studio（推荐 · 当前版本 `v0.3.0`）

预构建安装包发布在 [GitHub Releases (`v0.3.0`)](https://github.com/OpenFairyGUI/FairyGUI-Maker/releases/tag/v0.3.0)（亦可在[官网下载页](https://maker.fairygui.dev/download/)查看详情），所有产物均附带 `SHA256SUMS.txt`：

| 平台 | 发行包 | 说明 |
|---|---|---|
| **Windows (`x64`)** | `FairyGUI-Maker-0.3.0-win-x64-setup.exe` / `...-portable.exe` | NSIS 安装版与免安装便携版；首次如遇 SmartScreen 提示请点「更多信息 → 仍要运行」 |
| **macOS (`arm64` / `x64`)** | `FairyGUI-Maker-0.3.0-mac-{arm64,x64}.{dmg,zip}` | 分别提供 Apple Silicon 与 Intel 包；拖入 `/Applications` 后请按下方提示解除 Gatekeeper 隔离 |

> [!NOTE]
> **macOS 早期预览版 Gatekeeper 说明**：当前安装包采用 ad-hoc 本地签名，首次拖入 `/Applications` 后若系统提示「已损坏」或「无法验证开发者」，执行以下命令即可正常打开：
> ```bash
> xattr -cr "/Applications/FairyGUI Maker.app"
> open "/Applications/FairyGUI Maker.app"
> ```

**启动后三步开跑**：
1. 在启动页一键点击官方双示例卡片（横版 **《果冻消消乐》** / 竖版 **《摸鱼大魔王》**），或选择/拖入本地 `.fairy` 工程目录 / 新建空白工程。
2. 在「设置」配置云端 BYOK 模型、本地模型（Ollama / LM Studio / vLLM）或本机 CLI 引擎（Claude Code / Codex / Antigravity / OpenCode / Cursor Agent）。
3. 在三栏画布实时审阅、选元素或批注改稿，满意后点击 **「保存并发布验证」** 或一键导出 `.fui` 到游戏客户端目录。

**源码启动或本地打包桌面端**（需要 Node.js `>=22.18` 与 pnpm `10.14.0`，详见 [CONTRIBUTING.md](./CONTRIBUTING.md)）：

```powershell
pnpm install --frozen-lockfile
pnpm dev:desktop
```

### 方式二：CLI 与无头 MCP Host（适合开发者 / 自动化评测）

npm 包名为 `@openfairygui/fairygui-maker`，CLI 命令为 `fairygui-maker`，需要 Node.js `>=22.18`（当前版本 `0.3.0`；源码构建可使用 `pnpm cli -- ...`）：

```powershell
$env:FAIRYGUI_MAKER_TOKEN = "replace-with-at-least-24-characters"
npx @openfairygui/fairygui-maker@0.3.0
```

服务默认监听 `127.0.0.1:3847`，输出 Workbench URL 与 MCP 端点 `http://127.0.0.1:3847/mcp`。常用参数：

```powershell
npx @openfairygui/fairygui-maker@0.3.0 --port 3900
npx @openfairygui/fairygui-maker@0.3.0 --data-dir E:\FairyGUI\maker-data      # 等价 FAIRYGUI_MAKER_DATA_DIR
npx @openfairygui/fairygui-maker@0.3.0 --allow-save E:\Projects\MyFairyGUI     # 仅本次进程预授权指定工程普通保存
npx @openfairygui/fairygui-maker@0.3.0 --headless-browser msedge               # chrome | msedge | chromium；或 --no-headless
npx @openfairygui/fairygui-maker@0.3.0 view E:\Projects\MyFairyGUI             # 只读快照预览模式（不注册写工具）
```

- **工作目录边界**：完整模式下 Backend 仅允许访问启动目录及其子目录，并自动排除 Maker 数据目录及其祖先工程；若启动目录就是工程本身，请通过 `--data-dir` 将私有数据目录放到工程外。
- **无头渲染**：CLI 启动的 Host 默认在没有打开的浏览器页面时自动调用本机 Chrome/Edge 加载 Viewer/Player；桌面端则直接复用内嵌隐藏窗口，无需探测外部浏览器。

---

## 连接外部 Agent 与 Skill

Maker 只对外暴露一个 Streamable HTTP MCP 端点 `/mcp`，鉴权头为 `Authorization: Bearer <启动令牌>`（请存放于私密环境变量，切勿提交到仓库）。桌面端用户可直接在顶栏 **「外部 MCP」** 一键写入 9 款客户端配置；手动配置示例如下：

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

---

## 安全与兼容边界

- **本地绑定与沙箱**：Host 仅绑定 `127.0.0.1` 并校验 Host/Origin/Bearer；Viewer 与 Player 运行在不透明源隔离 iframe（`sandbox="allow-scripts"` + `credentialless` + CSP），无法访问 Host Cookie、审批令牌或目录句柄。
- **保存授权（Host Save Grant）**：未授权的 `save_session` / `materialize_session` 返回 `save_approval_required` 而不写盘。桌面端通过内联审批卡与主进程受控 IPC 放行；CLI 模式由所有者在 Dashboard 用独立 `FAIRYGUI_MAKER_APPROVAL_TOKEN` 验证后批准单次或本次会话普通保存（`force: true`、显式 `targetPath` 与 `materialize` 始终单次确认）。
- **设计源导入边界**：面向已有大工程增量拼页请使用桌面端内置 PSD/Figma 插件与 `fairygui-maker handoff` 工作流（见 [设计源解析插件与 Hand-off](./docs/design-source-plugins.md)）；旧版整稿离线导入 CLI（`import` / `reimport`）已冻结维护（见 [设计源导入（已冻结）](./docs/design-import.md)）。
- **兼容基线**：

| 项目 | 当前基线 |
|---|---|
| Node.js / pnpm | Node.js `>=22.18`（CI 覆盖 Node 22 / 24）；pnpm `10.14.0` |
| OpenFairyGUI | `@openfairygui/core` / `backend` / `functions` / `mcp` `0.16.0` |
| 桌面壳 | Electron 45（内置 Node 24 与 Chromium，打包排除 `playwright-core`） |
| 渲染 Runtime | 冻结版 LayaAir `3.4.4`（含 Spine `3.7–4.2` 多版本实时运行时）+ FairyGUI Web Runtime（Viewer 协议 v7） |
| 浏览器（Web Workbench 模式） | 稳定版 Chrome / Edge（目录绑定依赖 File System Access API） |

## 升级与卸载

```powershell
npx -y @openfairygui/fairygui-maker@0.3.0 --version
npm install --global @openfairygui/fairygui-maker@0.3.0
npm uninstall --global @openfairygui/fairygui-maker
```

卸载不会自动删除 `--data-dir`、`.fairygui-maker` 或桌面端 `userData/maker-data`，确认不再需要 Artifact 与视觉基线后可手动清理。

## 文档导航

- **官网使用文档**：[maker.fairygui.dev](https://maker.fairygui.dev/)（含[下载页](https://maker.fairygui.dev/download/)、[三栏工作台指南](https://maker.fairygui.dev/guides/desktop-studio/)、[Design Hand-off](https://maker.fairygui.dev/guides/design-handoff/)、[AI 素材生成](https://maker.fairygui.dev/guides/asset-generation/)、[9 屏示例拆解](https://maker.fairygui.dev/showcase/)）
- [参与开发与本地构建](./CONTRIBUTING.md)：源码开发、桌面端构建、`pnpm test` / `test:browser` / `test:memory` 与 Golden 更新约定
- [核心架构与协议契约](./docs/architecture.md)：Host、桌面壳、Viewer/Player 双链路、Render Session 协议 v7、保存授权、隔离与预算、Artifact 存储及全部 REST/MCP 接口
- [桌面端产品与架构基线](./docs/desktop.md)：三栏画布工作台、内置 BYOK/本地模型 Runner、多画板、批量切图与快捷导出 `.fui`
- [设计源解析插件与 Design Hand-off](./docs/design-source-plugins.md)：子进程隔离 `DesignSourcePlugin v1` 协议、PSD/Figma 内置插件与增量复用工作流
- [Agent UI 素材生成方案](./docs/agent-asset-generation.md)：双轨素材生产（`generate_svg_asset` + AI 位图生图）、双模式入包审批与原地重抽
- [外部媒体资源与运行时方案](./docs/external-media-assets.md)：LayaAir `3.4.4` 运行时升级与音效、位图字体、序列帧、Spine `3.7–4.2` 实时渲染架构
- [设计源导入（已冻结）](./docs/design-import.md)：旧版整稿 `import` / `reimport` CLI、Bundle v1、ImportDocument v1 与三方合并规范
- [Agent 任务评测](./docs/agent-evals.md)：`pnpm eval:agent` 评测任务、隔离判定与各版本实测记录
- [发布检查清单](./docs/release-checklist.md) · [变更日志](./CHANGELOG.md) · [第三方声明](./THIRD_PARTY_NOTICES.md) · [MIT License](./LICENSE)

## 在 OpenFairyGUI 生态中的位置

| 产品 | 站点 / 仓库 | 定位与职责 |
|---|---|---|
| **OpenFairyGUI** | [fairygui.dev](https://fairygui.dev/) · [GitHub](https://github.com/OpenFairyGUI/OpenFairyGUI) | 无头 FairyGUI 工程内核：UAM 模型、事务协议、二进制读写、发布器与底层 MCP |
| **FairyGUI Editor Online** | [editor.fairygui.dev](https://editor.fairygui.dev/) · [GitHub](https://github.com/OpenFairyGUI/FairyGUI-Editor-Online) | 运行在浏览器中的 FairyGUI 工程可视化编辑器 |
| **FairyGUI Maker（本项目）** | [maker.fairygui.dev](https://maker.fairygui.dev/) | AI 原生本地桌面工作台与 Agent 套件（Studio、Hand-off、AI 素材生成、Viewer/Player 验收与视觉回归） |
| **FairyGUI 官方产品** | [fairygui.com](https://fairygui.com/) | FairyGUI 官方桌面编辑器与 Unity / LayaAir / Cocos / Unreal 官方 SDK |
