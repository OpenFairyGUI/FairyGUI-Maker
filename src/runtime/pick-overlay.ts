import type { ViewerPickedElement } from "../viewer-protocol"

export type PickOverlayController = {
  setEnabled(enabled: boolean): void
  setSelectedTarget(targetId: string | null): void
  refreshSelected(): void
  clear(): void
}

type HitBounds = { x: number; y: number; width: number; height: number }

function readGlobalBounds(obj: any): HitBounds | null {
  if (!obj || obj.visible === false || Number(obj.alpha ?? 1) <= 0) return null
  const w = Number(obj.width ?? 0)
  const h = Number(obj.height ?? 0)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  if (typeof obj.localToGlobal !== "function") return null
  try {
    const topLeft = obj.localToGlobal(0, 0)
    const bottomRight = obj.localToGlobal(w, h)
    const minX = Math.min(Number(topLeft.x), Number(bottomRight.x))
    const minY = Math.min(Number(topLeft.y), Number(bottomRight.y))
    const maxX = Math.max(Number(topLeft.x), Number(bottomRight.x))
    const maxY = Math.max(Number(topLeft.y), Number(bottomRight.y))
    if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) return null
    return { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) }
  } catch {
    return null
  }
}

function hitTestRecursive(
  obj: any,
  stageX: number,
  stageY: number,
  getObjectId: (candidate: any) => string | undefined,
): { obj: any; targetId: string; bounds: HitBounds } | null {
  if (!obj || obj.visible === false || Number(obj.alpha ?? 1) <= 0) return null
  const childCount = Number(obj.numChildren ?? 0)
  for (let index = childCount - 1; index >= 0; index -= 1) {
    const child = obj.getChildAt?.(index)
    const hit = hitTestRecursive(child, stageX, stageY, getObjectId)
    if (hit) return hit
  }
  const bounds = readGlobalBounds(obj)
  if (!bounds) return null
  if (stageX < bounds.x || stageX > bounds.x + bounds.width || stageY < bounds.y || stageY > bounds.y + bounds.height) {
    return null
  }
  const targetId = getObjectId(obj)
  if (!targetId) return null
  return { obj, targetId, bounds }
}

/**
 * Transparent DOM pick overlay mounted inside the opaque-origin runtime iframe.
 * Never affects Laya.stage.drawToCanvas() WebGL screenshots or golden visual tests.
 */
export function createPickOverlay(options: {
  getRoot: () => any
  getStageSize: () => { width: number; height: number }
  getObjectId: (obj: any) => string | undefined
  getObjectById?: (targetId: string) => any | undefined
  onPick: (picked: ViewerPickedElement) => void
  onWheelZoom?: (deltaZoom: number) => void
  onPanDelta?: (dx: number, dy: number) => void
  onPanEnd?: () => void
}): PickOverlayController {
  const overlay = document.createElement("div")
  overlay.style.cssText = "position:fixed;inset:0;z-index:9999;pointer-events:none;user-select:none;"

  const panLayer = document.createElement("div")
  panLayer.style.cssText = "position:fixed;inset:0;z-index:9998;display:none;pointer-events:auto;cursor:grab;user-select:none;"

  const selectedBox = document.createElement("div")
  selectedBox.style.cssText = "position:fixed;display:none;box-sizing:border-box;border:2px solid #0ea5e9;box-shadow:0 0 0 1px rgba(15,23,42,0.85),inset 0 0 0 1px rgba(255,255,255,0.25);background:rgba(14,165,233,0.06);border-radius:2px;pointer-events:none;"

  const selectedLabel = document.createElement("div")
  selectedLabel.style.cssText = "position:fixed;display:none;padding:1px 6px;border-radius:4px;background:#0284c7;color:#f8fafc;font:600 10px/1.4 system-ui,sans-serif;white-space:nowrap;pointer-events:none;box-shadow:0 2px 8px rgba(0,0,0,0.45);"

  const box = document.createElement("div")
  box.style.cssText = "position:fixed;display:none;box-sizing:border-box;border:2px solid #38bdf8;background:rgba(56,189,248,0.14);border-radius:2px;pointer-events:none;"

  const label = document.createElement("div")
  label.style.cssText = "position:fixed;display:none;padding:2px 6px;border-radius:4px;background:#0f172a;color:#f8fafc;font:11px/1.3 system-ui,sans-serif;border:1px solid rgba(56,189,248,0.6);white-space:nowrap;pointer-events:none;box-shadow:0 2px 8px rgba(0,0,0,0.45);"

  overlay.append(selectedBox, selectedLabel, box, label)
  document.body.append(panLayer, overlay)

  let enabled = false
  let selectedTargetId: string | null = null
  let hovered: { picked: ViewerPickedElement; clientBounds: HitBounds } | null = null
  let spaceHeld = false
  let panning = false
  let lastPointer = { x: 0, y: 0 }

  const hideHighlight = () => {
    hovered = null
    box.style.display = "none"
    label.style.display = "none"
  }

  const hideSelected = () => {
    selectedBox.style.display = "none"
    selectedLabel.style.display = "none"
  }

  const resolveCanvasRect = () => {
    const canvas = document.querySelector("canvas")
    if (canvas) {
      const rect = canvas.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) return rect
    }
    return { left: 0, top: 0, width: Math.max(1, window.innerWidth), height: Math.max(1, window.innerHeight) }
  }

  const refreshSelected = () => {
    if (!selectedTargetId || !options.getObjectById) {
      hideSelected()
      return
    }
    const obj = options.getObjectById(selectedTargetId)
    const bounds = readGlobalBounds(obj)
    if (!obj || !bounds) {
      hideSelected()
      return
    }
    const rect = resolveCanvasRect()
    const stage = options.getStageSize()
    if (stage.width <= 0 || stage.height <= 0) {
      hideSelected()
      return
    }
    const scaleX = stage.width / rect.width
    const scaleY = stage.height / rect.height
    const x = rect.left + bounds.x / scaleX
    const y = rect.top + bounds.y / scaleY
    const width = Math.max(2, bounds.width / scaleX)
    const height = Math.max(2, bounds.height / scaleY)
    selectedBox.style.display = "block"
    selectedBox.style.left = `${x}px`
    selectedBox.style.top = `${y}px`
    selectedBox.style.width = `${width}px`
    selectedBox.style.height = `${height}px`

    const name = String(obj?.name || selectedTargetId.split("/").pop() || selectedTargetId)
    const objW = Math.round(Number(obj?.width ?? bounds.width))
    const objH = Math.round(Number(obj?.height ?? bounds.height))
    selectedLabel.style.display = "block"
    selectedLabel.textContent = `${name} · ${objW}×${objH}`
    selectedLabel.style.left = `${Math.max(4, Math.min(x, window.innerWidth - 200))}px`
    selectedLabel.style.top = `${y > 22 ? y - 20 : y + height + 4}px`
  }

  const updatePanLayer = () => {
    const active = spaceHeld || panning
    panLayer.style.display = active ? "block" : "none"
    panLayer.style.cursor = panning ? "grabbing" : "grab"
  }

  const startPan = (clientX: number, clientY: number) => {
    panning = true
    lastPointer = { x: clientX, y: clientY }
    updatePanLayer()
  }

  const movePan = (clientX: number, clientY: number) => {
    if (!panning) return
    const dxClient = clientX - lastPointer.x
    const dyClient = clientY - lastPointer.y
    lastPointer = { x: clientX, y: clientY }
    if (dxClient === 0 && dyClient === 0) return
    const rect = resolveCanvasRect()
    const stage = options.getStageSize()
    const scaleX = stage.width / rect.width
    const scaleY = stage.height / rect.height
    options.onPanDelta?.(dxClient * scaleX, dyClient * scaleY)
  }

  const endPan = () => {
    if (!panning) return
    panning = false
    updatePanLayer()
    options.onPanEnd?.()
  }

  window.addEventListener("wheel", (event) => {
    if (!options.onWheelZoom || (!event.ctrlKey && !event.metaKey)) return
    event.preventDefault()
    const delta = Math.abs(event.deltaY) < 40
      ? Math.max(-0.25, Math.min(0.25, -event.deltaY * 0.005))
      : (event.deltaY < 0 ? 0.15 : -0.15)
    if (delta !== 0) options.onWheelZoom(delta)
  }, { passive: false })

  const isInputTarget = (target: EventTarget | null) => {
    if (!(target instanceof HTMLElement)) return false
    const tag = target.tagName
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable
  }

  window.addEventListener("keydown", (event) => {
    if (event.code !== "Space" || event.repeat || isInputTarget(event.target)) return
    event.preventDefault()
    spaceHeld = true
    updatePanLayer()
  })

  window.addEventListener("keyup", (event) => {
    if (event.code !== "Space") return
    spaceHeld = false
    if (!panning) updatePanLayer()
  })

  window.addEventListener("blur", () => {
    spaceHeld = false
    endPan()
  })

  window.addEventListener("pointerdown", (event) => {
    if (!options.onPanDelta) return
    if (event.button === 1 || (spaceHeld && event.button === 0)) {
      event.preventDefault()
      event.stopPropagation()
      startPan(event.clientX, event.clientY)
    }
  }, true)

  window.addEventListener("pointermove", (event) => {
    if (!panning) return
    event.preventDefault()
    movePan(event.clientX, event.clientY)
  }, true)

  window.addEventListener("pointerup", () => endPan(), true)
  window.addEventListener("pointercancel", () => endPan(), true)
  window.addEventListener("resize", () => refreshSelected())

  const locateAt = (clientX: number, clientY: number, fallbackRoot = false) => {
    const root = options.getRoot()
    if (!root) return null
    const rect = resolveCanvasRect()
    const stage = options.getStageSize()
    const scaleX = stage.width / rect.width
    const scaleY = stage.height / rect.height
    const stageX = (clientX - rect.left) * scaleX
    const stageY = (clientY - rect.top) * scaleY
    const viewportPercent = {
      x: Number(Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)).toFixed(4)),
      y: Number(Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)).toFixed(4)),
    }
    const stagePoint = { x: Math.round(stageX), y: Math.round(stageY) }
    const hit = hitTestRecursive(root, stageX, stageY, options.getObjectId)
    if (!hit) {
      if (!fallbackRoot) return null
      const rootId = options.getObjectId(root) ?? "root"
      return {
        picked: {
          targetId: rootId,
          name: String(root?.name || "root"),
          type: String(root?.constructor?.name || "GComponent"),
          bounds: { x: 0, y: 0, width: Math.round(Number(root?.width ?? stage.width)), height: Math.round(Number(root?.height ?? stage.height)) },
          stagePoint,
          viewportPercent,
        },
        clientBounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      }
    }
    const clientBounds: HitBounds = {
      x: rect.left + hit.bounds.x / scaleX,
      y: rect.top + hit.bounds.y / scaleY,
      width: hit.bounds.width / scaleX,
      height: hit.bounds.height / scaleY,
    }
    const picked: ViewerPickedElement = {
      targetId: hit.targetId,
      name: String(hit.obj?.name || hit.targetId.split("/").pop() || hit.targetId),
      type: String(hit.obj?.constructor?.name || "GObject"),
      bounds: {
        x: Math.round(Number(hit.obj?.x ?? 0)),
        y: Math.round(Number(hit.obj?.y ?? 0)),
        width: Math.round(Number(hit.obj?.width ?? 0)),
        height: Math.round(Number(hit.obj?.height ?? 0)),
      },
      stagePoint,
      viewportPercent,
    }
    return { picked, clientBounds }
  }

  const renderHighlight = (hit: { picked: ViewerPickedElement; clientBounds: HitBounds } | null) => {
    if (!hit) {
      hideHighlight()
      return
    }
    hovered = hit
    const { x, y, width, height } = hit.clientBounds
    box.style.display = "block"
    box.style.left = `${x}px`
    box.style.top = `${y}px`
    box.style.width = `${width}px`
    box.style.height = `${height}px`
    label.style.display = "block"
    label.textContent = `${hit.picked.name} (${hit.picked.type}) · ${hit.picked.bounds.width}×${hit.picked.bounds.height}`
    label.style.left = `${Math.max(4, Math.min(x, window.innerWidth - 220))}px`
    label.style.top = `${y > 26 ? y - 24 : y + height + 4}px`
  }

  overlay.addEventListener("pointermove", (event) => {
    if (!enabled) return
    renderHighlight(locateAt(event.clientX, event.clientY))
  })
  overlay.addEventListener("pointerleave", () => {
    if (enabled) hideHighlight()
  })
  overlay.addEventListener("click", (event) => {
    if (!enabled) return
    event.preventDefault()
    event.stopPropagation()
    const hit = locateAt(event.clientX, event.clientY, true) ?? hovered
    if (!hit) return
    renderHighlight(hit)
    box.style.borderColor = "#22c55e"
    setTimeout(() => { box.style.borderColor = "#38bdf8" }, 220)
    options.onPick(hit.picked)
  })

  return {
    setEnabled(next) {
      enabled = next
      overlay.style.pointerEvents = next ? "auto" : "none"
      overlay.style.cursor = next ? "crosshair" : "default"
      if (!next) hideHighlight()
    },
    setSelectedTarget(targetId) {
      selectedTargetId = targetId
      refreshSelected()
    },
    refreshSelected() {
      refreshSelected()
    },
    clear() {
      hideHighlight()
      selectedTargetId = null
      hideSelected()
    },
  }
}
