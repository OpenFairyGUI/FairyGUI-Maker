# FairyGUI Maker

> An AI-native local studio and Agent toolkit for FairyGUI: zero-CLI desktop app, live canvas preview, PSD/Figma Design Hand-off, AI UI asset generation, Streamable HTTP MCP, and native published-artifact verification.

[简体中文](./README.md) · [English](./README.en.md) · [Website & Live Demo](https://maker.fairygui.dev/en/) · [OpenFairyGUI Ecosystem](https://fairygui.dev/en/)

> [!WARNING]
> **Early-stage experimental software — not yet suitable for production or real-world project development.** Use only on test projects or backed-up copies. Workflows, schemas, and storage formats may change as the project matures.

FairyGUI Maker builds on [OpenFairyGUI](https://github.com/OpenFairyGUI/OpenFairyGUI). OpenFairyGUI provides the headless project model, UAM, transactions, publishing, and backend runtime; FairyGUI Maker layers a **Desktop Studio**, local Host, Streamable HTTP MCP server, CLI, and reusable Agent Skill on top.

FairyGUI Maker is neither a full replacement editor nor an official FairyGUI product. All rights to the "FairyGUI" name, logo, and trademarks belong to their respective owners; visit the [official FairyGUI website](https://fairygui.com/) for official products.

## Core Workflows

Humans and Agents share the same stable IDs, revisions, and render sessions. Whether driving edits via the built-in Desktop Studio chat or an external MCP client, edits happen in an unsaved in-memory session, preview live, and only hit disk after explicit approval:

| Goal | Primary Entry | Persistence Boundary |
|---|---|---|
| Visual UI authoring, multi-artboard review, `.fui` export | **Desktop Studio** (built-in BYOK / local-model Agent) | Edits stay in unsaved draft until approved; `.fui` export to a game project is strictly human-triggered and preserves `.meta` files |
| Incremental page assembly from `.psd` / `.fig` / Figma URL | Desktop drag-and-drop or `handoff extract` + MCP | Staged in private `design-handoffs/`; only selected slices enter unsaved draft while reusing `Common` components |
| Generate missing UI panels, skins, banners, or icons | `generate_svg_asset` / `generate_image_asset` / `import_image_assets` | Staged in private `generated-assets/`, imported to `/ai_generated/` in the unsaved draft (`auto` or `confirm` mode) |
| Inspect, edit, and save `.fairy` projects via external Agent | OpenFairyGUI Backend MCP session | Revision-checked (`expectedRevision`) with owner approval (Desktop inline card or `--allow-save` / Dashboard token) |
| Preview unpublished components | Viewer (Desktop canvas / headless / browser) | Render-session memory only; never writes `.fairy` or `.fui` |
| Publish saved project and verify native runtime | `publish_artifact` → native LayaAir Player | Writes only Maker's private data directory; immutable Artifact with `run_ui_scenario` and visual baselines |
| Audit project asset health | Desktop "Asset Health" / `inspect_project_assets` | Read-only advisory analysis at a pinned revision (references, broken links, unused, duplicates, conflicts) |

> Viewer previews unpublished project state and does not prove published behavior; validate final `.fui` / `_fui.bytes` output in Player.

## Quick Start

### Option 1: Desktop Studio (Recommended for Designers & General Evaluation)

The Electron desktop shell embeds Maker Host and a hidden Chromium renderer—no external Node.js or browser discovery required:

- **Prebuilt binaries**: Download Windows (`x64` NSIS installer / Portable) or macOS (`arm64` / `x64` DMG & ZIP, with `SHA256SUMS.txt`) builds from [GitHub Releases](https://github.com/OpenFairyGUI/FairyGUI-Maker/releases). Early preview macOS builds are ad-hoc signed; after copying `FairyGUI Maker.app` into `/Applications`, run `xattr -cr "/Applications/FairyGUI Maker.app"` if Gatekeeper blocks first launch.
- **From source**: Run `pnpm install --frozen-lockfile && pnpm dev:desktop` (see [CONTRIBUTING.md](./CONTRIBUTING.md)).

Three steps after launch:
1. Click **"体验官方示例工程"** on the launcher to open a writable copy of the bundled 7-screen **Jelly Match UI** demo ([`examples/jelly-match-demo/`](./examples/jelly-match-demo/), 56 components, 3-locale i18n, `en` UI Branch, Spine, and layered `DailySignInPopup.psd`), or open/create any local `.fairy` project folder.
2. Configure a cloud BYOK provider (Anthropic, OpenAI, Gemini, DeepSeek, Qwen, OpenRouter, custom gateway) or a local model server (Ollama, LM Studio, vLLM, llama.cpp) in Settings—keys are encrypted via Electron `safeStorage` (DPAPI / Keychain). You can also drive local CLI engines (Claude Code, Codex, Antigravity `agy`, OpenCode, Cursor Agent).
3. Iterate in the three-pane Studio (components/layers/health + live Viewer/Player/Diff/Multi-Artboard canvas + AI chat & inline save approvals), then **Save & Publish Verify** or export `.fui` directly to your game client directory.

> The top-bar **External MCP** dialog detects and configures **9 MCP clients** in one click (Claude Code, Codex, Cursor, Antigravity, Windsurf, VS Code Copilot, OpenCode, Cline, Roo Code) and syncs the global `use-fairygui-maker` Agent Skill.

### Option 2: CLI & Headless MCP Host (Developers & CI/Evals)

Package: `@openfairygui/fairygui-maker` · CLI: `fairygui-maker` · Requires Node.js `>=22.18`:

```powershell
$env:FAIRYGUI_MAKER_TOKEN = "replace-with-at-least-24-characters"
npx @openfairygui/fairygui-maker@0.2.0
```

Listens on `127.0.0.1:3847` by default and exposes the Workbench plus Streamable HTTP MCP at `http://127.0.0.1:3847/mcp`:

```powershell
npx @openfairygui/fairygui-maker@0.2.0 --port 3900
npx @openfairygui/fairygui-maker@0.2.0 --data-dir E:\FairyGUI\maker-data
npx @openfairygui/fairygui-maker@0.2.0 --allow-save E:\Projects\MyFairyGUI
npx @openfairygui/fairygui-maker@0.2.0 view E:\Projects\MyFairyGUI          # read-only snapshot mode
```

Full mode registers **23** Maker MCP tools alongside OpenFairyGUI Backend tools (`view` mode exposes **14** read-only/preview/baseline tools only). The portable Agent Skill lives in [`.agents/skills/use-fairygui-maker/SKILL.md`](./.agents/skills/use-fairygui-maker/SKILL.md).

## Compatibility Baseline

| Component | Baseline |
|---|---|
| Node.js / pnpm | Node.js `>=22.18` (CI covers 22 & 24); pnpm `10.14.0` |
| OpenFairyGUI | `@openfairygui/core` / `backend` / `functions` / `mcp` `0.14.0` |
| Desktop Shell | Electron 45 (bundled Node 24 & Chromium; `playwright-core` excluded from desktop builds) |
| Browser Runtime | Frozen LayaAir `3.4.4` (with Spine `3.7–4.2` runtimes) + FairyGUI Web Runtime (Viewer protocol v7) |

## Documentation

Primary detailed technical docs are currently maintained in Chinese under `docs/`:

- [CONTRIBUTING.md](./CONTRIBUTING.md) — Local development, desktop packaging, tests, and visual golden workflow
- [docs/architecture.md](./docs/architecture.md) — Core architecture, Host/Desktop boundaries, Render Session v7, Host Save Grants, isolation, budgets, and REST/MCP APIs
- [docs/desktop.md](./docs/desktop.md) — Desktop Studio UX, multi-artboard, built-in BYOK Agent runner, slice import, and `.fui` export
- [docs/design-source-plugins.md](./docs/design-source-plugins.md) — `DesignSourcePlugin v1` isolated child-process protocol and Design Hand-off workflow
- [docs/agent-asset-generation.md](./docs/agent-asset-generation.md) — Dual-track SVG & AI raster asset generation and approval pipeline
- [docs/external-media-assets.md](./docs/external-media-assets.md) — LayaAir `3.4.4` runtime upgrade and Sound / BitmapFont / MovieClip / Spine roadmap
- [docs/design-import.md](./docs/design-import.md) — Frozen whole-project `import` / `reimport` CLI, Bundle v1, and ImportDocument v1 specification
- [docs/agent-evals.md](./docs/agent-evals.md) · [docs/release-checklist.md](./docs/release-checklist.md) · [CHANGELOG.md](./CHANGELOG.md) · [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) · [LICENSE](./LICENSE)

## Ecosystem

- [OpenFairyGUI](https://github.com/OpenFairyGUI/OpenFairyGUI) ([fairygui.dev](https://fairygui.dev/en/)) — Headless FairyGUI SDK, CLI, and MCP core
- [FairyGUI Editor Online](https://github.com/OpenFairyGUI/FairyGUI-Editor-Online) ([editor.fairygui.dev](https://editor.fairygui.dev/)) — Browser-based FairyGUI project editor
- [FairyGUI Official](https://fairygui.com/) — Official FairyGUI desktop editor and game engine runtimes
