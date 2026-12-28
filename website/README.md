# FairyGUI Maker 官网（`maker.fairygui.dev`）

本目录是 FairyGUI Maker 独立官网与面向用户文档站源码，基于 **Astro + Starlight** 构建，与主工程 npm 包（`@openfairygui/fairygui-maker`）及 Electron 安装包物理隔离。

## 本地开发与构建

需要 Node.js `>=22.18` 与 pnpm `10.14.0`：

```powershell
cd website
pnpm install
pnpm dev      # 启动本地开发预览（默认 http://localhost:4321）
pnpm build    # 构建静态产物至 website/dist/
pnpm preview  # 本地预览生产静态构建
```

## 桌面端实拍图资源

`website/src/assets/screenshots/` 存放从真实 Electron 桌面端 Studio 采集的高清实拍图（均由 Astro `<Image />` 自动转为响应式 WebP）：

- `studio-hero-dark.png` / `studio-hero-light.png`：三栏桌面工作台实拍（深色 / 浅色模式，7 包 56 组件官方示例工程《果冻消消乐》`Main/MainPanel` 1920×1080，随站点主题自动切换）
- `studio-multiboard.png`：多分辨率自适应矩阵实拍（《果冻消消乐》`MainPanel` 在 `1920×1080` / `2340×1080` / `1280×720` / `1024×768` / `750×1334` 5 块真拉伸 Relations 画板平铺，零溢出）
- `studio-resources.png`：左侧资源库面板实拍（《果冻消消乐》78 项资产缩略图与右侧 `MainPanel` 实时画布）
- `studio-handoff.png`：Design Hand-off PSD 预检抽屉实拍（加载同画风 `DailySignInPopup.psd` 原生合成真图与 53 节点图层树）
- `studio-image-gen.png`：设置 → AI 图像生成配置页
- `studio-mcp.png`：外部 MCP 客户端（9 款）与 Agent Skill 一键接入弹窗

## 官方示例工程与原生 Player 实拍图

- `website/src/assets/showcase/player_*.png`：由 `examples/jelly-match-demo/` 经原生 LayaAir `3.4.4` Player 采集的 9 张横版实拍图（大厅中/英 + `en` Branch、七日签到、任务成就、商店礼包、排行榜、系统设置叠加大厅底图，以及局内战斗 HUD 对局态/胜利态叠加海岛暗海背景）。
- `website/src/assets/showcase/slacker_*.png`：由 `examples/slacker-squad-demo/`（8 包 · 59 组件 · `App/GameShell` 五页签交互总装壳 + 9 屏）经原生 LayaAir `3.4.4` Player 采集的 16 张竖版实拍图（覆盖 `App/GameShell` 5 页签切换态/英文/`750×1624` 全面屏、主战场大招/胜利+Spine、装备强化、10 连奖励、深夜爬塔、战令、排行榜/茶水间俱乐部与系统设置+Spine）。
- `website/public/demos/jelly-match-demo.zip` 与 `website/public/demos/slacker-squad-demo.zip`：标准 POSIX 路径离线示例包，已配合 `website/public/_headers` 为 `/demos/*` 开放 `Access-Control-Allow-Origin: *`，支持远程深链一键导入 `FairyGUI Editor Online` 及官网宽屏 `<dialog>` 懒加载在线交互预览。
  - `FairyGUI-Editor-Online` 生产部署流水线已默认注入 `VITE_TRUSTED_ASSET_ORIGINS=https://maker.fairygui.dev`，可跳过首次跨源导入确认弹窗。

## Cloudflare Pages 自动部署（`maker.fairygui.dev`）

官网由 `.github/workflows/website.yml` 通过 Cloudflare Pages Direct Upload 自动构建并发布至 **`fairygui-maker`** 项目（无需手动上传静态目录）：

- **触发时机**：改动 `website/**` 或 `.github/workflows/website.yml` 时，PR 仅运行只读构建与产物校验（不接触部署密钥）；合并到 `main` 或手动触发 `workflow_dispatch` 后自动执行 `deploy` job。
- **必需 Secrets**（推荐在 `OpenFairyGUI` GitHub Organization 级配置并共享给 `FairyGUI-Maker` 与 `FairyGUI-Editor-Online`）：
  - `CLOUDFLARE_API_TOKEN`：最小权限自定义 Token（`Account → Cloudflare Pages → Edit`）
  - `CLOUDFLARE_ACCOUNT_ID`：Cloudflare Account ID
- **可选 Variables**：
  - `CF_PAGES_PROJECT_NAME`：默认 `fairygui-maker`
  - `CF_PAGES_PRODUCTION_BRANCH`：留空时自动查询 Cloudflare Pages API 获取项目当前 `production_branch`，确保 Direct Upload 始终命中生产环境而非 Preview
- **构建产物**：`website/dist/`（包含 `public/_headers`、`public/demos/jelly-match-demo.zip` 与 `public/demos/slacker-squad-demo.zip`）
- **Custom domain**：`maker.fairygui.dev`（在 `fairygui.dev` DNS 绑定至该 Cloudflare Pages 项目）

上线后建议同步：
1. 在 `OpenFairyGUI` 主站（`fairygui.dev`）首页「推荐项目」补充 **FairyGUI Maker** 卡片指向 `https://maker.fairygui.dev/`；
2. 更新主仓库 `package.json` 的 `homepage` 字段与 `scripts/verify-release-inputs.mjs` 断言。
