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
import { lintSessionCraft } from "./ui-craft-linter"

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
): void {
  if (viewOnly) return

  server.registerTool("lint_component_craft", {
    title: "Audit FairyGUI UI craft quality (pivots, Relations, touch targets, 9-slice, typography)",
    description: "Run deterministic FairyGUI UI craft lint checks against an open Backend session (whole project, one package, or one component). Detects missing center pivots on scaled/rotated buttons & animations, CSS-style [Left_Left, Right_Right] stretch traps, dangling or cyclic Relations, missing Size(24) on reusable skins or full-screen modal dimmers, click-through dimmers, undersized (<44px) touch targets, non-uniform image stretches without 9-slice, and tight single-line text overflow risks. Read-only; call after authoring or refining UI before handing off to the user.",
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
    const result = await dedupeDuplicateAssets({ runtime, ...input })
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
    const result = await pruneUnusedAssets({ runtime, ...input })
    return jsonToolResult(result as unknown as Record<string, unknown>, !result.ok)
  })
}
