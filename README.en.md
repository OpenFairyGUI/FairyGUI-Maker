<div align="center">
  <a href="https://maker.fairygui.dev/en/">
    <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/logo.svg" alt="FairyGUI Maker Logo" width="76" height="76" />
  </a>
  <h1>FairyGUI Maker</h1>
  <p>
    <strong>An AI-native local studio and Agent toolkit for FairyGUI</strong><br />
    Open any <code>.fairy</code> project in a zero-CLI Desktop Studio or connect 9 MCP clients—iterate safely in unsaved drafts, approve disk writes, and verify in the native LayaAir <code>3.4.4</code> Player.
  </p>

  <p>
    <a href="https://github.com/OpenFairyGUI/FairyGUI-Maker/releases/latest"><img src="https://img.shields.io/github/v/release/OpenFairyGUI/FairyGUI-Maker?include_prereleases&label=Release&color=f59e0b" alt="Latest Release" /></a>
    <a href="https://maker.fairygui.dev/en/download/"><img src="https://img.shields.io/badge/Desktop-Windows%20%7C%20macOS-2563eb" alt="Desktop Windows and macOS" /></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.18-339933" alt="Node.js >=22.18" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-0ea5e9" alt="MIT License" /></a>
    <a href="https://maker.fairygui.dev/en/"><img src="https://img.shields.io/badge/Website-maker.fairygui.dev-f69a24" alt="Official Website" /></a>
  </p>

  <p>
    <a href="./README.md">简体中文</a> ·
    <strong>English</strong> ·
    <a href="https://maker.fairygui.dev/en/">Website &amp; Docs</a> ·
    <a href="https://github.com/OpenFairyGUI/FairyGUI-Maker/releases/tag/v0.3.0">Download Desktop v0.3.0</a> ·
    <a href="https://maker.fairygui.dev/en/showcase/">Dual Official Demos</a> ·
    <a href="https://fairygui.dev/en/">OpenFairyGUI Ecosystem</a>
  </p>

  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-hero-light.png" />
    <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-hero-dark.png" alt="FairyGUI Maker Desktop Studio capture showing the official 7-package Jelly Match UI demo (Main/MainPanel 1920×1080) on the live LayaAir 3.4.4 canvas" width="100%" />
  </picture>
  <p>
    <sub>Real Desktop Studio capture (automatically follows GitHub dark / light theme): official 7-package, 56-component Jelly Match UI demo (<code>Main/MainPanel 1920×1080</code>) live in LayaAir <code>3.4.4</code> with component tree, asset health, and AI workbench</sub>
  </p>
</div>

> [!WARNING]
> **Early-stage experimental software — not yet suitable for production or real-world project development.** Use only on test projects or backed-up copies. Workflows, schemas, and storage formats may change as the project matures.

FairyGUI Maker builds on [OpenFairyGUI](https://github.com/OpenFairyGUI/OpenFairyGUI). OpenFairyGUI provides the headless project model, UAM, transactions, publishing, and backend runtime; FairyGUI Maker layers a **Desktop Studio**, local Host, Streamable HTTP MCP server, CLI, and reusable Agent Skill on top.

FairyGUI Maker is neither a full replacement editor nor an official FairyGUI product. All rights to the "FairyGUI" name, logo, and trademarks belong to their respective owners; visit the [official FairyGUI website](https://fairygui.com/) for official products.

---

## Desktop Studio: Zero-CLI AI Workbench

Packaged with **Electron 45**, Desktop Studio embeds Maker Host, Node 24, and a hidden Chromium renderer—open any local `.fairy` folder directly with zero external Node.js, browser path, or startup token setup:

- **Three-Pane Visual Workbench**: Left pane for packages, components, resources, layer tree, and Asset Health (with batch slice drag-and-drop and cross-package SHA-256 deduplication); center Stage combining `Edit Preview` (unsaved Viewer), `Published` (native LayaAir `3.4.4` Player), `Before/After Diff` (slider, side-by-side, heatmap), plus `Interact`, `Pick Element`, and `Multi-Pin` annotation modes; right pane for built-in AI chat, inline save approval cards, and per-turn Checkpoint rollback.
- **Multi-Artboard Review (Board View)**: Compare all Controller pages side-by-side (**State Matrix**), inspect live responsive Relations across `1920×1080`, `2340×1080`, `1280×720`, `1024×768`, and `750×1334` (**Multi-Resolution Matrix**), or arrange related screens on a **Free Board** using a single active renderer + offscreen snapshots.
- **Cloud BYOK + Local Models + Local CLI Engines**: Native support for Anthropic, OpenAI, Gemini, DeepSeek, Qwen, OpenRouter, custom gateways, local servers (Ollama, LM Studio, vLLM, llama.cpp), and local CLI agents (Claude Code, Codex, Antigravity `agy`, OpenCode, Cursor Agent); API keys are encrypted via OS-backed Electron `safeStorage` (DPAPI / Keychain).
- **Designer Ergonomics & Full Runtime Media**: Includes a micro-inspector (`1px` / `Shift+10px` keyboard nudges), pseudo-localization & numeric overflow stress testing, per-project UI spec cards (`ProjectUiSpec`), **human-only `.fui` export that preserves Unity `.meta` files**, and frozen LayaAir `3.4.4` rendering with BitmapFonts, MovieClips, WAV/MP3/OGG audio, `strings.xml` i18n / UI Branches, and **live Spine `3.7–4.2` multi-version skeletal playback** across both Viewer and Player.

---

## Core Workflows in Action

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="https://maker.fairygui.dev/en/">
        <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-handoff.png" alt="Design Hand-off drawer inspecting DailySignInPopup.psd with native composite preview and 53-node layer tree" width="100%" />
      </a>
      <p><strong>1. Incremental Design Hand-off (PSD / Figma)</strong></p>
      <p>Drop a <code>.psd</code>, <code>.fig</code>, or Figma URL to extract artboards via isolated child-process plugins with compact coordinates, text styles, suggested 9-slice grids, SHA-256 project dedup, and canvas onion-skin overlay—reusing existing <code>Common</code> components without polluting mature projects.</p>
    </td>
    <td width="50%" valign="top">
      <a href="https://maker.fairygui.dev/en/">
        <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-multiboard.png" alt="Multi-Resolution Artboard Matrix rendering Jelly Match MainPanel across 5 resolutions simultaneously" width="100%" />
      </a>
      <p><strong>2. Multi-Artboard Review &amp; Human-AI Canvas</strong></p>
      <p>Interact directly with live controls, click-to-pick <code>@Package/Component/Node</code> context, or drop multi-pin annotations; expand State Matrix &amp; Multi-Resolution boards to catch Relations bugs immediately and nudge pixels via the micro-inspector.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="https://maker.fairygui.dev/en/">
        <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-resources.png" alt="Resources panel displaying 78 Jelly Match UI assets alongside the live MainPanel canvas" width="100%" />
      </a>
      <p><strong>3. Dual-Track AI UI Asset Generation</strong></p>
      <p>Track A (<code>generate_svg_asset</code>) produces crisp transparent PNGs with auto 9-slice detection and zero extra API keys; Track B (<code>generate_image_asset</code> / <code>import_image_assets</code>) connects OpenAI, Gemini, OpenAI-Compatible gateways, or host image tools with automatic cutout into <code>/ai_generated/</code> for lossless artist replacement.</p>
    </td>
    <td width="50%" valign="top">
      <a href="https://maker.fairygui.dev/en/guides/getting-started/">
        <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-mcp.png" alt="External MCP Clients and Agent Skills one-click setup dialog" width="100%" />
      </a>
      <p><strong>4. One-Click 9-Client MCP &amp; Native Player Verification</strong></p>
      <p>Configure Claude Code, Codex, Cursor, Antigravity, Windsurf, VS Code Copilot, OpenCode, Cline, and Roo Code in one click and sync the portable <code>use-fairygui-maker</code> Skill; disk saves require <code>expectedRevision</code> + Host Save Grants, followed by immutable Artifact publishing and Player scenario/pixel checks.</p>
    </td>
  </tr>
</table>

<details>
<summary>View Desktop Settings → AI Image Generation configuration (Auto / Confirm card modes)</summary>
<br />
<p align="center">
  <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/screenshots/studio-image-gen.png" alt="FairyGUI Maker Desktop Settings AI Image Generation configuration" width="88%" />
  <br />
  <sub>Configure OpenAI Images, Google Gemini Image, or OpenAI-Compatible gateways independently, and toggle between Auto-Import and interactive Confirm Cards with per-item regeneration</sub>
</p>
</details>

### Persistence & Verification Boundaries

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

---

## Official Open-Source Dual Demos (Landscape + Portrait)

### 1. Landscape Casual Match-3: Jelly Match UI (`1920×1080` · 7 Screens)

100% bootstrapped and verified with FairyGUI Maker itself ([`examples/jelly-match-demo/`](./examples/jelly-match-demo/)): **7 packages · 56 components · 373 nodes**, shared `Common` kit, 100% `zh-CN` / `en-US` / `ja-JP` `strings.xml` + `en` UI Branch, BitmapFonts, MovieClips, 4 WAV SFX, Spine rigging, and a companion layered `design_sources/DailySignInPopup.psd`.

- **[Launch Live in FairyGUI Editor Online ↗](https://editor.fairygui.dev/?asset=https%3A%2F%2Fmaker.fairygui.dev%2Fdemos%2Fjelly-match-demo.zip&format=zip&name=JellyMatchDemo&projectKey=fairygui-maker-jelly-match-demo-v02&pkg=Main&com=045rt18j)** (inspect all 7 packages in your browser with zero install)
- **[Explore Both Demos on the Website →](https://maker.fairygui.dev/en/showcase/)**
- **One-Click in Desktop Studio**: Click the **JellyMatchDemo** card on the Desktop launcher to open a writable local copy with `DailySignInPopup.psd`

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_01_MainPanel_zh.png" alt="Native Player capture of Jelly Match MainPanel in Simplified Chinese" width="100%" />
      <sub><strong>Main Lobby (zh-CN)</strong><br />BMFont · MovieClip · Spine · 9-Slice</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_01b_MainPanel_enUS_branchEn.png" alt="Native Player capture of Jelly Match MainPanel in English with en UI Branch" width="100%" />
      <sub><strong>Main Lobby (en-US + Branch)</strong><br />Live <code>strings.xml</code> + <code>en</code> UI Branch</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_02_DailySignInPopup_claimable.png" alt="Native Player capture of 7-Day Daily Sign-In Popup" width="100%" />
      <sub><strong>7-Day Sign-In (+ PSD)</strong><br />Controller Matrix · ItemSlot Reuse</sub>
    </td>
  </tr>
  <tr>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_04_ShopPopup_zh.png" alt="Native Player capture of ShopPopup with summer promo banner" width="100%" />
      <sub><strong>Shop &amp; Promo Bundles</strong><br />Hero Banner · Rarity Slots</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_07_BattleHud_playing.png" alt="Native Player capture of BattleHud in active match gameplay state" width="100%" />
      <sub><strong>Battle HUD (Playing)</strong><br />Board Safe Area · BMFont Moves</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_07b_BattleHud_victory.png" alt="Native Player capture of BattleHud switched to Victory celebration state" width="100%" />
      <sub><strong>Battle HUD (Victory State)</strong><br />Controller-Driven Celebration Overlay</sub>
    </td>
  </tr>
</table>

<details>
<summary>Expand the remaining 3 native Player screens (Quests / Leaderboard / Settings)</summary>
<br />
<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_03_TaskPopup_daily.png" alt="Native Player capture of TaskPopup showing daily quests and progress bar" width="100%" />
      <sub><strong>Quests &amp; Achievements</strong><br />GList · GProgressBar · Tab Controller</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_05_RankPopup_weekly.png" alt="Native Player capture of RankPopup displaying weekly leaderboard rankings" width="100%" />
      <sub><strong>Weekly Leaderboard</strong><br />Top-3 Podium · Scrollable GList · Self Bar</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/player_06_SettingsPopup.png" alt="Native Player capture of SettingsPopup with audio sliders and toggles" width="100%" />
      <sub><strong>Audio &amp; System Settings</strong><br />GSlider · ToggleSwitch · GComboBox · WAV SFX</sub>
    </td>
  </tr>
</table>
</details>

### 2. Portrait Comic Idle RPG: Slacker Squad RPG (`750×1334` · Live 5-Tab Shell + 9 Screens)

An original office-animal bold-ink comic idle RPG ([`examples/slacker-squad-demo/`](./examples/slacker-squad-demo/)) using a clean **3-tier package architecture (`Common` → 6 decoupled feature packages → `App/GameShell`)**: **8 packages · 59 components** (`5 MB` ZIP, 0 Craft Lint warnings, 0 footprint findings), live clickable 5-tab navigation in `App/GameShell`, 100% `zh-CN`/`en-US`/`ja-JP` localization (314 keys), **live Spine `4.1.24` (`slacker_mascot`)**, 3 MovieClip VFX, 5 WAV SFX, native `GSlider` / `ToggleSwitch` / `GComboBox`, and zero-collision `750×1624` fullscreen Relations.

- **[Launch Live in FairyGUI Editor Online ↗](https://editor.fairygui.dev/?asset=https%3A%2F%2Fmaker.fairygui.dev%2Fdemos%2Fslacker-squad-demo.zip&format=zip&name=SlackerSquadDemo&projectKey=fairygui-maker-slacker-squad-demo-v03&pkg=App&com=ssap0001)** (opens `App/GameShell` directly in your browser)
- **[Explore All 16 Portrait Captures on the Website →](https://maker.fairygui.dev/en/showcase/#slacker-squad-demo)**
- **One-Click in Desktop Studio**: Click the **SlackerSquadDemo** card on the Desktop launcher to clone a writable copy

<table>
  <tr>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_01_HomePanel_zh.png" alt="Native Player capture of Slacker Squad HomePanel rooftop idle stage" width="100%" />
      <sub><strong>Rooftop Idle Stage</strong><br />5 Side Buttons · 3 Battle States</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_02_HeroPanel_zh.png" alt="Native Player capture of Slacker Squad HeroPanel roster" width="100%" />
      <sub><strong>Hero Roster &amp; Deck</strong><br />6 Unique Heroes · GList</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_03_ChestPanel_ready.png" alt="Native Player capture of Slacker Squad ChestPanel gacha" width="100%" />
      <sub><strong>Crazy Chest Gacha</strong><br />MovieClip Glow · 10× Loot</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_04_SquadPopup_zh.png" alt="Native Player capture of Slacker Squad 5-hero SquadPopup" width="100%" />
      <sub><strong>5-Hero Squad Popup</strong><br />2+3 Aura · DialogFrame</sub>
    </td>
  </tr>
  <tr>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_06_TowerPanel_zh.png" alt="Native Player capture of Slacker Squad TowerPanel skyscraper climb" width="100%" />
      <sub><strong>Midnight Tower Climb</strong><br />107F–110F · Boss Bounty</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_07_WelfarePanel_checkin.png" alt="Native Player capture of Slacker Squad WelfarePanel 7-day check-in" width="100%" />
      <sub><strong>Welfare &amp; Season Pass</strong><br />5th Nav Tab · Event Banner</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_05_EquipForgePopup_zh.png" alt="Native Player capture of Slacker Squad EquipForgePopup" width="100%" />
      <sub><strong>Equipment Forge</strong><br />Stat Diff · Level-Up VFX</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_09_SettingsPopup_zh.png" alt="Native Player capture of Slacker Squad SettingsPopup with live Spine mascot" width="100%" />
      <sub><strong>Settings + Spine 4.1</strong><br />GSlider · Toggle · 3-Locale Combo</sub>
    </td>
  </tr>
</table>

<details>
<summary>Expand more portrait Player states (Leaderboard / Club Raid / Stage Victory + Spine / 750×1624 Fullscreen)</summary>
<br />
<table>
  <tr>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_08_RankPopup_rank.png" alt="Native Player capture of Slacker Squad global leaderboard" width="100%" />
      <sub><strong>Global Leaderboard</strong><br />Top-3 Podium · Zero Extra Atlas</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_08b_RankPopup_club.png" alt="Native Player capture of Slacker Squad Tea-Room Club boss raid" width="100%" />
      <sub><strong>Tea-Room Club Raid</strong><br />Guild Boss HP · Contributions</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_01e_HomePanel_victory.png" alt="Native Player capture of Slacker Squad HomePanel victory overlay with live Spine mascot" width="100%" />
      <sub><strong>Stage Clear + Spine</strong><br />Live GLoader3D Celebration</sub>
    </td>
    <td width="25%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/OpenFairyGUI/FairyGUI-Maker/main/website/src/assets/showcase/slacker_01c_HomePanel_750x1624.png" alt="Native Player capture of Slacker Squad HomePanel in 750×1624 fullscreen aspect ratio" width="100%" />
      <sub><strong>Fullscreen 750×1624</strong><br />Zero-Collision Relations</sub>
    </td>
  </tr>
</table>
</details>

---

## Quick Start

### Option 1: Desktop Studio (Recommended · `v0.3.0`)

Prebuilt installers are published on [GitHub Releases (`v0.3.0`)](https://github.com/OpenFairyGUI/FairyGUI-Maker/releases/tag/v0.3.0) (see also the [Download Guide](https://maker.fairygui.dev/en/download/)), all accompanied by `SHA256SUMS.txt`:

| Platform | Artifacts | Notes |
|---|---|---|
| **Windows (`x64`)** | `FairyGUI-Maker-0.3.0-win-x64-setup.exe` / `...-portable.exe` | NSIS installer and standalone Portable build; if SmartScreen prompts, click **More info → Run anyway** |
| **macOS (`arm64` / `x64`)** | `FairyGUI-Maker-0.3.0-mac-{arm64,x64}.{dmg,zip}` | Separate Apple Silicon and Intel builds; see Gatekeeper note below after copying to `/Applications` |

> [!NOTE]
> **macOS Early Preview Gatekeeper Note**: Early preview macOS packages are ad-hoc signed. After dragging `FairyGUI Maker.app` to `/Applications`, clear the quarantine attribute if Gatekeeper blocks first launch:
> ```bash
> xattr -cr "/Applications/FairyGUI Maker.app"
> open "/Applications/FairyGUI Maker.app"
> ```

**Three steps after launch**:
1. Open a writable copy of either bundled official demo (**Jelly Match UI** or **Slacker Squad RPG**) from the launcher, or open/create any local `.fairy` project folder.
2. Configure a cloud BYOK provider, local LLM server (Ollama / LM Studio / vLLM), or local CLI agent (Claude Code / Codex / Antigravity / OpenCode / Cursor Agent) in Settings.
3. Iterate in the three-pane Studio, then click **Save & Publish Verify** or export `.fui` directly to your game client directory.

**Run from source** (requires Node.js `>=22.18` and pnpm `10.14.0`; see [CONTRIBUTING.md](./CONTRIBUTING.md)):

```powershell
pnpm install --frozen-lockfile
pnpm dev:desktop
```

### Option 2: CLI & Headless MCP Host (Developers & CI/Evals)

Package: `@openfairygui/fairygui-maker` · CLI: `fairygui-maker` · Requires Node.js `>=22.18` (`0.3.0`):

```powershell
$env:FAIRYGUI_MAKER_TOKEN = "replace-with-at-least-24-characters"
npx @openfairygui/fairygui-maker@0.3.0
```

Listens on `127.0.0.1:3847` by default and exposes the Workbench plus Streamable HTTP MCP at `http://127.0.0.1:3847/mcp`:

```powershell
npx @openfairygui/fairygui-maker@0.3.0 --port 3900
npx @openfairygui/fairygui-maker@0.3.0 --data-dir E:\FairyGUI\maker-data
npx @openfairygui/fairygui-maker@0.3.0 --allow-save E:\Projects\MyFairyGUI
npx @openfairygui/fairygui-maker@0.3.0 --headless-browser msedge
npx @openfairygui/fairygui-maker@0.3.0 view E:\Projects\MyFairyGUI          # read-only snapshot mode
```

---

## Connecting External Agents & Skill

Maker exposes a single Streamable HTTP MCP endpoint at `/mcp` authenticated with `Authorization: Bearer <token>` (keep tokens in private environment variables; never commit them). Desktop users can configure all **9 clients** in one click from the top-bar **External MCP** dialog; manual examples:

**Codex** (`~/.codex/config.toml` or trusted `.codex/config.toml` — see [Codex MCP docs](https://developers.openai.com/codex/mcp/)):

```toml
[mcp_servers.fairygui_maker]
url = "http://127.0.0.1:3847/mcp"
bearer_token_env_var = "FAIRYGUI_MAKER_TOKEN"
required = true
tool_timeout_sec = 60
```

**Claude Code** (use `--scope local` so tokens stay out of shared repo configs — see [Claude Code MCP docs](https://docs.anthropic.com/en/docs/claude-code/mcp)):

```powershell
claude mcp add --transport http --scope local fairygui-maker http://127.0.0.1:3847/mcp --header "Authorization: Bearer $env:FAIRYGUI_MAKER_TOKEN"
```

### MCP Tool Groups

Full mode registers **23** Maker tools alongside OpenFairyGUI Backend tools (`view` mode exposes **14** read-only/preview/baseline tools only):

| Group | Tools |
|---|---|
| Session Preview & Publish | `open_session_preview`, `publish_artifact` |
| Viewer & Asset Audit | `list_viewer_components`, `render_component_preview`, `inspect_project_assets` |
| Player & Published Packages | `list_artifact_components`, `open_artifact_player`, `render_artifact_component` |
| Render Session & Scenarios | `update_render_session`, `set_render_view`, `get_render_observation`, `capture_render_screenshot`, `run_ui_scenario` |
| Visual Baseline Regression | `save_visual_baseline`, `compare_visual_baseline`, `list_visual_baselines` |
| Design Hand-off | `list_design_handoffs`, `inspect_design_handoff`, `import_handoff_assets` |
| AI UI Asset Generation | `generate_svg_asset`, `import_generated_assets`, `import_image_assets`, `generate_image_asset` |

The portable Agent Skill is versioned alongside this repository at [`.agents/skills/use-fairygui-maker/SKILL.md`](./.agents/skills/use-fairygui-maker/SKILL.md) (with a forwarding entrypoint at [`.claude/skills/use-fairygui-maker/SKILL.md`](./.claude/skills/use-fairygui-maker/SKILL.md)).

---

## Security & Compatibility Baseline

- **Local-Only & Sandboxed**: Host binds strictly to `127.0.0.1` with Host/Origin/Bearer checks; Viewer and Player run in opaque-origin isolated iframes (`sandbox="allow-scripts"` + `credentialless` + CSP) with no access to Host cookies, approval tokens, or directory handles.
- **Host Save Grants**: Unapproved `save_session` / `materialize_session` calls return `save_approval_required` without touching disk. Desktop Studio approves via inline cards and main-process IPC; CLI mode uses a separate `FAIRYGUI_MAKER_APPROVAL_TOKEN` or `--allow-save` (`force: true`, explicit `targetPath`, and `materialize` always require single-use approval).

| Component | Baseline |
|---|---|
| Node.js / pnpm | Node.js `>=22.18` (CI covers 22 & 24); pnpm `10.14.0` |
| OpenFairyGUI | `@openfairygui/core` / `backend` / `functions` / `mcp` `0.16.0` |
| Desktop Shell | Electron 45 (bundled Node 24 & Chromium; `playwright-core` excluded from desktop builds) |
| Browser Runtime | Frozen LayaAir `3.4.4` (with Spine `3.7–4.2` live runtimes) + FairyGUI Web Runtime (Viewer protocol v7) |
| Browser (Web Workbench) | Stable Chrome / Edge (directory binding uses File System Access API) |

## Upgrade & Uninstall

```powershell
npx -y @openfairygui/fairygui-maker@0.3.0 --version
npm install --global @openfairygui/fairygui-maker@0.3.0
npm uninstall --global @openfairygui/fairygui-maker
```

Uninstalling does not remove `--data-dir`, `.fairygui-maker`, or Desktop `userData/maker-data`; clean those manually once Artifacts and visual baselines are no longer needed.

## Documentation

- **Website Guides**: [maker.fairygui.dev/en/](https://maker.fairygui.dev/en/) ([Download](https://maker.fairygui.dev/en/download/) · [Quick Start / MCP](https://maker.fairygui.dev/en/guides/getting-started/) · [9-Screen Demo Showcase](https://maker.fairygui.dev/en/showcase/))
- Primary detailed technical specs are maintained in Chinese under `docs/`:
  - [CONTRIBUTING.md](./CONTRIBUTING.md) — Local development, desktop packaging, tests, and visual golden workflow
  - [docs/architecture.md](./docs/architecture.md) — Core architecture, Host/Desktop boundaries, Render Session v7, Host Save Grants, isolation, budgets, and REST/MCP APIs
  - [docs/desktop.md](./docs/desktop.md) — Desktop Studio UX, multi-artboard, built-in BYOK Agent runner, slice import, and `.fui` export
  - [docs/design-source-plugins.md](./docs/design-source-plugins.md) — `DesignSourcePlugin v1` isolated child-process protocol and Design Hand-off workflow
  - [docs/agent-asset-generation.md](./docs/agent-asset-generation.md) — Dual-track SVG & AI raster asset generation and approval pipeline
  - [docs/external-media-assets.md](./docs/external-media-assets.md) — LayaAir `3.4.4` runtime upgrade and Sound / BitmapFont / MovieClip / Spine `3.7–4.2` architecture
  - [docs/design-import.md](./docs/design-import.md) — Frozen whole-project `import` / `reimport` CLI, Bundle v1, and ImportDocument v1 specification
  - [docs/agent-evals.md](./docs/agent-evals.md) · [docs/release-checklist.md](./docs/release-checklist.md) · [CHANGELOG.md](./CHANGELOG.md) · [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) · [LICENSE](./LICENSE)

## Ecosystem

| Project | Website / Repo | Role |
|---|---|---|
| **OpenFairyGUI** | [fairygui.dev](https://fairygui.dev/en/) · [GitHub](https://github.com/OpenFairyGUI/OpenFairyGUI) | Headless FairyGUI SDK, UAM, transactions, publisher, and core MCP |
| **FairyGUI Editor Online** | [editor.fairygui.dev](https://editor.fairygui.dev/) · [GitHub](https://github.com/OpenFairyGUI/FairyGUI-Editor-Online) | Browser-based visual FairyGUI project editor |
| **FairyGUI Maker** | [maker.fairygui.dev](https://maker.fairygui.dev/en/) | AI-native local Desktop Studio, Design Hand-off, AI asset pipeline, and Agent verification toolkit |
| **Official FairyGUI** | [fairygui.com](https://fairygui.com/) | Official FairyGUI desktop editor and game engine SDKs |
