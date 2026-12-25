import assert from "node:assert/strict"
import test from "node:test"
import {
  getFguiVisualLocalRect,
  hitTestFguiObjectTree,
  isFguiObjectVisibleOnCanvas,
  readFguiObjectGlobalBounds,
} from "@openfairygui/preview-kit"
import {
  hitTestClippedFguiObjectTree,
  readClippedFguiObjectGlobalBounds,
  type MaskAwareFguiObject,
} from "../src/runtime/pick-mask-clip"

/**
 * Mirrors fairygui-laya's GObject.localToGlobal / globalToLocal contract:
 * - displayObject origin is visual top-left
 * - when pivotAsAnchor=true, GObject.localToGlobal(ax, ay) adds (pivotX*w, pivotY*h)
 *   before applying the displayObject's transform (rotation/scale around pivot + translation).
 */
function createMockFguiObject(opts: {
  id: string
  name?: string
  x: number
  y: number
  width: number
  height: number
  pivotX?: number
  pivotY?: number
  pivotAsAnchor?: boolean
  scaleX?: number
  scaleY?: number
  rotation?: number
  visible?: boolean
  internalVisible?: boolean
  internalVisible2?: boolean
  alpha?: number
  attached?: boolean
  displayedInStage?: boolean
  displayObjectNull?: boolean
  scrollRect?: { x: number; y: number; width: number; height: number } | null
  children?: Array<MaskAwareFguiObject & { id: string }>
  isText?: boolean
  fontSize?: number
}): MaskAwareFguiObject & { id: string } {
  const pivotX = opts.pivotX ?? 0
  const pivotY = opts.pivotY ?? 0
  const pivotAsAnchor = opts.pivotAsAnchor ?? false
  const scaleX = opts.scaleX ?? 1
  const scaleY = opts.scaleY ?? 1
  const rad = ((opts.rotation ?? 0) * Math.PI) / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)

  // Origin of the pivot in parent/stage space:
  const pivotWorldX = pivotAsAnchor ? opts.x : opts.x + pivotX * opts.width
  const pivotWorldY = pivotAsAnchor ? opts.y : opts.y + pivotY * opts.height

  const children = opts.children ?? []
  const displayObject = opts.displayObjectNull
    ? null
    : {
      parent: opts.attached === false ? null : {},
      displayedInStage: opts.displayedInStage ?? (opts.attached !== false),
      scrollRect: opts.scrollRect ?? null,
    }

  return {
    id: opts.id,
    name: opts.name ?? opts.id,
    visible: opts.visible ?? true,
    internalVisible: opts.internalVisible ?? true,
    internalVisible2: opts.internalVisible2 ?? true,
    alpha: opts.alpha ?? 1,
    width: opts.width,
    height: opts.height,
    pivotX,
    pivotY,
    pivotAsAnchor,
    fontSize: opts.fontSize,
    text: opts.isText ? "" : undefined,
    constructor: { name: opts.isText ? "GTextField" : "GImage" },
    displayObject,
    numChildren: children.length,
    getChildAt: (index: number) => children[index],
    localToGlobal(ax: number, ay: number) {
      // Match fairygui.js: convert GObject local coords into visual-top-left coords.
      const vx = ax + (pivotAsAnchor ? pivotX * opts.width : 0)
      const vy = ay + (pivotAsAnchor ? pivotY * opts.height : 0)
      // Transform around pivot (pivotX*w, pivotY*h):
      const ox = (vx - pivotX * opts.width) * scaleX
      const oy = (vy - pivotY * opts.height) * scaleY
      return {
        x: pivotWorldX + ox * cos - oy * sin,
        y: pivotWorldY + ox * sin + oy * cos,
      }
    },
    globalToLocal(gx: number, gy: number) {
      const dx = gx - pivotWorldX
      const dy = gy - pivotWorldY
      const rx = (dx * cos + dy * sin) / scaleX
      const ry = (-dx * sin + dy * cos) / scaleY
      const vx = rx + pivotX * opts.width
      const vy = ry + pivotY * opts.height
      return {
        x: vx - (pivotAsAnchor ? pivotX * opts.width : 0),
        y: vy - (pivotAsAnchor ? pivotY * opts.height : 0),
      }
    },
  }
}

test("readFguiObjectGlobalBounds handles pivotAsAnchor without shifting bounds by pivot offset", () => {
  const anchored = createMockFguiObject({
    id: "anchored",
    x: 200,
    y: 150,
    width: 100,
    height: 60,
    pivotX: 0.5,
    pivotY: 0.5,
    pivotAsAnchor: true,
  })
  const local = getFguiVisualLocalRect(anchored)
  assert.deepEqual(local, { x: -50, y: -30, width: 100, height: 60 })

  const bounds = readFguiObjectGlobalBounds(anchored)
  assert.deepEqual(bounds, { x: 150, y: 120, width: 100, height: 60 })
})

test("readFguiObjectGlobalBounds transforms all 4 corners for rotated elements and hitTest uses globalToLocal", () => {
  const rotated = createMockFguiObject({
    id: "rot45",
    x: 200,
    y: 200,
    width: 200,
    height: 40,
    pivotX: 0.5,
    pivotY: 0.5,
    pivotAsAnchor: true,
    rotation: 45,
  })
  const bounds = readFguiObjectGlobalBounds(rotated)!
  const expectedExtent = (200 + 40) * Math.SQRT1_2
  assert.ok(Math.abs(bounds.width - expectedExtent) < 1e-6, `expected ${expectedExtent}, got ${bounds.width}`)
  assert.ok(Math.abs(bounds.height - expectedExtent) < 1e-6, `expected ${expectedExtent}, got ${bounds.height}`)

  // Center of the rotated bar hits:
  const centerHit = hitTestFguiObjectTree(rotated, 200, 200, (obj) => obj.id)
  assert.equal(centerHit?.targetId, "rot45")

  // Top-left corner of the outer AABB is empty space outside the 45-deg bar and must NOT hit:
  const cornerMiss = hitTestFguiObjectTree(rotated, bounds.x + 2, bounds.y + 2, (obj) => obj.id)
  assert.equal(cornerMiss, null)
})

test("isFguiObjectVisibleOnCanvas and hitTest reject GearDisplay-hidden, group-hidden, detached, and displayless GGroup nodes", () => {
  const gearHidden = createMockFguiObject({
    id: "gear_hidden",
    x: 0,
    y: 0,
    width: 400,
    height: 400,
    visible: true,
    internalVisible: false,
    attached: false,
  })
  const groupHidden = createMockFguiObject({
    id: "group_hidden",
    x: 0,
    y: 0,
    width: 400,
    height: 400,
    visible: true,
    internalVisible2: false,
  })
  const groupNode = createMockFguiObject({
    id: "group_container",
    x: 0,
    y: 0,
    width: 400,
    height: 400,
    displayObjectNull: true,
  })
  const visibleButton = createMockFguiObject({
    id: "visible_btn",
    x: 20,
    y: 20,
    width: 100,
    height: 40,
  })
  const root = createMockFguiObject({
    id: "root",
    x: 0,
    y: 0,
    width: 400,
    height: 400,
    // Put hidden/detached nodes AFTER visibleButton in paint order (as in multi-page panels).
    children: [visibleButton, groupHidden, groupNode, gearHidden],
  })

  assert.equal(isFguiObjectVisibleOnCanvas(gearHidden), false)
  assert.equal(isFguiObjectVisibleOnCanvas(groupHidden), false)
  assert.equal(isFguiObjectVisibleOnCanvas(groupNode), false)
  assert.equal(readFguiObjectGlobalBounds(gearHidden), null)

  // Clicking over visibleButton must hit visible_btn, never the later GearDisplay-hidden panel.
  const hit = hitTestFguiObjectTree(root, 50, 35, (obj) => obj.id)
  assert.equal(hit?.targetId, "visible_btn")
})

test("hitTestFguiObjectTree respects scrollRect clipping on containers", () => {
  const offscreenChild = createMockFguiObject({
    id: "offscreen_item",
    x: 10,
    y: 260,
    width: 100,
    height: 40,
  })
  const clippedList = createMockFguiObject({
    id: "list",
    x: 0,
    y: 0,
    width: 200,
    height: 200,
    scrollRect: { x: 0, y: 0, width: 200, height: 200 },
    children: [offscreenChild],
  })
  const hitOutsideClip = hitTestFguiObjectTree(clippedList, 50, 275, (obj) => obj.id)
  assert.equal(hitOutsideClip, null)
})

test("getFguiVisualLocalRect preserves small non-zero text badges while providing a fallback for 0-sized text", () => {
  const smallBadge = createMockFguiObject({
    id: "badge",
    x: 0,
    y: 0,
    width: 14,
    height: 16,
    isText: true,
    fontSize: 12,
  })
  assert.deepEqual(getFguiVisualLocalRect(smallBadge), { x: 0, y: 0, width: 14, height: 16 })

  const emptyText = createMockFguiObject({
    id: "empty",
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    isText: true,
    fontSize: 20,
  })
  assert.deepEqual(getFguiVisualLocalRect(emptyText), { x: 0, y: 0, width: 20, height: 26 })
})

test("hitTestFguiObjectTree and readFguiObjectGlobalBounds clip masked icons and skip mask stencil nodes", () => {
  const relics = createMockFguiObject({ id: "relics", x: 50, y: 100, width: 400, height: 400 })
  const clip = createMockFguiObject({ id: "clip", x: 100, y: 100, width: 100, height: 100 })
  clip.constructor = { name: "GGraph" }
  clip._type = 1
  const icon = createMockFguiObject({
    id: "icon",
    x: 100,
    y: 100,
    width: 100,
    height: 100,
    children: [relics, clip],
  })
  icon.mask = clip.displayObject
  icon.displayObject!.mask = clip.displayObject
  relics.parent = icon
  clip.parent = icon

  const mailBtn = createMockFguiObject({ id: "mail", x: 240, y: 120, width: 80, height: 40 })
  const root = createMockFguiObject({
    id: "root",
    x: 0,
    y: 0,
    width: 600,
    height: 400,
    children: [mailBtn, icon],
  })
  mailBtn.parent = root
  icon.parent = root

  // Clicking mailBtn must NOT be stolen by icon/relics spilling outside icon's 100x100 mask.
  const mailHit = hitTestClippedFguiObjectTree(root, 260, 140, (obj) => obj.id)
  assert.equal(mailHit?.targetId, "mail")
  assert.deepEqual(mailHit?.bounds, { x: 240, y: 120, width: 80, height: 40 })

  // Clicking inside icon skips the mask stencil 'clip' and clips 'relics' bounds to the 100x100 mask.
  const iconHit = hitTestClippedFguiObjectTree(root, 150, 150, (obj) => obj.id)
  assert.equal(iconHit?.targetId, "relics")
  assert.deepEqual(iconHit?.bounds, { x: 100, y: 100, width: 100, height: 100 })

  assert.deepEqual(readClippedFguiObjectGlobalBounds(relics), {
    x: 100,
    y: 100,
    width: 100,
    height: 100,
  })
})
