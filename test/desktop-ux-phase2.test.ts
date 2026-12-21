import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import { join } from "node:path"
import test from "node:test"

import {
  DEFAULT_WINDOW_STATE,
  loadWindowState,
  normalizeWindowState,
  saveWindowState,
  type DisplayWorkArea,
} from "../src/desktop/window-state"

const PRIMARY_DISPLAY: DisplayWorkArea = {
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
}

const SECONDARY_DISPLAY: DisplayWorkArea = {
  workArea: { x: 1920, y: 0, width: 2560, height: 1400 },
}

test("normalizeWindowState clamps size, preserves visible secondary monitor bounds, and recenters off-screen coordinates", () => {
  // Minimum size enforcement
  const tooSmall = normalizeWindowState({ x: 100, y: 80, width: 640, height: 480, isMaximized: false }, [PRIMARY_DISPLAY])
  assert.deepEqual(tooSmall, { x: 100, y: 80, width: 1080, height: 700, isMaximized: false })

  // Valid position on secondary display stays preserved when both displays exist
  const onSecond = normalizeWindowState(
    { x: 2100, y: 120, width: 1600, height: 960, isMaximized: false },
    [PRIMARY_DISPLAY, SECONDARY_DISPLAY],
  )
  assert.deepEqual(onSecond, { x: 2100, y: 120, width: 1600, height: 960, isMaximized: false })

  // When secondary display is unplugged, off-screen x/y is dropped so Electron centers on primary display
  const unplugged = normalizeWindowState(
    { x: 2100, y: 120, width: 1600, height: 960, isMaximized: true },
    [PRIMARY_DISPLAY],
  )
  assert.deepEqual(unplugged, { width: 1600, height: 960, isMaximized: true })
  assert.equal("x" in unplugged, false)
  assert.equal("y" in unplugged, false)

  // Oversized saved bounds clamp to primary workArea
  const oversized = normalizeWindowState(
    { width: 4000, height: 3000, isMaximized: false },
    [PRIMARY_DISPLAY],
  )
  assert.deepEqual(oversized, { width: 1920, height: 1040, isMaximized: false })
})

test("saveWindowState and loadWindowState persist and recover cleanly, falling back on missing/corrupt files", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-win-state-"))
  const statePath = join(tempRoot, "desktop-window-state.json")
  try {
    const missing = await loadWindowState(statePath, [PRIMARY_DISPLAY])
    assert.deepEqual(missing, DEFAULT_WINDOW_STATE)

    await saveWindowState(statePath, { x: 180, y: 90, width: 1500, height: 900, isMaximized: true })
    const loaded = await loadWindowState(statePath, [PRIMARY_DISPLAY])
    assert.deepEqual(loaded, { x: 180, y: 90, width: 1500, height: 900, isMaximized: true })

    await writeFile(statePath, "{corrupt json", "utf-8")
    const recovered = await loadWindowState(statePath, [PRIMARY_DISPLAY])
    assert.deepEqual(recovered, DEFAULT_WINDOW_STATE)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})
