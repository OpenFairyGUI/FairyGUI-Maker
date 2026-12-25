# UI authoring decisions and acceptance

Use this reference when creating or refining FairyGUI UI. Preserve the requested appearance and behavior while choosing structures that can be reused and maintained. Apply the relevant decisions below; a task does not need every FairyGUI feature. Inspect existing components before proposing replacements, and keep discussion/review work read-only.

## Choose the representation

| Need | Preferred approach | Check before choosing |
|---|---|---|
| Repeated artwork or UI structure | Reference existing image/font resources and component templates; use supported instance properties for content differences. | Inspect actual resource IDs, dependencies, template type and exposed properties. Similar names or appearance alone do not prove interchangeability. |
| Several visual properties change with one state | Use a Controller with named pages and appropriate Gears. Separate independent state dimensions when their property ownership is clear. | Record which page controls which properties. Preserve existing page IDs/actions and bindings; avoid two mechanisms competing over the same property. A static value needs no Controller. |
| Container size or text length changes | Set the initial geometry and text sizing, then use Relations to preserve the required offsets or size differences. | Identify the target and dependency direction. Relations maintain relationships; they do not establish initial alignment or guarantee every aspect ratio works. Avoid circular dependencies. |
| A visual change unfolds over time | Use a Transition; use supported Gear tweening for a simple state-driven change. | Identify targets, duration, units, trigger and repeat behavior. Check interactions with Controllers and Relations; keep business effects outside animation. |
| A data-driven collection scrolls or refreshes | Reuse a list-item component. Consider runtime virtualization and pooling when data volume warrants them. | Confirm the target runtime and application integration support item rendering and recycling. Repeated design layers alone do not establish a dynamic list. |
| Language or channel variants differ | Share common resources; use localized text and layout adjustments for small differences, or UI branches for resource/component variants. | Confirm the actual variants and current authoring/runtime support. A UI branch is not a Git branch; do not assume changing a branch updates already-created objects. |

Component definitions and images can be shared while runtime component instances remain independent. Reusing an instance through an object pool is a separate runtime concern. Do not copy a template's children or image bytes when a reference plus supported instance properties expresses the request. If an existing template cannot express the required difference, explain the gap and create or extend only the requested structure; changing a shared definition requires checking its other consumers.

Controllers describe presentation states, not business truth. The application decides eligibility, request results and other business transitions. For example, a reward state can control button text, graying, touchability and a status mark; it does not grant a reward. Independent dimensions such as selection and eligibility should not become a page for every possible combination unless their visuals actually require coupled states.

For lists, bind all variable item properties on reuse, including selection and disabled state. Verify that event handlers and data do not leak between recycled items. A UI asset alone does not install an `itemRenderer`, enable virtualization or prove performance. For resource optimization, distinguish shared references, atlas organization and runtime batching; do not promise lower draw calls or memory without target-runtime measurements.

These are design choices, not additional Maker APIs. Look up current capabilities and the installed operation/method schemas before editing. An upstream FairyGUI feature may lack a writable UAM representation or Viewer support. Report that specific gap and continue independent supported work; do not invent an operation, use `extras` to smuggle in a formal field, flatten requested editable behavior, or inject application scripts into the renderer.

## UI craft checklist: pivots, button feedback, and Relations

Apply these baseline craft rules whenever authoring or refining buttons, popups, HUD screens, or animations so generated UI feels production-ready in both Viewer and target game engines.

### 1. Center pivot for scale and rotation (buttons, cards, popups, FX)

- **Default pivot trap**: Every FairyGUI display object defaults to `pivot: { x: 0, y: 0 }` (top-left). Any scale or rotation change without a center pivot shrinks or rotates toward the top-left corner.
- **Standard rule**: For every component or node that scales or rotates (press-scale buttons, hover-grow cards, bounce-in popups, pulsing badges, spinning icons), explicitly set `pivot: { x: 0.5, y: 0.5 }` and keep `pivotAsAnchor: false` by default. Keeping `pivotAsAnchor: false` preserves normal top-left `(x, y)` layout coordinates without shifting the object by half its width/height; only set `pivotAsAnchor: true` when intentionally positioning by center.
- **Buttons (`extensionType: "Button"`)**: Prefer FairyGUI's native press effect `downEffect: 2` (scale, recommended `downEffectValue: 0.94`–`0.96` instead of the harsh `0.8` default) or `downEffect: 1` (darken), and also set the button component's `pivot: { x: 0.5, y: 0.5 }, pivotAsAnchor: false` so editor preview, Viewer, Player, and custom Transitions all share the exact center axis.
- **Avoid half-scaled buttons**: Do not scale only a button's background image via `GearSize` while leaving its `icon`/`title` unscaled. If you animate internal children with `GearSize` or a `Transition`, set `pivot: { x: 0.5, y: 0.5 }, pivotAsAnchor: false` on every scaled child.
- **Instance nodes & static nodes**: Leave placed button instances and non-animated static nodes (texts, dividers, frames, cards) at default `pivot: { x: 0, y: 0 }, pivotAsAnchor: false` unless intentionally scaling/rotating that specific node. Never bulk-spam `pivot: { x: 0.5, y: 0.5 }` across every child in a screen.

### 1b. Native FairyGUI widget contracts & high-impact anti-patterns

Avoid these recurring mistakes that look fine in quick 16:9 static drafts but break in published FairyGUI runtimes (Player / Unity / LayaAir / Cocos) or real game engineering:

| Widget / Mechanism | Mandatory FairyGUI contract | Anti-pattern that breaks in production |
|---|---|---|
| **`GSlider` (`extensionType: "Slider"`)** | Bind `grip` (`GButton`) `Relation` directly to the `bar` (`Right_Right(6)`) or `bar_v` (`Bottom_Bottom(13)`) sibling node ID. | Binding `grip` to parent `""` (`Right_Right`) — Viewer may visually approximate it with a warning, but in published `.fui` Player/engines `grip` stays frozen at 100% regardless of `value`! |
| **`GButton` (`mode` & `icon`)** | Use default `mode: "Common"` (`0`) for normal action/nav/close buttons. Use `mode: "Radio"` (`2`) or `"Check"` (`1`) ONLY for tabs/toggles and ALWAYS wire `button` controller Gears (`down`/`selectedOver`) for clear visual selected feedback. Bind icons directly to `GButton.icon`. | Setting `mode: "Radio"` on action buttons with zero `button` controller Gears, faking tab selection with an external floating 5px line, or placing floating sibling `<loader>` nodes over buttons (icons stop scaling with `downEffect`!). |
| **`GLoader` & icon switching** | Slice sprite sheets into individual `ImageResource`s via `slice_sprite_sheet_assets`, then switch icons on ONE `<loader>` using `GearIcon`. | Importing a giant 1536×1536 sprite sheet into `Common`, wrapping 20–30 `mask` crop components around it (extra stencil draw calls + Player upscale pixelation), and stacking 10–20 `gearDisplay` `<loader>` nodes at the same slot. |
| **`GList` (`overflow="scroll"`)** | Let `GList`'s own `overflow="scroll"` clip content; build multi-column list items with separate `GTextField` columns (e.g. rank / name / right-aligned value); use `GList` for inventories, grids, menus, and settings rows. | Wrapping a scrolling `GList` inside a redundant parent `Component.mask`, faking columns with repeated ASCII spaces (`"01    Name    128640"` — zig-zags under proportional fonts and breaks i18n), or manually duplicating 20+ grid slots. |
| **`GProgressBar`** | Verify stretched/resizable bars at multiple aspect ratios (or use `fillMethod` horizontal fill) so fill ratios stay exact on resize. | Relying on `bar` `width-width` pixel-delta alone without re-verifying width ratio under fullscreen resize. |
| **Sibling naming & package split** | Give every sibling node inside a component a unique semantic `name` (`rule_0`, `slot_0`, `card_detail`); keep `Common` lean (no `>=1024px` scene art); mount real sub-panels or split heavy systems into separate packages; include a close button on modal screens. | Repeating `rule`, `card`, `quantity` 10+ times in one component (breaks `getChild(name)` and codegen), leaving 20+ exported panels unreferenced while faking them inside a monolithic 27-page controller, or leaving `settings/Publish.json` / `Adaptation.json` empty `{}`. |
| **Typography & 9-slice hygiene** | Use `autoSize: 3 (Shrink)` on fixed single-line labels/numbers; use `letterSpacing` instead of space padding; keep 9-slice decorative motifs (diamonds, corner gems, directional fades) outside the center stretch band; keep BitmapFont display `fontSize <= glyphSize × 1.25` with `, - . / % :` glyphs included. | Hard-locking 100% of texts to `autoSize="none"`, stretching 48px BitmapFonts to 84px, placing button diamonds inside the vertical 9-slice stretch zone, or mixing opaque square thumbnails with transparent icons in the same grid. |

### 2. Responsive layout with Relations

- **Geometry first, Relations second**: Relations only track *changes* relative to initial geometry. Place and size every node accurately first, then attach `relations`; never expect `Center_Center` to move a `(0, 0)` node to the middle.
- **UAM Relation shape**: `{ targetNodeId, type, usePercent }`, where `targetNodeId: ""` means the **parent component**, and a non-empty `targetNodeId` must be a **sibling node `id`** (never a display name or resource ID). Never create circular dependencies (`A → B → A`).
- **Common `RelationType` integer codes**:
  - Horizontal position: `Left_Left = 0`, `Left_Center = 1`, `Left_Right = 2`, `Center_Center = 3`, `Right_Left = 4`, `Right_Center = 5`, `Right_Right = 6`
  - Vertical position: `Top_Top = 7`, `Top_Middle = 8`, `Top_Bottom = 9`, `Middle_Middle = 10`, `Bottom_Top = 11`, `Bottom_Middle = 12`, `Bottom_Bottom = 13`
  - Size / stretch: `Width = 14`, `Height = 15`, `Size = 24` (both width and height)
  - Edge extension: `LeftExt_Left = 16`, `LeftExt_Right = 17`, `RightExt_Left = 18`, `RightExt_Right = 19`, `TopExt_Top = 20`, `TopExt_Bottom = 21`, `BottomExt_Top = 22`, `BottomExt_Bottom = 23`
- **Critical FairyGUI trap (unlike CSS / Figma)**: Putting `[Left_Left(0), Right_Right(6)]` on a child targeting its parent does **not** stretch width — `Left_Left` is a no-op and `Right_Right` translates `x` rightwards! Likewise `[Top_Top(7), Bottom_Bottom(13)]` translates `y` without stretching height. To stretch while preserving margins, use **`Width(14)`**, **`Height(15)`**, or **`Size(24)`** (or `RightExt_Right(19)` / `BottomExt_Bottom(23)`).
- **`usePercent` rule**: Use `usePercent: false` for fixed-margin edge HUDs, dialog inner padding, and 9-slice skins. Use `usePercent: true` only when elements must redistribute proportionally across screen width/height (such as evenly spaced columns or bottom-bar icons).
- **Default Relation patterns for game UI**:

| UI element | Target (`targetNodeId`) | Recommended Relations (`usePercent: false` unless noted) |
|---|---|---|
| Full-screen modal dimmer / stretchable background | `""` (parent) | `Size(24)` (and `opaque: true` on modal dimmers to block click-through) |
| Aspect-preserving lobby / scene key-art background | `""` (parent) | `Center_Center(3)` + `Middle_Middle(10)` (prevents squashing/stretching art) |
| Top-right HUD (close, settings, mail) / Top-center bar | `""` (parent) | Top-right: `Right_Right(6)` + `Top_Top(7)`; Top-center: `Center_Center(3)` + `Top_Top(7)` |
| Bottom-left / Bottom-center nav / Bottom-right primary CTA | `""` (parent) | BL: `Left_Left(0)` + `Bottom_Bottom(13)`; BC: `Center_Center(3)` + `Bottom_Bottom(13)`; BR: `Right_Right(6)` + `Bottom_Bottom(13)` |
| Centered dialog / modal body | `""` (parent) | `Center_Center(3)` + `Middle_Middle(10)` |
| Reusable button / card / dialog internals | `""` (parent) | 9-slice skin: `Size(24)`; button `title`: `Size(24)` (with center/middle align + inner margin) or `Center_Center(3)` + `Middle_Middle(10)`; close button: `Right_Right(6)` + `Top_Top(7)`; scrollable content/list: `Size(24)` |
| Auto-sizing tag / pill / button driven by text width | Component's own `relations` → `title` node `id` | `Width(14)` or `RightExt_Right(19)` (never also bind `title` `Width` back to parent) |
| Proportionally spaced bar / column slots | `""` (parent) | `Center_Center(3)` with `usePercent: true` |

- **Proportional craft check**: Before reporting completion on a new screen or reusable template, verify button states and check at least one resized instance or longer-text variant so 9-slice frames, titles, close buttons, and center-pivot scaling stay aligned without clipping or drift.

### 3. Craft audit, footprint, responsive collision check, and Player verification

- **Automated craft & footprint self-check**: Call `get_project_ui_spec` before authoring in an existing project. After `openfairygui_backend_apply_transaction`, run `lint_component_craft` (`sessionId`, optional `packageId` / `componentId`) and `audit_project_footprint` (`sessionId`) to catch broken `GSlider` grip bindings, `Radio` buttons lacking selected visuals, floating sibling loaders over buttons, stacked `gearDisplay` loaders, masked sprite-sheet crops, trivial `Left_Left+Top_Top`-only screens, non-uniform full-bleed background stretches, duplicate sibling names, overscaled BitmapFonts, oversized `Common` atlases, and missing SFX before handoff.
- **Automated responsive collision check (`audit_responsive_layout` & `fitMode: "fullscreen"`)**: Changing viewport size alone under `fitMode: "contain"` only scales the root component uniformly. After rendering a screen in Viewer, call `audit_responsive_layout` (`renderSessionId`, `expectedViewStateVersion`) to automatically exercise `Relations` at ultrawide (`2340×1080`) and 4:3 (`1024×768`) under `fitMode: "fullscreen"` and detect NEW sibling HUD collisions and out-of-bounds clipping (and restore the original view automatically). For visual inspection, also use `set_render_view({ view: { width: 2340, height: 1080, fitMode: "fullscreen" } })` with `capture_render_screenshot`, then restore `fitMode: "contain"`.
- **Published Player acceptance gate**: Viewer is for rapid draft iteration; before signing off on screens containing `GSlider`, `BitmapFont`, masked components, or `GList`, save, call `publish_artifact`, and verify the actual rendered `.fui` in **Player** so runtime-only defects (detached slider grips, mask-cache pixelation, `trimImage` font clipping) are caught immediately.
- **Multi-language (`strings.xml`) & UI branch workflow**:
  1. Call `extract_project_strings` (optionally with `locale: "en-US"`) to get all translatable keys (`<pkgId><compId>-<nodeId>` and `-tips` / `-prompt` / `-texts_k` / `-cp-<target>`), box dimensions (`boxWidth × boxHeight`), and `maxRecommendedChars` budgets.
  2. Produce natural, game-appropriate translations that fit within each control's `maxRecommendedChars` budget (never break UBB tags like `[color=#...]...[/color]` or placeholders like `{0}` / `%s`).
  3. Call `save_locale_strings({ sessionId, locale, entries })` to persist the FairyGUI-standard `strings.xml` in Maker's localization store (`.fairy` remains untouched).
  4. Preview the translated UI live via `set_render_view({ view: { locale: "en-US" } })` (and optionally `branch: "<branchName>"` for localized branch artwork), check `get_render_observation` text widths for overflow, and tighten translations or widen/shrink-enable overflowing text nodes (`autoSize: 3`).
- **Interactive polish & safe asset hygiene**:
  - Viewer natively plays `GButton.sound` on user click (with stage mute toggle), renders `ColorFilter` (`filter: "color"`), and tweens `GearXY`/`GearSize`/`GearLook` (`tween: true`) on interactive clicks while keeping programmatic MCP scenarios instant and deterministic.
  - When cleaning up duplicate or orphaned slices after iterative AI generation, always run `dedupe_duplicate_assets` / `prune_unused_assets` with `dryRun: true` first, inspect skipped/removable items, then execute in a single draft transaction (`dryRun: false`).

## Apply and verify through Maker

1. Identify the authorized component(s), existing reusable resources and dependencies using the [project inspection workflow](../SKILL.md#inspect-or-edit-a-project). Record a compact task-specific state/layout expectation before editing; use a table only when multiple states or variants need comparison. Do not add features or refactor unrelated components.
2. Read exact current entities and schemas, prepare the smallest supported UAM batch and preflight it through the advertised Backend capability. Follow the existing transaction, validation and save workflow. Keep selectors/revisions tied to the queried state; never paste example names as IDs; and **never include `.xml` in component logical names** (`addComponent.component.name` / `renameResource.newName` — FairyGUI automatically appends `.xml` on disk, otherwise you get `.xml.xml`). Do not create a second Backend path to bypass Maker.
3. Query the changed entities and compare intended fields and affected references. Structural validation must be valid and complete for the claimed scope. When saving is requested, follow the Host Save Grant flow and reopen/read back the saved fields. Preview-only work stays unsaved.
4. Open the current session through the [Viewer workflow](../SKILL.md#preview-an-unpublished-project-in-viewer). Discover target IDs, Controller pages and available Transitions from the observation. Exercise relevant states, return to the initial state, and test representative content/size variants using only supported temporary operations. Refresh the preview after authoring changes.
5. Use [UI scenarios](ui-scenarios.md) for supported state assertions and fresh Canvas evidence. Verify real input when claiming click/input behavior: an `enabled` observation or synthetic event alone does not prove touchability. Report unavailable evidence explicitly. Validate real published artifacts through the [Player workflow](../SKILL.md#validate-a-published-artifact-in-player) when publication/runtime acceptance is part of the task; Maker does not automatically publish a project.

Keep the evidence proportional to the change. Resource queries establish reference structure; reopened fields establish persistence; Viewer establishes the supported preview behavior; Player establishes the loaded published artifact's behavior. None alone establishes all four. A successful render-session update changes temporary state, not the source project.

The current scenario property whitelist does not expose `alpha` or `touchable`, and scenarios have no exact-time seek or animation-completion primitive. Check persisted animation parameters through Backend queries and assess playback with the evidence the renderer actually provides. A screenshot captured after `play-transition` cannot certify the exact midpoint, duration or absence of an input event. When those are acceptance requirements, use an authorized runtime check that can measure them or report them as unverified; do not invent assertions or use arbitrary JavaScript in a render session.

## Worked acceptance examples

These examples describe outcomes, not fixed operation JSON. Adapt names, values and geometry to the user's project and obtain all IDs from current queries. They are evaluation cases, not claims that a particular project or runtime has already passed.

### Three cards from one template

**Request:** Create daily, weekly and bonus reward cards from an existing reward-card template, with different titles and existing icons.

Inspect the template's component type, supported title/icon instance properties and exported cross-package resources. Reuse the template and image references. If named reusable variants are requested, each new component can contain one configured template instance; if only three placements are needed, create those instances without adding wrapper resources.

**Accept:** Each card resolves to the intended template and icon IDs, titles differ as requested, and the saved instances retain those references. Existing template children and image bytes remain unchanged unless the user requested a shared-template edit. Render the cards to verify content and layout. If the template cannot expose the required content, report that limitation before choosing a supported structural change.

### One reward panel with three states

**Request:** Make the reward panel display locked, claimable and claimed states.

| State | Button text | Grayed | Touchable | Claimed mark |
|---|---|---|---|---|
| Locked | Not available | Yes | No | Hidden |
| Claimable | Claim reward | No | Yes | Hidden |
| Claimed | Claimed | Yes | No | Visible |

Inspect any existing state Controller first. Use the appropriate text/look/display Gears for the requested properties, preserving unrelated pages, actions and bindings. The application owns the state transition and reward issuance.

**Accept:** Saved page/Gear mappings match the table. In a fresh preview, switch Locked → Claimable → Claimed → Locked and inspect exposed properties and fresh images. Check actual input separately when clickability is required; gray appearance or `enabled: false` alone is insufficient. Do not infer reward issuance from a UI click or Controller change.

### Resize a panel and add an entrance

**Request:** Widen a panel, keep its close button at the right margin and its content aligned, then add a one-shot fade/slide entrance.

Inspect current geometry, Relations, Controllers and Transitions. Establish the requested initial layout and relevant Relations; add the entrance using the installed timing/target semantics. Preserve existing state behavior and resource references. Keep the entrance's final position consistent with the layout, and check whether the selected targets permit repeat playback without accumulating offsets.

**Accept:** Reopened geometry, relations, timing and targets match the request. Preview the intended widths and representative longer text, check clipping/margins, replay the entrance and recheck existing states. Confirm observed start/end behavior where available; distinguish that from exact timing or alpha measurements, which require additional runtime evidence. Use Player only after a real published artifact is available and record its identity separately from the Viewer source.

## Visual asset strategy (reuse vs. raster generation vs. SVG)

When a project already provides reusable `Common` components or sliced art, always reference those first. When building a new screen (such as a game Lobby, shop, or event popup) from scratch without pre-sliced art, split artwork by structural role instead of drawing an entire game UI in flat SVG:

| UI element role | Preferred production path | Anti-pattern to avoid |
|---|---|---|
| Existing `Common` buttons, frames, icons | Direct component/image reference | Re-creating duplicate variants |
| Lobby/scene background, key-art visual, event banner, gacha header | **Raster generation** (`transparent: false`): host native image generator + `import_image_assets`, or MCP `generate_image_asset` | Plain SVG gradients or `GGraph` rectangles as final lobby background |
| Stylized treasure chest, currency, avatar, hero entry icons (single or grid sprite sheet) | **Single icons**: raster generation (`transparent: true`, flat solid pure-white `#FFFFFF` background, no cast shadow) → `import_image_assets` (with `removeInteriorHoles: true` for rings/handles/loops; automatic flood-fill + RGB edge defringing + trim) or `generate_image_asset`. **Multi-icon grid sheets** (e.g. 4×4 items / 3×3 skills): **`slice_sprite_sheet_assets`** (`columns`, `rows`, `names`, `insetPx: 2–6`, target `128`–`256`px) to import compact individual `ImageResource`s in one atomic batch | Crude geometric SVG paths pretending to be painted icons, OR importing an un-sliced 1536×1536 sprite sheet and wrapping `mask` crop components around it |
| Symmetrical dialog frames, button 3-state bases, cards, progress tracks, dividers, badges, minimal linear icons (close/back/settings) | **`generate_svg_asset`** (pixel-crisp edges, true alpha, automatic 9-slice detection for `panel`/`button`) | Raster diffusion for 9-slice frames that stretch unevenly |
| Combat power, damage popups, timers, stylized numeric counters | **`build_bitmap_font`** (SVG glyphs, loose PNGs, or sprite sheet grid; auto flush-packed + `disableTrim: true`) or **`import_bitmap_font`** (BMFont `.fnt` + `.png`), then set `GTextField.font = uiUrl` (`tint: false` for multi-color art digits) and verify in published **Player** | Hard-coding numeric images as non-editable `GImage` stacks, thinning top strokes via upward fill shifts, stacking runtime strokes on outlined art digits, or verifying BitmapFonts only in Viewer (missing `trimImage: true` top/left slicing bugs) |
| Button sheen, glowing aura, sparkles, spinning coins, loop FX | **`build_movieclip_asset`** (multi-frame SVG) or **`import_movieclip_asset`** (`.jta` / sequence PNGs / sprite sheet) mounted on `GMovieClip` | Faking multi-frame FX with dozens of hidden `GImage` nodes |
| Button click, tab switch, popup open, reward chime | **`generate_sfx_asset`** (zero-API preset WAV) or **`import_sound_assets`** (`.wav`/`.mp3`/`.ogg`) bound to `GButton.sound` / `Transition` sound items | Leaving demo buttons silent or referencing raw disk audio paths |
| Artist-supplied Spine character illustrations or skeletal FX | **`import_spine_bundle`** (validates `.json`/`.skel` + `.atlas` + `.png`, returns real `animations[]` / `skins[]`), then mount on **`GLoader3D`** | Guessing animation names or copying `.json` without `requireIds` / `.atlas` / `.png` |

### Recommended pacing for a game Lobby / Home screen

- Plan **1 atmospheric background + 1–2 focal key-art/event banners + 3–5 core entry/currency icons** as raster artwork, keeping a cohesive art style and palette across prompts.
- Build surrounding HUD chrome, nav bars, buttons, badges, and editable labels with `generate_svg_asset` + FairyGUI `Controller`/`Relations` so text remains localizable and frames stretch cleanly across aspect ratios.
- Keep all generated artwork under `/ai_generated/` in the unsaved session (with `prompt` recorded on `import_image_assets` / `generate_image_asset`), so designers can either regenerate any single image in place or drop in final artist PNGs with the same filename to preserve `resourceId` and every component reference.

## Source of truth

Use installed OpenFairyGUI documentation for current operation grammar and capability limits; keep this reference free of copied schemas. For FairyGUI concepts, consult the official [components](https://www.fairygui.com/docs/editor/component), [Controllers and Gears](https://www.fairygui.com/docs/editor/controller), [Relations](https://www.fairygui.com/docs/editor/relation), [Transitions](https://www.fairygui.com/docs/editor/transition), [lists](https://www.fairygui.com/docs/editor/list) and [branches](https://www.fairygui.com/docs/editor/branch) documentation. Framework documentation does not establish Maker or installed SDK support.
