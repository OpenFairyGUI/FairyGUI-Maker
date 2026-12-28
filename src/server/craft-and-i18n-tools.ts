import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { BackendRuntime } from "@openfairygui/backend/node"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import { z } from "zod"

import {
  DEDUPE_SUPPORTED_KINDS,
  PRUNE_SUPPORTED_KINDS,
  dedupeDuplicateAssets,
  pruneUnusedAssets,
} from "./asset-governance"
import {
  extractProjectStringsFromUam,
  extractSessionStrings,
  LOCALE_CODE_PATTERN,
  LocalizationService,
  normalizeLocaleCode,
} from "./localization"
import { formatProjectUiSpecForPrompt, type ProjectSpecService } from "./project-spec"
import { auditSessionFootprint, lintSessionCraft } from "./ui-craft-linter"

export const AUTHORING_GUIDE_TOPICS = ["all", "widgets", "relations", "assets", "verification"] as const
export type AuthoringGuideTopic = typeof AUTHORING_GUIDE_TOPICS[number]

function extractMarkdownSection(markdown: string, headingPrefix: string): string | null {
  const lines = markdown.split(/\r?\n/)
  const start = lines.findIndex((line) => line.trim().startsWith(headingPrefix))
  if (start < 0) return null
  const level = headingPrefix.match(/^#+/)?.[0].length ?? 2
  const out: string[] = [lines[start]!]
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]!
    const m = /^(#+)\s/.exec(line.trim())
    if (m && m[1]!.length <= level) break
    out.push(line)
  }
  return out.join("\n").trim()
}

export async function loadUiAuthoringGuide(topic: AuthoringGuideTopic = "all"): Promise<string> {
  const baseDir = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.resolve(baseDir, "../../.agents/skills/use-fairygui-maker/references/ui-authoring.md"),
    path.resolve(baseDir, "../.agents/skills/use-fairygui-maker/references/ui-authoring.md"),
    path.resolve(process.cwd(), ".agents/skills/use-fairygui-maker/references/ui-authoring.md"),
  ]
  let full = ""
  for (const candidate of candidates) {
    try {
      full = await readFile(candidate, "utf-8")
      break
    } catch {
      // Try next candidate path.
    }
  }
  if (!full) {
    return "参考原则：优先复用已有组件与图片资源；雪碧图用 slice_sprite_sheet_assets 切为独立散图并绑 Button.icon/GearIcon；GSlider grip 关联 bar；Radio/Check 按钮必须配选中态 Gear；缩放目标设 pivot=(0.5,0.5) 静态节点保持 (0,0)；用 Width/Height/Size 拉伸；改完调用 lint_component_craft、audit_responsive_layout 并在 Player 验收。"
  }
  if (topic === "all") return full

  const sections: string[] = []
  if (topic === "widgets") {
    const s1 = extractMarkdownSection(full, "### 1. Center pivot")
    const s1b = extractMarkdownSection(full, "### 1b. Native FairyGUI widget contracts")
    if (s1) sections.push(s1)
    if (s1b) sections.push(s1b)
  } else if (topic === "relations") {
    const s2 = extractMarkdownSection(full, "### 2. Responsive layout with Relations")
    if (s2) sections.push(s2)
  } else if (topic === "assets") {
    const s4 = extractMarkdownSection(full, "## Visual asset strategy")
    if (s4) sections.push(s4)
  } else if (topic === "verification") {
    const s3 = extractMarkdownSection(full, "### 3. Craft audit")
    const s5 = extractMarkdownSection(full, "## Apply and verify through Maker")
    if (s3) sections.push(s3)
    if (s5) sections.push(s5)
  }
  return sections.length > 0 ? sections.join("\n\n---\n\n") : full
}

function jsonToolResult(payload: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  }
}

export function registerCraftAndI18nTools(
  server: McpServer,
  runtime: OpenFairyGuiBackendRuntime,
  localization: LocalizationService,
  viewOnly: boolean,
  projectSpecs?: ProjectSpecService,
  backendRuntime?: BackendRuntime,
): void {
  if (viewOnly) return

  server.registerTool("read_ui_authoring_guide", {
    title: "Read FairyGUI UI authoring guide (native widget contracts, pivots, Relations, visual assets, Player verification)",
    description: "Read FairyGUI Maker's authoritative UI authoring checklist and anti-pattern reference directly from the MCP server (works even when the client has no local SKILL.md installed). Call before creating or heavily refactoring UI; pass topic='widgets' | 'relations' | 'assets' | 'verification' for a compact targeted section or 'all' for the complete guide. Read-only.",
    inputSchema: {
      topic: z.enum(AUTHORING_GUIDE_TOPICS).optional().describe("Optional section filter to save context: all (default) | widgets | relations | assets | verification"),
    },
    annotations: { readOnlyHint: true },
  }, async ({ topic }) => {
    const selected = topic ?? "all"
    const markdown = await loadUiAuthoringGuide(selected)
    return jsonToolResult({
      ok: true,
      topic: selected,
      chars: markdown.length,
      markdown,
    }, false)
  })

  server.registerTool("lint_component_craft", {
    title: "Audit FairyGUI UI craft quality (pivots, Relations, Slider/Button semantics, masks, 9-slice, typography)",
    description: "Run deterministic FairyGUI UI craft lint checks against an open Backend session (whole project, one package, or one component). Detects Slider grip missing bar Relation, Radio/Check buttons lacking selected visuals, floating sibling loaders covering Button.icon, stacked gearDisplay loaders, masked sprite-sheet crop wrappers, redundant GList masks, trivial Left_Left+Top_Top screen Relations, non-uniform full-bleed background stretches, duplicate sibling names, static pivot spam, overscaled BitmapFonts, space-padded fake columns, missing center pivots, CSS stretch traps, dangling/cyclic Relations, click-through dimmers, undersized touch targets, un-sliced stretches, and Common package atlas bloat. Read-only; call after authoring or refining UI before handing off.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      packageId: z.string().min(1).max(128).optional().describe("Optional packageId to narrow the audit"),
      componentId: z.string().min(1).max(128).optional().describe("Optional component resourceId to audit one component"),
      maxIssues: z.number().int().min(1).max(500).optional().describe("Maximum issues returned (default 120)"),
    },
    annotations: { readOnlyHint: true },
  }, async (input) => {
    const result = lintSessionCraft({ runtime, ...input })
    return jsonToolResult(result as unknown as Record<string, unknown>, !result.ok)
  })

  server.registerTool("audit_project_footprint", {
    title: "Audit FairyGUI project atlas memory, package footprint, orphan screens, and media readiness",
    description: "Read-only diagnostic summary of an open Backend session: per-package decoded RGBA memory and estimated atlas count, oversized images inside always-resident Common packages, masked component counts, unreferenced orphan exported screens, sound/font/FX media completeness, and publish settings health. Call before saving or publishing large multi-screen projects.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
    },
    annotations: { readOnlyHint: true },
  }, async (input) => {
    const result = auditSessionFootprint({ runtime, ...input })
    return jsonToolResult(result as unknown as Record<string, unknown>, !result.ok)
  })

  if (projectSpecs) {
    server.registerTool("get_project_ui_spec", {
      title: "Read project UI design spec card (reusable packages, templates, palette, layout rules)",
      description: "Read the saved Project UI Spec card for the open Backend session (or auto-generate an advisory draft spec from existing packages/components when none is saved yet). Helps external agents reuse Common templates, preserve palette/typography hierarchy, and follow project-specific forbidden patterns. Read-only.",
      inputSchema: {
        sessionId: z.string().min(1).max(128),
        generateDraftIfEmpty: z.boolean().optional().describe("Auto-derive an advisory draft spec from the session when no saved spec exists (default true)"),
      },
      annotations: { readOnlyHint: true },
    }, async ({ sessionId, generateDraftIfEmpty }) => {
      const session = runtime.getSession({ sessionId })
      if (!session.ok) {
        return jsonToolResult({
          ok: false,
          code: session.error.code ?? "session_unavailable",
          message: session.error.message ?? "无法读取当前 Backend 会话。",
        }, true)
      }
      const saved = await projectSpecs.getSpec(session.data.canonicalProjectPath)
      const hasSaved = Boolean(saved.updatedAt)
      const spec = (!hasSaved && generateDraftIfEmpty !== false)
        ? await projectSpecs.generateDraftFromSession(runtime, sessionId, session.data.canonicalProjectPath)
        : saved
      return jsonToolResult({
        ok: true,
        source: hasSaved ? "saved" : "derived-draft",
        spec,
        markdown: formatProjectUiSpecForPrompt(spec),
      }, false)
    })
  }

  server.registerTool("extract_project_strings", {
    title: "Extract translatable UI strings and FairyGUI strings.xml from session",
    description: "Extract all translatable text entries (GTextField, GRichTextField, GTextInput + promptText, button/label titles, GearText, tooltips, propertyOverrides, list/comboBox items) with exact box dimensions and recommended char budgets from an open Backend session. Returns standard FairyGUI TranslationHelper strings.xml and optional coverage diff against an existing saved locale. Read-only.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      packageId: z.string().min(1).max(128).optional(),
      componentId: z.string().min(1).max(128).optional(),
      locale: z.string().regex(LOCALE_CODE_PATTERN).optional().describe("Optional locale code (e.g. en-US, ja-JP, de-DE) to diff against saved translations"),
      includeNumeric: z.boolean().optional().describe("Include pure numeric/symbol strings (default false)"),
      includeXml: z.boolean().optional().describe("Include full serialized strings.xml in response (default true when entries <= 200)"),
    },
    annotations: { readOnlyHint: true },
  }, async ({ includeXml, ...input }) => {
    const result = await extractSessionStrings({ runtime, localization, ...input })
    if (!result.ok) return jsonToolResult(result as unknown as Record<string, unknown>, true)
    const shouldIncludeXml = includeXml ?? result.entries.length <= 200
    const payload = shouldIncludeXml ? result : { ...result, stringsXml: undefined }
    return jsonToolResult(payload as unknown as Record<string, unknown>, false)
  })

  server.registerTool("save_locale_strings", {
    title: "Save or merge translated FairyGUI strings.xml for a locale",
    description: "Save or incrementally merge translated UI strings (either as an entries key-value map or raw FairyGUI strings.xml) for a target locale (e.g. en-US, ja-JP, de-DE, ko-KR, ar-SA) in Maker's per-project localization store. Never mutates .fairy files. After saving, pass { locale } to set_render_view to live-preview the translated UI in Viewer or Player.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      locale: z.string().regex(LOCALE_CODE_PATTERN).describe("BCP-47 locale tag, e.g. en-US, ja-JP, de-DE, ko-KR, zh-TW, ar-SA"),
      label: z.string().max(128).optional().describe("Optional display label, e.g. English (US)"),
      rtl: z.boolean().optional().describe("Whether this locale is right-to-left (auto-detected for ar/he/fa/ur)"),
      entries: z.record(z.string(), z.string()).optional().describe("Key-to-translation map matching keys returned by extract_project_strings"),
      stringsXml: z.string().max(512 * 1024).optional().describe("Optional raw FairyGUI strings.xml content"),
      merge: z.boolean().optional().describe("Merge into existing saved locale strings (default true; pass false to replace)"),
    },
  }, async (input) => {
    const session = runtime.getSession({ sessionId: input.sessionId })
    const state = runtime.readSessionState({ sessionId: input.sessionId })
    if (!session.ok || !state.ok) {
      return jsonToolResult({
        ok: false,
        code: (!state.ok ? state.error.code : (!session.ok ? session.error.code : undefined)) ?? "session_unavailable",
        message: (!state.ok ? state.error.message : (!session.ok ? session.error.message : undefined)) ?? "无法读取当前 Backend 会话。",
      }, true)
    }
    if (!input.entries && !input.stringsXml) {
      return jsonToolResult({
        ok: false,
        code: "missing_translations",
        message: "请至少提供 entries 键值映射或 stringsXml 内容。",
      }, true)
    }
    try {
      const safeLocale = normalizeLocaleCode(input.locale)
      const extracted = extractProjectStringsFromUam(state.data.project)
      const saved = await localization.saveLocaleStrings({
        projectPath: session.data.canonicalProjectPath,
        locale: safeLocale,
        label: input.label,
        rtl: input.rtl,
        entries: input.entries,
        stringsXml: input.stringsXml,
        merge: input.merge,
        projectEntries: extracted.entries,
      })
      return jsonToolResult({
        ok: true,
        locale: saved.locale,
        label: saved.label,
        rtl: saved.rtl,
        updatedAt: saved.updatedAt,
        stats: saved.stats,
        hint: `已保存 ${saved.locale} 本地化词条（覆盖率 ${saved.stats.coveragePercent}%）。调用 set_render_view({ view: { locale: "${saved.locale}" } }) 即可在 Viewer / Player 实时切换语言预览。`,
      }, false)
    } catch (error) {
      return jsonToolResult({
        ok: false,
        code: "save_locale_failed",
        message: error instanceof Error ? error.message : String(error),
      }, true)
    }
  })

  server.registerTool("list_project_locales", {
    title: "List saved localization packs and FairyGUI UI branches for the session",
    description: "List all saved localization packs (with translation coverage percentages) and declared FairyGUI UI branches for the open Backend session. Read-only.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
    },
    annotations: { readOnlyHint: true },
  }, async ({ sessionId }) => {
    const session = runtime.getSession({ sessionId })
    const state = runtime.readSessionState({ sessionId })
    if (!session.ok || !state.ok) {
      return jsonToolResult({
        ok: false,
        code: (!state.ok ? state.error.code : (!session.ok ? session.error.code : undefined)) ?? "session_unavailable",
        message: (!state.ok ? state.error.message : (!session.ok ? session.error.message : undefined)) ?? "无法读取当前 Backend 会话。",
      }, true)
    }
    const extracted = extractProjectStringsFromUam(state.data.project)
    const locales = await localization.listLocales(session.data.canonicalProjectPath, extracted.entries)
    return jsonToolResult({
      ok: true,
      sessionId,
      revision: state.data.revision,
      totalTranslatableEntries: extracted.entries.length,
      branches: extracted.branches,
      locales,
    }, false)
  })

  server.registerTool("dedupe_duplicate_assets", {
    title: "Deduplicate byte-identical binary assets with safe reference retargeting",
    description: "Find byte-identical duplicate binary resources (images/sounds/misc) within the same branch in an open Backend session, pick the canonical copy (preferring exported, Common/Shared packages, and most referenced), rewrite all inbound references via UAM retargetResourceReferences, and remove redundant duplicates inside one atomic draft transaction. Skips exported duplicates by default, skips images with differing 9-slice/tiling metadata, and never writes to disk directly. Set dryRun=true to preview planned merges first.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      expectedRevision: z.number().int().nonnegative().optional(),
      dryRun: z.boolean().optional().describe("Preview planned merges without mutating the session (default false)"),
      packageIds: z.array(z.string().min(1).max(128)).max(100).optional().describe("Optional packageIds restricting which duplicates can be removed"),
      preferPackages: z.array(z.string().min(1).max(128)).max(50).optional().describe("Optional package names or IDs preferred as the canonical survivor"),
      kinds: z.array(z.enum(DEDUPE_SUPPORTED_KINDS)).max(10).optional().describe("Resource kinds to deduplicate (default: image, sound, misc)"),
      allowExportedDuplicates: z.boolean().optional().describe("Allow removing exported duplicate copies (default false for dynamic-load safety)"),
      maxGroups: z.number().int().min(1).max(500).optional().describe("Maximum duplicate groups to process (default 100)"),
    },
  }, async (input) => {
    const result = await dedupeDuplicateAssets({ runtime, backendRuntime, ...input })
    return jsonToolResult(result as unknown as Record<string, unknown>, !result.ok)
  })

  server.registerTool("prune_unused_assets", {
    title: "Prune strictly unused unexported binary assets in an atomic draft transaction",
    description: "Remove strictly unused, unexported non-component resources (zero inbound references verified by both Maker asset analysis and @openfairygui/core reference inspection) inside a single atomic draft transaction. Never removes components, exported resources, branch override targets, font textures, or project-setting references, and never writes disk directly. Set dryRun=true to preview candidates first.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      expectedRevision: z.number().int().nonnegative().optional(),
      dryRun: z.boolean().optional().describe("Preview removable unused resources without mutating the session (default false)"),
      packageIds: z.array(z.string().min(1).max(128)).max(100).optional().describe("Optional packageIds to scope cleanup"),
      kinds: z.array(z.enum(PRUNE_SUPPORTED_KINDS)).max(10).optional().describe("Optional non-component resource kinds to prune"),
      maxRemovals: z.number().int().min(1).max(2000).optional().describe("Maximum resources to remove in one batch (default 500)"),
    },
  }, async (input) => {
    const result = await pruneUnusedAssets({ runtime, backendRuntime, ...input })
    return jsonToolResult(result as unknown as Record<string, unknown>, !result.ok)
  })
}
