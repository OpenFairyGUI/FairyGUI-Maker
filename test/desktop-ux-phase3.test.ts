import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import sharp from "sharp"

import {
  compareBaselineWithPng,
  sanitizeBaselineSegment,
  saveBaselineFromPng,
  VisualBaselineStore,
  visualBaselineKeySchema,
  visualBaselineSuiteSchema,
} from "../src/server/visual-baselines"
import { computeFreeBoardDropPosition } from "../src/web/components/desktop-board-view"
import {
  isSafeMarkdownHref,
  parseInlineTokens,
  parseMarkdownBlocks,
} from "../src/web/components/ui/chat-markdown"

async function makeSolidPng(r: number, g: number, b: number, width = 8, height = 8): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r, g, b, alpha: 1 } },
  }).png().toBuffer()
}

test("chat markdown parser handles blocks, code fences, tables, and filters unsafe links", () => {
  const sample = [
    "# 布局诊断",
    "",
    "> 已检查按钮状态",
    "",
    "- 调整 **btn_ok** 尺寸为 `180x64`",
    "- 引用 ui://pkg01comp02",
    "",
    "1. 第一步",
    "2. 第二步",
    "",
    "| 属性 | 数值 |",
    "| --- | --- |",
    "| width | 180 |",
    "",
    "```xml",
    "<component size=\"180,64\" />",
    "```",
    "",
    "---",
    "",
    "查看 [文档](https://fairygui.com) 或忽略 [XSS](javascript:alert(1))。",
  ].join("\n")

  const blocks = parseMarkdownBlocks(sample)
  assert.deepEqual(
    blocks.map((block) => block.type),
    ["heading", "blockquote", "ul", "ol", "table", "code", "hr", "paragraph"],
  )
  const codeBlock = blocks.find((b) => b.type === "code")
  assert.ok(codeBlock && codeBlock.type === "code")
  assert.equal(codeBlock.language, "xml")
  assert.equal(codeBlock.code, '<component size="180,64" />')

  const tableBlock = blocks.find((b) => b.type === "table")
  assert.ok(tableBlock && tableBlock.type === "table")
  assert.deepEqual(tableBlock.headers, ["属性", "数值"])
  assert.deepEqual(tableBlock.rows, [["width", "180"]])

  assert.equal(isSafeMarkdownHref("https://fairygui.com"), true)
  assert.equal(isSafeMarkdownHref("javascript:alert(1)"), false)
  assert.equal(isSafeMarkdownHref("data:text/html,<script>"), false)

  const paraBlock = blocks[blocks.length - 1]
  assert.ok(paraBlock && paraBlock.type === "paragraph")
  const tokens = parseInlineTokens(paraBlock.text)
  const links = tokens.filter((t) => t.type === "link")
  assert.equal(links.length, 1)
  assert.equal(links[0]!.href, "https://fairygui.com")

  const ulBlock = blocks.find((b) => b.type === "ul")
  assert.ok(ulBlock && ulBlock.type === "ul")
  const fuiTokens = parseInlineTokens(ulBlock.items[1]!)
  assert.ok(fuiTokens.some((t) => t.type === "fui-url" && t.value === "ui://pkg01comp02"))
})

test("sanitizeBaselineSegment produces schema-valid non-colliding slugs for ASCII and CJK names", () => {
  const ascii = sanitizeBaselineSegment("MainHUD", "project")
  assert.equal(ascii, "MainHUD")
  assert.doesNotThrow(() => visualBaselineSuiteSchema.parse(ascii))

  const cjkA = sanitizeBaselineSegment("背包界面", "comp")
  const cjkB = sanitizeBaselineSegment("商城界面", "comp")
  assert.notEqual(cjkA, cjkB)
  assert.doesNotThrow(() => visualBaselineSuiteSchema.parse(cjkA))
  assert.doesNotThrow(() => visualBaselineKeySchema.parse(`${cjkA}/${cjkB}`))

  const spaced = sanitizeBaselineSegment("  My Game / UI  ", "project")
  assert.doesNotThrow(() => visualBaselineSuiteSchema.parse(spaced))
})

test("desktop visual baseline helpers save, compare identical/different PNGs, and version history", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "maker-ux-phase3-baselines-"))
  try {
    const store = new VisualBaselineStore(dataDir)
    await store.init()

    const pngA = await makeSolidPng(32, 64, 128, 12, 10)
    const pngB = await makeSolidPng(200, 40, 40, 12, 10)
    const view = { zoom: 1, background: "#202226", width: 12, height: 10 }

    const firstSave = await saveBaselineFromPng(store, {
      suite: "DemoProject",
      key: "Main/HeroCard",
      png: pngA,
      mode: "viewer",
      view,
      source: { projectId: "proj_1", packageId: "pkg1", componentId: "comp1" },
      reason: "初始基线",
    })
    assert.equal(firstSave.ok, true)
    assert.equal(firstSave.baseline.revision, 1)

    const dupWithoutReplace = await saveBaselineFromPng(store, {
      suite: "DemoProject",
      key: "Main/HeroCard",
      png: pngB,
      mode: "viewer",
      view,
      source: { projectId: "proj_1" },
    })
    assert.equal(dupWithoutReplace.ok, false)
    assert.equal(dupWithoutReplace.code, "visual_baseline_exists")

    const replaceNoReason = await saveBaselineFromPng(store, {
      suite: "DemoProject",
      key: "Main/HeroCard",
      png: pngB,
      mode: "viewer",
      view,
      source: { projectId: "proj_1" },
      replace: true,
    })
    assert.equal(replaceNoReason.ok, false)
    assert.equal(replaceNoReason.code, "visual_baseline_reason_required")

    const cmpSame = await compareBaselineWithPng(store, {
      suite: "DemoProject",
      key: "Main/HeroCard",
      png: pngA,
      mode: "viewer",
      view,
    })
    assert.equal(cmpSame.ok, true)
    assert.equal(cmpSame.identical, true)
    assert.equal(cmpSame.metrics.differentPixels, 0)

    const cmpDiff = await compareBaselineWithPng(store, {
      suite: "DemoProject",
      key: "Main/HeroCard",
      png: pngB,
      mode: "viewer",
      view,
    })
    assert.equal(cmpDiff.ok, true)
    assert.equal(cmpDiff.identical, false)
    assert.equal(cmpDiff.withinTolerance, false)
    assert.equal(cmpDiff.metrics.differentPixels, 120)

    const detailAfterDiff = await store.detail("DemoProject", "Main/HeroCard")
    assert.ok(detailAfterDiff)
    assert.equal(detailAfterDiff.hasLastDiff, true)

    const replaced = await saveBaselineFromPng(store, {
      suite: "DemoProject",
      key: "Main/HeroCard",
      png: pngB,
      mode: "viewer",
      view,
      source: { projectId: "proj_1" },
      replace: true,
      reason: "确认新配色方案",
    })
    assert.equal(replaced.ok, true)
    assert.equal(replaced.baseline.revision, 2)
    assert.equal(replaced.replacedRevision, 1)

    const detailAfterReplace = await store.detail("DemoProject", "Main/HeroCard")
    assert.ok(detailAfterReplace)
    assert.equal(detailAfterReplace.history.length, 1)
    assert.equal(detailAfterReplace.history[0]!.revision, 1)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("computeFreeBoardDropPosition converts scaled client drop coordinates and clamps to non-negative bounds", () => {
  const pos = computeFreeBoardDropPosition({
    clientX: 450,
    clientY: 260,
    canvasRect: { left: 100, top: 60 },
    boardScale: 0.5,
    cardWidth: 800,
  })
  // rawX = (450-100)/0.5 = 700, offsetX = 200 -> 500
  // rawY = (260-60)/0.5 = 400, offsetY = 24 -> 376
  assert.deepEqual(pos, { x: 500, y: 376 })

  const clamped = computeFreeBoardDropPosition({
    clientX: 110,
    clientY: 65,
    canvasRect: { left: 100, top: 60 },
    boardScale: 1,
    cardWidth: 860,
  })
  assert.deepEqual(clamped, { x: 0, y: 0 })
})
