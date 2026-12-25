import type { Document } from "@openfairygui/core"
import type { LoadedPlugin } from "@openfairygui/functions"

const INT32_MIN = -2_147_483_648
const INT32_MAX = 2_147_483_647
const INT16_MIN = -32_768
const INT16_MAX = 32_767

type DynamicRecord = Record<string, any>

function clampTruncatedInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 0
  // Match @openfairygui/core's ProjectWriter.formatProjectInt32 (Math.trunc) so publishing
  // immediately after saveSession produces the exact same geometry as reopening from disk XML.
  const truncated = Math.trunc(value)
  const normalized = truncated === 0 ? 0 : truncated
  if (normalized < min) return min
  if (normalized > max) return max
  return normalized
}

function sanitizeNumberProp(target: DynamicRecord, getter: string, setter: string, min: number, max: number) {
  if (typeof target[getter] !== "function" || typeof target[setter] !== "function") return
  const current = target[getter]()
  if (typeof current !== "number") return
  const next = clampTruncatedInt(current, min, max)
  if (next !== current) target[setter](next)
}

function sanitizeMarginProp(target: DynamicRecord, getter: string, setter: string) {
  if (typeof target[getter] !== "function" || typeof target[setter] !== "function") return
  const current = target[getter]()
  if (!current || typeof current !== "object") return
  if (Array.isArray(current)) {
    let changed = false
    const next = [0, 1, 2, 3].map((idx) => {
      const raw = current[idx] ?? 0
      if (typeof raw !== "number") return 0
      const normalized = clampTruncatedInt(raw, INT32_MIN, INT32_MAX)
      if (normalized !== raw) changed = true
      return normalized
    }) as [number, number, number, number]
    if (changed) target[setter](next)
    return
  }
  const keys = ["top", "bottom", "left", "right"] as const
  let changed = false
  const next: Record<string, number> = { ...current }
  for (const key of keys) {
    const raw = current[key]
    if (typeof raw !== "number") continue
    const normalized = clampTruncatedInt(raw, INT32_MIN, INT32_MAX)
    if (normalized !== raw) {
      next[key] = normalized
      changed = true
    }
  }
  if (changed) target[setter](next)
}

function sanitizeXYProp(target: DynamicRecord, getter: string, setter: string) {
  if (typeof target[getter] !== "function" || typeof target[setter] !== "function") return
  const current = target[getter]()
  if (!current || typeof current !== "object") return
  if (Array.isArray(current)) {
    const xRaw = current[0] ?? 0
    const yRaw = current[1] ?? 0
    const xNext = typeof xRaw === "number" ? clampTruncatedInt(xRaw, INT32_MIN, INT32_MAX) : 0
    const yNext = typeof yRaw === "number" ? clampTruncatedInt(yRaw, INT32_MIN, INT32_MAX) : 0
    if (xNext !== xRaw || yNext !== yRaw) target[setter]([xNext, yNext])
    return
  }
  const xRaw = current.x
  const yRaw = current.y
  const xNext = typeof xRaw === "number" ? clampTruncatedInt(xRaw, INT32_MIN, INT32_MAX) : xRaw
  const yNext = typeof yRaw === "number" ? clampTruncatedInt(yRaw, INT32_MIN, INT32_MAX) : yRaw
  if (xNext !== xRaw || yNext !== yRaw) target[setter]({ ...current, x: xNext, y: yNext })
}

function sanitizeSizeProp(target: DynamicRecord) {
  if (typeof target.getWidth !== "function" || typeof target.getHeight !== "function") return
  const rawW = target.getWidth()
  const rawH = target.getHeight()
  const nextW = typeof rawW === "number" ? clampTruncatedInt(rawW, INT32_MIN, INT32_MAX) : rawW
  const nextH = typeof rawH === "number" ? clampTruncatedInt(rawH, INT32_MIN, INT32_MAX) : rawH
  if (nextW === rawW && nextH === rawH) return
  if (typeof target.setSize === "function") {
    target.setSize(nextW, nextH)
    return
  }
  if (nextW !== rawW && typeof target.setWidth === "function") target.setWidth(nextW)
  if (nextH !== rawH && typeof target.setHeight === "function") target.setHeight(nextH)
}

function sanitizePositionProp(target: DynamicRecord) {
  if (typeof target.getX !== "function" || typeof target.getY !== "function") return
  const rawX = target.getX()
  const rawY = target.getY()
  const nextX = typeof rawX === "number" ? clampTruncatedInt(rawX, INT32_MIN, INT32_MAX) : rawX
  const nextY = typeof rawY === "number" ? clampTruncatedInt(rawY, INT32_MIN, INT32_MAX) : rawY
  if (nextX === rawX && nextY === rawY) return
  if (typeof target.setXY === "function") {
    target.setXY(nextX, nextY)
    return
  }
  if (nextX !== rawX && typeof target.setX === "function") target.setX(nextX)
  if (nextY !== rawY && typeof target.setY === "function") target.setY(nextY)
}

function sanitizeTuple4Prop(target: DynamicRecord, getter: string, setter: string) {
  if (typeof target[getter] !== "function" || typeof target[setter] !== "function") return
  const current = target[getter]()
  if (!Array.isArray(current) || current.length < 4) return
  let changed = false
  const next = [0, 1, 2, 3].map((idx) => {
    const raw = current[idx]
    if (typeof raw !== "number") return 0
    const normalized = clampTruncatedInt(raw, INT32_MIN, INT32_MAX)
    if (normalized !== raw) changed = true
    return normalized
  }) as [number, number, number, number]
  if (changed) target[setter](next)
}

const RESOURCE_INT32_PROPS = [
  ["getTileGridIndice", "setTileGridIndice"],
  ["getInterval", "setInterval"],
  ["getRepeatDelay", "setRepeatDelay"],
  ["getFontSize", "setFontSize"],
  ["getXAdvance", "setXAdvance"],
  ["getLineHeight", "setLineHeight"],
] as const

const MOVIECLIP_FRAME_INT32_PROPS = [
  ["getRectX", "setRectX"],
  ["getRectY", "setRectY"],
  ["getRectWidth", "setRectWidth"],
  ["getRectHeight", "setRectHeight"],
  ["getAddDelay", "setAddDelay"],
] as const

const FONT_GLYPH_INT32_PROPS = [
  ["getX", "setX"],
  ["getY", "setY"],
  ["getXOffset", "setXOffset"],
  ["getYOffset", "setYOffset"],
  ["getWidth", "setWidth"],
  ["getHeight", "setHeight"],
  ["getAdvance", "setAdvance"],
] as const

const COMPONENT_INT32_PROPS = [
  ["getMinWidth", "setMinWidth"],
  ["getMaxWidth", "setMaxWidth"],
  ["getMinHeight", "setMinHeight"],
  ["getMaxHeight", "setMaxHeight"],
  ["getScrollBarFlags", "setScrollBarFlags"],
] as const

const CHILD_INT32_PROPS = [
  ["getMinWidth", "setMinWidth"],
  ["getMaxWidth", "setMaxWidth"],
  ["getMinHeight", "setMinHeight"],
  ["getMaxHeight", "setMaxHeight"],
  ["getLineSize", "setLineSize"],
  ["getFrame", "setFrame"],
  ["getVisibleItemCount", "setVisibleItemCount"],
  ["getValue", "setValue"],
  ["getMax", "setMax"],
  ["getMin", "setMin"],
  ["getIndent", "setIndent"],
  ["getMaxLength", "setMaxLength"],
  ["getKeyboardType", "setKeyboardType"],
  ["getScrollBarFlags", "setScrollBarFlags"],
  ["getInstanceTitleFontSize", "setInstanceTitleFontSize"],
  ["getInstanceVisibleItemCount", "setInstanceVisibleItemCount"],
  ["getInstanceValue", "setInstanceValue"],
  ["getInstanceMax", "setInstanceMax"],
  ["getInstanceMin", "setInstanceMin"],
] as const

const CHILD_INT16_PROPS = [
  ["getFontSize", "setFontSize"],
  ["getLeading", "setLeading"],
  ["getLetterSpacing", "setLetterSpacing"],
  ["getSides", "setSides"],
  ["getMainGridIndex", "setMainGridIndex"],
  ["getLineCount", "setLineCount"],
  ["getColumnCount", "setColumnCount"],
  ["getApexIndex", "setApexIndex"],
] as const

/**
 * Truncates floating-point geometry and integer-typed properties on a detached publish `Document`
 * before `@openfairygui/core`'s strict `BinaryWriter` serializes `int32` / `int16` fields.
 * Matches `@openfairygui/core`'s `ProjectWriter.formatProjectInt32` (`Math.trunc`) without mutating source XML files.
 */
export function sanitizeDocumentIntegersForBinaryPublish(doc: Document): void {
  const root = doc.getRoot()
  for (const pkg of root.listPackages()) {
    for (const resource of pkg.listResources()) {
      const res = resource as DynamicRecord
      sanitizeSizeProp(res)
      for (const [getter, setter] of RESOURCE_INT32_PROPS) {
        sanitizeNumberProp(res, getter, setter, INT32_MIN, INT32_MAX)
      }
      sanitizeTuple4Prop(res, "getScale9Grid", "setScale9Grid")

      if (typeof res.listFrames === "function") {
        for (const frame of res.listFrames() as DynamicRecord[]) {
          for (const [getter, setter] of MOVIECLIP_FRAME_INT32_PROPS) {
            sanitizeNumberProp(frame, getter, setter, INT32_MIN, INT32_MAX)
          }
        }
      }

      if (typeof res.listGlyphs === "function") {
        for (const glyph of res.listGlyphs() as DynamicRecord[]) {
          for (const [getter, setter] of FONT_GLYPH_INT32_PROPS) {
            sanitizeNumberProp(glyph, getter, setter, INT32_MIN, INT32_MAX)
          }
        }
      }

      if (typeof res.listChildren !== "function") continue

      for (const [getter, setter] of COMPONENT_INT32_PROPS) {
        sanitizeNumberProp(res, getter, setter, INT32_MIN, INT32_MAX)
      }
      sanitizeMarginProp(res, "getMargin", "setMargin")
      sanitizeMarginProp(res, "getScrollBarMargin", "setScrollBarMargin")
      sanitizeXYProp(res, "getClipSoftness", "setClipSoftness")

      if (typeof res.listControllers === "function") {
        for (const ctrl of res.listControllers() as DynamicRecord[]) {
          if (typeof ctrl.listActions === "function") {
            for (const action of ctrl.listActions() as DynamicRecord[]) {
              sanitizeNumberProp(action, "getPlayTimes", "setPlayTimes", INT32_MIN, INT32_MAX)
            }
          }
        }
      }

      if (typeof res.listTransitions === "function") {
        for (const trans of res.listTransitions() as DynamicRecord[]) {
          sanitizeNumberProp(trans, "getOptions", "setOptions", INT32_MIN, INT32_MAX)
          sanitizeNumberProp(trans, "getAutoPlayTimes", "setAutoPlayTimes", INT32_MIN, INT32_MAX)
          if (typeof trans.listItems === "function") {
            for (const item of trans.listItems() as DynamicRecord[]) {
              sanitizeNumberProp(item, "getRepeat", "setRepeat", INT32_MIN, INT32_MAX)
            }
          }
        }
      }

      for (const child of res.listChildren() as DynamicRecord[]) {
        sanitizePositionProp(child)
        sanitizeSizeProp(child)
        for (const [getter, setter] of CHILD_INT32_PROPS) {
          sanitizeNumberProp(child, getter, setter, INT32_MIN, INT32_MAX)
        }
        for (const [getter, setter] of CHILD_INT16_PROPS) {
          sanitizeNumberProp(child, getter, setter, INT16_MIN, INT16_MAX)
        }
        const isListLike = child.propertyType === "GList" || child.propertyType === "GTree"
        const gapMin = isListLike ? INT16_MIN : INT32_MIN
        const gapMax = isListLike ? INT16_MAX : INT32_MAX
        sanitizeNumberProp(child, "getLineGap", "setLineGap", gapMin, gapMax)
        sanitizeNumberProp(child, "getColumnGap", "setColumnGap", gapMin, gapMax)

        sanitizeMarginProp(child, "getMargin", "setMargin")
        sanitizeMarginProp(child, "getScrollBarMargin", "setScrollBarMargin")
        sanitizeXYProp(child, "getClipSoftness", "setClipSoftness")

        if (
          typeof child.getInstanceLabelInputSettings === "function"
          && typeof child.setInstanceLabelInputSettings === "function"
        ) {
          const inputSettings = child.getInstanceLabelInputSettings()
          if (inputSettings && typeof inputSettings === "object") {
            const maxLength = typeof inputSettings.maxLength === "number"
              ? clampTruncatedInt(inputSettings.maxLength, INT32_MIN, INT32_MAX)
              : inputSettings.maxLength
            const keyboardType = typeof inputSettings.keyboardType === "number"
              ? clampTruncatedInt(inputSettings.keyboardType, INT32_MIN, INT32_MAX)
              : inputSettings.keyboardType
            if (maxLength !== inputSettings.maxLength || keyboardType !== inputSettings.keyboardType) {
              child.setInstanceLabelInputSettings({ ...inputSettings, maxLength, keyboardType })
            }
          }
        }
      }
    }
  }
}

export const BINARY_INTEGER_SANITIZE_PLUGIN: LoadedPlugin = {
  name: "fairygui-maker:sanitize-binary-integers",
  failureMode: "abort",
  plugin: {
    onPublishStart(doc) {
      sanitizeDocumentIntegersForBinaryPublish(doc)
    },
  },
}
