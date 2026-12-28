# 《摸鱼大魔王》（`SlackerSquadDemo`）

由 **FairyGUI Maker** 100% 自举打造的 `750×1334` 竖版幽默放置挂机 RPG 官方旗舰示例工程（MIT 开源）：采用粗黑墨线（`#241811`）漫画视觉体系与 **「`Common` → 6 大独立业务包 → `App/GameShell` 交互总装壳」** 三层工程架构，完整覆盖 **8 包 · 59 组件 · 9 大竖屏 + 5 页签可点切屏总装壳**。

## 工程结构与三层分包架构

| 包名 | 组件 | 说明 |
|---|---|---|
| `App` | `GameShell`（`750×1334`，零自有图集） | **五页签可交互总装壳**：通过 `nav` Controller + `gearDisplay` 真正串联底部 5 个页签（`挂机` / `武将` / `宝箱` / `布阵` / `福利`），支持一键点击切屏与「状态矩阵」一次横铺 5 大核心界面，且实测 `750×1624` / `750×1206` 零碰撞 |
| `Common` | 49 个通用组件（1 张图集 110 精灵） | 全套漫画风按钮、三色进度条、真 `GSlider` / `ToggleSwitch` / `GComboBox`、列表项模板、`comic_num` 位图字体、3 组 MovieClip（`fx_chest_glow` / `fx_slash_crit` / `fx_levelup_burst`）、**Spine `4.1.24` `slacker_mascot`** 与 5 种 WAV 音效 |
| `Main` | `HomePanel`（`750×1206`） | 独立解耦的天台挂机主战场（仅依赖 `Common`）：5 枚浮窗活动钮、Boss 吐槽气泡、`battleState` 三态（待机 / 大招斩击 / 通关胜利 + Spine）与 `boss_hit` 动效 |
| `Growth` | `HeroPanel`（`750×1206`）、`ChestPanel`（`750×1206`）、`SquadPopup`（`750×1334`）、`EquipForgePopup`（`750×1334`） | 6 位原创动物英雄 `GList` 绑定与详情卡；4 档宝箱（默认黄金箱）+ 10 连奖励弹层与弹性动效；前 2 后 3 羁绊布阵弹窗；四槽位神器强化对比与升级光爆 |
| `Campaign` | `TowerPanel`（`750×1334`） | 深夜 KPI 摩天楼爬塔（107F–110F 阶梯层卡、Boss 悬赏条与 `boss_clear` 结算弹层） |
| `Activity` | `WelfarePanel`（`750×1206`） | 福利中心：活动漫画头图 Banner、7 日带薪打卡网格与免费/豪华双轨战令 `GList` |
| `Social` | `RankAndClubPopup`（`750×1334`） | 零额外图集双页签社交弹窗：全服前三名领奖台榜单 + 茶水间俱乐部 Boss 团本 |
| `System` | `SettingsPopup`（`750×1334`） | 滑槽锚定 `GSlider` 音量控制、3 枚 `ToggleSwitch`、中/英/日三语 `GComboBox`、礼包码与实时 Spine 吉祥物预览 |

## 质量与多语言基线

- **结构与工艺体检**：`validate_session` **0 问题**、`lint_component_craft` **0 错误 / 0 告警**、`audit_project_footprint` **0 冗余**
- **全面屏自适应**：`App/GameShell` 经 `audit_responsive_layout` 在 `750×1624` 与 `750×1206` 双分辨率下 **0 碰撞、0 越界**
- **三语本地化**：`i18n/zh-CN.xml`、`i18n/en-US.xml`、`i18n/ja-JP.xml` 完整覆盖 **314 条词条**，支持在 Viewer 与原生 LayaAir `3.4.4` Player 中实时切换
