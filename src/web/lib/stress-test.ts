import type { ViewerObjectSnapshot, ViewerSetPropertyOperation } from "../../viewer-protocol"

export type StressTestMode = "none" | "pseudo-l10n" | "big-numbers" | "empty-text"

export type SafeAreaPresetId = "none" | "iphone-landscape" | "iphone-portrait" | "tv-safe-5"

export type TextOverflowFinding = {
  targetId: string
  name: string
  text: string
  width: number
  height: number
  textWidth: number
  textHeight: number
  overflowX: number
  overflowY: number
  reason: string
  globalBounds?: { x: number; y: number; width: number; height: number }
}

export const STRESS_TEST_OPTIONS: ReadonlyArray<{ id: StressTestMode; label: string; hint: string }> = [
  { id: "none", label: "正常文本", hint: "还原工程原始文案" },
  { id: "pseudo-l10n", label: "1.5× 多语言", hint: "模拟德语/俄语/英文扩展长度" },
  { id: "big-numbers", label: "999,999,999", hint: "模拟超大数值与满级边界" },
  { id: "empty-text", label: "空文本", hint: "检查文案为空时的布局塌陷" },
]

export const SAFE_AREA_OPTIONS: ReadonlyArray<{ id: SafeAreaPresetId; label: string }> = [
  { id: "none", label: "安全区：关" },
  { id: "iphone-landscape", label: "全面屏横屏安全区" },
  { id: "iphone-portrait", label: "全面屏竖屏安全区" },
  { id: "tv-safe-5", label: "通用 5% 安全边距" },
]

export function collectTextSnapshots(node: ViewerObjectSnapshot, acc: ViewerObjectSnapshot[] = []): ViewerObjectSnapshot[] {
  if (typeof node.text === "string" && node.id && node.id !== "root") {
    acc.push(node)
  }
  if (node.children) {
    for (const child of node.children) collectTextSnapshots(child, acc)
  }
  return acc
}

export function transformStressText(original: string, mode: Exclude<StressTestMode, "none">): string {
  if (mode === "empty-text") return ""

  if (mode === "big-numbers") {
    if (!original.trim()) return "999,999,999"
    let replaced = original
    // Replace ratio like 12/100 -> 999,999/999,999
    if (/\d+\s*\/\s*\d+/.test(replaced)) {
      return replaced.replace(/\d+\s*\/\s*\d+/g, "999,999/999,999")
    }
    // Replace percentage like +15% -> +999.9%
    if (/\d+(?:\.\d+)?%/.test(replaced)) {
      return replaced.replace(/\d+(?:\.\d+)?%/g, "999.9%")
    }
    // Replace level like Lv.12 / LV12 -> Lv.9999
    if (/(?:lv\.?|level)\s*\d+/i.test(replaced)) {
      return replaced.replace(/(lv\.?|level)\s*\d+/gi, "$19999")
    }
    // Replace multiplier like x5 / ×10 -> x999,999
    if (/[x×]\s*\d+/i.test(replaced)) {
      return replaced.replace(/([x×])\s*\d+/gi, "$1999,999")
    }
    // Replace standalone or embedded numbers
    if (/\d[\d,.]*/.test(replaced)) {
      return replaced.replace(/\d[\d,.]*/g, "999,999,999")
    }
    return original
  }

  // pseudo-l10n (~1.5x–1.7x realistic expansion for both CJK and Latin strings)
  const trimmed = original.trim()
  if (!trimmed) return "[L10N · Extended Text]"
  const hasCjk = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(trimmed)
  if (hasCjk) {
    const padCount = Math.max(2, Math.ceil(trimmed.length * 0.6))
    const suffix = "多语言超长测试文本扩展内容验证排版".slice(0, padCount)
    return `[${trimmed}·${suffix}]`
  }
  const extraLen = Math.max(4, Math.ceil(trimmed.length * 0.55))
  const latinPad = " extended_l10n_sample_text".slice(0, extraLen)
  return `[${trimmed}${latinPad}]`
}

export function buildStressOperations(
  originalTexts: Map<string, string>,
  mode: StressTestMode,
): ViewerSetPropertyOperation[] {
  const ops: ViewerSetPropertyOperation[] = []
  for (const [targetId, original] of originalTexts.entries()) {
    const value = mode === "none" ? original : transformStressText(original, mode)
    ops.push({
      op: "set-property",
      targetId,
      property: "text",
      value,
    })
  }
  return ops
}

export function detectTextOverflows(tree: ViewerObjectSnapshot): TextOverflowFinding[] {
  const nodes = collectTextSnapshots(tree)
  const findings: TextOverflowFinding[] = []

  for (const node of nodes) {
    if (!node.visible) continue
    const text = node.text ?? ""
    if (!text) continue
    const boxW = Math.max(0, node.width)
    const boxH = Math.max(0, node.height)
    if (boxW <= 0 || boxH <= 0) continue

    const measuredW = typeof node.textWidth === "number" ? node.textWidth : 0
    const measuredH = typeof node.textHeight === "number" ? node.textHeight : 0

    let overflowX = 0
    let overflowY = 0
    if (measuredW > 0 || measuredH > 0) {
      if (measuredW > boxW + 2) overflowX = Math.round(measuredW - boxW)
      if (measuredH > boxH + 2) overflowY = Math.round(measuredH - boxH)
    } else {
      // Heuristic fallback when runtime didn't supply text metrics (e.g. Player mode)
      const cjkCount = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length
      const otherCount = text.length - cjkCount
      const approxWidth = cjkCount * 18 + otherCount * 10
      if (node.singleLine && approxWidth > boxW + 8) {
        overflowX = Math.round(approxWidth - boxW)
      }
    }

    if (overflowX > 0 || overflowY > 0) {
      const reasons: string[] = []
      if (overflowX > 0) reasons.push(`宽度超出 +${overflowX}px`)
      if (overflowY > 0) reasons.push(`高度超出 +${overflowY}px`)
      findings.push({
        targetId: node.id,
        name: node.name || node.id,
        text,
        width: Math.round(boxW),
        height: Math.round(boxH),
        textWidth: Math.round(measuredW || boxW + overflowX),
        textHeight: Math.round(measuredH || boxH + overflowY),
        overflowX,
        overflowY,
        reason: reasons.join("，"),
        globalBounds: node.globalBounds,
      })
    }
  }
  return findings
}

export function buildOverflowFixPrompt(
  componentLabel: string,
  mode: StressTestMode,
  findings: TextOverflowFinding[],
): string {
  const modeName = STRESS_TEST_OPTIONS.find((item) => item.id === mode)?.label ?? mode
  const lines = findings.slice(0, 12).map((item, idx) =>
    `${idx + 1}. 节点 ${item.name} (id=${item.targetId})：容器 ${item.width}×${item.height}，测试文本渲染约 ${item.textWidth}×${item.textHeight}（${item.reason}），压测文本示例：「${item.text.slice(0, 40)}」`,
  )
  return [
    `我在组件 ${componentLabel} 执行了「${modeName}」压力测试，检测到以下 ${findings.length} 处文本框疑似溢出或裁切：`,
    ...lines,
    "",
    "请保持当前整体视觉风格，在未保存草稿中优化这些文本框的宽度、autoSize（自动收缩/自适应）、换行策略或关联容器 Relations，并在修改后刷新画布预览。",
  ].join("\n")
}
