import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { Document, ProjectType, parseJta, deriveMovieClipModelFromJta } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import { createNodeBackendRuntime } from "@openfairygui/backend/node"
import { publishNode } from "@openfairygui/functions/node"
import sharp from "sharp"

import {
  buildBitmapFont,
  importBitmapFont,
  inferCharFromGlyphFileName,
  parseBitmapFontFnt,
} from "../src/server/bitmap-font-assets"
import {
  buildMovieClipAsset,
  encodeJta,
  importMovieClipAsset,
} from "../src/server/movieclip-assets"
import {
  generateSfxAsset,
  importSoundAssets,
  probeSoundBytes,
  synthesizeSfxWav,
} from "../src/server/sound-assets"
import {
  importSpineBundle,
  parseSpineAtlasTextures,
  parseSpineSkeletonMetadata,
} from "../src/server/spine-assets"
import { startMakerHost } from "../src/server/index"

async function createTempFairyProject() {
  const root = await mkdtemp(path.join(tmpdir(), "maker-media-test-"))
  const projectDir = path.join(root, "project")
  await mkdir(projectDir, { recursive: true })
  const doc = new Document()
  doc.getRoot().setProjectId("MEDIA001").setProjectType(ProjectType.LayaBox)
  const pkg = doc.createPackage("Main").setId("PKG00001")
  const comp = doc.createComponent("Lobby").setId("CMP00001").setExported(true).setSize(640, 360)
  pkg.addResource(comp)
  const io = new NodeIO()
  const fairyPath = path.join(projectDir, "MediaTest.fairy")
  await io.writeProject(doc, fairyPath)
  return { root, projectDir, fairyPath, packageId: "PKG00001", componentId: "CMP00001" }
}

async function makeColoredPng(width: number, height: number, rgba: { r: number; g: number; b: number; alpha: number }) {
  return Uint8Array.from(
    await sharp({
      create: { width, height, channels: 4, background: rgba },
    }).png().toBuffer(),
  )
}

function makeDigitSvg(label: string, color = "#fbbf24") {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect x="10" y="8" width="44" height="48" rx="10" fill="${color}" stroke="#78350f" stroke-width="4"/><circle cx="32" cy="32" r="${10 + (label.charCodeAt(0) % 7)}" fill="#fef3c7"/></svg>`
}

test("sound: synthesizeSfxWav produces valid WAV and importSoundAssets validates formats & deduplication", async (t) => {
  const { root, fairyPath, packageId } = await createTempFairyProject()
  t.after(() => rm(root, { recursive: true, force: true }))

  const wavClick = synthesizeSfxWav({ preset: "click" })
  const probed = probeSoundBytes(wavClick.wavBytes, ".wav")
  assert.ok(probed)
  assert.equal(probed.format, "wav")
  assert.equal(probed.sampleRate, 22_050)
  assert.equal(probed.channels, 1)
  assert.equal(probed.bitsPerSample, 16)
  assert.ok((probed.durationMs ?? 0) >= 60 && (probed.durationMs ?? 0) <= 150)

  const runtime = createNodeBackendRuntime({ allowedProjectRoots: [root] })
  const opened = await runtime.openSession({ projectPath: fairyPath })
  assert.equal(opened.ok, true)
  const sessionId = opened.data.sessionId

  // Synthesize preset directly into session.
  const generated = await generateSfxAsset({
    runtime,
    sessionId,
    expectedRevision: opened.data.revision,
    packageId,
    preset: "reward",
    name: "sfx_reward.wav",
  })
  assert.equal(generated.ok, true)
  if (!generated.ok) return
  assert.equal(generated.result.action, "added")
  assert.equal(generated.result.format, "wav")
  assert.match(generated.result.uiUrl, /^ui:\/\/PKG00001/)

  // Write local WAV + fake OGG + invalid file to test import & rejection.
  const localWavPath = path.join(root, "btn_click.wav")
  await writeFile(localWavPath, wavClick.wavBytes)
  const localOggPath = path.join(root, "ui_whoosh.ogg")
  // Valid minimal RFC 3533 Ogg page header (27 bytes) + 1-segment Vorbis identification header (30 bytes).
  const oggFixture = new Uint8Array(27 + 1 + 30)
  oggFixture.set([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02], 0)
  oggFixture[26] = 1
  oggFixture[27] = 30
  oggFixture[28] = 0x01
  oggFixture.set([0x76, 0x6f, 0x72, 0x62, 0x69, 0x73], 29)
  oggFixture[39] = 2 // stereo
  new DataView(oggFixture.buffer).setUint32(40, 48_000, true)
  await writeFile(localOggPath, oggFixture)
  const invalidPath = path.join(root, "corrupt.wav")
  await writeFile(invalidPath, Buffer.from("NOT_A_WAV_FILE_CONTENT"))

  const imported = await importSoundAssets({
    runtime,
    sessionId,
    expectedRevision: generated.revision,
    packageId,
    items: [
      { filePath: localWavPath },
      { filePath: localOggPath },
    ],
  })
  assert.equal(imported.ok, true)
  if (!imported.ok) return
  assert.equal(imported.results.length, 2)
  assert.equal(imported.results[0]!.format, "wav")
  assert.equal(imported.results[1]!.format, "ogg")

  // Reuse-exact deduplicates identical WAV bytes without mutating revision.
  const reused = await importSoundAssets({
    runtime,
    sessionId,
    expectedRevision: imported.revision,
    packageId,
    items: [{ filePath: localWavPath, name: "btn_click_copy.wav", conflictPolicy: "reuse-exact" }],
  })
  assert.equal(reused.ok, true)
  if (!reused.ok) return
  assert.equal(reused.revision, imported.revision)
  assert.equal(reused.results[0]!.action, "reused")
  assert.equal(reused.results[0]!.resourceId, imported.results[0]!.resourceId)

  // Corrupt audio is rejected cleanly.
  const rejected = await importSoundAssets({
    runtime,
    sessionId,
    expectedRevision: reused.revision,
    packageId,
    items: [{ filePath: invalidPath }],
  })
  assert.equal(rejected.ok, false)

  // Session remains structurally valid and saves cleanly.
  const validation = runtime.validateSession({ sessionId })
  assert.equal(validation.ok, true)
  assert.equal(validation.data.status, "valid")
  assert.deepEqual(validation.data.diagnostics.filter((d) => d.severity === "error"), [])
})

test("bitmapFont: buildBitmapFont (SVG + loose PNGs + spriteSheet) and importBitmapFont publish cleanly", async (t) => {
  const { root, fairyPath, packageId } = await createTempFairyProject()
  t.after(() => rm(root, { recursive: true, force: true }))

  assert.equal(inferCharFromGlyphFileName("0.png"), "0")
  assert.equal(inferCharFromGlyphFileName("num_plus.png"), "+")
  assert.equal(inferCharFromGlyphFileName("gold_9.png"), "9")
  assert.equal(inferCharFromGlyphFileName("u0025.png"), "%")

  const runtime = createNodeBackendRuntime({ allowedProjectRoots: [root] })
  const opened = await runtime.openSession({ projectPath: fairyPath })
  assert.equal(opened.ok, true)
  const sessionId = opened.data.sessionId

  // 1. Build from SVG glyphs (0..3 + '+').
  const builtSvg = await buildBitmapFont({
    runtime,
    sessionId,
    expectedRevision: opened.data.revision,
    packageId,
    name: "num_gold",
    glyphSize: 48,
    glyphs: [
      { char: "0", svg: makeDigitSvg("0") },
      { char: "1", svg: makeDigitSvg("1") },
      { char: "2", svg: makeDigitSvg("2") },
      { char: "+", svg: makeDigitSvg("+") },
    ],
  })
  assert.equal(builtSvg.ok, true)
  if (!builtSvg.ok) return
  assert.equal(builtSvg.glyphCount, 4)
  assert.equal(builtSvg.tint, false)
  assert.equal(builtSvg.autoScale, true)
  assert.ok(builtSvg.atlasResourceId)
  assert.match(builtSvg.uiUrl, /^ui:\/\/PKG00001/)

  // Verify the written `.fnt` parses cleanly.
  const fntRead = runtime.readResourceBytes({
    sessionId,
    expectedRevision: builtSvg.revision,
    selector: { packageId, resourceId: builtSvg.fontResourceId },
  })
  assert.equal(fntRead.ok, true)
  const parsedFnt = parseBitmapFontFnt(new TextDecoder().decode(fntRead.data.sourceBytes))
  assert.equal(parsedFnt.glyphs.length, 4)
  assert.equal(parsedFnt.hasFace, true)
  assert.equal(parsedFnt.colored, false)

  // 2. Build from a 2x2 opaque white-background Sprite Sheet with background removal.
  const cellA = await makeColoredPng(24, 24, { r: 239, g: 68, b: 68, alpha: 1 })
  const cellB = await makeColoredPng(24, 24, { r: 34, g: 197, b: 94, alpha: 1 })
  const sheetBuf = await sharp({
    create: { width: 128, height: 64, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
  })
    .composite([
      { input: Buffer.from(cellA), left: 20, top: 20 },
      { input: Buffer.from(cellB), left: 84, top: 20 },
    ])
    .png()
    .toBuffer()
  const sheetPath = path.join(root, "digits_sheet.png")
  await writeFile(sheetPath, sheetBuf)

  const builtSheet = await buildBitmapFont({
    runtime,
    sessionId,
    expectedRevision: builtSvg.revision,
    packageId,
    name: "num_sheet",
    spriteSheet: {
      filePath: sheetPath,
      characters: "89",
      columns: 2,
      rows: 1,
      removeBackground: true,
    },
  })
  assert.equal(builtSheet.ok, true)
  if (!builtSheet.ok) return
  assert.equal(builtSheet.glyphCount, 2)
  assert.equal(builtSheet.characters, "89")

  // 3. Import an existing BMFont `.fnt` + `.png` from disk.
  const extAtlasPath = path.join(root, "bm_score.png")
  await writeFile(extAtlasPath, await makeColoredPng(64, 32, { r: 56, g: 189, b: 248, alpha: 1 }))
  const extFntPath = path.join(root, "bm_score.fnt")
  await writeFile(
    extFntPath,
    [
      'info face="bm_score" size=32 resizable=true colored=false',
      "common lineHeight=32 scaleW=64 scaleH=32 pages=1",
      'page id=0 file="bm_score.png"',
      "chars count=2",
      "char id=48 x=0 y=0 width=28 height=32 xoffset=0 yoffset=0 xadvance=30 page=0 chnl=15",
      "char id=49 x=30 y=0 width=28 height=32 xoffset=0 yoffset=0 xadvance=30 page=0 chnl=15",
    ].join("\n"),
  )
  const importedBm = await importBitmapFont({
    runtime,
    sessionId,
    expectedRevision: builtSheet.revision,
    packageId,
    fntPath: extFntPath,
  })
  assert.equal(importedBm.ok, true)
  if (!importedBm.ok) return
  assert.equal(importedBm.glyphCount, 2)

  // Save and publish via @openfairygui/functions to ensure published `.fui` succeeds cleanly.
  const validation = runtime.validateSession({ sessionId })
  assert.equal(validation.ok, true)
  assert.equal(validation.data.status, "valid")
  assert.deepEqual(validation.data.diagnostics.filter((d) => d.severity === "error"), [])
  const saved = await runtime.saveSession({ sessionId, expectedRevision: importedBm.revision })
  assert.equal(saved.ok, true)

  const io = new NodeIO()
  const doc = await io.readProject(fairyPath, { hydrateResourceBytes: true })
  const outDir = path.join(root, "published-fonts")
  const pubResult = await publishNode({
    document: doc,
    output: outDir,
    compressed: true,
    assetsPath: path.join(path.dirname(fairyPath), "assets"),
    codeGeneration: false,
  })
  assert.ok(pubResult.files.some((f) => f.path.endsWith(".fui")))
})

test("movieClip: encodeJta round-trips via parseJta, deduplicates frames, and SVG/sequence/sheet import publishes cleanly", async (t) => {
  const { root, fairyPath, packageId } = await createTempFairyProject()
  t.after(() => rm(root, { recursive: true, force: true }))

  // 1. Direct encodeJta -> parseJta round-trip + texture dedup check.
  const redPng = await makeColoredPng(32, 32, { r: 244, g: 63, b: 94, alpha: 1 })
  const bluePng = await makeColoredPng(32, 32, { r: 59, g: 130, b: 246, alpha: 1 })
  const encoded = encodeJta({
    fps: 12,
    boundsWidth: 64,
    boundsHeight: 64,
    swing: true,
    repeatDelay: 2,
    frames: [
      { delay: 0, rectX: 16, rectY: 16, rectWidth: 32, rectHeight: 32, pngBytes: redPng },
      { delay: 1, rectX: 16, rectY: 16, rectWidth: 32, rectHeight: 32, pngBytes: bluePng },
      { delay: 0, rectX: 16, rectY: 16, rectWidth: 32, rectHeight: 32, pngBytes: redPng }, // duplicate texture
    ],
  })
  assert.equal(encoded.uniqueTextureCount, 2)
  const reparsed = parseJta(encoded.jtaBytes)
  assert.equal(reparsed.version, 102)
  assert.equal(reparsed.fps, 12)
  assert.equal(reparsed.swing, true)
  assert.equal(reparsed.boundsWidth, 64)
  assert.equal(reparsed.boundsHeight, 64)
  assert.equal(reparsed.frames.length, 3)
  assert.equal(reparsed.textures.length, 2)
  assert.equal(reparsed.frames[0]!.textureIndex, reparsed.frames[2]!.textureIndex)
  const derived = deriveMovieClipModelFromJta(encoded.jtaBytes)
  assert.equal(derived.frames.length, 3)

  const runtime = createNodeBackendRuntime({ allowedProjectRoots: [root] })
  const opened = await runtime.openSession({ projectPath: fairyPath })
  assert.equal(opened.ok, true)
  const sessionId = opened.data.sessionId

  // 2. Build MovieClip from multi-frame SVGs.
  const builtSvgMc = await buildMovieClipAsset({
    runtime,
    sessionId,
    expectedRevision: opened.data.revision,
    packageId,
    name: "fx_sparkle",
    width: 64,
    height: 64,
    fps: 10,
    swing: true,
    svgFrames: [
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="10" fill="#fde047"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="20" fill="#facc15"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="28" fill="#eab308"/></svg>',
    ],
  })
  assert.equal(builtSvgMc.ok, true)
  if (!builtSvgMc.ok) return
  assert.equal(builtSvgMc.frameCount, 3)
  assert.equal(builtSvgMc.uniqueTextureCount, 3)
  assert.equal(builtSvgMc.swing, true)

  // 3. Import existing `.jta` from disk.
  const jtaDiskPath = path.join(root, "fx_pulse.jta")
  await writeFile(jtaDiskPath, encoded.jtaBytes)
  const importedJta = await importMovieClipAsset({
    runtime,
    sessionId,
    expectedRevision: builtSvgMc.revision,
    packageId,
    jtaPath: jtaDiskPath,
  })
  assert.equal(importedJta.ok, true)
  if (!importedJta.ok) return
  assert.equal(importedJta.frameCount, 3)
  assert.equal(importedJta.uniqueTextureCount, 2)

  // 4. Import sequence PNGs from disk (testing natural sort fx_2 vs fx_10).
  const f1 = path.join(root, "coin_1.png")
  const f2 = path.join(root, "coin_2.png")
  const f10 = path.join(root, "coin_10.png")
  await writeFile(f1, redPng)
  await writeFile(f2, bluePng)
  await writeFile(f10, redPng)
  const importedSeq = await importMovieClipAsset({
    runtime,
    sessionId,
    expectedRevision: importedJta.revision,
    packageId,
    framePaths: [f10, f1, f2],
    fps: 15,
  })
  assert.equal(importedSeq.ok, true)
  if (!importedSeq.ok) return
  assert.equal(importedSeq.name, "coin")
  assert.equal(importedSeq.frameCount, 3)
  assert.equal(importedSeq.uniqueTextureCount, 2)

  // Validate, save, and publish through @openfairygui/functions.
  const validation = runtime.validateSession({ sessionId })
  assert.equal(validation.ok, true)
  assert.equal(validation.data.status, "valid")
  assert.deepEqual(validation.data.diagnostics.filter((d) => d.severity === "error"), [])
  const saved = await runtime.saveSession({ sessionId, expectedRevision: importedSeq.revision })
  assert.equal(saved.ok, true)

  const io = new NodeIO()
  const doc = await io.readProject(fairyPath, { hydrateResourceBytes: true })
  const outDir = path.join(root, "published-mc")
  const pubResult = await publishNode({
    document: doc,
    output: outDir,
    compressed: true,
    assetsPath: path.join(path.dirname(fairyPath), "assets"),
    codeGeneration: false,
  })
  assert.ok(pubResult.files.some((f) => f.path.endsWith(".fui")))
})

test("MCP server exposes Phase 2 external media tools end-to-end", async (t) => {
  const { root, fairyPath, packageId } = await createTempFairyProject()
  const dataDir = path.join(root, "data")
  const token = "media-mcp-smoke-token-24chars"
  const runtime = createNodeBackendRuntime({ allowedProjectRoots: [root] })
  const host = await startMakerHost({ port: 0, token, dataDir, runtime })
  t.after(async () => {
    await host.close()
    await rm(root, { recursive: true, force: true })
  })

  const initRes = await fetch(`${host.origin}/mcp`, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
    }),
  })
  assert.equal(initRes.status, 200)
  const mcpSessionId = initRes.headers.get("mcp-session-id")!
  assert.ok(mcpSessionId)

  const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
    const res = await fetch(`${host.origin}/mcp`, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Mcp-Session-Id": mcpSessionId,
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    })
    assert.equal(res.status, 200)
    const body = await res.json() as { result?: { isError?: boolean; content: Array<{ type: string; text?: string }> } }
    assert.ok(body.result && !body.result.isError, `${name} failed: ${JSON.stringify(body)}`)
    const text = body.result.content.find((c) => c.type === "text")?.text
    return text ? JSON.parse(text) : null
  }

  const opened = await runtime.openSession({ projectPath: fairyPath })
  assert.equal(opened.ok, true)

  const sfx = await callTool(2, "generate_sfx_asset", {
    sessionId: opened.data.sessionId,
    expectedRevision: opened.data.revision,
    packageId,
    preset: "click",
  })
  assert.equal(sfx.ok, true)
  assert.match(sfx.result.uiUrl, /^ui:\/\/PKG00001/)

  const font = await callTool(3, "build_bitmap_font", {
    sessionId: opened.data.sessionId,
    expectedRevision: sfx.revision,
    packageId,
    name: "hud_num",
    glyphs: [
      { char: "0", svg: makeDigitSvg("0") },
      { char: "1", svg: makeDigitSvg("1") },
    ],
  })
  assert.equal(font.ok, true)
  assert.equal(font.glyphCount, 2)

  const mc = await callTool(4, "build_movieclip_asset", {
    sessionId: opened.data.sessionId,
    expectedRevision: font.revision,
    packageId,
    name: "fx_ring",
    width: 48,
    height: 48,
    svgFrames: [
      '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><circle cx="24" cy="24" r="10" fill="none" stroke="#38bdf8" stroke-width="4"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><circle cx="24" cy="24" r="18" fill="none" stroke="#38bdf8" stroke-width="3"/></svg>',
    ],
  })
  assert.equal(mc.ok, true)
  assert.equal(mc.frameCount, 2)

  // Test import_spine_bundle via MCP.
  const spineDir = path.join(root, "mcp-spine")
  await mkdir(spineDir, { recursive: true })
  const skelPath = path.join(spineDir, "hero.json")
  await writeFile(skelPath, JSON.stringify({
    skeleton: { spine: "4.1.24", x: -120, y: -10, width: 240, height: 320 },
    bones: [{ name: "root" }],
    skins: [{ name: "default" }, { name: "gold_armor" }],
    animations: { idle: {}, attack: {}, victory: {} },
  }))
  await writeFile(path.join(spineDir, "hero.atlas"), [
    "",
    "hero.png",
    "size: 64,64",
    "format: RGBA8888",
    "filter: Linear,Linear",
    "repeat: none",
  ].join("\n"))
  await writeFile(path.join(spineDir, "hero.png"), await makeColoredPng(64, 64, { r: 56, g: 189, b: 248, alpha: 1 }))

  const spine = await callTool(5, "import_spine_bundle", {
    sessionId: opened.data.sessionId,
    expectedRevision: mc.revision,
    packageId,
    skeletonPath: skelPath,
  })
  assert.equal(spine.ok, true)
  assert.equal(spine.spineVersion, "4.1.24")
  assert.deepEqual(spine.animations, ["idle", "attack", "victory"])
  assert.deepEqual(spine.skins, ["default", "gold_armor"])
  assert.equal(spine.width, 240)
  assert.equal(spine.height, 320)
  assert.equal(spine.requireIds.length, 2)
})

test("spine: parses JSON/skel metadata, rejects missing textures, wires GLoader3D and publishes companion files", async (t) => {
  const { root, fairyPath, packageId, componentId } = await createTempFairyProject()
  t.after(() => rm(root, { recursive: true, force: true }))

  // Atlas multi-page parser check.
  const pages = parseSpineAtlasTextures([
    "knight.png",
    "size: 512,512",
    "format: RGBA8888",
    "",
    "knight2.png",
    "size: 256,256",
    "format: RGBA8888",
  ].join("\n"))
  assert.deepEqual(pages, ["knight.png", "knight2.png"])

  // Binary `.skel` 4.x header parser check (8-byte hash + varint string "4.2.33" + float32 x/y/w/h).
  const verStr = "4.2.33"
  const skelBuf = Buffer.alloc(8 + 1 + verStr.length + 16)
  skelBuf.writeUInt8(verStr.length + 1, 8)
  skelBuf.write(verStr, 9, "utf8")
  const floatOff = 9 + verStr.length
  skelBuf.writeFloatBE(-100, floatOff)
  skelBuf.writeFloatBE(0, floatOff + 4)
  skelBuf.writeFloatBE(200, floatOff + 8)
  skelBuf.writeFloatBE(300, floatOff + 12)
  const skelMeta = parseSpineSkeletonMetadata("boss.skel", Uint8Array.from(skelBuf))
  assert.equal(skelMeta.format, "skel")
  assert.equal(skelMeta.spineVersion, "4.2.33")
  assert.equal(skelMeta.width, 200)
  assert.equal(skelMeta.height, 300)
  assert.equal(skelMeta.anchorX, 100)
  assert.equal(skelMeta.anchorY, 300)

  const runtime = createNodeBackendRuntime({ allowedProjectRoots: [root] })
  const opened = await runtime.openSession({ projectPath: fairyPath })
  assert.equal(opened.ok, true)
  const sessionId = opened.data.sessionId

  // Incomplete bundle (missing knight2.png) must fail cleanly without mutating session.
  const bundleDir = path.join(root, "knight-bundle")
  await mkdir(bundleDir, { recursive: true })
  const jsonPath = path.join(bundleDir, "knight.json")
  await writeFile(jsonPath, JSON.stringify({
    skeleton: { spine: "3.8.99", x: -90, y: -20, width: 180, height: 260 },
    bones: [{ name: "root" }],
    skins: { default: {}, dark: {} },
    animations: { stand: {}, run: {} },
  }))
  await writeFile(path.join(bundleDir, "knight.atlas.txt"), [
    "knight.png",
    "size: 64,64",
    "format: RGBA8888",
    "",
    "knight2.png",
    "size: 32,32",
    "format: RGBA8888",
  ].join("\n"))
  await writeFile(path.join(bundleDir, "knight.png"), await makeColoredPng(64, 64, { r: 234, g: 179, b: 8, alpha: 1 }))

  const missingResult = await importSpineBundle({
    runtime,
    sessionId,
    expectedRevision: opened.data.revision,
    packageId,
    skeletonPath: jsonPath,
  })
  assert.equal(missingResult.ok, false)
  if (!missingResult.ok) {
    assert.equal(missingResult.error.code, "spine_textures_missing")
    assert.match(missingResult.error.message, /knight2\.png/)
  }

  // Add missing knight2.png and import cleanly.
  await writeFile(path.join(bundleDir, "knight2.png"), await makeColoredPng(32, 32, { r: 168, g: 85, b: 247, alpha: 1 }))
  const imported = await importSpineBundle({
    runtime,
    sessionId,
    expectedRevision: opened.data.revision,
    packageId,
    skeletonPath: jsonPath,
  })
  assert.equal(imported.ok, true)
  if (!imported.ok) return
  assert.equal(imported.spineVersion, "3.8.99")
  assert.deepEqual(imported.animations, ["stand", "run"])
  assert.deepEqual(imported.skins, ["default", "dark"])
  assert.equal(imported.textureResources.length, 2)
  assert.equal(imported.requireIds.length, 3) // atlas + 2 pngs

  // Attach a GLoader3D node referencing the imported Spine asset.
  const attached = await runtime.applyTransaction({
    sessionId,
    expectedRevision: imported.revision,
    operations: [{
      kind: "attachDisplayNode",
      selector: { packageId, componentResourceId: componentId },
      atIndex: 0,
      node: {
        kind: "loader3D",
        id: "n0",
        name: "hero_spine",
        group: "",
        position: { x: 100, y: 40 },
        size: { width: 180, height: 260 },
        aspect: false,
        minSize: { width: 0, height: 0 },
        maxSize: { width: 0, height: 0 },
        scale: { x: 1, y: 1 },
        skew: { x: 0, y: 0 },
        pivot: { x: 0, y: 0 },
        pivotAsAnchor: false,
        rotation: 0,
        alpha: 1,
        visible: true,
        touchable: true,
        grayed: false,
        locked: false,
        blendMode: "normal",
        filter: "",
        filterData: "",
        tooltips: "",
        customData: "",
        relations: [],
        gears: [],
        url: imported.uiUrl,
        fill: 0,
        shrinkOnly: false,
        autoSize: false,
        align: 1,
        vAlign: 2,
        animationName: "stand",
        skinName: "dark",
        playing: true,
        frame: 0,
        loop: true,
        color: "#ffffff",
        clearOnPublish: false,
      },
    }],
  })
  assert.equal(attached.ok, true)
  if (!attached.ok) return

  const validation = runtime.validateSession({ sessionId })
  assert.equal(validation.ok, true)
  assert.equal(validation.data.status, "valid")
  assert.deepEqual(validation.data.diagnostics.filter((d) => d.severity === "error"), [])

  const saved = await runtime.saveSession({ sessionId, expectedRevision: attached.data.revision })
  assert.equal(saved.ok, true)

  const io = new NodeIO()
  const doc = await io.readProject(fairyPath, { hydrateResourceBytes: true })
  const outDir = path.join(root, "published-spine")
  const pubResult = await publishNode({
    document: doc,
    output: outDir,
    compressed: true,
    assetsPath: path.join(path.dirname(fairyPath), "assets"),
    codeGeneration: false,
  })
  const outNames = pubResult.files.map((f) => path.basename(f.path))
  assert.ok(outNames.some((n) => n.endsWith(".fui")))
  assert.ok(outNames.some((n) => n.endsWith(".json")), `Expected published Spine json in ${outNames.join(", ")}`)
  assert.ok(outNames.some((n) => n.endsWith(".atlas")), `Expected published Spine atlas in ${outNames.join(", ")}`)
  assert.ok(outNames.filter((n) => n.endsWith(".png")).length >= 2, `Expected published Spine textures in ${outNames.join(", ")}`)
})

test("desktop: host.desktop.importMediaFiles routes WAV, BMFont .fnt, .jta, and Spine bundle in one pass", async (t) => {
  const { root, projectDir, packageId } = await createTempFairyProject()
  const dataDir = path.join(root, "data")
  const token = "desktop-media-import-token-24"
  const runtime = createNodeBackendRuntime({ allowedProjectRoots: [root] })
  const host = await startMakerHost({ port: 0, token, dataDir, runtime, desktopMode: true })
  t.after(async () => {
    await host.close()
    await rm(root, { recursive: true, force: true })
  })

  const opened = await host.desktop.openProject(projectDir)
  const sampleDir = path.join(root, "drop-media")
  await mkdir(sampleDir, { recursive: true })

  // 1. WAV
  const wavPath = path.join(sampleDir, "ui_tap.wav")
  await writeFile(wavPath, synthesizeSfxWav({ preset: "click" }).wavBytes)

  // 2. BMFont
  await writeFile(path.join(sampleDir, "score.png"), await makeColoredPng(64, 32, { r: 251, g: 191, b: 36, alpha: 1 }))
  const fntPath = path.join(sampleDir, "score.fnt")
  await writeFile(fntPath, [
    'info face="score" size=32 resizable=true colored=false',
    "common lineHeight=32 scaleW=64 scaleH=32 pages=1",
    'page id=0 file="score.png"',
    "chars count=1",
    "char id=48 x=0 y=0 width=24 height=32 xoffset=0 yoffset=0 xadvance=26 page=0 chnl=15",
  ].join("\n"))

  // 3. JTA
  const red = await makeColoredPng(24, 24, { r: 239, g: 68, b: 68, alpha: 1 })
  const jtaPath = path.join(sampleDir, "spark.jta")
  await writeFile(jtaPath, encodeJta({
    fps: 12,
    boundsWidth: 24,
    boundsHeight: 24,
    frames: [{ rectX: 0, rectY: 0, rectWidth: 24, rectHeight: 24, pngBytes: red }],
  }).jtaBytes)

  // 4. Spine
  const skelPath = path.join(sampleDir, "pet.json")
  await writeFile(skelPath, JSON.stringify({
    skeleton: { spine: "4.1.0", x: -40, y: 0, width: 80, height: 100 },
    bones: [{ name: "root" }],
    skins: [{ name: "default" }],
    animations: { idle: {} },
  }))
  await writeFile(path.join(sampleDir, "pet.atlas"), "pet.png\nsize: 32,32\nformat: RGBA8888\n")
  await writeFile(path.join(sampleDir, "pet.png"), await makeColoredPng(32, 32, { r: 34, g: 197, b: 94, alpha: 1 }))

  const res = await host.desktop.importMediaFiles({
    sessionId: opened.session.sessionId,
    expectedRevision: opened.session.revision,
    packageId,
    filePaths: [wavPath, fntPath, jtaPath, skelPath],
  })
  assert.equal(res.ok, true, `Unexpected errors: ${JSON.stringify(res.errors)}`)
  assert.equal(res.imported.length, 4)
  assert.deepEqual(res.imported.map((item) => item.kind).sort(), ["font", "movieClip", "sound", "spine"])
  assert.ok(res.summary)
})
