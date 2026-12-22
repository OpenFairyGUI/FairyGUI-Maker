import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Document } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import sharp from "sharp"

import { startMakerHost } from "../src/server/index"
import { ManualEditHistory, describeNodePatch } from "../src/web/lib/edit-history"
import {
  cycleThemePreference,
  isThemePreference,
  resolveTheme,
  themePreferenceLabel,
} from "../src/web/lib/theme"

async function makePng(width: number, height: number, color: { r: number; g: number; b: number }) {
  const buf = await sharp({
    create: { width, height, channels: 4, background: { ...color, alpha: 1 } },
  }).png().toBuffer()
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

async function createEditableProject(projectDir: string) {
  const document = new Document()
  document.getRoot().setProjectId("desktop-ux-specialty-test")
  const mainPkg = document.createPackage("Main").setId("MAIN0001")

  const bgImg = document.createImageResource("btn_bg.png")
    .setId("IMG00001")
    .setPath("/images/")
    .setFileName("btn_bg.png")
    .setExported(true)
    .setWidth(48)
    .setHeight(48)
  mainPkg.addResource(bgImg)

  const panel = document.createComponent("Panel")
    .setId("PANL0001")
    .setPath("/")
    .setExported(true)
    .setSize(640, 360)
  panel.addChild(
    document.createGImage("img_bg")
      .setId("n0")
      .setSrc("IMG00001")
      .setXY(0, 0)
      .setSize(120, 48),
  )
  panel.addChild(
    document.createGTextField("txt_title")
      .setId("n1")
      .setXY(10, 20)
      .setSize(140, 32)
      .setText("Initial")
      .setColor("#ffffff"),
  )
  mainPkg.addResource(panel)

  await mkdir(projectDir, { recursive: true })
  await new NodeIO().writeProject(document, join(projectDir, "SpecialtyDemo.fairy"))
  const pngBytes = await makePng(48, 48, { r: 64, g: 128, b: 220 })
  await mkdir(join(projectDir, "assets", "Main", "images"), { recursive: true })
  await writeFile(join(projectDir, "assets", "Main", "images", "btn_bg.png"), pngBytes)
}

test("ManualEditHistory coalesces rapid nudges, drops cancelled no-ops, and manages undo/redo stacks", () => {
  const history = new ManualEditHistory({ maxDepth: 3, coalesceWindowMs: 650 })

  // 1. Rapid arrow-key burst merges into one undo step preserving the original position.
  history.push({
    packageId: "MAIN0001",
    componentId: "PANL0001",
    displayNodeId: "n1",
    targetPath: "root/n1",
    nodeName: "txt_title",
    beforePatch: { x: 10, y: 20 },
    afterPatch: { x: 11, y: 20 },
    timestamp: 1000,
  })
  history.push({
    packageId: "MAIN0001",
    componentId: "PANL0001",
    displayNodeId: "n1",
    targetPath: "root/n1",
    nodeName: "txt_title",
    beforePatch: { x: 11, y: 20 },
    afterPatch: { x: 15, y: 20 },
    timestamp: 1200,
  })
  assert.equal(history.getSnapshot().undoCount, 1)
  assert.deepEqual(history.peekUndo()?.beforePatch, { x: 10, y: 20 })
  assert.deepEqual(history.peekUndo()?.afterPatch, { x: 15, y: 20 })
  assert.equal(history.getSnapshot().undoLabel, "移动 txt_title")

  // 2. Nudging right back to original coordinates within the burst cancels the no-op entry cleanly.
  history.push({
    packageId: "MAIN0001",
    componentId: "PANL0001",
    displayNodeId: "n1",
    targetPath: "root/n1",
    nodeName: "txt_title",
    beforePatch: { x: 15, y: 20 },
    afterPatch: { x: 10, y: 20 },
    timestamp: 1400,
  })
  assert.equal(history.getSnapshot().undoCount, 0)
  assert.equal(history.getSnapshot().canUndo, false)

  // 3. Separate edits (visibility is never coalesced; different property groups split).
  history.push({
    packageId: "MAIN0001",
    componentId: "PANL0001",
    displayNodeId: "n1",
    targetPath: "root/n1",
    nodeName: "txt_title",
    beforePatch: { visible: true },
    afterPatch: { visible: false },
    timestamp: 2000,
  })
  history.push({
    packageId: "MAIN0001",
    componentId: "PANL0001",
    displayNodeId: "n1",
    targetPath: "root/n1",
    nodeName: "txt_title",
    beforePatch: { visible: false },
    afterPatch: { visible: true },
    timestamp: 2100,
  })
  assert.equal(history.getSnapshot().undoCount, 2)

  // 4. Undo -> Redo -> New push clears redo.
  history.commitUndo()
  assert.equal(history.getSnapshot().undoCount, 1)
  assert.equal(history.getSnapshot().redoCount, 1)
  history.commitRedo()
  assert.equal(history.getSnapshot().undoCount, 2)
  assert.equal(history.getSnapshot().redoCount, 0)

  history.commitUndo()
  assert.equal(history.getSnapshot().canRedo, true)
  history.push({
    packageId: "MAIN0001",
    componentId: "PANL0001",
    displayNodeId: "n1",
    targetPath: "root/n1",
    nodeName: "txt_title",
    beforePatch: { text: "Initial" },
    afterPatch: { text: "Updated" },
    timestamp: 4000,
  })
  assert.equal(history.getSnapshot().canRedo, false)

  // 5. Max depth trims oldest entries.
  history.push({
    packageId: "MAIN0001",
    componentId: "PANL0001",
    displayNodeId: "n1",
    targetPath: "root/n1",
    nodeName: "txt_title",
    beforePatch: { alpha: 1 },
    afterPatch: { alpha: 0.5 },
    timestamp: 5000,
  })
  history.push({
    packageId: "MAIN0001",
    componentId: "PANL0001",
    displayNodeId: "n1",
    targetPath: "root/n1",
    nodeName: "txt_title",
    beforePatch: { color: "#ffffff" },
    afterPatch: { color: "#ff8800" },
    timestamp: 6000,
  })
  assert.equal(history.getSnapshot().undoCount, 3)
  assert.equal(describeNodePatch("btn", { scale9: { enabled: true, grid: [4, 4, 4, 4] } }).label, "调整九宫格 btn")
})

test("DesktopProjectService.patchNode returns authoritative applied/inverse patches and supports cross-save Undo/Redo", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-desktop-ux-specialty-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "SpecialtyDemo")
  await createEditableProject(projectDir)

  const host = await startMakerHost({ port: 0, dataDir, desktopMode: true })
  try {
    const opened = await host.desktop.openProject(projectDir)
    const sessionId = opened.session.sessionId
    let rev = opened.session.revision

    // 1. Move + resize + text + color + alpha on text node
    const p1 = await host.desktop.patchNode({
      sessionId,
      expectedRevision: rev,
      packageId: "MAIN0001",
      componentId: "PANL0001",
      displayNodeId: "n1",
      targetPath: "root/n1",
      patch: { x: 42, y: 68, text: "Changed", color: "#ff3366", alpha: 0.75, visible: false },
    })
    assert.equal(p1.ok, true)
    assert.deepEqual(p1.appliedPatch, { x: 42, y: 68, text: "Changed", color: "#ff3366", alpha: 0.75, visible: false })
    assert.deepEqual(p1.inversePatch, { x: 10, y: 20, text: "Initial", color: "#ffffff", alpha: 1, visible: true })
    assert.equal(p1.node?.x, 42)
    assert.equal(p1.node?.text, "Changed")
    assert.equal(p1.node?.visible, false)
    rev = p1.revision

    // 2. Toggle 9-slice & tint on previously untinted image node
    const p2 = await host.desktop.patchNode({
      sessionId,
      expectedRevision: rev,
      packageId: "MAIN0001",
      componentId: "PANL0001",
      displayNodeId: "n0",
      targetPath: "root/n0",
      patch: { color: "#22cc88", scale9: { enabled: true, grid: [8, 8, 8, 8] } },
    })
    assert.equal(p2.ok, true)
    assert.deepEqual(p2.appliedPatch, { color: "#22cc88", scale9: { enabled: true, grid: [8, 8, 8, 8] } })
    assert.deepEqual(p2.inversePatch, { color: "#FFFFFF", scale9: { enabled: false, grid: null } })
    rev = p2.revision

    // 3. Save project to disk — Undo MUST STILL WORK across save!
    const saved = await host.desktop.saveProject({ sessionId, expectedRevision: rev, publish: false })
    rev = saved.summary.session.revision
    assert.equal(saved.summary.session.dirty, false)

    // 4. Undo p2 (image color & scale9)
    const undo2 = await host.desktop.patchNode({
      sessionId,
      expectedRevision: rev,
      packageId: "MAIN0001",
      componentId: "PANL0001",
      displayNodeId: "n0",
      targetPath: "root/n0",
      patch: p2.inversePatch!,
    })
    assert.equal(undo2.ok, true)
    assert.equal(undo2.node?.color?.toLowerCase(), "#ffffff")
    assert.equal(undo2.node?.scale9?.scaleOption, 0)
    assert.equal(undo2.node?.scale9?.scale9Grid, null)
    assert.equal(undo2.summary?.session.dirty, true)
    rev = undo2.revision

    // 5. Undo p1 (text node) -> exact original values restored
    const undo1 = await host.desktop.patchNode({
      sessionId,
      expectedRevision: rev,
      packageId: "MAIN0001",
      componentId: "PANL0001",
      displayNodeId: "n1",
      targetPath: "root/n1",
      patch: p1.inversePatch!,
    })
    assert.equal(undo1.ok, true)
    assert.equal(undo1.node?.x, 10)
    assert.equal(undo1.node?.y, 20)
    assert.equal(undo1.node?.text, "Initial")
    assert.equal(undo1.node?.color?.toLowerCase(), "#ffffff")
    assert.equal(undo1.node?.alpha, 1)
    assert.equal(undo1.node?.visible, true)
    rev = undo1.revision

    // 6. Redo p1 -> restores modified state
    const redo1 = await host.desktop.patchNode({
      sessionId,
      expectedRevision: rev,
      packageId: "MAIN0001",
      componentId: "PANL0001",
      displayNodeId: "n1",
      targetPath: "root/n1",
      patch: p1.appliedPatch!,
    })
    assert.equal(redo1.ok, true)
    assert.equal(redo1.node?.x, 42)
    assert.equal(redo1.node?.text, "Changed")
    assert.equal(redo1.node?.visible, false)
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("theme preference resolution, cycling, and light/dark CSS studio tokens are complete", async () => {
  assert.equal(isThemePreference("dark"), true)
  assert.equal(isThemePreference("light"), true)
  assert.equal(isThemePreference("system"), true)
  assert.equal(isThemePreference("invalid"), false)

  assert.equal(resolveTheme("dark", false), "dark")
  assert.equal(resolveTheme("light", true), "light")
  assert.equal(resolveTheme("system", true), "dark")
  assert.equal(resolveTheme("system", false), "light")

  assert.equal(cycleThemePreference("dark"), "light")
  assert.equal(cycleThemePreference("light"), "system")
  assert.equal(cycleThemePreference("system"), "dark")

  assert.equal(themePreferenceLabel("dark"), "深色")
  assert.equal(themePreferenceLabel("light"), "浅色")
  assert.equal(themePreferenceLabel("system"), "跟随系统")

  const css = await readFile(join(process.cwd(), "src", "web", "styles.css"), "utf-8")
  const requiredTokens = [
    "--stage-backdrop:",
    "--stage-frame:",
    "--stage-grid-dot:",
    "--code-bg:",
    "--code-header-bg:",
    "--code-foreground:",
    "--checker-a:",
    "--checker-b:",
    "--launcher-glow:",
  ]
  const rootSplit = css.split(".dark {")
  assert.equal(rootSplit.length, 2, "styles.css should contain both :root and .dark sections")
  for (const token of requiredTokens) {
    assert.ok(rootSplit[0]!.includes(token), `Light (:root) section missing token ${token}`)
    assert.ok(rootSplit[1]!.includes(token), `Dark (.dark) section missing token ${token}`)
  }

  for (const selector of [".maker-drag-region", ".maker-no-drag", ".maker-window-control"]) {
    assert.ok(css.includes(selector), `styles.css missing custom titlebar selector ${selector}`)
  }

  const desktopMain = await readFile(join(process.cwd(), "src", "desktop", "main.ts"), "utf-8")
  assert.match(desktopMain, /\bframe:\s*false\b/, "Desktop main window must use frameless mode for unified cross-platform custom header")
  assert.ok(desktopMain.includes('"maker:window-minimize"'))
  assert.ok(desktopMain.includes('"maker:window-toggle-maximize"'))
  assert.ok(desktopMain.includes('"maker:window-close"'))
  assert.ok(desktopMain.includes('"maker:get-window-state"'))
  assert.ok(desktopMain.includes("getDesktopAppVersion()"))
})
