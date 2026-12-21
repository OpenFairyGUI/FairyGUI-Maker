# 外部设计源解析插件开发示例模板（`DesignSourcePlugin v1`）

本目录是一个**零第三方依赖、可直接安装运行**的外部设计源插件模板，用于演示如何在不修改 FairyGUI Maker 主程序的前提下，将自定义设计工具格式（如 MasterGo、Pixso、Sketch 或公司自研 UI 描述格式）接入 Maker 桌面端、CLI 与 MCP 工作流。

完整协议规范见 [设计源解析插件与 Design Hand-off 架构与协议规范](../../design-source-plugins.md)。

## 目录结构

```text
external-design-plugin/
├── plugin.json      # 声明插件 ID、支持扩展名、能力与超时预算（kind 必须为 "external"）
├── worker.mjs       # 独立 Node 子进程入口（NDJSON over stdio 实现 health / inspect / extract）
├── sample.uidesign  # 可直接测试的示例设计文件
└── README.md
```

## 快速试用

### 方式一：在桌面端安装并启用
1. 打开 FairyGUI Maker 桌面端，点击右上角 **⚙ 设置 → 设计源插件**；
2. 点击 **「安装外部插件…」**，选择本目录 `docs/examples/external-design-plugin`；
3. 核实插件来源后，点击列表中的 **「启用」**（出于安全边界，新安装的外部插件默认停用）；
4. 将 `sample.uidesign` 拖入工作台或点击对话栏 **「设计稿」** 即可体验预检与 AI 拼装。

### 方式二：通过 CLI 供外部 Coding Agent（Claude Code / Codex）消费
将本目录复制到 `--data-dir/plugins/example.thirdparty.uidesign` 并启用后，即可直接执行：

```powershell
fairygui-maker handoff inspect docs/examples/external-design-plugin/sample.uidesign --data-dir .maker-data
fairygui-maker handoff extract docs/examples/external-design-plugin/sample.uidesign --data-dir .maker-data
```

提取产物严格遵循 `Maker Import Bundle v1`，既可由 MCP 工具 `inspect_design_handoff` / `import_handoff_assets` 供 Agent 在现有大型 `.fairy` 工程中增量拼页，也可通过 `fairygui-maker handoff compile <handoffId> --out <new-dir>` 直接整稿编译为全新 `.fairy` 工程。

## 安全红线
- `plugin.json` 中 `kind` 必须为 `"external"`，禁止使用 `maker.builtin.*` 保留前缀；
- `entry` 必须位于插件目录内，禁止路径穿越或越界软链接；
- 子进程运行于裁剪后的最小环境变量中，无法读取宿主 Maker Token、Approval Token 或任意 BYOK LLM Key；
- 宿主在接收 `extract` 产物前会对 `bundle/` 执行完整 `parseMakerImportBundleV1` 字节摘要与路径边界校验。
