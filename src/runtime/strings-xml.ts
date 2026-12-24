/**
 * Browser-safe parser for FairyGUI localization `strings.xml` files.
 *
 * FairyGUI's `fgui.TranslationHelper.loadFromXML` calls `new Laya.XML(source).getNode("resources")`,
 * which throws under LayaAir 3.4.x because `new Laya.XML` returns `<resources>` itself as the root node
 * rather than wrapping it as a child. Parsing `<string name="pkgCompId-nodeKey">...</string>` directly
 * produces the exact `Record<string, Record<string, string>>` structure expected by
 * `fgui.TranslationHelper.strings` as well as the `Map` used by the Viewer runtime.
 */

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

function decodePlainXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const cp = parseInt(hex, 16)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = parseInt(dec, 10)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
}

export function decodeStringsXmlText(raw: string): string {
  if (!raw.includes("<![CDATA[")) return decodePlainXmlEntities(raw)
  let out = ""
  let cursor = 0
  const cdataRe = /<!\[CDATA\[([\s\S]*?)\]\]>/g
  let match: RegExpExecArray | null
  while ((match = cdataRe.exec(raw)) !== null) {
    if (match.index > cursor) out += decodePlainXmlEntities(raw.slice(cursor, match.index))
    out += match[1] ?? ""
    cursor = match.index + match[0].length
  }
  if (cursor < raw.length) out += decodePlainXmlEntities(raw.slice(cursor))
  return out
}

export interface ParsedStringsXmlEntry {
  compKey: string
  entryKey: string
  value: string
}

export function parseStringsXmlEntries(xml: string): ParsedStringsXmlEntry[] {
  const entries: ParsedStringsXmlEntry[] = []
  const trimmed = xml.trim()
  if (!trimmed) return entries
  // Strip XML comments without disturbing CDATA blocks.
  const withoutComments = trimmed.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, (segment) =>
    segment.startsWith("<!--") ? "" : segment,
  )
  const tagRe = /<string\b[^>]*\bname\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/string>/gi
  let match: RegExpExecArray | null
  while ((match = tagRe.exec(withoutComments)) !== null) {
    const rawKey = decodePlainXmlEntities(match[1] ?? match[2] ?? "")
    const sep = rawKey.indexOf("-")
    if (sep <= 0) continue
    const compKey = rawKey.slice(0, sep)
    const entryKey = rawKey.slice(sep + 1)
    if (!compKey || !entryKey || FORBIDDEN_KEYS.has(compKey) || FORBIDDEN_KEYS.has(entryKey)) continue
    entries.push({
      compKey,
      entryKey,
      value: decodeStringsXmlText(match[3] ?? ""),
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
