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

- `studio-hero-dark.png` / `studio-hero-light.png`：三栏桌面工作台实拍（深色 / 浅色模式，一句话生成的 1920×1080 三消游戏首页，随站点主题自动切换）
- `studio-multiboard.png`：多分辨率自适应矩阵实拍（`1920×1080` / `2340×1080` / `1280×720` / `750×1334` 2×2 四画板平铺）
- `studio-resources.png`：左侧资源库面板实拍（`/ai_generated/` 生成的精绘图标、主视觉与 `Common` 切图缩略图）
- `studio-handoff.png`：Design Hand-off PSD 预检抽屉
- `studio-image-gen.png`：设置 → AI 图像生成配置页
- `studio-mcp.png`：外部 MCP 客户端与 Agent Skill 一键接入弹窗

## 官方示例工程与原生 Player 实拍图

- `website/src/assets/showcase/player_*.png`：由 `examples/jelly-match-demo/` 经原生 LayaAir `3.4.4` Player 采集的 9 张高清实拍图（大厅中/英 + `en` Branch、七日签到、任务成就、商店礼包、排行榜、系统设置、局内战斗 HUD 对局态/胜利态），在首页与 `/showcase/` 专题页展示。
- `website/public/demos/jelly-match-demo.zip`：标准 POSIX 路径离线示例包（可直接下载并拖入 `https://editor.fairygui.dev/` 在线导入）。

## Cloudflare Pages 部署（`maker.fairygui.dev`）

推荐与 `editor.fairygui.dev` 一致，托管于 Cloudflare Pages：

- **Root directory**：`website`
- **Build command**：`pnpm install --frozen-lockfile && pnpm build`
- **Build output directory**：`dist`
- **Node version**：`24`
- **Custom domain**：`maker.fairygui.dev`（在 `fairygui.dev` DNS 添加对应 CNAME）

上线后建议同步：
1. 在 `OpenFairyGUI` 主站（`fairygui.dev`）首页「推荐项目」补充 **FairyGUI Maker** 卡片指向 `https://maker.fairygui.dev/`；
2. 更新主仓库 `package.json` 的 `homepage` 字段与 `scripts/verify-release-inputs.mjs` 断言。
