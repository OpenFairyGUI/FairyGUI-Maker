---
name: use-fairygui-maker
description: Create or refine FairyGUI UI with FairyGUI Maker using reusable resources and components, Controller states, Relations and Transitions. Also use for design import/reimport, project inspection/editing, asset analysis, Viewer previews, publishing saved projects and validating .fui or _fui.bytes output in Player, visual-baseline regression checks, and Maker CLI/MCP revision or permission failures. Do not trigger for developing FairyGUI Maker's own source code or unrelated UI frameworks.
---

# Use FairyGUI Maker

Choose the local CLI or connected Maker Host for the requested workflow. Keep project authoring, Viewer preview, and Player validation separate.

## Choose the workflow

| Goal | Use | Persistent effect |
|---|---|---|
| Incrementally assemble a new page from `.psd` / `.fig` / Figma URL into an existing `.fairy` project | `fairygui-maker handoff extract` + MCP `inspect_design_handoff` / `import_handoff_assets` | Staged in private Hand-off store; selected slices enter unsaved Backend session only (never saved without approval) |
| Generate rich raster game artwork (lobby backgrounds, key-art banners, stylized/illustrated icons) from scratch | Host native image generator (e.g. Antigravity `image-generator`) + MCP `import_image_assets` (single images; supports `removeInteriorHoles: true` + automatic RGB edge defringing) or `slice_sprite_sheet_assets` (slice 4×4/3×3 icon grid sheets into individual `ImageResource`s in one atomic transaction), OR MCP `generate_image_asset` (when configured in Maker) | Post-processed (resize/crop, flood-fill transparency + defringe, 9-slice), staged in `generated-assets`, imported into `/ai_generated/` of the unsaved Backend session only |
| Generate clean geometric UI frames, button skins, cards, dividers, progress bars, or minimal linear icons | MCP `generate_svg_asset` (and `import_generated_assets` for staged items) | Staged in Maker's private `generated-assets` store; imported into `/ai_generated/` of the unsaved Backend session only (never saved without approval) |
| Import or synthesize UI interaction SFX (`.wav`/`.mp3`/`.ogg`) | MCP `import_sound_assets` or `generate_sfx_asset` (`click`/`confirm`/`cancel`/`toggle`/`popup`/`reward`/`error`) | Imported into `/audio/` or `/ai_generated/audio/` of the unsaved Backend session only |
| Import BMFont `.fnt` or build stylized art-number BitmapFont (from SVGs, loose PNGs, or sprite sheet) | MCP `import_bitmap_font` or `build_bitmap_font` | Packs RGBA atlas + standard `.fnt` into `/fonts/` or `/ai_generated/fonts/` of the unsaved session; natively rendered in Viewer & Player |
| Import `.jta` / sequence PNGs / sprite sheet or build multi-frame SVG MovieClip FX | MCP `import_movieclip_asset` or `build_movieclip_asset` | Encodes valid `.jta` v102 binary into `/fx/` or `/ai_generated/fx/` of the unsaved session; natively played in Viewer & Player |
| Import Spine skeleton bundle (`.json`/`.skel` + `.atlas` + `.png`) and wire `GLoader3D` | MCP `import_spine_bundle`, then attach `GLoader3D` with returned `uiUrl`, `animations`, `skins` | Validates companion `.atlas`/`.png`, writes `SpineResource` + `requireIds` into `/spine/`; Viewer renders bounding-box + animation/skin placeholder while published `.fui` exports full files for game engines |
| Read project UI design spec card (reusable templates, palette, layout rules) | MCP `get_project_ui_spec` (read-only) | Returns saved Project UI Spec or auto-derived draft spec for the open Backend session |
| Audit UI craft quality, package atlas memory, and responsive HUD collisions | MCP `lint_component_craft`, `audit_project_footprint`, and `audit_responsive_layout` (read-only) | Advisory craft score, Slider/Button/mask/duplicate-name/atlas diagnostics, and automated 21:9 + 4:3 HUD collision checks; run before handoff |
| Extract/translate multi-language `strings.xml` and preview live locales or UI branches | MCP `extract_project_strings`, `save_locale_strings`, `list_project_locales`, then `set_render_view({ view: { locale, branch } })` | Stored in Maker's per-project `i18n/` store as standard FairyGUI `strings.xml` (never mutates `.fairy`); live-previewable in Viewer & Player |
| Verify real responsive `Relations` across target screen aspect ratios | MCP `set_render_view({ view: { width, height, fitMode: "fullscreen" } })` | Temporary render-session memory only; resizes root component to viewport size to exercise real Relations |
| Import `.fig`, `.psd`, or a Maker Import Bundle as a new project | Local CLI (`import` / `handoff compile`) or Workbench Draft | Draft state; project files only on explicit import/Materialize |
| Reimport changed local design sources | Local CLI dry-run, then approved plan digest | Three-way merge into the existing project |
| Create or refine reusable UI components, states, layout or motion | Backend authoring + Viewer; Player for published acceptance | Same transaction and save rules as project editing |
| Inspect, edit, or save a `.fairy` project | OpenFairyGUI backend session | Explicit revision plus owner-granted session permission for ordinary saves, or a one-time Host Save Grant |
| Inspect resource health/references | Asset Manager + `inspect_project_assets` | Advisory analysis for one source revision |
| Deduplicate duplicate assets or prune strictly unused binary assets | MCP `dedupe_duplicate_assets` / `prune_unused_assets` (always preview with `dryRun: true` first) | Single atomic draft transaction (`retargetResourceReferences` + `removeResource`); never deletes components or exported items by default, never writes disk directly |
| Preview the current unpublished project | Viewer | Render-session memory only |
| Validate imported `.fui` / `_fui.bytes` output | Player | Artifact remains immutable |
| Publish a saved project and validate the result | `publish_artifact`, then Player | New immutable Artifact in Maker's data directory; the project is not written |

Do not use Viewer as evidence of published runtime behavior. Use Player for the final published result.

## Start safely

1. For local CLI work, check the installed command's `--version` and `--help`; import/reimport do not require a running Host, MCP connection, or token. For backend/MCP rendering work, use the available Maker tools or start/connect the authorized Host as described in the [CLI reference](references/import-workflows.md).
2. Call `openfairygui_backend_get_capabilities` before backend work. Respect its versions, supported methods, and non-goals.
3. Use the single Maker MCP service. Do not create a second OpenFairyGUI transaction path.
4. Use only a project path supplied or authorized by the user. Do not scan for other FairyGUI projects.
5. Preserve stable project, package, component, object, session, artifact, revision, and state-version IDs. Never guess an ID from a display name.
6. Generate a UUID `requestId` for each new render payload. Reuse one only when retrying the identical payload.
7. Never expose the Maker token in logs, screenshots, or the final report.

Use the registered OpenFairyGUI MCP prompts when the client exposes them. They define the same capability, revision, save, and polling contracts.

## Import, Design Hand-off and reimport design sources

Read [references/import-workflows.md](references/import-workflows.md) for exact CLI commands, Design Hand-off MCP workflows, Draft REST inputs, and recovery.

For **incremental page assembly inside an existing `.fairy` project** (preferring `Common` component reuse instead of whole-project overwrite):

1. Extract the selected artboard/frame via `fairygui-maker handoff extract <file.psd|file.fig|figma-url> [--board <id>] --data-dir <same-data-dir>`, or list already-staged packs with `list_design_handoffs`.
2. Call `openfairygui_backend_get_project_outline` first to inventory existing `Common` components and shared templates.
3. Call `inspect_design_handoff` with `handoffId`, `sessionId`, and `includeReferenceImage: true` to read exact coordinates, text styles, asset IDs, suggested 9-slice grids, `componentHint`, exact project SHA-256 duplicate hits, and the ground-truth reference PNG.
4. Reuse existing `Common` components wherever appropriate; call `import_handoff_assets` (`conflictPolicy: "reuse-exact"` by default) ONLY for genuinely new exclusive slices. This writes solely into the unsaved Backend session and never bypasses Host Save Grants.
5. Build structured `Controller`, `GList`, `Relations`, and editable text via `openfairygui_backend_apply_transaction`, then verify in Viewer against the reference image.

Use `import` inspect/plan/dry-run (or `handoff compile`) when the user requests whole-project creation; use `--out` or Draft Materialize only for a requested new project. Keep the source path, draftId/handoffId, revision, output path and diagnostics in the result.

After preview, a planned/compiled Draft can change Mapping and compile again. Successful replanning invalidates the old preview and visual evidence; capture the new result. An already-written Materialize attempt must be recovered before changing that Draft.

For reimport, show the actual dry-run changes, conflicts/blockers and `planDigest` before applying. A prior request to apply the reviewed plan is sufficient authorization; a request merely to inspect changes is not. Close the project in Host/editor, apply the exact approved digest once, and run a fresh dry-run to check the resulting project. Never use CLI reimport to bypass a pending Host Save Grant.

## Create or refine UI

For building components or panels, reusing templates, configuring visual states, adapting layout or adding motion, read [UI authoring decisions and acceptance examples](references/ui-authoring.md). It explains when to choose component references, Controller/Gear, Relations, Transitions, lists or branches, and how to check the result. A narrow inspection or rename does not require this reference.

Inspect existing resources and the requested behavior before choosing a representation. Use only the mechanisms the task needs, preserve the user's design intent, and check current capabilities and installed schemas before applying a choice.

Apply baseline FairyGUI craft rules proactively on new or refined UI (details and enum table in [references/ui-authoring.md](references/ui-authoring.md#ui-craft-checklist-pivots-button-feedback-and-relations)):
- **Center pivot ONLY where scaling/rotation happens**: Set `pivot: { x: 0.5, y: 0.5 }, pivotAsAnchor: false` on components or nodes that actually scale/rotate (`GButton` definitions with `downEffect: 2`, recommended `downEffectValue: 0.94`–`0.96`; hover cards; bounce-in popups; `GearSize`/`Transition` targets). **Never bulk-spam `pivot: (0.5, 0.5)` onto static texts, dividers, frames, or placed button instances** (keep default `(0, 0)` on non-animated nodes and button instances).
- **Native FairyGUI widget semantics (zero fake hacks)**:
  - **`GSlider`**: Bind `grip`'s `Relation` directly to `bar` / `bar_v` (`Right_Right(6)` horizontal or `Bottom_Bottom(13)` vertical) — **never** to parent `""`, or the knob freezes at 100% in published Player/engines!
  - **`GButton` modes & `icon`**: Use default `mode: "Common"` for action/navigation buttons; use `Radio`/`Check` only for tabs/toggles and ALWAYS wire `button` controller visual states (`down`/`selectedOver`) instead of external floating lines. Bind icons directly to `GButton.icon` / `GearIcon` / `GList` item `icon` — **never** float sibling `<loader>` nodes over buttons or stack 3+ `gearDisplay` `<loader>` nodes at the same slot.
  - **`GList` & naming hygiene**: A scrolling `GList` (`overflow="scroll"`) already clips — never wrap it with a redundant parent `Component.mask`. Use separate column `GTextField`s inside list items (never pad columns with repeated ASCII spaces). Keep sibling node `name`s unique inside each component so `getChild(name)` and code generation never collide. Use `autoSize: 3 (Shrink)` on fixed-width single-line labels/numbers where overflow or localization expansion can occur.
- **Responsive Relations by default**: Set initial geometry first, then attach real `relations` (`targetNodeId: ""` for parent; use `Width(14)` / `Height(15)` / `Size(24)` to stretch — never `[Left_Left(0), Right_Right(6)]`). Never spam meaningless `Left_Left + Top_Top` on every child of a large panel. Anchor full-bleed un-sliced scene backgrounds with `Center_Center(3) + Middle_Middle(10)` (avoid non-uniform `Size(24)` stretching), full-screen modal dimmers with `Size(24)` + `touchable: true`, modal bodies with `Center_Center(3) + Middle_Middle(10)`, and edge HUDs/close buttons to their corners.
- **Self-audit, footprint, responsive & Player verification**: Call `get_project_ui_spec` before authoring in an existing project; after edits run `lint_component_craft` + `audit_project_footprint` (catching broken sliders, Radio buttons without visuals, floating loaders, masked sprite sheets, duplicate names, oversized `Common` atlases, and empty publish settings), run `audit_responsive_layout` (or `set_render_view({ fitMode: "fullscreen" })` at `2340×1080` and `1024×768`) to verify zero HUD collisions, and verify sliders/BitmapFonts/masks in published **Player** (never Viewer alone). Verify multi-language layouts via `extract_project_strings` → `save_locale_strings` → `set_render_view({ view: { locale } })`.

When creating a screen from scratch (or filling missing artwork), follow this strict **visual asset hierarchy** so game screens do not devolve into flat vector wireframes:

1. **Reuse first**: Always inventory existing `Common` components and image resources via `openfairygui_backend_get_project_outline` (and `get_project_ui_spec`) before generating new assets.
2. **Raster artwork for focal visuals & sliced icon sheets (never fake with SVG or masked sprite-sheet components)**: Lobby/scene backgrounds, character/key-art visuals, event banners (`transparent: false`), and stylized/illustrated item, currency, or main-entry icons (`transparent: true`, isolated on a flat uniform white background with no cast shadow when the generator lacks native alpha) MUST use raster image generation:
   - **Single local images** (host native image generator such as Antigravity `image-generator`): generate local PNG files first, then immediately call MCP `import_image_assets` (pass `prompt`, target `width`/`height`, `category`, `transparent`, and `removeInteriorHoles: true` for rings/compasses/handles with enclosed white holes) so Maker handles resizing, flood-fill removal + RGB edge defringing, 9-slice detection, provenance tracking, and safe draft import into `/ai_generated/`.
   - **Multi-icon sprite sheets** (e.g. an AI-generated 4×4 item icon sheet or 3×3 skill icon sheet): **ALWAYS call MCP `slice_sprite_sheet_assets`** (`columns`, `rows`, `names`, `insetPx: 2–6` for tight grids, `width`/`height` e.g. `128` or `256`, `transparent: true`, `removeInteriorHoles` as needed) to atomically slice and import individual compact `ImageResource`s with direct `ui://` URLs. **NEVER import a raw 1536×1536 sprite sheet into `Common` and wrap masked crop components (`Art*.xml`) around it** — that bloats always-resident atlases, breaks batching with per-icon stencil masks, breaks `Button.icon`/`GearIcon`, and pixelates when upscaled in Player.
   - **Fallback when the host Agent lacks native image generation** (e.g. Claude Code / Codex / Cursor): call MCP `generate_image_asset` (uses the provider configured in FairyGUI Maker Settings, 1–6 images per batch).
3. **SVG (`generate_svg_asset`) for crisp geometric chrome only**: Use `generate_svg_asset` for symmetrical dialog panels, multi-state button bases, cards, progress-bar tracks/fills, dividers, badges, and minimal flat functional icons (close, back, gear, dot) where exact pixel symmetry and clean 9-slice stretching matter. Keep non-repeating decorative motifs (diamonds, corner gems, directional fades) strictly outside the 9-slice stretch band, and never mix opaque rectangular scene thumbnails with transparent cutout icons inside the same button grid.
4. **Recommended asset pacing & package hygiene**: Plan roughly **1 full-bleed atmospheric background + 1–2 focal key-art/event banners + compact individual icons** (keeping `>=1024px` scene/character illustrations out of the always-resident `Common` package so `Common` stays lean). Build all remaining frames, tabs, buttons, and editable text with `generate_svg_asset` + FairyGUI `Controller`/`Relations`. For multi-screen games, mount real system sub-panels or split heavy systems into dedicated packages instead of leaving 20+ unreferenced orphan screens alongside a giant monolithic overview controller.
5. **External media assets (never hand-write binary `.jta` / `.fnt` / Spine files to disk)**:
   - **UI SFX**: Wire interactive prototypes with `generate_sfx_asset` (lightweight zero-API WAV presets: `click`/`confirm`/`cancel`/`toggle`/`popup`/`reward`/`error`) or `import_sound_assets` and bind returned `ui://` URLs to `GButton.sound`, `component.showSound`/`hideSound`, or Transition sound actions (avoid shipping silent multi-screen UIs with 0 audio).
   - **Art numbers & BitmapFonts**: Use `build_bitmap_font` (per-character SVG with `>=4px` viewBox padding around outer strokes, loose PNGs `0.png..9.png`, or AI-generated sprite sheet with `removeBackground: true`) for combat power, damage numbers, timers, and VIP counters, or `import_bitmap_font` for existing BMFont `.fnt` + `.png`; bind the returned `ui://` URL to `GTextField.font`. Include common formatting punctuation (`0-9,+,-,.,/,:,%`) when displaying formatted numbers/ratios/timers, keep `tint: false` for painted multi-color numbers, keep display `fontSize <= glyphSize × 1.25` (never upscale a 48px bitmap font to 84px), avoid stacking runtime `GTextField` strokes on pre-outlined art digits, and ensure glyph top/side outer outlines stay balanced. Both tools automatically pack flush without outer transparent padding and mark the atlas image `disableTrim: true`.
   - **Sequence FX (`MovieClip`)**: Use `build_movieclip_asset` (multi-frame SVG for sheen sweeps, pulsing rings, sparkles) or `import_movieclip_asset` (`.jta`, sequence PNGs, or sprite sheet) and mount onto `GMovieClip` or `GLoader`.
   - **Spine skeletons (`GLoader3D`)**: Always call `import_spine_bundle` first to validate `.atlas` + all `.png` pages and read real `animations[]` / `skins[]` / `width` / `height`; then attach `GLoader3D` with verified animation/skin names. Viewer displays an accurate bounding-box, anchor crosshair, and animation/skin badge while published `.fui` packages carry all companion files for target game engines.

A discussion or review request remains read-only.

## Inspect or edit a project

1. Call `openfairygui_backend_open_session` with the authorized `projectPath` and record the returned `sessionId`.
2. Call `openfairygui_backend_get_session` for revision/dirty/save metadata and `openfairygui_backend_get_project_outline` for stable IDs. Use `openfairygui_backend_query_entity` to read the current properties of the exact target. Read its installed method/operation schema before constructing selectors; do not guess current values.
3. Plan the smallest UAM operation batch supported by the current contract. Do not invent selector or operation grammar at the MCP layer.
4. Call `openfairygui_backend_apply_transaction` with `sessionId`, the observed `expectedRevision`, and the operation batch.
5. Query the changed entity again and compare the intended fields at the returned revision; call `openfairygui_backend_validate_session` for structural diagnostics and inspect its actual validity/completeness. A successful transaction or validation envelope alone does not prove the changed properties.
6. Before `openfairygui_backend_save_session`, ensure the user has requested persistence or overwriting. An explicit edit-and-save request allows requesting a Host grant; a read-only or preview request does not. Chat authorization alone does not bypass the Host gate.
7. Always send the observed `expectedRevision`, including for force-save or materialization. If the owner started the Host with `--allow-save` for this project, ordinary saves succeed without a Workbench step; that pre-authorization never covers force-save, targetPath or materialization, and you cannot request or change it. On `save_approval_required`, report the target, operation and Workbench `approvalPath`. The owner verifies once there and chooses one-time approval or session permission for ordinary saves. Keep the backend session open while awaiting this decision. Do not obtain owner keys or cookies, approve via REST/browser automation, or bypass the gate using filesystem tools or another backend.
8. After owner confirmation, retry the identical tool arguments once. Session permission covers ordinary saves to the original project across revisions; still read and supply the current revision each time. It ends on revocation, project close/reopen or Host restart. Force-save, any explicit targetPath, materializeCleanSession and materialize_session always require one-time approval. Pending requests and one-time grants expire five minutes after request creation; one-time grants are consumed before execution, even on failed or uncertain writes. Re-read state after failure instead of blindly replaying writes; preserve backend partial-save/error envelopes. Owner verification alone grants no project permission, and neither kind of grant proves a successful save.
9. Verify the save result and dirty/save metadata. When persistence verification is part of the task, close and reopen the same authorized project, query the saved fields, and compare them at the reopened session's revision. Close the session with `openfairygui_backend_close_session` when finished or abandoning the operation, including after failures; do not close a session still awaiting owner approval. Backend closes sessions left clean and idle for 30 minutes: a later `session_not_found` means reopen the project and read state again; session save permission does not carry over.

If a revision is stale, fetch the session again and re-plan. On `save_session_unavailable`, inspect the session and open the explicitly authorized project again before requesting a new grant. Never replay an old mutation blindly. Use `openfairygui_backend_materialize_session` only when the user explicitly requests full-project materialization.

## Publish a saved session for Player acceptance

This is Maker's main path: edit, save, publish, then accept the result in Player.

1. Save first. `publish_artifact` reads the saved project and refuses a session with unsaved edits (`publish_requires_saved_session`); it never saves for you and never needs a Save Grant.
2. Read the current revision with `openfairygui_backend_get_session`, then call `publish_artifact` with that `sessionId`, `expectedRevision` and an optional `name`.
3. Record the returned `artifactId`, `playerUrl` and `verification`. `verification.source: host-published` means this Host published the session's saved project with the Player's LayaAir profile. Project plugins and code generation are skipped, so the Artifact is acceptance evidence, not the project's own release output.
4. Continue with the Player workflow below using that `artifactId`. Report the session revision the Artifact came from.

## Preview an unpublished project in Viewer

Choose one authorization path:

- Current Backend session: call `open_session_preview` with the existing `sessionId` and explicitly observed `expectedRevision`, or click its Dashboard “预览会话” button. Open the returned `project.viewerUrl`; this reads the unsaved session without saving. On `stale_read`, discard the incomplete read and inspect/replan against current state. Do not silently substitute a new revision.
- Interactive: the user binds a directory from Dashboard with `showDirectoryPicker({ mode: "read" })`. Only the user can grant or renew this browser permission.
- Automated read-only snapshot: run the installed `fairygui-maker view <project-path>` (or `pnpm cli -- view <project-path>` from a built source checkout) using the one explicit project root. Add `--data-dir <private-path>` when artifacts must not live under the launch directory. The snapshot is immutable until the CLI/Host restarts and the MCP service does not register backend write tools.

Then:

1. Call `list_viewer_components`, optionally with `projectId`. Use its stable project, package, and component IDs; never guess them from display names.
2. A Host started from the CLI renders headlessly when no page is open, so `list_viewer_components` with a `projectId` and the render tools usually connect on their own. If it still returns `browserRequired: true` (a browser-authorized project, `--no-headless`, or a `headlessError`), ask the user to open the returned stable `viewerUrl`, wait for renderer registration, and call `list_viewer_components` again.
3. Call `render_component_preview` with the returned stable IDs and `capture: true` when visual evidence is required.
4. If rendering still returns `browser_required`, reopen the returned `viewerUrl`, wait for renderer registration, and retry the identical request safely.
5. Record the returned `renderSessionId` and `stateVersion`.
6. Use `get_render_observation` for the object tree, controls, each Controller's current page and available `pages`, plus target-scoped `availableTransitions`.
7. Use `update_render_session` only for temporary whitelisted operations with the latest `expectedStateVersion`. Switch a discovered page with `set-controller-page`; play a discovered target/name pair with `play-transition`.
8. Use `capture_render_screenshot` with the required `afterStateVersion` when a fresh screenshot is needed.

Use the MCP `image/png` content attached to render and capture results; do not copy or parse raw screenshot Base64. For component evidence, never substitute a browser page screenshot: it includes Workbench chrome and is not bound to `stateVersion`. Capture the whole browser only when the task is specifically auditing the Workbench interface itself.

Viewer updates never change the `.fairy` project. Persist project changes only through a backend revision-checked transaction and save.

Session previews use public `readSessionState` and revision-bound `readResourceBytes`. Model reads exclude primary resource bytes; the Viewer fetches only the selected component's dependency closure, including cross-package assets and bitmap-font glyphs. Edits/saves invalidate the old renderer; refresh before rendering again. The Host `sourceRevision` identifies a preview generation, not a file hash or a permanent Backend revision snapshot. A session close removes its preview. File-bound Viewer projects still require source refresh (or CLI restart) after saving. Do not read private runtime fields, mirror Backend transactions, or save just to obtain a preview.

Backend and Maker tools share normal MCP discovery. If expected tools are missing or a save returns `backend_unhandled_error`, report the actual Host version and response, preserve the dirty session, and investigate the failure without bypassing the Host gate.

## Inspect assets

Use `list_viewer_components` to find the authorized projectId, then call `inspect_project_assets`. On `browser_required`, open its `assetManagerUrl` and let Asset Manager scan the authorized source; retry for that sourceRevision. Do not invent a scan or upload your own conclusions as Host-verified evidence.

Session preview projects load resource bytes on demand and do not provide full-project asset analysis. Use an explicitly authorized saved directory for that workflow.

Use `{projectId, packageId, resourceId, direction: "both", limit: 100}` for one resource. Repeat identical selectors with `nextCursor` until null to read all issues and incoming/outgoing references. For a large issue group, use its `issueId` with `{projectId, issueId, limit: 100}` to page every affected resource key. Stale cursors or issue IDs require a fresh query. Results are `analysisOwner: "browser"`, `trust: "advisory"`; zero references do not authorize blind deletion.

For safe, transaction-based asset hygiene inside an open Backend session:
- Use `dedupe_duplicate_assets({ sessionId, dryRun: true })` first to preview byte-identical same-branch duplicates, verify canonical survivors (preferring exported, `Common`/`Shared` packages, and matching 9-slice metadata), and inspect skipped items before applying with `dryRun: false`.
- Use `prune_unused_assets({ sessionId, dryRun: true })` first to preview unexported, zero-inbound-reference non-component binary assets (cross-checked by `@openfairygui/core`) before applying with `dryRun: false`. Neither tool deletes components or writes directly to disk; persistence still follows normal Host Save Grants.

## Validate a published Artifact in Player

1. Start from an Artifact returned by `publish_artifact`, or from a real published directory imported through Workbench or its authorized Artifact REST flow. Only `verification.source: host-published` Artifacts were published by Maker; never claim that for a `client-declared` import.
2. Call `list_artifact_components` to page artifact summaries, then pass `artifactId` to page its package/component catalog. Repeat the same selectors with `nextCursor` until it is `null`; `limit` is 1–500 (default 100). Use the returned immutable `artifactId`, digest, package IDs, and component IDs. On `cursor_invalid_or_stale`, restart that query without the cursor.
3. Call `open_artifact_player`. With headless rendering on, the Host opens the Player itself and returns a render session. If `browserRequired` is still true, report any `headlessError` and ask the user to open the returned `playerUrl` in a real browser.
4. Call `render_artifact_component` with stable IDs and `capture: true` when visual evidence is required.
5. Use `get_render_observation`, `update_render_session`, and `capture_render_screenshot` with the returned render-session and state versions.
6. Treat Player behavior as authoritative for native `UIPackage`, Controller, Gear, Transition, and published-resource behavior. **Always verify BitmapFonts in published Player (never Viewer alone)**: Viewer reads un-packed source PNGs and does not trigger `Publish.json` `trimImage: true` atlas trimming, whereas published packages slice glyphs against packed atlas rects; zoom-inspect representative strings containing `,`, `:`, `/`, `%`, and `x` to confirm intact top/left outlines, zero neighbor bleed, and natural baseline alignment. If a legacy or externally imported BitmapFont clips glyph tops/lefts in Player, check `lint_component_craft` (`bitmap-font-atlas-trim-enabled`) and ensure its atlas image carries `disableTrim="true"` in `package.xml`.

Player operations change only render-session memory. Never treat them as Artifact mutation.

## Check for visual regressions

Use visual baselines when a change must not alter, or must alter only, what a component looks like.

1. Render the component in Viewer or Player and put it in the state to check. Record the render session and its semantic/view versions.
2. If no baseline exists, call `save_visual_baseline` with a stable `suite` (for example the feature) and `key` (for example `component/state`).
3. After edits, publish, re-render the same component and state, and call `compare_visual_baseline` with the fresh versions. `identical` and `withinTolerance` (exact unless you pass `tolerance`) give the verdict; inspect the attached diff PNG before reporting.
4. If `environmentMatch` is false, the browser, zoom, background, viewport or image size changed; re-render under the baseline's environment instead of calling it a UI regression.
5. Replace a baseline only when the user asked for that visual change: `replace: true` plus a `reason`. Never replace a baseline just to make a comparison pass. Report the suite, key, revision and metrics.

## Run a continuous UI scenario

After rendering a Viewer or Player component, use `run_ui_scenario` to sequence temporary operations, assertions, condition waits and one optional Canvas capture. Start from fresh observation IDs, `sourceRevision`, semantic/view versions and a new UUID requestId. Follow the portable [scenario input, example and recovery reference](references/ui-scenarios.md).

Inspect `value.passed`, zero-based step results and `failedStep`; later steps stop after a failure and prior operations are not rolled back. A capture has its own versions in `value.capture`. Replay identical input/requestId only while its receipt remains among the renderer's last eight runs. If execution is uncertain or the session closed, reopen and inspect rather than replaying mutations under a new ID. Scenarios cannot edit/save project files, publish Artifacts or preview unsaved Backend changes.

## Recover from expected failures

| Failure | Response |
|---|---|
| `browser_required` | Headless rendering was off, unavailable (`headlessError` says why) or the project is browser-authorized: report `headlessError` if present and ask the user to open the returned Viewer or Player URL; do not fabricate a render result |
| `project_permission_required` | Ask the user to reauthorize from Dashboard |
| stale backend revision | Re-fetch the session, re-plan, and use the new revision |
| `cursor_invalid_or_stale` / `issue_invalid_or_stale` | Restart the same asset/catalog query without the old cursor/issue ID |
| `materialize_recovery_required` | Files are committed; preserve the returned target and recover the same Draft/target after content verification |
| reimport conflict, blocker or stale plan digest | Stop applying; read a fresh dry-run and resolve the reported source/project issue |
| `save_approval_required` | Ask the owner to confirm in Workbench; keep the session open and do not self-approve |
| `save_revision_stale` / `save_input_invalid` | Re-fetch the backend revision and supply supported, bounded save arguments; old grants cannot be reused |
| `publish_requires_saved_session` | Save the session first (owner approval rules apply), then publish the saved revision |
| `publish_revision_stale` / `publish_session_changed` | Re-read `openfairygui_backend_get_session` and publish the current saved revision; nothing was imported |
| `publish_busy` | Another publish is running; retry after it finishes |
| `publish_failed` | Report the message; run `openfairygui_backend_validate_session` before retrying |
| state-version conflict | Observe the latest state, then decide whether the update is still valid |
| `visual_baseline_exists` | Compare against it; replace only for a requested visual change, with `replace: true` and a reason |
| `visual_baseline_not_found` | Save a baseline first, or check `list_visual_baselines` for the right suite/key |
| `state_version_not_reached` | Wait for the requested version; never lower freshness just to get an old image |
| project/component/artifact not found | Refresh authoritative IDs; never fall back to display-name guessing |
| unsupported Viewer semantic | Return the structured diagnostic; do not fall back to `.fui` or arbitrary JavaScript |

Do not send arbitrary JavaScript, expressions, business JSON, coordinate guesses, or non-whitelisted properties to a render session. Do not bypass Host, Origin, token, path, symlink, capacity, or directory-permission checks.

## Report completion

State:

- which workflow ran: import/reimport, backend authoring, Asset Manager, Viewer, or Player;
- the relevant project/session revisions or Artifact digest;
- whether changes were persisted or temporary;
- the structured observation, screenshot, and diagnostics actually verified;
- any browser, permission, unsupported-semantic, or snapshot-restart limitation.

Do not present build or type-check success as browser-runtime evidence.

This folder is portable: keep `SKILL.md`, `agents/` and `references/` together. The local reference contains CLI/Host startup details. Extended product documentation ships in the installed `node_modules/@openfairygui/fairygui-maker/docs/` directory; online copies are the [README](https://github.com/OpenFairyGUI/FairyGUI-Maker/blob/main/README.md), [architecture and contracts](https://github.com/OpenFairyGUI/FairyGUI-Maker/blob/main/docs/architecture.md), [Desktop Studio](https://github.com/OpenFairyGUI/FairyGUI-Maker/blob/main/docs/desktop.md), [design source plugins](https://github.com/OpenFairyGUI/FairyGUI-Maker/blob/main/docs/design-source-plugins.md), and [asset generation](https://github.com/OpenFairyGUI/FairyGUI-Maker/blob/main/docs/agent-asset-generation.md). Match the installed version when consulting online documentation.
