import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"

export type WindowBoundsRect = {
  x: number
  y: number
  width: number
  height: number
}

export type DisplayWorkArea = {
  workArea: WindowBoundsRect
}

export type PersistedWindowState = {
  x?: number
  y?: number
  width: number
  height: number
  isMaximized: boolean
}

export const DEFAULT_WINDOW_STATE: PersistedWindowState = {
  width: 1440,
  height: 920,
  isMaximized: false,
}

const MIN_WIDTH = 1080
const MIN_HEIGHT = 700
const MIN_VISIBLE_X = 120
const MIN_VISIBLE_Y = 80

function intersectsEnough(win: WindowBoundsRect, area: WindowBoundsRect): boolean {
  const overlapW = Math.min(win.x + win.width, area.x + area.width) - Math.max(win.x, area.x)
  const overlapH = Math.min(win.y + win.height, area.y + area.height) - Math.max(win.y, area.y)
  return overlapW >= MIN_VISIBLE_X && overlapH >= MIN_VISIBLE_Y
}

export function normalizeWindowState(
  raw: unknown,
  displays: readonly DisplayWorkArea[] = [],
): PersistedWindowState {
  const candidate = (raw && typeof raw === "object" ? raw : {}) as Partial<PersistedWindowState>
  let width = typeof candidate.width === "number" && Number.isFinite(candidate.width)
    ? Math.round(candidate.width)
    : DEFAULT_WINDOW_STATE.width
  let height = typeof candidate.height === "number" && Number.isFinite(candidate.height)
    ? Math.round(candidate.height)
    : DEFAULT_WINDOW_STATE.height
  width = Math.max(MIN_WIDTH, width)
  height = Math.max(MIN_HEIGHT, height)
  const isMaximized = Boolean(candidate.isMaximized)

  const hasCoords = typeof candidate.x === "number" && Number.isFinite(candidate.x)
    && typeof candidate.y === "number" && Number.isFinite(candidate.y)

  if (displays.length === 0) {
    return hasCoords
      ? { x: Math.round(candidate.x!), y: Math.round(candidate.y!), width, height, isMaximized }
      : { width, height, isMaximized }
  }

  const primary = displays[0]!.workArea
  width = Math.min(width, Math.max(MIN_WIDTH, primary.width))
  height = Math.min(height, Math.max(MIN_HEIGHT, primary.height))

  if (!hasCoords) {
    return { width, height, isMaximized }
  }

  const rect: WindowBoundsRect = {
    x: Math.round(candidate.x!),
    y: Math.round(candidate.y!),
    width,
    height,
  }
  const visibleOnAnyDisplay = displays.some((display) => intersectsEnough(rect, display.workArea))
  if (!visibleOnAnyDisplay) {
    return { width, height, isMaximized }
  }
  return { x: rect.x, y: rect.y, width, height, isMaximized }
}

export async function loadWindowState(
  filePath: string,
  displays: readonly DisplayWorkArea[] = [],
): Promise<PersistedWindowState> {
  try {
    const text = await readFile(filePath, "utf-8")
    return normalizeWindowState(JSON.parse(text), displays)
  } catch {
    return normalizeWindowState(DEFAULT_WINDOW_STATE, displays)
  }
}

export async function saveWindowState(filePath: string, state: PersistedWindowState): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  const temp = `${filePath}.${randomUUID()}.tmp`
  await writeFile(temp, JSON.stringify(state, null, 2), "utf-8")
  await rename(temp, filePath)
}
