import {
  getFguiVisualLocalRect,
  isFguiObjectVisibleOnCanvas,
  readFguiObjectGlobalBounds,
  type FguiDisplayObjectLike,
  type FguiHitTestResult,
  type FguiObjectLike,
  type FguiPointLike,
  type FguiRect,
} from "@openfairygui/preview-kit"

// Temporary thin mask & ancestor-clipping layer on top of @openfairygui/preview-kit@0.15.0.
// Remove once upstream @openfairygui/preview-kit >= 0.15.1 publishes mask clipping & `clipToAncestors`.

type MaskAwareDisplayObject = FguiDisplayObjectLike & {
  width?: number
  height?: number
  mask?: MaskAwareDisplayObject | null
  blendMode?: string | null
  localToGlobal?: (pt: FguiPointLike, createNewPoint?: boolean) => FguiPointLike
  globalToLocal?: (pt: FguiPointLike, createNewPoint?: boolean) => FguiPointLike
}

export type MaskAwareFguiObject = FguiObjectLike & {
  parent?: MaskAwareFguiObject | null
  mask?: MaskAwareDisplayObject | null
  type?: number
  _type?: number
  displayObject?: MaskAwareDisplayObject | null
  _container?: MaskAwareDisplayObject | null
}

function intersectRects(a: FguiRect, b: FguiRect): FguiRect | null {
  const left = Math.max(a.x, b.x)
  const top = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(right) || !Number.isFinite(bottom)) {
    return null
  }
  if (right <= left || bottom <= top) return null
  return { x: left, y: top, width: right - left, height: bottom - top }
}

function boundsFromCorners(corners: readonly (FguiPointLike | null | undefined)[]): FguiRect | null {
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const pt of corners) {
    if (!pt) continue
    const px = Number(pt.x)
    const py = Number(pt.y)
    if (!Number.isFinite(px) || !Number.isFinite(py)) continue
    if (px < minX) minX = px
    if (py < minY) minY = py
    if (px > maxX) maxX = px
    if (py > maxY) maxY = py
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
    return null
  }
  return { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) }
}

function projectLocalRectGlobalBounds(obj: MaskAwareFguiObject, local: FguiRect): FguiRect | null {
  if (typeof obj.localToGlobal !== "function") return null
  try {
    return boundsFromCorners([
      obj.localToGlobal(local.x, local.y),
      obj.localToGlobal(local.x + local.width, local.y),
      obj.localToGlobal(local.x + local.width, local.y + local.height),
      obj.localToGlobal(local.x, local.y + local.height),
    ])
  } catch {
    return null
  }
}

function isMaskObjectOfParent(
  child: MaskAwareFguiObject | null | undefined,
  parent: MaskAwareFguiObject | null | undefined,
): boolean {
  const childDisplay = child?.displayObject
  if (!childDisplay || !parent) return false
  return (
    parent.mask === childDisplay
    || parent.displayObject?.mask === childDisplay
    || parent._container?.mask === childDisplay
  )
}

function getActiveMaskDisplay(obj: MaskAwareFguiObject): MaskAwareDisplayObject | null {
  const maskDisplay = obj.displayObject?.mask ?? obj._container?.mask ?? null
  if (!maskDisplay || maskDisplay.blendMode === "destination-out") return null
  return maskDisplay
}

function findMaskChildObject(obj: MaskAwareFguiObject, maskDisplay: MaskAwareDisplayObject): MaskAwareFguiObject | null {
  const count = Number(obj.numChildren ?? 0)
  for (let index = 0; index < count; index += 1) {
    const child = obj.getChildAt?.(index) as MaskAwareFguiObject | null | undefined
    if (child?.displayObject === maskDisplay) return child
  }
  return null
}

function isEllipseMaskObject(obj: MaskAwareFguiObject): boolean {
  return obj.constructor?.name === "GGraph" && (obj.type === 2 || obj._type === 2)
}

function isPointInEllipseRect(lx: number, ly: number, rect: FguiRect): boolean {
  const rx = rect.width / 2
  const ry = rect.height / 2
  if (rx <= 0 || ry <= 0) return false
  const dx = (lx - (rect.x + rx)) / rx
  const dy = (ly - (rect.y + ry)) / ry
  return dx * dx + dy * dy <= 1.0001
}

function isDisplayObjectLike(value: unknown): value is MaskAwareDisplayObject {
  return Boolean(value) && typeof value === "object"
}

function getScrollClipLocalRect(obj: MaskAwareFguiObject, local: FguiRect): FguiRect | null {
  const containerParent = isDisplayObjectLike(obj._container?.parent) ? obj._container.parent : null
  const candidates: Array<{ node: MaskAwareDisplayObject | null | undefined; useOffset: boolean }> = [
    { node: obj.scrollPane?._maskContainer as MaskAwareDisplayObject | null | undefined, useOffset: true },
    { node: obj.scrollPane?.maskContainer as MaskAwareDisplayObject | null | undefined, useOffset: true },
    { node: obj._maskContainer as MaskAwareDisplayObject | null | undefined, useOffset: true },
    {
      node: containerParent && containerParent !== obj.displayObject ? containerParent : null,
      useOffset: true,
    },
    { node: obj.displayObject, useOffset: false },
    { node: obj._container, useOffset: true },
  ]
  for (const { node, useOffset } of candidates) {
    const sr = node?.scrollRect
    if (!sr) continue
    const sx = Number(sr.x)
    const sy = Number(sr.y)
    const sw = Number(sr.width)
    const sh = Number(sr.height)
    if (Number.isFinite(sx) && Number.isFinite(sy) && Number.isFinite(sw) && Number.isFinite(sh) && sw > 0 && sh > 0) {
      const ox = useOffset && Number.isFinite(Number(node?.x)) ? Number(node?.x) : 0
      const oy = useOffset && Number.isFinite(Number(node?.y)) ? Number(node?.y) : 0
      return { x: local.x + ox + sx, y: local.y + oy + sy, width: sw, height: sh }
    }
    return local
  }
  return null
}

function isStagePointInLocalRect(obj: MaskAwareFguiObject, local: FguiRect, stageX: number, stageY: number): boolean | null {
  if (typeof obj.globalToLocal !== "function") return null
  try {
    const pt = obj.globalToLocal(stageX, stageY)
    if (!pt) return null
    const lx = Number(pt.x)
    const ly = Number(pt.y)
    if (!Number.isFinite(lx) || !Number.isFinite(ly)) return null
    return lx >= local.x && lx <= local.x + local.width && ly >= local.y && ly <= local.y + local.height
  } catch {
    return null
  }
}

function resolveActiveMaskClip(obj: MaskAwareFguiObject): {
  bounds: FguiRect | null
  containsStagePoint: (stageX: number, stageY: number) => boolean | null
} | null {
  const maskDisplay = getActiveMaskDisplay(obj)
  if (!maskDisplay) return null
  const maskChild = findMaskChildObject(obj, maskDisplay)
  if (maskChild) {
    const maskLocal = getFguiVisualLocalRect(maskChild)
    const maskBounds = maskLocal ? projectLocalRectGlobalBounds(maskChild, maskLocal) : null
    const ellipse = isEllipseMaskObject(maskChild)
    return {
      bounds: maskBounds,
      containsStagePoint(stageX: number, stageY: number) {
        if (maskLocal && typeof maskChild.globalToLocal === "function") {
          try {
            const pt = maskChild.globalToLocal(stageX, stageY)
            if (pt && Number.isFinite(Number(pt.x)) && Number.isFinite(Number(pt.y))) {
              const lx = Number(pt.x)
              const ly = Number(pt.y)
              if (
                lx < maskLocal.x
                || lx > maskLocal.x + maskLocal.width
                || ly < maskLocal.y
                || ly > maskLocal.y + maskLocal.height
              ) {
                return false
              }
              return ellipse ? isPointInEllipseRect(lx, ly, maskLocal) : true
            }
          } catch {
            // Fall through to AABB check.
          }
        }
        if (maskBounds) {
          return (
            stageX >= maskBounds.x
            && stageX <= maskBounds.x + maskBounds.width
            && stageY >= maskBounds.y
            && stageY <= maskBounds.y + maskBounds.height
          )
        }
        return null
      },
    }
  }

  const w = Number(maskDisplay.width ?? 0)
  const h = Number(maskDisplay.height ?? 0)
  let rawBounds: FguiRect | null = null
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 && typeof maskDisplay.localToGlobal === "function") {
    try {
      rawBounds = boundsFromCorners([
        maskDisplay.localToGlobal({ x: 0, y: 0 }, false),
        maskDisplay.localToGlobal({ x: w, y: 0 }, false),
        maskDisplay.localToGlobal({ x: w, y: h }, false),
        maskDisplay.localToGlobal({ x: 0, y: h }, false),
      ])
    } catch {
      rawBounds = null
    }
  }
  const fallbackLocal = rawBounds ? null : getFguiVisualLocalRect(obj)
  const fallbackBounds = rawBounds ?? (fallbackLocal ? projectLocalRectGlobalBounds(obj, fallbackLocal) : null)
  return {
    bounds: fallbackBounds,
    containsStagePoint(stageX: number, stageY: number) {
      if (typeof maskDisplay.globalToLocal === "function" && Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        try {
          const pt = maskDisplay.globalToLocal({ x: stageX, y: stageY }, false)
          if (pt && Number.isFinite(Number(pt.x)) && Number.isFinite(Number(pt.y))) {
            return pt.x >= 0 && pt.x <= w && pt.y >= 0 && pt.y <= h
          }
        } catch {
          // Fall through to AABB check.
        }
      }
      if (fallbackBounds) {
        return (
          stageX >= fallbackBounds.x
          && stageX <= fallbackBounds.x + fallbackBounds.width
          && stageY >= fallbackBounds.y
          && stageY <= fallbackBounds.y + fallbackBounds.height
        )
      }
      return null
    },
  }
}

export function readClippedFguiObjectGlobalBounds(obj: MaskAwareFguiObject | null | undefined): FguiRect | null {
  const rawBounds = readFguiObjectGlobalBounds(obj)
  if (!obj || !rawBounds) return rawBounds
  let clipped: FguiRect | null = rawBounds
  const ownMaskBounds = resolveActiveMaskClip(obj)?.bounds ?? null
  if (ownMaskBounds) {
    clipped = intersectRects(clipped, ownMaskBounds)
    if (!clipped) return null
  }
  const visited = new Set<MaskAwareFguiObject>([obj])
  let current: MaskAwareFguiObject = obj
  let ancestor = obj.parent ?? null
  while (ancestor && !visited.has(ancestor)) {
    visited.add(ancestor)
    if (!isMaskObjectOfParent(current, ancestor)) {
      const maskBounds = resolveActiveMaskClip(ancestor)?.bounds ?? null
      if (maskBounds) {
        clipped = intersectRects(clipped, maskBounds)
        if (!clipped) return null
      }
      const ancestorLocal = getFguiVisualLocalRect(ancestor)
      const scrollLocal = ancestorLocal ? getScrollClipLocalRect(ancestor, ancestorLocal) : null
      const scrollBounds = scrollLocal ? projectLocalRectGlobalBounds(ancestor, scrollLocal) : null
      if (scrollBounds) {
        clipped = intersectRects(clipped, scrollBounds)
        if (!clipped) return null
      }
    }
    current = ancestor
    ancestor = ancestor.parent ?? null
  }
  return clipped
}

function hitTestClippedInternal<T extends MaskAwareFguiObject>(
  obj: T | null | undefined,
  stageX: number,
  stageY: number,
  getObjectId: (candidate: T) => string | undefined,
  ancestorClipBounds: FguiRect | null,
): FguiHitTestResult<T> | null {
  if (!isFguiObjectVisibleOnCanvas(obj)) return null
  const local = getFguiVisualLocalRect(obj)
  const clipRect = local ? getScrollClipLocalRect(obj, local) : null
  let scrollClipBounds: FguiRect | null = null
  if (clipRect) {
    const insideClip = isStagePointInLocalRect(obj, clipRect, stageX, stageY)
    if (insideClip === false) return null
    scrollClipBounds = projectLocalRectGlobalBounds(obj, clipRect)
    if (insideClip === null) {
      const fallbackBounds = scrollClipBounds ?? readFguiObjectGlobalBounds(obj)
      if (
        fallbackBounds
        && (
          stageX < fallbackBounds.x
          || stageX > fallbackBounds.x + fallbackBounds.width
          || stageY < fallbackBounds.y
          || stageY > fallbackBounds.y + fallbackBounds.height
        )
      ) {
        return null
      }
    }
  }
  const maskClip = resolveActiveMaskClip(obj)
  if (maskClip) {
    const insideMask = maskClip.containsStagePoint(stageX, stageY)
    if (insideMask === false) return null
  }

  let selfClipBounds = ancestorClipBounds
  if (maskClip?.bounds) {
    selfClipBounds = selfClipBounds ? intersectRects(selfClipBounds, maskClip.bounds) : maskClip.bounds
    if (!selfClipBounds) return null
  }
  let childClipBounds = selfClipBounds
  if (scrollClipBounds) {
    childClipBounds = childClipBounds ? intersectRects(childClipBounds, scrollClipBounds) : scrollClipBounds
    if (!childClipBounds) return null
  }

  const childCount = Number(obj.numChildren ?? 0)
  for (let index = childCount - 1; index >= 0; index -= 1) {
    const child = obj.getChildAt?.(index) as T | null | undefined
    if (isMaskObjectOfParent(child, obj)) continue
    const hit = hitTestClippedInternal(child, stageX, stageY, getObjectId, childClipBounds)
    if (hit) return hit
  }
  const targetId = getObjectId(obj)
  if (!targetId) return null
  const localHit = local ? isStagePointInLocalRect(obj, local, stageX, stageY) : null
  if (localHit === false) return null
  let bounds = readFguiObjectGlobalBounds(obj)
  if (!bounds) return null
  if (selfClipBounds) {
    bounds = intersectRects(bounds, selfClipBounds)
    if (!bounds) return null
  }
  if (localHit === null) {
    if (
      stageX < bounds.x
      || stageX > bounds.x + bounds.width
      || stageY < bounds.y
      || stageY > bounds.y + bounds.height
    ) {
      return null
    }
  }
  return { obj, targetId, bounds }
}

export function hitTestClippedFguiObjectTree<T extends MaskAwareFguiObject>(
  obj: T | null | undefined,
  stageX: number,
  stageY: number,
  getObjectId: (candidate: T) => string | undefined,
): FguiHitTestResult<T> | null {
  return hitTestClippedInternal(obj, stageX, stageY, getObjectId, null)
}
