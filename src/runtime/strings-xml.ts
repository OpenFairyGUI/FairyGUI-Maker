import { parseStringsXml as coreParseStringsXml } from "@openfairygui/core"

/**
 * Browser-safe FairyGUI localization `strings.xml` adapter backed by `@openfairygui/core`'s
 * `parseStringsXml` (aligned with official `TranslationHelper.loadFromXML`).
 *
 * FairyGUI's `fgui.TranslationHelper.loadFromXML` calls `new Laya.XML(source).getNode("resources")`,
 * which throws under LayaAir 3.4.x because `new Laya.XML` returns `<resources>` itself as the root node
 * rather than wrapping it as a child. Delegating to `@openfairygui/core` and projecting into
 * prototype-safe `Map` / null-prototype `Record` structures keeps Viewer and Player consistent
 * while hardening against prototype-pollution keys and malformed input.
 */

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

export interface ParsedStringsXmlEntry {
  compKey: string
  entryKey: string
  value: string
}

export function parseStringsXmlEntries(xml: string): ParsedStringsXmlEntry[] {
  const trimmed = xml.trim()
  if (!trimmed) return []
  let parsed: ReturnType<typeof coreParseStringsXml>
  try {
    parsed = coreParseStringsXml(trimmed)
  } catch {
    return []
  }
  const entries: ParsedStringsXmlEntry[] = []
  for (const item of parsed.entries) {
    const sep = item.key.indexOf("-")
    if (sep <= 0) continue
    const compKey = item.key.slice(0, sep)
    const entryKey = item.key.slice(sep + 1)
    if (!compKey || !entryKey || FORBIDDEN_KEYS.has(compKey) || FORBIDDEN_KEYS.has(entryKey)) continue
    entries.push({
      compKey,
      entryKey,
      value: item.value,
    })
  }
  return entries
}

export function parseStringsXmlToMap(xml: string): Map<string, Map<string, string>> {
  const result = new Map<string, Map<string, string>>()
  for (const { compKey, entryKey, value } of parseStringsXmlEntries(xml)) {
    let compMap = result.get(compKey)
    if (!compMap) {
      compMap = new Map<string, string>()
      result.set(compKey, compMap)
    }
    compMap.set(entryKey, value)
  }
  return result
}

export function parseStringsXmlToRecord(xml: string): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = Object.create(null)
  for (const { compKey, entryKey, value } of parseStringsXmlEntries(xml)) {
    let compMap = result[compKey]
    if (!compMap) {
      compMap = Object.create(null) as Record<string, string>
      result[compKey] = compMap
    }
    compMap[entryKey] = value
  }
  return result
}
