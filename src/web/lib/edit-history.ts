import type { PatchDisplayNodeInput } from "../../server/desktop-projects"

export type ManualNodeEditPatch = PatchDisplayNodeInput["patch"]

export type ManualEditEntry = {
  id: string
  label: string
  mergeKey: string
  packageId: string
  componentId: string
  displayNodeId: string
  targetPath: string
  nodeName: string
  beforePatch: ManualNodeEditPatch
  afterPatch: ManualNodeEditPatch
  timestamp: number
}

export type ManualEditHistorySnapshot = {
  canUndo: boolean
  canRedo: boolean
  undoLabel: string
  redoLabel: string
  undoCount: number
  redoCount: number
}

function clonePatch(patch: ManualNodeEditPatch): ManualNodeEditPatch {
  return {
    ...patch,
    ...(patch.scale9
      ? {
        scale9: {
          enabled: patch.scale9.enabled,
          grid: patch.scale9.grid ? ([...patch.scale9.grid] as [number, number, number, number]) : patch.scale9.grid,
        },
      }
      : {}),
  }
}

export function patchesEqual(left: ManualNodeEditPatch, right: ManualNodeEditPatch): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]) as Set<keyof ManualNodeEditPatch>
  for (const key of keys) {
    const a = left[key]
    const b = right[key]
    if (key === "scale9") {
      if (Boolean(a) !== Boolean(b)) return false
      if (a && b) {
        const sa = a as NonNullable<ManualNodeEditPatch["scale9"]>
        const sb = b as NonNullable<ManualNodeEditPatch["scale9"]>
        if (sa.enabled !== sb.enabled) return false
        if (JSON.stringify(sa.grid ?? null) !== JSON.stringify(sb.grid ?? null)) return false
      }
      continue
    }
    if (a !== b) return false
  }
  return true
}

export function describeNodePatch(nodeName: string, patch: ManualNodeEditPatch): { label: string; mergeKey: string } {
  const groups: string[] = []
  if (patch.x !== undefined || patch.y !== undefined) groups.push("pos")
  if (patch.width !== undefined || patch.height !== undefined) groups.push("size")
  if (patch.visible !== undefined) groups.push("visible")
  if (patch.alpha !== undefined) groups.push("alpha")
  if (patch.text !== undefined) groups.push("text")
  if (patch.color !== undefined) groups.push("color")
  if (patch.scale9 !== undefined) groups.push("scale9")

  const display = nodeName || "节点"
  if (groups.length === 1) {
    switch (groups[0]) {
      case "pos": return { label: `移动 ${display}`, mergeKey: "pos" }
      case "size": return { label: `调整尺寸 ${display}`, mergeKey: "size" }
      case "visible": return { label: `${patch.visible ? "显示" : "隐藏"} ${display}`, mergeKey: "visible" }
      case "alpha": return { label: `调整透明度 ${display}`, mergeKey: "alpha" }
      case "text": return { label: `修改文本 ${display}`, mergeKey: "text" }
      case "color": return { label: `修改颜色 ${display}`, mergeKey: "color" }
      case "scale9": return { label: `调整九宫格 ${display}`, mergeKey: "scale9" }
    }
  }
  return { label: `微调 ${display}`, mergeKey: groups.join("+") || "patch" }
}

const NON_COALESCING_KEYS = new Set(["visible"])

export class ManualEditHistory {
  private undoStack: ManualEditEntry[] = []
  private redoStack: ManualEditEntry[] = []
  private seq = 0

  constructor(
    private readonly options: { maxDepth?: number; coalesceWindowMs?: number } = {},
  ) {}

  private get maxDepth(): number {
    return this.options.maxDepth ?? 80
  }

  private get coalesceWindowMs(): number {
    return this.options.coalesceWindowMs ?? 650
  }

  push(input: {
    packageId: string
    componentId: string
    displayNodeId: string
    targetPath: string
    nodeName: string
    beforePatch: ManualNodeEditPatch
    afterPatch: ManualNodeEditPatch
    timestamp?: number
    label?: string
  }): ManualEditHistorySnapshot {
    const beforePatch = clonePatch(input.beforePatch)
    const afterPatch = clonePatch(input.afterPatch)
    if (Object.keys(afterPatch).length === 0 || patchesEqual(beforePatch, afterPatch)) {
      return this.getSnapshot()
    }

    const now = input.timestamp ?? Date.now()
    const desc = describeNodePatch(input.nodeName, afterPatch)
    const label = input.label ?? desc.label
    const mergeKey = desc.mergeKey

    this.redoStack = []

    const top = this.undoStack[this.undoStack.length - 1]
    const canCoalesce = Boolean(
      top
      && !NON_COALESCING_KEYS.has(mergeKey)
      && top.packageId === input.packageId
      && top.componentId === input.componentId
      && top.displayNodeId === input.displayNodeId
      && top.mergeKey === mergeKey
      && now - top.timestamp <= this.coalesceWindowMs,
    )

    if (canCoalesce && top) {
      top.afterPatch = { ...top.afterPatch, ...afterPatch }
      top.timestamp = now
      top.label = label
      if (patchesEqual(top.beforePatch, top.afterPatch)) {
        this.undoStack.pop()
      }
      return this.getSnapshot()
    }

    this.seq += 1
    this.undoStack.push({
      id: `edit_${this.seq}`,
      label,
      mergeKey,
      packageId: input.packageId,
      componentId: input.componentId,
      displayNodeId: input.displayNodeId,
      targetPath: input.targetPath,
      nodeName: input.nodeName,
      beforePatch,
      afterPatch,
      timestamp: now,
    })

    if (this.undoStack.length > this.maxDepth) {
      this.undoStack.splice(0, this.undoStack.length - this.maxDepth)
    }

    return this.getSnapshot()
  }

  peekUndo(): ManualEditEntry | null {
    return this.undoStack[this.undoStack.length - 1] ?? null
  }

  peekRedo(): ManualEditEntry | null {
    return this.redoStack[this.redoStack.length - 1] ?? null
  }

  commitUndo(): ManualEditHistorySnapshot {
    const entry = this.undoStack.pop()
    if (entry) this.redoStack.push(entry)
    return this.getSnapshot()
  }

  commitRedo(): ManualEditHistorySnapshot {
    const entry = this.redoStack.pop()
    if (entry) this.undoStack.push(entry)
    return this.getSnapshot()
  }

  clear(): ManualEditHistorySnapshot {
    this.undoStack = []
    this.redoStack = []
    return this.getSnapshot()
  }

  getSnapshot(): ManualEditHistorySnapshot {
    const undoTop = this.peekUndo()
    const redoTop = this.peekRedo()
    return {
      canUndo: Boolean(undoTop),
      canRedo: Boolean(redoTop),
      undoLabel: undoTop?.label ?? "",
      redoLabel: redoTop?.label ?? "",
      undoCount: this.undoStack.length,
      redoCount: this.redoStack.length,
    }
  }
}
