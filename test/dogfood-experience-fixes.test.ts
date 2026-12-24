import assert from "node:assert/strict"
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { ProjectWriteTransactionError } from "@openfairygui/backend"
import {
  createNodeBackendFileSystem,
  createNodeBackendRuntime,
  publishBackendSession,
} from "@openfairygui/backend/node"
import { Document, ProjectType } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"

import { parseStringsXmlToMap, parseStringsXmlToRecord } from "../src/runtime/strings-xml"
import { createPublicAssetMatcher } from "../src/server/auth"
import {
  createHostBackendFileSystem,
  isWindowsDirectoryRenameLockError,
  PRIVATE_PROJECT_ERROR,
  runPerFileProjectWriteTransaction,
} from "../src/server/backend-files"
import {
  buildBitmapFont,
  computeDefaultGlyphYOffset,
  importBitmapFont,
  parseBitmapFontFnt,
} from "../src/server/bitmap-font-assets"
import { startMakerHost } from "../src/server/index"
import { createHostProjectSnapshot } from "../src/server/project-snapshot"
import { importSpineBundle } from "../src/server/spine-assets"
import sharp from "sharp"

test("strings-xml: parses FairyGUI strings.xml for Player TranslationHelper and Viewer without Laya.XML root bug", () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
  <!-- <string name="PKG01CMP01-ignored">Should Not Parse</string> -->
  <string name="PKG01CMP01-n1">Play &amp; Win &lt;Now&gt;</string>
  <string name='PKG01CMP01-n2-item_0'>Line 1&#10;Line 2 &#x2605;</string>
  <string name="PKG01CMP01-n3-cp-title"><![CDATA[Raw &amp; <tag>]]></string>
  <string name="malformed_no_dash">Skipped</string>
  <string name="__proto__-pollute">Blocked</string>
  <string name="PKG01CMP01-constructor">Blocked</string>
</resources>`

  const record = parseStringsXmlToRecord(xml)
  assert.equal(Object.getPrototypeOf(record), null)
  assert.equal(record.PKG01CMP01?.n1, "Play & Win <Now>")
  assert.equal(record.PKG01CMP01?.["n2-item_0"], "Line 1\nLine 2 ★")
  assert.equal(record.PKG01CMP01?.["n3-cp-title"], "Raw &amp; <tag>")
  assert.equal(record.PKG01CMP01?.ignored, undefined)
  assert.equal(record.PKG01CMP01?.constructor, undefined)
  assert.equal((record as Record<string, unknown>).malformed_no_dash, undefined)
  assert.equal(Object.prototype.hasOwnProperty.call(record, "__proto__"), false)

  const map = parseStringsXmlToMap(xml)
  assert.equal(map.get("PKG01CMP01")?.get("n1"), "Play & Win <Now>")
  assert.equal(map.get("PKG01CMP01")?.get("n3-cp-title"), "Raw &amp; <tag>")
  assert.equal(parseStringsXmlToMap("").size, 0)
  assert.deepEqual(Object.keys(parseStringsXmlToRecord("   ")), [])
})

test("bitmap-font: supports SVG <text> glyphs and baseline-aligns punctuation by default", async (t) => {
  // Pure unit checks for default yoffset alignment.
  assert.equal(computeDefaultGlyphYOffset("8", 48, 64, "middle"), 8)
  const commaY = computeDefaultGlyphYOffset(",", 14, 64, "middle")
  const periodY = computeDefaultGlyphYOffset(".", 14, 64, "middle")
  const digitY = computeDefaultGlyphYOffset("2", 48, 64, "middle")
  assert.equal(commaY, 50, `expected descender comma flush to bottom baseline, got ${commaY}`)
  assert.ok(periodY >= 46 && periodY <= 50, `expected period near baseline, got ${periodY}`)
  assert.ok(commaY > digitY, `expected comma yoffset (${commaY}) below digit (${digitY})`)
  const quoteY = computeDefaultGlyphYOffset("'", 14, 64, "middle")
  assert.ok(quoteY <= 10, `expected apostrophe near top, got ${quoteY}`)
  assert.equal(computeDefaultGlyphYOffset(",", 14, 64, "bottom"), 50)
  assert.equal(computeDefaultGlyphYOffset(",", 14, 64, "top"), 0)

  const root = await mkdtemp(path.join(tmpdir(), "maker-bfont-svgtext-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const projectDir = path.join(root, "project")
  await mkdir(projectDir, { recursive: true })
  const doc = new Document()
  doc.getRoot().setProjectId("BFONT001").setProjectType(ProjectType.LayaBox)
  const pkg = doc.createPackage("Common").setId("PKG00001")
  pkg.addResource(doc.createComponent("Host").setId("CMP00001").setExported(true).setSize(320, 120))
  const fairyPath = path.join(projectDir, "FontTest.fairy")
  await new NodeIO().writeProject(doc, fairyPath)

  const runtime = createNodeBackendRuntime({ allowedProjectRoots: [root] })
  const opened = await runtime.openSession({ projectPath: fairyPath })
  assert.equal(opened.ok, true)

  const built = await buildBitmapFont({
    runtime,
    sessionId: opened.data.sessionId,
    expectedRevision: opened.data.revision,
    packageId: "PKG00001",
    name: "hud_num",
    glyphSize: 64,
    lineHeight: 64,
    glyphs: [
      {
        char: "2",
        svg: `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><text x="32" y="50" text-anchor="middle" font-family="sans-serif" font-size="50" font-weight="700" fill="#fde047">2</text></svg>`,
      },
      {
        char: ",",
        svg: `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><circle cx="32" cy="48" r="7" fill="#fde047"/></svg>`,
        xoffset: 3,
      },
      {
        char: ".",
        svg: `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><circle cx="32" cy="48" r="6" fill="#fde047"/></svg>`,
        yoffset: 40,
      },
    ],
  })
  assert.equal(built.ok, true, built.ok ? "" : JSON.stringify(built.error))

  const fntAsset = runtime.readResourceBytes({
    sessionId: opened.data.sessionId,
    expectedRevision: built.revision,
    selector: { packageId: "PKG00001", resourceId: built.fontResourceId },
  })
  assert.equal(fntAsset.ok, true)
  const parsed = parseBitmapFontFnt(new TextDecoder().decode(fntAsset.data.sourceBytes))
  const glyph2 = parsed.glyphs.find((g) => g.charId === "2".codePointAt(0))
  const glyphComma = parsed.glyphs.find((g) => g.charId === ",".codePointAt(0))
  const glyphDot = parsed.glyphs.find((g) => g.charId === ".".codePointAt(0))
  assert.ok(glyph2 && glyph2.width > 4 && glyph2.height > 10, `SVG <text> glyph '2' should rasterize non-empty: ${JSON.stringify(glyph2)}`)
  assert.ok(glyphComma && glyphComma.yoffset > glyph2.yoffset, `comma yoffset (${glyphComma?.yoffset}) should sit lower than digit (${glyph2.yoffset})`)
  assert.ok(
    glyphComma && glyphComma.xadvance >= glyphComma.xoffset + glyphComma.width,
    `default xadvance (${glyphComma?.xadvance}) must include xoffset (${glyphComma?.xoffset}) + width (${glyphComma?.width})`,
  )
  assert.equal(glyphDot?.yoffset, 40, "explicit glyph yoffset must override automatic punctuation baseline")

  await runtime.closeSession({ sessionId: opened.data.sessionId })
})

test("bitmap-font: packs flush without outer margin and sets disableTrim so trimImage publish never clips glyphs", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "maker-bfont-trim-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const projectDir = path.join(root, "project")
  const outDir = path.join(root, "published")
  await mkdir(path.join(projectDir, "settings"), { recursive: true })

  const doc = new Document()
  doc.getRoot().setProjectId("BTRIM001").setProjectType(ProjectType.LayaBox)
  const pkg = doc.createPackage("Common").setId("PKG00001")
  pkg.addResource(doc.createComponent("Host").setId("CMP00001").setExported(true).setSize(320, 120))
  const fairyPath = path.join(projectDir, "TrimFont.fairy")
  await new NodeIO().writeProject(doc, fairyPath)

  // Enable FairyGUI's standard trimImage=true atlas publish option.
  await writeFile(
    path.join(projectDir, "settings", "Publish.json"),
    JSON.stringify({
      path: "release/fui",
      fileExtension: "fui",
      compressDesc: true,
      binaryFormat: true,
      atlasSetting: {
        maxSize: 1024,
        paging: true,
        sizeOption: "npot",
        forceSquare: false,
        allowRotation: false,
        trimImage: true,
        extractAlpha: false,
      },
      codeGeneration: { allowGenCode: false },
    }),
    "utf8",
  )

  // Glyph bitmap with a 3px bright-red top border and blue interior (20x24) so any 1-2px top clip is immediately detected.
  const glyphW = 20
  const glyphH = 24
  const redTopGlyphRaw = Buffer.alloc(glyphW * glyphH * 4)
  for (let y = 0; y < glyphH; y += 1) {
    for (let x = 0; x < glyphW; x += 1) {
      const i = (y * glyphW + x) * 4
      const isTopEdge = y < 3
      const isLeftEdge = x < 3
      redTopGlyphRaw[i] = isTopEdge ? 255 : isLeftEdge ? 0 : 0
      redTopGlyphRaw[i + 1] = isTopEdge ? 0 : isLeftEdge ? 255 : 0
      redTopGlyphRaw[i + 2] = isTopEdge || isLeftEdge ? 0 : 255
      redTopGlyphRaw[i + 3] = 255
    }
  }
  const redTopGlyphPng = Uint8Array.from(
    await sharp(redTopGlyphRaw, { raw: { width: glyphW, height: glyphH, channels: 4 } }).png().toBuffer(),
  )
  const greenGlyphPng = Uint8Array.from(
    await sharp({ create: { width: 16, height: 24, channels: 4, background: { r: 34, g: 197, b: 94, alpha: 1 } } })
      .png()
      .toBuffer(),
  )

  const runtime = createNodeBackendRuntime({ allowedProjectRoots: [root] })
  const opened = await runtime.openSession({ projectPath: fairyPath })
  assert.equal(opened.ok, true)
  const sessionId = opened.data.sessionId
  t.after(() => runtime.closeSession({ sessionId }))

  // 1. Built bitmap font via packGlyphAtlas (must pack flush at x=0, y=0 and disableTrim=true).
  const built = await buildBitmapFont({
    runtime,
    sessionId,
    expectedRevision: opened.data.revision,
    packageId: "PKG00001",
    name: "flush_num",
    glyphSize: 24,
    lineHeight: 24,
    glyphs: [
      { char: "0", bytes: redTopGlyphPng },
      { char: "1", bytes: greenGlyphPng },
    ],
  })
  assert.equal(built.ok, true, built.ok ? "" : JSON.stringify(built.error))
  if (!built.ok) return

  const builtFntBytes = runtime.readResourceBytes({
    sessionId,
    expectedRevision: built.revision,
    selector: { packageId: "PKG00001", resourceId: built.fontResourceId },
  })
  assert.equal(builtFntBytes.ok, true)
  const builtParsed = parseBitmapFontFnt(new TextDecoder().decode(builtFntBytes.data.sourceBytes))
  assert.equal(Math.min(...builtParsed.glyphs.map((g) => g.x)), 0, "packGlyphAtlas must start flush at x=0")
  assert.equal(Math.min(...builtParsed.glyphs.map((g) => g.y)), 0, "packGlyphAtlas must start flush at y=0")

  // 2. Externally imported BMFont whose PNG intentionally has a 4px transparent outer margin.
  const paddedAtlasPng = Uint8Array.from(
    await sharp({ create: { width: 32, height: 36, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: Buffer.from(redTopGlyphPng), left: 4, top: 4 }])
      .png()
      .toBuffer(),
  )
  const importedPadded = await importBitmapFont({
    runtime,
    sessionId,
    expectedRevision: built.revision,
    packageId: "PKG00001",
    name: "padded_ext",
    fntContent: [
      'info face="padded_ext" size=24 resizable=true colored=false',
      "common lineHeight=24 scaleW=32 scaleH=36 pages=1",
      'page id=0 file="padded_ext_atlas.png"',
      "chars count=1",
      "char id=48 x=4 y=4 width=20 height=24 xoffset=0 yoffset=0 xadvance=22 page=0 chnl=15",
    ].join("\n"),
    atlasBytes: paddedAtlasPng,
    atlasFileName: "padded_ext_atlas.png",
  })
  assert.equal(importedPadded.ok, true, importedPadded.ok ? "" : JSON.stringify(importedPadded.error))
  if (!importedPadded.ok) return

  const saved = await runtime.saveSession({ sessionId, expectedRevision: importedPadded.revision })
  assert.equal(saved.ok, true)

  const published = await publishBackendSession(runtime, {
    sessionId,
    expectedRevision: importedPadded.revision,
    allowDirty: false,
    output: outDir,
    targetProjectType: ProjectType.LayaBox,
    plugins: [],
    allowProjectPlugins: false,
    codeGeneration: false,
  })
  assert.equal(published.ok, true, published.ok ? "" : JSON.stringify(published.error))

  const binDoc = await new NodeIO().readBinary(path.join(outDir, "Common.fui"))
  const binPkg = binDoc.getRoot().listPackages()[0]!
  const atlasSprites = binPkg.listAtlases().flatMap((a) => a.listSprites())
  const atlasImg = await sharp(path.join(outDir, "Common_atlas0.png")).ensureAlpha().raw().toBuffer({ resolveWithObject: true })

  for (const [label, fontId] of [
    ["buildBitmapFont", built.fontResourceId],
    ["importBitmapFont (padded external PNG)", importedPadded.fontResourceId],
  ] as const) {
    const sprite = atlasSprites.find((sp) => sp.getItemId() === fontId)
    assert.ok(sprite, `${label}: missing published font sprite ${fontId}`)
    assert.equal(sprite.getOffsetX(), 0, `${label}: font sprite must not have trim offsetX`)
    assert.equal(sprite.getOffsetY(), 0, `${label}: font sprite must not have trim offsetY`)

    const fontRes = binPkg.listResources().find((r) => r.getId() === fontId) as any
    const glyph0 = fontRes.listGlyphs().find((g: any) => g.getCharId() === 48)
    assert.ok(glyph0, `${label}: missing glyph '0'`)

    // Standard FairyGUI UIPackage.loadFont slices at (mainSprite.rect.x + glyph.x, mainSprite.rect.y + glyph.y).
    const gx = sprite.getRectX() + glyph0.getX()
    const gy = sprite.getRectY() + glyph0.getY()
    const topMidIdx = ((gy + 0) * atlasImg.info.width + (gx + 10)) * 4
    const leftMidIdx = ((gy + 12) * atlasImg.info.width + (gx + 0)) * 4
    assert.deepEqual(
      [atlasImg.data[topMidIdx], atlasImg.data[topMidIdx + 1], atlasImg.data[topMidIdx + 2], atlasImg.data[topMidIdx + 3]],
      [255, 0, 0, 255],
      `${label}: top border row of glyph '0' must be intact (not clipped by trimImage offset)`,
    )
    assert.deepEqual(
      [atlasImg.data[leftMidIdx], atlasImg.data[leftMidIdx + 1], atlasImg.data[leftMidIdx + 2], atlasImg.data[leftMidIdx + 3]],
      [0, 255, 0, 255],
      `${label}: left border col of glyph '0' must be intact (not clipped by trimImage offset)`,
    )
  }
})

test("backend-files: Windows EPERM directory-rename error triggers safe per-file staged fallback", async (t) => {
  const renameEperm = new ProjectWriteTransactionError(
    Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM", syscall: "rename" }),
    false,
  )
  assert.equal(isWindowsDirectoryRenameLockError(renameEperm, "win32"), true)
  assert.equal(isWindowsDirectoryRenameLockError(renameEperm, "linux"), false)
  assert.equal(
    isWindowsDirectoryRenameLockError(
      new ProjectWriteTransactionError(
        Object.assign(new Error("EPERM"), { code: "EPERM", syscall: "rename" }),
        true,
      ),
      "win32",
    ),
    false,
  )
  assert.equal(
    isWindowsDirectoryRenameLockError(
      Object.assign(new Error("Project path escapes the staged root"), { code: "EACCES" }),
      "win32",
    ),
    false,
  )

  const root = await mkdtemp(path.join(tmpdir(), "maker-win-fallback-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, "private-data")
  const projectDir = path.join(root, "DemoProject")
  await mkdir(dataDir, { recursive: true })
  await mkdir(path.join(projectDir, "assets", "Main"), { recursive: true })
  await mkdir(path.join(projectDir, "settings"), { recursive: true })
  await mkdir(path.join(projectDir, "design_sources"), { recursive: true })

  await writeFile(path.join(projectDir, "Demo.fairy"), '{"id":"demo"}')
  await writeFile(path.join(projectDir, "settings", "Common.json"), '{"v":1}')
  await writeFile(path.join(projectDir, "assets", "Main", "Old.xml"), "<old/>")
  await writeFile(path.join(projectDir, "assets", "Main", "Keep.xml"), "<keep v='1'/>")
  await writeFile(path.join(projectDir, "assets", "Main", "CaseFile.xml"), "<case v='1'/>")
  await writeFile(path.join(projectDir, "design_sources", "KeepUntouched.txt"), "user-file")

  const realBase = createNodeBackendFileSystem()
  let baseCommitAttempts = 0
  const failingBase = {
    ...realBase,
    async runProjectWriteTransaction() {
      baseCommitAttempts += 1
      throw renameEperm
    },
  }

  const hostFs = await createHostBackendFileSystem(dataDir, undefined, {
    baseFs: failingBase,
    platform: "win32",
  })

  const result = await hostFs.runProjectWriteTransaction!(projectDir, async (stagedFs) => {
    await stagedFs.writeFile(path.join(projectDir, "settings", "Common.json"), '{"v":2}')
    await stagedFs.writeFile(path.join(projectDir, "assets", "Main", "Keep.xml"), "<keep v='2'/>")
    await stagedFs.writeFile(path.join(projectDir, "assets", "Main", "Added.xml"), "<added/>")
    await stagedFs.unlink(path.join(projectDir, "assets", "Main", "Old.xml"))
    await stagedFs.unlink(path.join(projectDir, "assets", "Main", "CaseFile.xml"))
    await stagedFs.writeFile(path.join(projectDir, "assets", "Main", "casefile.xml"), "<case v='2'/>")
  })

  assert.equal(baseCommitAttempts, 1)
  assert.deepEqual(result.retainedBackupPaths, [])
  assert.equal(await readFile(path.join(projectDir, "settings", "Common.json"), "utf8"), '{"v":2}')
  assert.equal(await readFile(path.join(projectDir, "assets", "Main", "Keep.xml"), "utf8"), "<keep v='2'/>")
  assert.equal(await readFile(path.join(projectDir, "assets", "Main", "Added.xml"), "utf8"), "<added/>")
  assert.equal(await readFile(path.join(projectDir, "assets", "Main", "casefile.xml"), "utf8"), "<case v='2'/>")
  assert.equal(await access(path.join(projectDir, "assets", "Main", "Old.xml")).then(() => true, () => false), false)
  assert.equal(await readFile(path.join(projectDir, "design_sources", "KeepUntouched.txt"), "utf8"), "user-file")
  // No leftover staging/backup temp directories beside projectDir.
  const parentEntries = await readdir(root)
  assert.equal(parentEntries.some((entry) => entry.includes(".save-perfile")), false)

  // Private path guard still blocks fallback writes into dataDir.
  await assert.rejects(
    hostFs.runProjectWriteTransaction!(dataDir, async () => {}),
    { code: PRIVATE_PROJECT_ERROR },
  )

  // Staging error in callback leaves live files completely untouched.
  await assert.rejects(
    runPerFileProjectWriteTransaction(projectDir, async (stagedFs) => {
      await stagedFs.writeFile(path.join(projectDir, "assets", "Main", "Keep.xml"), "<corrupted/>")
      throw new Error("simulated write failure")
    }),
    /simulated write failure/,
  )
  assert.equal(await readFile(path.join(projectDir, "assets", "Main", "Keep.xml"), "utf8"), "<keep v='2'/>")
})

test("auth/host: publicAssets refreshes dynamically when dist/web/assets is rebuilt while Host is running", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "maker-public-assets-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const webDist = path.join(root, "web")
  const dataDir = path.join(root, "data")
  await mkdir(path.join(webDist, "assets"), { recursive: true })
  await mkdir(path.join(webDist, "viewer-runtime"), { recursive: true })
  await writeFile(path.join(webDist, "index.html"), "<!doctype html><html></html>")
  await writeFile(path.join(webDist, "viewer-runtime.html"), "<!doctype html><html></html>")
  await writeFile(path.join(webDist, "player-runtime.html"), "<!doctype html><html></html>")
  await writeFile(path.join(webDist, "assets", "initial-111.js"), "console.log('initial');")

  // Unit check on matcher directly.
  const matcher = await createPublicAssetMatcher(webDist, { refreshIntervalMs: 0 })
  assert.equal(await matcher("/assets/initial-111.js"), true)
  assert.equal(await matcher("/assets/rebuilt-222.js"), false)
  assert.equal(await matcher("/assets/../index.html"), false)
  assert.equal(await matcher("/assets/sub/nested.js"), false)
  assert.equal(await matcher("/viewer-runtime/fairygui.js"), true)

  await writeFile(path.join(webDist, "assets", "rebuilt-222.js"), "console.log('rebuilt');")
  assert.equal(await matcher("/assets/rebuilt-222.js"), true)

  // Live Host HTTP check simulating an opaque iframe (`Origin: null`) loading a newly built hashed chunk.
  const host = await startMakerHost({ port: 0, webDist, dataDir })
  t.after(() => host.close())

  const initialRes = await fetch(`${host.origin}/assets/initial-111.js`, { headers: { Origin: "null" } })
  assert.equal(initialRes.status, 200)
  assert.equal(initialRes.headers.get("access-control-allow-origin"), "*")

  await writeFile(path.join(webDist, "assets", "playerRuntime-NEW999.js"), "export const ok = true;")
  const rebuiltRes = await fetch(`${host.origin}/assets/playerRuntime-NEW999.js`, { headers: { Origin: "null" } })
  assert.equal(rebuiltRes.status, 200)
  assert.equal(rebuiltRes.headers.get("access-control-allow-origin"), "*")
  assert.equal(await rebuiltRes.text(), "export const ok = true;")

  // Non-existent asset or traversal remains protected (no anonymous CORS access).
  const missingRes = await fetch(`${host.origin}/assets/does-not-exist.js`, { headers: { Origin: "null" } })
  assert.equal(missingRes.status, 403)
  assert.equal(missingRes.headers.get("access-control-allow-origin"), null)
})

test("project-snapshot: resolves extensionless Spine atlasNames stems written by import_spine_bundle", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "maker-spine-snapshot-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const projectDir = path.join(root, "SpineDemo")
  await mkdir(projectDir, { recursive: true })
  const doc = new Document()
  doc.getRoot().setProjectId("SPINE001").setProjectType(ProjectType.LayaBox)
  const pkg = doc.createPackage("Common").setId("PKG00001")
  pkg.addResource(doc.createComponent("Host").setId("CMP00001").setExported(true).setSize(320, 320))
  const fairyPath = path.join(projectDir, "SpineDemo.fairy")
  await new NodeIO().writeProject(doc, fairyPath)

  const runtime = createNodeBackendRuntime({ allowedProjectRoots: [root] })
  const opened = await runtime.openSession({ projectPath: fairyPath })
  assert.equal(opened.ok, true)

  const pngBytes = Uint8Array.from(
    await sharp({ create: { width: 32, height: 32, channels: 4, background: { r: 255, g: 120, b: 180, alpha: 1 } } }).png().toBuffer(),
  )
  const skeletonJson = JSON.stringify({
    skeleton: { spine: "3.8.99", width: 64, height: 64, x: -32, y: 0 },
    bones: [{ name: "root" }],
    slots: [],
    skins: [{ name: "default", attachments: {} }],
    animations: { idle: {} },
  })
  const atlasText = `\nmascot.png\nsize: 32,32\nformat: RGBA8888\nfilter: Linear,Linear\nrepeat: none\nbody\n  rotate: false\n  xy: 0, 0\n  size: 32, 32\n  orig: 32, 32\n  offset: 0, 0\n  index: -1\n`

  const imported = await importSpineBundle({
    runtime,
    sessionId: opened.data.sessionId,
    expectedRevision: opened.data.revision,
    packageId: "PKG00001",
    name: "mascot",
    folderPath: "/spine/",
    skeletonFile: { name: "mascot.json", bytes: new TextEncoder().encode(skeletonJson) },
    atlasFile: { name: "mascot.atlas", bytes: new TextEncoder().encode(atlasText) },
    textureFiles: [{ name: "mascot.png", bytes: pngBytes }],
  })
  assert.equal(imported.ok, true, imported.ok ? "" : JSON.stringify(imported.error))

  const saved = await runtime.saveSession({ sessionId: opened.data.sessionId, expectedRevision: imported.revision })
  assert.equal(saved.ok, true)
  await runtime.closeSession({ sessionId: opened.data.sessionId })

  const snapshot = await createHostProjectSnapshot(projectDir)
  assert.equal(snapshot.fairyguiProjectId, "SPINE001")
  assert.ok(snapshot.readFile("assets/Common/spine/mascot.json"))
  assert.ok(snapshot.readFile("assets/Common/spine/mascot.atlas"))
  assert.ok(snapshot.readFile("assets/Common/spine/mascot.png"))
})
