import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import {
  extractTranslationStrings,
  parseStringsXml as coreParseStringsXml,
  serializeStringsXml as coreSerializeStringsXml,
  type TranslationStringField,
  type UamDisplayNode,
  type UamProject,
} from "@openfairygui/core"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import { z } from "zod"

import { canonicalPathKey } from "./backend-files"

export const LOCALE_CODE_PATTERN = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,2}$/

export const COMMON_LOCALE_PRESETS: ReadonlyArray<{ code: string; label: string; rtl?: boolean }> = [
  { code: "en-US", label: "English (en-US)" },
  { code: "ja-JP", label: "日本語 (ja-JP)" },
  { code: "ko-KR", label: "한국어 (ko-KR)" },
  { code: "zh-TW", label: "繁體中文 (zh-TW)" },
  { code: "de-DE", label: "Deutsch (de-DE)" },
  { code: "fr-FR", label: "Français (fr-FR)" },
  { code: "es-ES", label: "Español (es-ES)" },
  { code: "ru-RU", label: "Русский (ru-RU)" },
  { code: "th-TH", label: "ไทย (th-TH)" },
  { code: "ar-SA", label: "العربية (ar-SA)", rtl: true },
]

export type TranslatableEntryField =
  | "text"
  | "title"
  | "selectedTitle"
  | "prompt"
  | "tips"
  | "gearText"
  | "propertyOverride"
  | "listItem"
  | "comboItem"

export type TranslatableStringEntry = {
  /** Standard FairyGUI TranslationHelper key: "<pkgId><compId>-<nodeId>[suffix]" */
  key: string
  packageId: string
  packageName: string
  componentId: string
  componentName: string
  nodeId: string
  nodeName: string
  nodeKind: string
  field: TranslatableEntryField
  sourceText: string
  boxWidth: number
  boxHeight: number
  fontSize?: number
  singleLine?: boolean
  autoSize?: number
  /** Rough character budget hint so translators / AI avoid overflowing fixed single-line controls. */
  maxRecommendedChars?: number
}

export type LocaleSummary = {
  locale: string
  label: string
  rtl: boolean
  updatedAt: string
  entryCount: number
  translatedCount: number
  missingCount: number
  staleCount: number
  coveragePercent: number
}

export type ExtractedStringsResult = {
  ok: true
  sessionId?: string
  revision?: number
  scope: { packageId?: string; componentId?: string }
  totalEntries: number
  entries: TranslatableStringEntry[]
  branches: string[]
  stringsXml: string
  localeDiff?: {
    locale: string
    translatedCount: number
    missingCount: number
    staleCount: number
    coveragePercent: number
    missingKeys: string[]
    staleKeys: string[]
    translations: Record<string, string>
  }
}

type LocaleManifest = {
  projectPath: string
  locales: Array<{
    locale: string
    label: string
    rtl: boolean
    updatedAt: string
  }>
}

const manifestSchema = z.object({
  projectPath: z.string(),
  locales: z.array(z.object({
    locale: z.string().regex(LOCALE_CODE_PATTERN),
    label: z.string().max(128),
    rtl: z.boolean().default(false),
    updatedAt: z.string(),
  })),
})

function projectHash(projectPath: string): string {
  return createHash("sha256").update(canonicalPathKey(projectPath)).digest("hex").slice(0, 16)
}

export function normalizeLocaleCode(raw: string): string {
  const trimmed = raw.trim().replace(/_/g, "-")
  if (!LOCALE_CODE_PATTERN.test(trimmed)) {
    throw new Error(`无效的语言代码 "${raw}"（示例：en-US、ja-JP、de-DE、zh-TW）。`)
  }
  return trimmed
}

export function defaultLocaleMeta(code: string): { label: string; rtl: boolean } {
  const hit = COMMON_LOCALE_PRESETS.find((item) => item.code.toLowerCase() === code.toLowerCase())
  if (hit) return { label: hit.label, rtl: Boolean(hit.rtl) }
  const rtl = /^(ar|he|fa|ur)(?:-|$)/i.test(code)
  return { label: code, rtl }
}

const FORBIDDEN_STRING_KEYS = new Set(["__proto__", "constructor", "prototype"])

/**
 * Parses standard FairyGUI `strings.xml` into a flat `{ [key]: translatedText }` map
 * using `@openfairygui/core`'s official `TranslationHelper`-aligned parser.
 */
export function parseStringsXml(xml: string): Record<string, string> {
  const map: Record<string, string> = {}
  const trimmed = xml.trim()
  if (!trimmed) return map
  const parsed = coreParseStringsXml(trimmed)
  for (const entry of parsed.entries) {
    const key = entry.key.trim()
    if (!key || FORBIDDEN_STRING_KEYS.has(key)) continue
    map[key] = entry.value
  }
  return map
}

export type SerializableStringsXmlEntry = {
  key: string
  value: string
  packageName?: string
  componentName?: string
  nodeName?: string
  comment?: string
}

/**
 * Serializes a `{ [key]: text }` map or structured entry list into standard FairyGUI `strings.xml`
 * using `@openfairygui/core`'s official `TranslationHelper`-aligned serializer.
 */
export function serializeStringsXml(
  entries: Record<string, string> | ReadonlyArray<SerializableStringsXmlEntry>,
): string {
  const list: Array<{
    key: string
    value: string
    packageName?: string
    componentName?: string
    nodeName?: string
  }> = Array.isArray(entries)
    ? entries.map((item) => ({
      key: item.key,
      value: item.value,
      ...(item.packageName ? { packageName: item.packageName } : {}),
      ...(item.componentName ? { componentName: item.componentName } : {}),
      ...(item.nodeName ? { nodeName: item.nodeName } : {}),
    }))
    : Object.entries(entries)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => ({ key, value }))
  const hasMetadata = list.some((item) => Boolean(item.packageName || item.componentName || item.nodeName))
  return coreSerializeStringsXml(list, {
    includeComments: hasMetadata,
    includeNodeNameAttr: hasMetadata,
  })
}

function isPurelyNonTranslatable(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  // Pure numbers / symbols / punctuation like "999", "12/100", "+15%", "00:59", "×10"
  return /^[\d\s.,:%+\-×xX/!?()[\]{}#@*~—–_|\\]+$/.test(trimmed)
}

function recommendedCharBudget(boxWidth: number, boxHeight: number, fontSize?: number, singleLine?: boolean): number | undefined {
  if (boxWidth <= 0) return undefined
  const fs = Math.max(10, fontSize ?? 20)
  const charsPerLine = Math.max(2, Math.floor((boxWidth - 8) / (fs * 0.62)))
  if (singleLine || boxHeight < fs * 2) return charsPerLine
  const lines = Math.max(1, Math.floor(boxHeight / (fs * 1.25)))
  return charsPerLine * lines
}

function mapCoreFieldToMakerField(
  coreField: TranslationStringField | undefined,
  node: UamDisplayNode | undefined,
): TranslatableEntryField {
  switch (coreField) {
    case "text":
      return "text"
    case "title":
      return "title"
    case "selectedTitle":
      return "selectedTitle"
    case "prompt":
      return "prompt"
    case "tips":
      return "tips"
    case "gearText":
    case "gearTextDefault":
      return "gearText"
    case "componentPropertyOverride":
    case "itemPropertyOverride":
      return "propertyOverride"
    case "itemTitle":
      if (node?.kind === "comboBox" || (node?.kind === "component" && node.instanceProperties?.extensionType === "ComboBox")) {
        return "comboItem"
      }
      return "listItem"
    case "itemSelectedTitle":
      return "listItem"
    default:
      return "text"
  }
}

function resolveNodeTypographyHints(
  node: UamDisplayNode | undefined,
  field: TranslatableEntryField,
  boxWidth: number,
  boxHeight: number,
): { fontSize?: number; singleLine?: boolean; autoSize?: number; maxRecommendedChars?: number } {
  if (!node) return {}
  if (node.kind === "text" || node.kind === "richText" || node.kind === "textInput") {
    return {
      fontSize: node.fontSize,
      singleLine: node.singleLine,
      autoSize: node.autoSize,
      maxRecommendedChars: recommendedCharBudget(boxWidth, boxHeight, node.fontSize, node.singleLine),
    }
  }
  if (node.kind === "button" || node.kind === "label" || node.kind === "comboBox") {
    if (field === "comboItem") {
      return {
        singleLine: true,
        maxRecommendedChars: recommendedCharBudget(boxWidth, boxHeight, 18, true),
      }
    }
    const fontSize = node.titleFontSize || undefined
    return {
      fontSize,
      singleLine: true,
      maxRecommendedChars: recommendedCharBudget(boxWidth, boxHeight, fontSize ?? 20, true),
    }
  }
  if (node.kind === "component") {
    const props = node.instanceProperties
    if (field === "comboItem") {
      return {
        singleLine: true,
        maxRecommendedChars: recommendedCharBudget(boxWidth, boxHeight, 18, true),
      }
    }
    if (field === "propertyOverride") {
      return {
        maxRecommendedChars: recommendedCharBudget(boxWidth, boxHeight, 20, false),
      }
    }
    if (field === "title" || field === "selectedTitle") {
      const titleFontSize = props && "titleFontSize" in props && typeof props.titleFontSize === "number" && props.titleFontSize > 0
        ? props.titleFontSize
        : undefined
      return {
        fontSize: titleFontSize,
        singleLine: true,
        maxRecommendedChars: recommendedCharBudget(boxWidth, boxHeight, titleFontSize ?? 20, true),
      }
    }
  }
  if (field === "gearText") {
    return {
      maxRecommendedChars: recommendedCharBudget(boxWidth, boxHeight, 20, true),
    }
  }
  return {}
}

export function extractProjectStringsFromUam(
  project: UamProject,
  options: { packageId?: string; componentId?: string; includeNumeric?: boolean } = {},
): { entries: TranslatableStringEntry[]; branches: string[]; stringsXml: string } {
  const includeNumeric = Boolean(options.includeNumeric)

  // Build quick lookup from (packageId, componentId, nodeId) -> display node for layout & char-budget enrichment.
  const nodeIndex = new Map<string, UamDisplayNode>()
  for (const pkg of project.packages) {
    if (options.packageId && pkg.id !== options.packageId) continue
    for (const res of pkg.resources) {
      if (res.kind !== "component") continue
      if (options.componentId && res.id !== options.componentId) continue
      for (const node of res.component.displayList) {
        nodeIndex.set(`${pkg.id}\0${res.id}\0${node.id}`, node)
      }
    }
  }

  const coreEntries = extractTranslationStrings(project, {
    ...(options.packageId ? { packageIds: [options.packageId] } : {}),
    includeEmpty: false,
    includeUnexported: true,
  })

  const entries: TranslatableStringEntry[] = []
  const seenKeys = new Set<string>()
  for (const item of coreEntries) {
    if (options.componentId && item.componentId !== options.componentId) continue
    if (!item.value.trim()) continue
    if (!includeNumeric && isPurelyNonTranslatable(item.value)) continue
    if (seenKeys.has(item.key)) continue
    seenKeys.add(item.key)

    const packageId = item.packageId ?? ""
    const componentId = item.componentId ?? ""
    const nodeId = item.nodeId ?? ""
    const node = nodeIndex.get(`${packageId}\0${componentId}\0${nodeId}`)
    const boxWidth = Math.round(node?.size.width || 0)
    const boxHeight = Math.round(node?.size.height || 0)
    const field = mapCoreFieldToMakerField(item.field, node)
    const hints = resolveNodeTypographyHints(node, field, boxWidth, boxHeight)

    entries.push({
      key: item.key,
      packageId,
      packageName: item.packageName ?? "",
      componentId,
      componentName: item.componentName ?? "",
      nodeId,
      nodeName: item.nodeName || node?.name || nodeId,
      nodeKind: node?.kind ?? "unknown",
      field,
      sourceText: item.value,
      boxWidth,
      boxHeight,
      ...hints,
    })
  }

  const stringsXml = serializeStringsXml(
    entries.map((entry) => ({
      key: entry.key,
      value: entry.sourceText,
      packageName: entry.packageName,
      componentName: entry.componentName,
      nodeName: entry.nodeName,
    })),
  )

  return {
    entries,
    branches: [...(project.branches ?? [])],
    stringsXml,
  }
}

export function diffLocaleStrings(
  entries: readonly TranslatableStringEntry[],
  translations: Record<string, string>,
) {
  const validKeys = new Set(entries.map((e) => e.key))
  const missingKeys: string[] = []
  let translatedCount = 0
  for (const entry of entries) {
    const val = translations[entry.key]
    if (typeof val === "string" && val.trim().length > 0) translatedCount += 1
    else missingKeys.push(entry.key)
  }
  const staleKeys = Object.keys(translations).filter((key) => !validKeys.has(key))
  const total = entries.length
  const coveragePercent = total === 0 ? 100 : Math.round((translatedCount / total) * 100)
  return {
    total,
    translatedCount,
    missingCount: missingKeys.length,
    staleCount: staleKeys.length,
    coveragePercent,
    missingKeys,
    staleKeys,
  }
}

function csvCell(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`
  return value
}

export function entriesToCsv(
  entries: readonly TranslatableStringEntry[],
  translations: Record<string, string> = {},
  localeLabel = "translation",
): string {
  const header = ["key", "package", "component", "node", "field", "size", "maxChars", "source", localeLabel]
  const rows = [header.map(csvCell).join(",")]
  for (const entry of entries) {
    rows.push([
      entry.key,
      entry.packageName,
      entry.componentName,
      entry.nodeName,
      entry.field,
      `${entry.boxWidth}x${entry.boxHeight}`,
      entry.maxRecommendedChars != null ? String(entry.maxRecommendedChars) : "",
      entry.sourceText,
      translations[entry.key] ?? "",
    ].map(csvCell).join(","))
  }
  return `\uFEFF${rows.join("\n")}\n`
}

export function parseLocalizationCsv(csvText: string): Record<string, string> {
  const clean = csvText.replace(/^\uFEFF/, "")
  const rows: string[][] = []
  let row: string[] = []
  let field = ""
  let inQuotes = false
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        field += '"'
        i += 1
      } else if (ch === '"') {
        inQuotes = false
      } else {
        field += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ",") {
      row.push(field)
      field = ""
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && clean[i + 1] === "\n") i += 1
      row.push(field)
      field = ""
      if (row.some((cell) => cell.length > 0)) rows.push(row)
      row = []
    } else {
      field += ch
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    if (row.some((cell) => cell.length > 0)) rows.push(row)
  }
  if (rows.length < 2) return {}
  const header = rows[0]!.map((h) => h.trim().toLowerCase())
  const keyIdx = header.indexOf("key")
  if (keyIdx < 0) return {}
  // Last column is usually the target translation; fallback to explicit "translation"/"target"/"value"
  let valIdx = header.findIndex((h) => h === "translation" || h === "target" || h === "value")
  if (valIdx < 0) valIdx = header.length - 1
  if (valIdx === keyIdx) return {}
  const map: Record<string, string> = {}
  for (let i = 1; i < rows.length; i += 1) {
    const key = (rows[i]![keyIdx] ?? "").trim()
    const val = rows[i]![valIdx] ?? ""
    if (key && val.trim().length > 0) map[key] = val
  }
  return map
}

export class LocalizationService {
  private readonly rootDir: string

  constructor(dataDir: string) {
    this.rootDir = path.join(dataDir, "i18n")
  }

  private projectDir(projectPath: string) {
    return path.join(this.rootDir, projectHash(projectPath))
  }

  private manifestFile(projectPath: string) {
    return path.join(this.projectDir(projectPath), "manifest.json")
  }

  private localeFile(projectPath: string, locale: string) {
    const safe = normalizeLocaleCode(locale)
    return path.join(this.projectDir(projectPath), `${safe}.xml`)
  }

  private async readManifest(projectPath: string): Promise<LocaleManifest> {
    try {
      const raw = JSON.parse(await readFile(this.manifestFile(projectPath), "utf-8"))
      const parsed = manifestSchema.safeParse(raw)
      if (parsed.success) return parsed.data
    } catch {
      // No manifest yet.
    }
    return { projectPath: path.resolve(projectPath), locales: [] }
  }

  private async writeAtomic(targetPath: string, content: string): Promise<void> {
    await mkdir(path.dirname(targetPath), { recursive: true })
    const tmp = `${targetPath}.${randomUUID()}.tmp`
    await writeFile(tmp, content, "utf-8")
    await rename(tmp, targetPath)
  }

  async getLocaleStringsXml(projectPath: string, locale: string): Promise<string | null> {
    if (!locale.trim()) return null
    try {
      return await readFile(this.localeFile(projectPath, locale), "utf-8")
    } catch {
      return null
    }
  }

  async getLocaleMap(projectPath: string, locale: string): Promise<Record<string, string>> {
    const xml = await this.getLocaleStringsXml(projectPath, locale)
    return xml ? parseStringsXml(xml) : {}
  }

  async saveLocaleStrings(input: {
    projectPath: string
    locale: string
    label?: string
    rtl?: boolean
    entries?: Record<string, string>
    stringsXml?: string
    merge?: boolean
    projectEntries?: readonly TranslatableStringEntry[]
  }): Promise<{
    locale: string
    label: string
    rtl: boolean
    updatedAt: string
    filePath: string
    stringsXml: string
    translations: Record<string, string>
    stats: ReturnType<typeof diffLocaleStrings>
  }> {
    const safeLocale = normalizeLocaleCode(input.locale)
    const defaults = defaultLocaleMeta(safeLocale)
    const merge = input.merge !== false
    const existing = merge ? await this.getLocaleMap(input.projectPath, safeLocale) : {}
    const incoming: Record<string, string> = {
      ...(input.stringsXml ? parseStringsXml(input.stringsXml) : {}),
      ...(input.entries ?? {}),
    }
    const merged: Record<string, string> = { ...existing }
    for (const [key, value] of Object.entries(incoming)) {
      const trimmedKey = key.trim()
      if (!trimmedKey) continue
      if (value === "") delete merged[trimmedKey]
      else merged[trimmedKey] = value
    }

    const metaByKey = new Map(
      (input.projectEntries ?? []).map((entry) => [
        entry.key,
        {
          packageName: entry.packageName,
          componentName: entry.componentName,
          nodeName: entry.nodeName,
        },
      ]),
    )
    const serialized = serializeStringsXml(
      Object.entries(merged)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => ({
          key,
          value,
          ...(metaByKey.get(key) ?? {}),
        })),
    )
    const filePath = this.localeFile(input.projectPath, safeLocale)
    await this.writeAtomic(filePath, serialized)

    const manifest = await this.readManifest(input.projectPath)
    const updatedAt = new Date().toISOString()
    const label = input.label?.trim() || manifest.locales.find((l) => l.locale === safeLocale)?.label || defaults.label
    const rtl = input.rtl ?? manifest.locales.find((l) => l.locale === safeLocale)?.rtl ?? defaults.rtl
    const nextLocales = manifest.locales.filter((item) => item.locale !== safeLocale)
    nextLocales.push({ locale: safeLocale, label, rtl, updatedAt })
    nextLocales.sort((a, b) => a.locale.localeCompare(b.locale))
    await this.writeAtomic(this.manifestFile(input.projectPath), `${JSON.stringify({ projectPath: path.resolve(input.projectPath), locales: nextLocales }, null, 2)}\n`)

    const stats = input.projectEntries
      ? diffLocaleStrings(input.projectEntries, merged)
      : {
        total: Object.keys(merged).length,
        translatedCount: Object.keys(merged).length,
        missingCount: 0,
        staleCount: 0,
        coveragePercent: 100,
        missingKeys: [],
        staleKeys: [],
      }

    return {
      locale: safeLocale,
      label,
      rtl,
      updatedAt,
      filePath,
      stringsXml: serialized,
      translations: merged,
      stats,
    }
  }

  async deleteLocale(projectPath: string, locale: string): Promise<boolean> {
    const safeLocale = normalizeLocaleCode(locale)
    await rm(this.localeFile(projectPath, safeLocale), { force: true }).catch(() => undefined)
    const manifest = await this.readManifest(projectPath)
    const nextLocales = manifest.locales.filter((item) => item.locale !== safeLocale)
    if (nextLocales.length === manifest.locales.length) return false
    await this.writeAtomic(this.manifestFile(projectPath), `${JSON.stringify({ projectPath: path.resolve(projectPath), locales: nextLocales }, null, 2)}\n`)
    return true
  }

  async listLocales(
    projectPath: string,
    projectEntries: readonly TranslatableStringEntry[] = [],
  ): Promise<LocaleSummary[]> {
    const manifest = await this.readManifest(projectPath)
    // Also discover any manually dropped *.xml files in the project's i18n dir
    const files = await readdir(this.projectDir(projectPath)).catch(() => [])
    const known = new Map(manifest.locales.map((item) => [item.locale, item]))
    for (const file of files) {
      if (!file.endsWith(".xml")) continue
      const code = file.slice(0, -4)
      if (!LOCALE_CODE_PATTERN.test(code) || known.has(code)) continue
      const meta = defaultLocaleMeta(code)
      known.set(code, { locale: code, label: meta.label, rtl: meta.rtl, updatedAt: "" })
    }

    const summaries: LocaleSummary[] = []
    for (const item of [...known.values()].sort((a, b) => a.locale.localeCompare(b.locale))) {
      const map = await this.getLocaleMap(projectPath, item.locale)
      const diff = projectEntries.length > 0
        ? diffLocaleStrings(projectEntries, map)
        : {
          total: Object.keys(map).length,
          translatedCount: Object.keys(map).length,
          missingCount: 0,
          staleCount: 0,
          coveragePercent: Object.keys(map).length > 0 ? 100 : 0,
          missingKeys: [],
          staleKeys: [],
        }
      summaries.push({
        locale: item.locale,
        label: item.label,
        rtl: item.rtl,
        updatedAt: item.updatedAt,
        entryCount: Object.keys(map).length,
        translatedCount: diff.translatedCount,
        missingCount: diff.missingCount,
        staleCount: diff.staleCount,
        coveragePercent: diff.coveragePercent,
      })
    }
    return summaries
  }
}

export async function extractSessionStrings(input: {
  runtime: OpenFairyGuiBackendRuntime
  localization: LocalizationService
  sessionId: string
  packageId?: string
  componentId?: string
  includeNumeric?: boolean
  locale?: string
}): Promise<ExtractedStringsResult | { ok: false; code: string; message: string }> {
  const session = input.runtime.getSession({ sessionId: input.sessionId })
  const state = input.runtime.readSessionState({ sessionId: input.sessionId })
  if (!session.ok || !state.ok) {
    return {
      ok: false,
      code: (!state.ok ? state.error.code : (!session.ok ? session.error.code : undefined)) ?? "session_unavailable",
      message: (!state.ok ? state.error.message : (!session.ok ? session.error.message : undefined)) ?? "无法读取当前 Backend 会话。",
    }
  }
  const extracted = extractProjectStringsFromUam(state.data.project, {
    packageId: input.packageId,
    componentId: input.componentId,
    includeNumeric: input.includeNumeric,
  })
  let localeDiff: ExtractedStringsResult["localeDiff"]
  if (input.locale?.trim()) {
    try {
      const safeLocale = normalizeLocaleCode(input.locale)
      const translations = await input.localization.getLocaleMap(session.data.canonicalProjectPath, safeLocale)
      const diff = diffLocaleStrings(extracted.entries, translations)
      localeDiff = {
        locale: safeLocale,
        translatedCount: diff.translatedCount,
        missingCount: diff.missingCount,
        staleCount: diff.staleCount,
        coveragePercent: diff.coveragePercent,
        missingKeys: diff.missingKeys,
        staleKeys: diff.staleKeys,
        translations,
      }
    } catch (error) {
      return {
        ok: false,
        code: "invalid_locale",
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  return {
    ok: true,
    sessionId: input.sessionId,
    revision: state.data.revision,
    scope: {
      ...(input.packageId ? { packageId: input.packageId } : {}),
      ...(input.componentId ? { componentId: input.componentId } : {}),
    },
    totalEntries: extracted.entries.length,
    entries: extracted.entries,
    branches: extracted.branches,
    stringsXml: extracted.stringsXml,
    ...(localeDiff ? { localeDiff } : {}),
  }
}
