# Jelly Match UI (`《果冻消消乐》`) — Official FairyGUI Maker Sample Project

> 100% bootstrapped and verified end-to-end with **FairyGUI Maker** (Desktop Studio / Streamable HTTP MCP + native **LayaAir 3.4.4** Player).

## Project Overview

- **Design Resolution**: `1920 × 1080` (with full `Relations` adaptation for ultrawide `2340 × 1080`, HD `1280 × 720`, and portrait viewports)
- **Scale**: `7` Packages · `56` Components · `373` Display Nodes
- **Packages**:
  1. `Common` — Shared buttons, dialogs, cards, sliders, toggle switches, `jelly_num` BitmapFont, `fx_sheen` / `fx_sparkle` MovieClips, 4 WAV SFX, and Spine `jelly_mascot` (`GLoader3D`)
  2. `Main` — Game Lobby (`MainPanel`) with animated hero stage, currency HUD, feature entry bar, and `en` UI Branch logo swap
  3. `Activity` — 7-Day Daily Sign-In (`DailySignInPopup`) & Daily/Achievement Quests (`TaskPopup`)
  4. `Shop` — Store & Bundles (`ShopPopup`) with category tabs and promo cards
  5. `Social` — Weekly / Friends Leaderboard (`RankPopup`) with top-3 podium badges
  6. `System` — Audio / Language / Notification Settings (`SettingsPopup`) with `GSlider`, toggle switches, and `GComboBox`
  7. `Battle` — In-Game Match-3 HUD (`BattleHud`) with playing / pause / victory Controller states
- **Localization (`i18n/`)**: 100% translated `zh-CN.xml`, `en-US.xml`, and `ja-JP.xml` (`strings.xml`), plus `en` UI Branch support
- **Design Hand-off (`design_sources/`)**: Layered `DailySignInPopup.psd` matching the exact visual style so you can test FairyGUI Maker's PSD Design Hand-off workflow immediately

## How to Open

1. **FairyGUI Maker Desktop Studio (Recommended)**: Click **"体验官方示例工程"** on the launcher welcome screen to open a writable copy in one click.
2. **FairyGUI Editor Online (`https://editor.fairygui.dev/`)**: Import this folder directly (or upload `jelly-match-demo.zip` from [maker.fairygui.dev/showcase](https://maker.fairygui.dev/showcase/)).
3. **FairyGUI Maker CLI (Read-only Preview)**:
   ```powershell
   npx @openfairygui/fairygui-maker view ./examples/jelly-match-demo
   ```

## License

MIT — same license as [FairyGUI Maker](https://github.com/OpenFairyGUI/FairyGUI-Maker).
