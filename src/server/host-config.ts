import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import pino from "pino"

const require = createRequire(import.meta.url)
const KNOWN_PACKAGE_NAMES = new Set(["@openfairygui/fairygui-maker", "fairygui-maker-desktop"])
function readPackageVersion(): string {
  let fallback = ""
  for (const candidate of ["../package.json", "../../package.json"]) {
    try {
      const pkg = require(candidate) as { name?: string; version?: string }
      if (typeof pkg?.version === "string" && pkg.version) {
        if (typeof pkg.name === "string" && KNOWN_PACKAGE_NAMES.has(pkg.name)) {
          return pkg.version
        }
        if (!fallback) fallback = pkg.version
      }
    } catch {
      // Try next relative package.json location (dist-desktop, src/server, dist/server).
    }
  }
  return fallback || "0.0.0"
}
export const PACKAGE_VERSION = readPackageVersion()
export const WEB_DIST = fileURLToPath(new URL("../../dist/web", import.meta.url))
export const MAX_MCP_SESSIONS = 32
export const MCP_SESSION_IDLE_TTL_MS = 30 * 60_000
export const HOST_INSTRUCTIONS = [
  "FairyGUI authoring, Viewer, and Player service. Use backend sessions for revision-checked project edits. Every save requires expectedRevision. The owner can allow ordinary saves for one project session in Workbench, or pre-authorize them for specific projects when starting the Host; force-save, explicit target paths and materialization still require a one-time Host Save Grant. On save_approval_required, ask the owner to verify once in Workbench and choose the save permission, then retry unchanged arguments; never obtain owner credentials or approve yourself. Session permission ends on revoke, project close/reopen or Host restart. Use stable IDs returned by list/inspect tools; Viewer and Player operations affect render-session memory only.",
  "UI craft baseline (call read_ui_authoring_guide and get_project_ui_spec before creating or heavily refactoring UI): (1) Slice multi-icon sprite sheets with slice_sprite_sheet_assets into individual ImageResources and bind ui:// URLs to GButton.icon / GearIcon / GList item.icon — never wrap masked crop components around giant sprite sheets, float sibling loaders over buttons, or stack 3+ gearDisplay loaders. (2) Bind GSlider grip Relations to bar/bar_v (never parent ''), keep normal action buttons mode='Common', wire button-controller Gears on Radio/Check tabs/toggles, never wrap scrolling GList in a redundant parent mask, keep sibling node names unique, and omit '.xml' from component logical names in addComponent/renameResource (disk '.xml' is appended automatically). (3) Set pivot=(0.5,0.5) only on scaled/rotated targets (not static nodes), use Width(14)/Height(15)/Size(24) to stretch (never Left_Left+Right_Right), and Center_Center+Middle_Middle for un-sliced full-bleed backgrounds. (4) Run lint_component_craft, audit_project_footprint, and audit_responsive_layout before handoff, and verify sliders/BitmapFonts/masks in published Player (publish_artifact), not Viewer alone.",
].join(" ")
export const VIEW_ONLY_INSTRUCTIONS = "Read-only FairyGUI Viewer and Player service. Use stable IDs returned by list tools. Viewer operations never write project files; backend authoring and save tools are unavailable in this mode."
export const logger = pino({ level: process.env.FAIRYGUI_MAKER_LOG_LEVEL ?? "info" })
