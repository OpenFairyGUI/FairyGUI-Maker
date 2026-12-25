import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { initializeCanvas, writePsdBuffer, type Layer, type Psd } from "ag-psd"
import sharp from "sharp"

import { parseMakerImportBundleV1 } from "../../src/design-import/bundle"
import type { ImportImage, ImportNode, ImportText } from "../../src/design-import/model"
import { DesignPluginHost } from "../../src/design-plugins/host"
import { designHandoffMetaV1Schema } from "../../src/design-plugins/protocol"
import { DesignPluginRegistry } from "../../src/design-plugins/registry"
import { parseLayerNamingTags } from "../../src/design-plugins/psd/naming-tags"

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/design-import")

initializeCanvas(
  () => { throw new Error("Canvas access is unavailable") },
  (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as ImageData,
)

function solidImageData(width: number, height: number, r: number, g: number, b: number, a = 255) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r
    data[i + 1] = g
    data[i + 2] = b
    data[i + 3] = a
  }
  return { width, height, data }
}

function grayscaleMaskImageData(width: number, height: number, predicate: (x: number, y: number) => number) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const v = predicate(x, y)
      const off = (y * width + x) * 4
      data[off] = v
      data[off + 1] = v
      data[off + 2] = v
      data[off + 3] = 255
    }
  }
  return { width, height, data }
}

async function readAllFiles(dir: string): Promise<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {}
  const visit = async (current: string, prefix: string) => {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) await visit(full, rel)
      else if (entry.isFile()) {
        const buf = await readFile(full)
        out[rel] = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      }
    }
  }
  await visit(dir, "")
  return out
}

async function decodeRgba(pngBytes: Uint8Array) {
  const { data, info } = await sharp(pngBytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height }
}

function pixelAt(img: { data: Buffer; width: number }, x: number, y: number): [number, number, number, number] {
  const off = (y * img.width + x) * 4
  return [img.data[off]!, img.data[off + 1]!, img.data[off + 2]!, img.data[off + 3]!]
}

function findImageNodes(nodes: ImportNode[]): ImportImage[] {
  const out: ImportImage[] = []
  for (const n of nodes) {
    if (n.kind === "image") out.push(n)
    else if (n.kind === "frame") out.push(...findImageNodes(n.children))
  }
  return out
}

function findTextNodes(nodes: ImportNode[]): ImportText[] {
  const out: ImportText[] = []
  for (const n of nodes) {
    if (n.kind === "text") out.push(n)
    else if (n.kind === "frame") out.push(...findTextNodes(n.children))
  }
  return out
}

test("parseLayerNamingTags recognizes @merge, @ignore, @9, @raster and strips tags cleanly", () => {
  const parsed = parseLayerNamingTags("主按钮光效 @merge @9", true)
  assert.equal(parsed.merge, true)
  assert.equal(parsed.scale9, true)
  assert.equal(parsed.ignore, false)
  assert.equal(parsed.cleanName, "主按钮光效")

  const ignored = parseLayerNamingTags("[参考标注] @ignore", true)
  assert.equal(ignored.ignore, true)

  const disabled = parseLayerNamingTags("按钮 @merge @ignore", false)
  assert.equal(disabled.merge, false)
  assert.equal(disabled.ignore, false)
})

test("Phase B PSD compositor renders pixel masks, Skia vector masks, clipping chains + clipped adjustments", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-psd-phaseb-mask-"))
  const dataDir = path.join(tempRoot, "data")
  const psdPath = path.join(tempRoot, "masks-and-clipping.psd")
  const outDir = path.join(tempRoot, "out")
  await mkdir(outDir, { recursive: true })

  // Build a genuine binary PSD covering:
  // 1) Red 60x60 square with raster mask revealing only the right half (x >= 30)
  // 2) Green 60x60 square clipped by a Skia vector mask covering inner 30x30 rect
  // 3) Clipping chain: 50x50 base + larger 80x80 blue overlay + clipped invert adjustment -> yellow 50x50!
  const psdDoc: Psd = {
    width: 300,
    height: 120,
    children: [
      {
        id: 10,
        name: "MaskedRed",
        left: 10,
        top: 10,
        right: 70,
        bottom: 70,
        imageData: solidImageData(60, 60, 240, 20, 20, 255),
        mask: {
          left: 10,
          top: 10,
          right: 70,
          bottom: 70,
          defaultColor: 0,
          imageData: grayscaleMaskImageData(60, 60, (x) => (x >= 30 ? 255 : 0)),
        },
      },
      {
        id: 20,
        name: "VectorMaskedGreen",
        left: 90,
        top: 10,
        right: 150,
        bottom: 70,
        imageData: solidImageData(60, 60, 20, 220, 40, 255),
        vectorMask: {
          paths: [
            {
              open: false,
              fillRule: "non-zero",
              knots: [
                { linked: true, points: [105, 25, 105, 25, 105, 25] },
                { linked: true, points: [135, 25, 135, 25, 135, 25] },
                { linked: true, points: [135, 55, 135, 55, 135, 55] },
                { linked: true, points: [105, 55, 105, 55, 105, 55] },
              ],
            },
          ],
        },
      },
      {
        id: 30,
        name: "ClipBase",
        left: 180,
        top: 20,
        right: 230,
        bottom: 70,
        imageData: solidImageData(50, 50, 255, 255, 255, 255),
      },
      {
        id: 31,
        name: "ClippedBlue",
        left: 165,
        top: 5,
        right: 245,
        bottom: 85,
        clipping: true,
        imageData: solidImageData(80, 80, 0, 0, 255, 255),
      },
      {
        id: 32,
        name: "ClippedInvert",
        clipping: true,
        adjustment: { type: "invert" },
      },
    ],
  }

  await writeFile(psdPath, writePsdBuffer(psdDoc, { noBackground: true }))

  const registry = new DesignPluginRegistry({ dataDir })
  await registry.init()
  const host = new DesignPluginHost(registry)

  try {
    const health = await host.health("maker.builtin.psd")
    assert.equal(health.ready, true)
    assert.match(health.details ?? "", /@resvg\/resvg-js/)

    await host.extract({
      handoffId: "ho_phaseb_mask",
      source: { kind: "file", path: psdPath },
      outDir,
      selection: {
        boardIds: ["psd:document"],
        mergeNodeIds: [],
        ignoreNodeIds: [],
        rasterizeNodeIds: [],
        cropFromReferenceNodeIds: [],
      },
      options: { pixelRatio: 1, autoTrim: true, detectScale9: true, respectNamingTags: true },
    })

    const bundle = await parseMakerImportBundleV1(await readAllFiles(path.join(outDir, "bundle")))
    const meta = designHandoffMetaV1Schema.parse(JSON.parse(await readFile(path.join(outDir, "handoff-meta.json"), "utf-8")))
    const images = findImageNodes(bundle.document.pages[0]!.roots)

    // 1. MaskedRed was auto-trimmed to 30x60 at x=40 (original left=10 + 30px masked out)!
    const maskedRed = images.find((i) => i.name === "MaskedRed")
    assert.ok(maskedRed)
    assert.equal(maskedRed.width, 30)
    assert.equal(maskedRed.height, 60)
    assert.equal(maskedRed.x, 40)
    assert.equal(meta.nodesMeta[maskedRed.id]?.fidelity, "composited")
    const redPx = await decodeRgba(maskedRed.bytes)
    assert.ok(pixelAt(redPx, 15, 30)[0] > 220)

    // 2. VectorMaskedGreen was clipped by Skia vector mask & auto-trimmed to 30x30 at (105, 25)!
    const vecGreen = images.find((i) => i.name === "VectorMaskedGreen")
    assert.ok(vecGreen)
    assert.equal(vecGreen.width, 30)
    assert.equal(vecGreen.height, 30)
    assert.equal(vecGreen.x, 105)
    assert.equal(vecGreen.y, 25)
    assert.equal(meta.nodesMeta[vecGreen.id]?.fidelity, "composited")

    // 3. ClipBase + ClippedBlue + ClippedInvert merged into ONE 50x50 yellow slice!
    const clipBase = images.find((i) => i.name === "ClipBase")
    assert.ok(clipBase)
    assert.equal(images.find((i) => i.name === "ClippedBlue"), undefined, "clipped sibling must be folded into base")
    assert.equal(clipBase.width, 50)
    assert.equal(clipBase.height, 50)
    const clipPx = await decodeRgba(clipBase.bytes)
    const [r, g, b, a] = pixelAt(clipPx, 25, 25)
    assert.ok(r > 240 && g > 240 && b < 15 && a === 255, `Expected inverted blue -> yellow, got rgba(${r},${g},${b},${a})`)
  } finally {
    host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("Phase B PSD compositor renders hollow glowing frame (fillOpacity=0), 6 Layer Effects, dual-track Art Text, @merge/@ignore, and Tier 3 Bevel warning", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-psd-phaseb-fx-"))
  const dataDir = path.join(tempRoot, "data")
  const psdPath = path.join(tempRoot, "effects-and-text.psd")
  const outDir = path.join(tempRoot, "out")
  await mkdir(outDir, { recursive: true })

  const hollowFrameLayer: Layer = {
    id: 101,
    name: "HollowGlowFrame",
    left: 30,
    top: 30,
    right: 90,
    bottom: 90,
    opacity: 1,
    fillOpacity: 0,
    imageData: solidImageData(60, 60, 255, 255, 255, 255),
    effects: {
      stroke: [{
        enabled: true,
        position: "outside",
        fillType: "color",
        size: { value: 4, units: "Pixels" },
        color: { r: 255, g: 215, b: 0 },
        opacity: 1,
      }],
      outerGlow: {
        enabled: true,
        size: { value: 6, units: "Pixels" },
        color: { r: 0, g: 229, b: 255 },
        opacity: 0.9,
      },
      dropShadow: [{
        enabled: true,
        angle: 90,
        distance: { value: 6, units: "Pixels" },
        size: { value: 4, units: "Pixels" },
        color: { r: 0, g: 0, b: 0 },
        opacity: 0.8,
        layerConceals: true,
      }],
    },
  }

  const gradientButtonLayer: Layer = {
    id: 102,
    name: "GradientButton",
    left: 130,
    top: 30,
    right: 230,
    bottom: 90,
    imageData: solidImageData(100, 60, 128, 128, 128, 255),
    effects: {
      gradientOverlay: [{
        enabled: true,
        type: "linear",
        angle: 90,
        opacity: 1,
        gradient: {
          name: "RedToBlue",
          type: "solid",
          colorStops: [
            { location: 0, midpoint: 0.5, color: { r: 0, g: 40, b: 255 } },
            { location: 1, midpoint: 0.5, color: { r: 255, g: 40, b: 0 } },
          ],
          opacityStops: [
            { location: 0, midpoint: 0.5, opacity: 1 },
            { location: 1, midpoint: 0.5, opacity: 1 },
          ],
        },
      }],
      stroke: [{
        enabled: true,
        position: "inside",
        fillType: "color",
        size: { value: 3, units: "Pixels" },
        color: { r: 255, g: 255, b: 255 },
        opacity: 1,
      }],
    },
  }

  const normalTextLayer: Layer = {
    id: 103,
    name: "NormalLabel",
    left: 30,
    top: 120,
    right: 180,
    bottom: 150,
    text: {
      text: "普通活动说明",
      style: { fontSize: 22, fillColor: { r: 255, g: 240, b: 200 } },
    },
    effects: {
      dropShadow: [{
        enabled: true,
        angle: 90,
        distance: { value: 2, units: "Pixels" },
        size: { value: 0, units: "Pixels" },
        color: { r: 20, g: 10, b: 0 },
        opacity: 1,
      }],
    },
  }

  const artTextLayer: Layer = {
    id: 104,
    name: "ArtTitle",
    left: 200,
    top: 120,
    right: 280,
    bottom: 160,
    // Pre-rendered Photoshop text bitmap stored inside PSD layer channels!
    imageData: solidImageData(80, 40, 255, 255, 255, 255),
    text: {
      text: "七日豪礼",
      style: { fontSize: 32, fillColor: { r: 255, g: 255, b: 255 } },
    },
    effects: {
      gradientOverlay: [{
        enabled: true,
        type: "linear",
        angle: 90,
        opacity: 1,
        gradient: {
          name: "Gold",
          type: "solid",
          colorStops: [
            { location: 0, midpoint: 0.5, color: { r: 255, g: 140, b: 0 } },
            { location: 1, midpoint: 0.5, color: { r: 255, g: 245, b: 140 } },
          ],
          opacityStops: [
            { location: 0, midpoint: 0.5, opacity: 1 },
            { location: 1, midpoint: 0.5, opacity: 1 },
          ],
        },
      }],
      stroke: [{
        enabled: true,
        position: "outside",
        fillType: "color",
        size: { value: 2, units: "Pixels" },
        color: { r: 80, g: 20, b: 0 },
        opacity: 1,
      }],
    },
  }

  const mergeGroupLayer: Layer = {
    id: 105,
    name: "GlowBadge @merge",
    children: [
      {
        id: 106,
        name: "BadgeBase",
        left: 30,
        top: 180,
        right: 70,
        bottom: 220,
        imageData: solidImageData(40, 40, 100, 100, 100, 255),
      },
      {
        id: 107,
        name: "AdditiveGlow",
        left: 40,
        top: 190,
        right: 60,
        bottom: 210,
        blendMode: "linear dodge",
        imageData: solidImageData(20, 20, 100, 80, 20, 255),
      },
    ],
  }

  const ignoredAnnotationLayer: Layer = {
    id: 108,
    name: "策划红字标注 @ignore",
    left: 0,
    top: 0,
    right: 40,
    bottom: 20,
    imageData: solidImageData(40, 20, 255, 0, 0, 255),
  }

  const tier3BevelLayer: Layer = {
    id: 109,
    name: "EmbossCoin",
    left: 120,
    top: 180,
    right: 160,
    bottom: 220,
    imageData: solidImageData(40, 40, 220, 180, 40, 255),
    effects: {
      bevel: { enabled: true, size: { value: 5, units: "Pixels" } },
    },
  }

  const psdDoc: Psd = {
    width: 320,
    height: 250,
    children: [
      hollowFrameLayer,
      gradientButtonLayer,
      normalTextLayer,
      artTextLayer,
      mergeGroupLayer,
      ignoredAnnotationLayer,
      tier3BevelLayer,
    ],
  }

  await writeFile(psdPath, writePsdBuffer(psdDoc, { noBackground: true }))

  const registry = new DesignPluginRegistry({ dataDir })
  await registry.init()
  const host = new DesignPluginHost(registry)

  try {
    await host.extract({
      handoffId: "ho_phaseb_fx",
      source: { kind: "file", path: psdPath },
      outDir,
      selection: {
        boardIds: ["psd:document"],
        mergeNodeIds: [],
        ignoreNodeIds: [],
        rasterizeNodeIds: [],
        cropFromReferenceNodeIds: [],
      },
      options: { pixelRatio: 1, autoTrim: true, detectScale9: true, respectNamingTags: true },
    })

    const bundle = await parseMakerImportBundleV1(await readAllFiles(path.join(outDir, "bundle")))
    const meta = designHandoffMetaV1Schema.parse(JSON.parse(await readFile(path.join(outDir, "handoff-meta.json"), "utf-8")))
    const roots = bundle.document.pages[0]!.roots
    const images = findImageNodes(roots)
    const texts = findTextNodes(roots)

    // 1. HollowGlowFrame: interior center MUST remain transparent (fillOpacity=0) while outside border is gold & expanded!
    const hollow = images.find((i) => i.name === "HollowGlowFrame")
    assert.ok(hollow)
    assert.ok(hollow.width > 60 && hollow.height > 60, `Expected expanded bounds > 60x60, got ${hollow.width}x${hollow.height}`)
    const hollowBinding = bundle.manifest.bindings.find((b) => b.sourceNodeId === hollow.id)
    assert.ok(hollowBinding && hollowBinding.trimOffset.x < 0 && hollowBinding.trimOffset.y < 0)
    const hollowPx = await decodeRgba(hollow.bytes)
    const centerX = Math.floor(hollowPx.width / 2)
    const centerY = Math.floor(hollowPx.height / 2)
    assert.equal(pixelAt(hollowPx, centerX, centerY)[3], 0, "Hollow frame interior must remain transparent when fillOpacity=0")
    // Sample 2px outside top edge of the 60x60 original shape -> golden stroke!
    const topStrokeY = -hollowBinding.trimOffset.y - 2
    const [sr, sg, sb, sa] = pixelAt(hollowPx, centerX, topStrokeY)
    assert.ok(sr > 200 && sg > 160 && sb < 80 && sa > 200, `Expected golden outside stroke, got rgba(${sr},${sg},${sb},${sa})`)

    // 2. GradientButton: inside top border white, upper interior reddish, lower interior bluish!
    const gradBtn = images.find((i) => i.name === "GradientButton")
    assert.ok(gradBtn)
    const gradPx = await decodeRgba(gradBtn.bytes)
    const topBorder = pixelAt(gradPx, 50, 1)
    assert.ok(topBorder[0] > 230 && topBorder[1] > 230 && topBorder[2] > 230, "Inside stroke should be white")
    const upperFill = pixelAt(gradPx, 50, 10)
    const lowerFill = pixelAt(gradPx, 50, 49)
    assert.ok(upperFill[0] > upperFill[2] + 80, `Upper gradient should be red-dominant, got ${upperFill}`)
    assert.ok(lowerFill[2] > lowerFill[0] + 80, `Lower gradient should be blue-dominant, got ${lowerFill}`)

    // 3. Dual-track Text: NormalLabel kept as editable ImportText with drop shadow; ArtTitle rasterized to PNG with originalText!
    const normalText = texts.find((t) => t.name === "NormalLabel")
    assert.ok(normalText)
    assert.equal(normalText.text, "普通活动说明")
    assert.ok(normalText.shadow && normalText.shadow.offsetY === 2)

    const artText = images.find((i) => i.name === "ArtTitle")
    assert.ok(artText, "Gradient+stroke ArtTitle should be rasterized using PSD cached text pixels")
    assert.equal(meta.nodesMeta[artText.id]?.textMode, "rasterized-art-text")
    assert.equal(meta.nodesMeta[artText.id]?.originalText, "七日豪礼")
    assert.ok(artText.width > 80, "Outside stroke on art text should expand bounds")

    // 4. @merge group: BadgeBase (100,100,100) + AdditiveGlow (100,80,20, linear dodge) -> center (200,180,120)!
    const mergedBadge = images.find((i) => i.name === "GlowBadge")
    assert.ok(mergedBadge, "@merge group should emit a single merged PNG slice")
    assert.equal(mergedBadge.width, 40)
    assert.equal(mergedBadge.height, 40)
    const badgePx = await decodeRgba(mergedBadge.bytes)
    const centerBadge = pixelAt(badgePx, 20, 20)
    assert.ok(centerBadge[0] >= 195 && centerBadge[1] >= 175 && centerBadge[2] >= 115, `Expected Linear Dodge sum ~(200,180,120), got ${centerBadge}`)

    // 5. @ignore layer completely omitted!
    assert.equal(images.find((i) => i.name.includes("红字标注")), undefined)

    // 6. Tier 3 Bevel emits honest degraded warning!
    const bevelNode = images.find((i) => i.name === "EmbossCoin")
    assert.ok(bevelNode)
    assert.equal(meta.nodesMeta[bevelNode.id]?.fidelity, "degraded")
    assert.ok(meta.nodesMeta[bevelNode.id]?.fidelityReasons.includes("PSD_BEVEL_UNSUPPORTED"))
  } finally {
    host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("Phase B PSD plugin processes real Photoshop fixtures (mask.psd, effects-enabled.psd, type-layer.psd) with offline compositing and valid Bundle v1", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-psd-phaseb-real-"))
  const dataDir = path.join(tempRoot, "data")
  const registry = new DesignPluginRegistry({ dataDir })
  await registry.init()
  const host = new DesignPluginHost(registry)

  try {
    for (const fileName of ["mask.psd", "effects-enabled.psd", "type-layer.psd"]) {
      const psdPath = path.join(FIXTURES_DIR, fileName)
      const previewDir = path.join(tempRoot, `preview-${fileName}`)
      const outDir = path.join(tempRoot, `out-${fileName}`)
      await mkdir(previewDir, { recursive: true })
      await mkdir(outDir, { recursive: true })

      const inspected = await host.inspect({ source: { kind: "file", path: psdPath }, previewDir })
      assert.ok(inspected.result.boards.length >= 1, `${fileName} should expose at least 1 board`)

      const boardId = inspected.result.boards[0]!.boardId
      await host.extract({
        handoffId: `ho_${fileName.replace(/\W+/g, "_")}`,
        source: { kind: "file", path: psdPath },
        outDir,
        selection: {
          boardIds: [boardId],
          mergeNodeIds: [],
          ignoreNodeIds: [],
          rasterizeNodeIds: [],
          cropFromReferenceNodeIds: [],
        },
        options: { pixelRatio: 1, autoTrim: true, detectScale9: true, respectNamingTags: true },
      })

      const bundle = await parseMakerImportBundleV1(await readAllFiles(path.join(outDir, "bundle")))
      const meta = designHandoffMetaV1Schema.parse(JSON.parse(await readFile(path.join(outDir, "handoff-meta.json"), "utf-8")))
      assert.equal(bundle.manifest.source.kind, "psd")
      assert.ok(meta.boards[0]?.referencePath, `${fileName} should produce a reference PNG`)

      if (fileName === "mask.psd") {
        // Phase B applies raster masks instead of dropping them.
        assert.equal(meta.diagnostics.some((d) => d.code === "PSD_MASK_DROPPED"), false)
      }
      if (fileName === "effects-enabled.psd") {
        // Phase B composites Tier 1 effects instead of dropping all effects.
        assert.equal(meta.diagnostics.some((d) => d.code === "PSD_EFFECTS_DROPPED"), false)
      }
    }
  } finally {
    host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})
