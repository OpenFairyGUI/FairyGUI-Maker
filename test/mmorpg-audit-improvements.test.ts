import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { createNodeBackendRuntime } from "@openfairygui/backend/node"
import { Document, ProjectType, RelationType, type UamProject } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import sharp from "sharp"

import { buildBitmapFont } from "../src/server/bitmap-font-assets"
import { HOST_INSTRUCTIONS } from "../src/server/host-config"
import { removeSolidBackgroundFloodFill } from "../src/server/image-providers"
import { startMakerHost } from "../src/server/index"
import { auditUamProjectFootprint, lintUamProjectCraft } from "../src/server/ui-craft-linter"
import { analyzeResponsiveObservation } from "../src/server/viewer"
import type { ViewerObjectSnapshot } from "../src/viewer-protocol"

function makeBaseNode(overrides: Record<string, unknown>) {
  return {
    id: "n0",
    name: "node",
    position: { x: 0, y: 0 },
    size: { width: 100, height: 40 },
    minSize: { width: 0, height: 0 },
    maxSize: { width: 0, height: 0 },
    pivot: { x: 0, y: 0 },
    pivotAsAnchor: false,
    scale: { x: 1, y: 1 },
    skew: { x: 0, y: 0 },
    visible: true,
    touchable: true,
    grayed: false,
    alpha: 1,
    rotation: 0,
    tooltips: "",
    blendMode: "normal",
    filter: "",
    filterData: "",
    customData: "",
    relations: [],
    gears: [],
    ...overrides,
  }
}

async function createRingPng(size: number, transparentOuter: boolean): Promise<Uint8Array<ArrayBuffer>> {
  const rgba = new Uint8Array(size * size * 4)
  const cx = (size - 1) / 2
  const cy = (size - 1) / 2
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const off = (y * size + x) * 4
      const dist = Math.hypot(x - cx, y - cy)
      if (dist >= 10 && dist <= 22) {
        // Dark blue ring body
        rgba[off] = 20
        rgba[off + 1] = 40
        rgba[off + 2] = 90
        rgba[off + 3] = 255
      } else if (dist > 22 && dist <= 23.2 && !transparentOuter) {
        // Anti-aliased edge blended 50/50 with pure white background -> creates bright fringe
        rgba[off] = 138
        rgba[off + 1] = 148
        rgba[off + 2] = 172
        rgba[off + 3] = 255
      } else if (dist < 10) {
        // Enclosed pure-white hole inside ring
        rgba[off] = 255
        rgba[off + 1] = 255
        rgba[off + 2] = 255
        rgba[off + 3] = 255
      } else {
        rgba[off] = 255
        rgba[off + 1] = 255
        rgba[off + 2] = 255
        rgba[off + 3] = transparentOuter ? 0 : 255
      }
    }
  }
  const buf = await sharp(rgba, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer()
  return Uint8Array.from(buf)
}

test("removeSolidBackgroundFloodFill defringes anti-aliased edges and optionally punches enclosed interior holes", async () => {
  // 1. Opaque white background with dark ring and enclosed white hole
  const opaqueRingPng = await createRingPng(64, false)
  const decoded = await sharp(opaqueRingPng).ensureAlpha().raw().toBuffer({ resolveWithObject: true })

  // Default behavior preserves enclosed interior white region
  const defaultClean = removeSolidBackgroundFloodFill(decoded.data, 64, 64)
  assert.equal(defaultClean.removed, true)
  assert.equal(defaultClean.rgba[3], 0, "outer corner becomes transparent")
  assert.equal(defaultClean.rgba[(32 * 64 + 32) * 4 + 3], 255, "default preserves enclosed interior white")

  // Defringing darkens pale white-blended anti-aliased border pixels relative to defringe: false
  const noDefringe = removeSolidBackgroundFloodFill(decoded.data, 64, 64, { defringe: false })
  let sumWithDefringe = 0
  let sumNoDefringe = 0
  let edgeCount = 0
  for (let i = 0; i < 64 * 64; i += 1) {
    const a = defaultClean.rgba[i * 4 + 3]!
    if (a > 0 && a < 250) {
      sumWithDefringe += defaultClean.rgba[i * 4]! + defaultClean.rgba[i * 4 + 1]! + defaultClean.rgba[i * 4 + 2]!
      sumNoDefringe += noDefringe.rgba[i * 4]! + noDefringe.rgba[i * 4 + 1]! + noDefringe.rgba[i * 4 + 2]!
      edgeCount += 1
    }
  }
  if (edgeCount > 0) {
    assert.ok(sumWithDefringe < sumNoDefringe, "RGB defringing should reduce white halo brightness on semi-transparent border pixels")
  }

  // With removeInteriorHoles: true, enclosed center of ring becomes transparent
  const holeClean = removeSolidBackgroundFloodFill(decoded.data, 64, 64, { removeInteriorHoles: true })
  assert.equal(holeClean.removed, true)
  assert.equal(holeClean.rgba[(32 * 64 + 32) * 4 + 3], 0, "enclosed ring center must be removed when removeInteriorHoles is true")
  assert.equal(holeClean.rgba[(32 * 64 + 16) * 4 + 3], 255, "ring body remains opaque")

  // 2. Pre-cutout transparent PNG that still has an enclosed white ring hole
  const preCutoutRing = await createRingPng(64, true)
  const decPre = await sharp(preCutoutRing).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const preCleaned = removeSolidBackgroundFloodFill(decPre.data, 64, 64, { removeInteriorHoles: true })
  assert.equal(preCleaned.removed, true)
  assert.equal(preCleaned.rgba[(32 * 64 + 32) * 4 + 3], 0, "enclosed white hole inside already-transparent sprite must be removed")
  assert.equal(preCleaned.rgba[(32 * 64 + 16) * 4 + 3], 255, "ring body stays opaque")
})

test("slice_sprite_sheet_assets slices a 2x2 grid into individual ImageResources atomically via MCP and skips blank/null cells", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "maker-sheet-slice-"))
  t.after(() => rm(root, { recursive: true, force: true }))

  const projectDir = path.join(root, "proj")
  await mkdir(projectDir, { recursive: true })
  const doc = new Document()
  doc.getRoot().setProjectId("SHEET001").setProjectType(ProjectType.LayaBox)
  const common = doc.createPackage("Common").setId("COMM0001")
  common.addResource(doc.createComponent("Main").setId("MAIN0001").setExported(true).setSize(640, 360))
  const fairyPath = path.join(projectDir, "SheetDemo.fairy")
  await new NodeIO().writeProject(doc, fairyPath)

  // Build 128x128 2x2 white-background sprite sheet:
  // (0,0) red square, (0,1) dark ring with enclosed white hole, (1,0) green square (skipped via null), (1,1) pure white empty cell
  const ringBuf = await createRingPng(64, false)
  const redCell = await sharp({
    create: { width: 64, height: 64, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
  })
    .composite([{
      input: await sharp({ create: { width: 32, height: 32, channels: 4, background: { r: 210, g: 40, b: 40, alpha: 1 } } }).png().toBuffer(),
      left: 16,
      top: 16,
    }])
    .png()
    .toBuffer()
  const greenCell = await sharp({
    create: { width: 64, height: 64, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
  })
    .composite([{
      input: await sharp({ create: { width: 32, height: 32, channels: 4, background: { r: 40, g: 180, b: 90, alpha: 1 } } }).png().toBuffer(),
      left: 16,
      top: 16,
    }])
    .png()
    .toBuffer()

  const sheetPath = path.join(root, "icons_2x2.png")
  await sharp({
    create: { width: 128, height: 128, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
  })
    .composite([
      { input: redCell, left: 0, top: 0 },
      { input: Buffer.from(ringBuf), left: 64, top: 0 },
      { input: greenCell, left: 0, top: 64 },
    ])
    .png()
    .toFile(sheetPath)

  const host = await startMakerHost({
    port: 0,
    dataDir: path.join(root, "data"),
    runtime: createNodeBackendRuntime({ allowedProjectRoots: [root] }),
  })
  const client = new Client({ name: "sheet-test", version: "1.0.0" })
  const transport = new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${host.token}` } },
  })

  try {
    await client.connect(transport)
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args })
      const text = (res.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")?.text ?? "{}"
      return { isError: Boolean(res.isError), value: JSON.parse(text) as any }
    }

    const opened = await call("openfairygui_backend_open_session", { projectPath: fairyPath })
    assert.equal(opened.value.ok, true, JSON.stringify(opened.value))
    const sessionId = opened.value.data.sessionId as string
    const revision = opened.value.data.revision as number

    const sliced = await call("slice_sprite_sheet_assets", {
      sessionId,
      expectedRevision: revision,
      packageId: "COMM0001",
      filePath: sheetPath,
      columns: 2,
      rows: 2,
      names: ["icon_sword", "icon_ring", null, "icon_blank"],
      insetPx: 2,
      width: 64,
      height: 64,
      transparent: true,
      removeInteriorHoles: true,
      folderPath: "/ai_generated/icons/",
    })
    assert.equal(sliced.isError, false, JSON.stringify(sliced.value))
    assert.equal(sliced.value.ok, true)
    assert.equal(sliced.value.imported.length, 2)
    assert.equal(sliced.value.skipped.length, 2)
    assert.equal(sliced.value.imported[0].name, "icon_sword.png")
    assert.equal(sliced.value.imported[1].name, "icon_ring.png")
    assert.match(sliced.value.imported[0].uiUrl, /^ui:\/\/COMM0001/)
    assert.equal(sliced.value.revision, revision + 1, "all sliced icons must import in one atomic transaction")

    // Verify audit_project_footprint & get_project_ui_spec are registered and callable via MCP
    const footprint = await call("audit_project_footprint", { sessionId })
    assert.equal(footprint.isError, false)
    assert.equal(footprint.value.ok, true)
    assert.equal(footprint.value.summary.totalImages, 2)

    const spec = await call("get_project_ui_spec", { sessionId })
    assert.equal(spec.isError, false)
    assert.equal(spec.value.ok, true)
    assert.equal(spec.value.source, "derived-draft")
    assert.ok(Array.isArray(spec.value.spec.commonPackages))
  } finally {
    await transport.terminateSession().catch(() => undefined)
    await client.close().catch(() => undefined)
    await host.close()
  }
})

test("lintUamProjectCraft catches all 13 new MMORPG-derived anti-patterns with zero false positives on clean UI", () => {
  const dirtyProject = {
    projectId: "dirty-mmorpg",
    version: "5.0",
    branches: [],
    settings: { publish: {} },
    packages: [
      {
        id: "COMM0001",
        name: "Common",
        resources: [
          {
            kind: "image",
            id: "SHEET001",
            name: "Relics.png",
            path: "/ai_generated/",
            exported: true,
            favorite: false,
            branch: "",
            branchItemIds: [],
            dimensions: { width: 1536, height: 1536 },
            image: { scaleOption: 0, scale9Grid: null, tileGridIndice: 0 },
          },
          {
            kind: "image",
            id: "SHEET002",
            name: "Arts.png",
            path: "/ai_generated/",
            exported: true,
            favorite: false,
            branch: "",
            branchItemIds: [],
            dimensions: { width: 1536, height: 1536 },
            image: { scaleOption: 0, scale9Grid: null, tileGridIndice: 0 },
          },
          {
            kind: "image",
            id: "BG000001",
            name: "Sky.png",
            path: "/ai_generated/",
            exported: true,
            favorite: false,
            branch: "",
            branchItemIds: [],
            dimensions: { width: 1920, height: 1080 },
            image: { scaleOption: 0, scale9Grid: null, tileGridIndice: 0 },
          },
          {
            kind: "image",
            id: "FONTIMG1",
            name: "Digits_atlas.png",
            path: "/fonts/",
            exported: false,
            favorite: false,
            branch: "",
            branchItemIds: [],
            dimensions: { width: 120, height: 120 },
            image: { scaleOption: 0, scale9Grid: null, tileGridIndice: 0, disableTrim: true },
          },
          {
            kind: "font",
            id: "FONT0001",
            name: "Digits.fnt",
            path: "/fonts/",
            exported: true,
            favorite: false,
            branch: "",
            branchItemIds: [],
            font: { textureId: "FONTIMG1", fontSize: 48, lineHeight: 52, tint: false, autoScale: true },
          },
          // 1. Broken Slider (grip bound to parent "" instead of bar)
          {
            kind: "component",
            id: "SLD00001",
            name: "Volume",
            path: "/",
            exported: true,
            favorite: false,
            branch: "",
            branchItemIds: [],
            component: {
              size: { width: 400, height: 44 },
              customData: "",
              properties: { extensionType: "Slider", pivot: { x: 0.5, y: 0.5 }, pivotAsAnchor: false, opaque: true },
              displayList: [
                makeBaseNode({ kind: "graph", id: "n0", name: "track", graphType: 1, size: { width: 400, height: 12 }, relations: [{ targetNodeId: "", type: RelationType.Width, usePercent: false }] }),
                makeBaseNode({ kind: "graph", id: "n1", name: "bar", graphType: 1, size: { width: 400, height: 12 }, relations: [{ targetNodeId: "", type: RelationType.Width, usePercent: false }] }),
                makeBaseNode({ kind: "component", id: "n2", name: "grip", size: { width: 44, height: 44 }, position: { x: 380, y: 0 }, resource: { resourceId: "BTN00001" }, relations: [{ targetNodeId: "", type: RelationType.Right_Right, usePercent: false }] }),
              ],
              controllers: [],
              transitions: [],
            },
          },
          // 2. Radio button with zero button-controller visual Gear + empty icon node
          {
            kind: "component",
            id: "BTN00001",
            name: "RadioNoVisual",
            path: "/",
            exported: true,
            favorite: false,
            branch: "",
            branchItemIds: [],
            component: {
              size: { width: 140, height: 60 },
              customData: "",
              properties: { extensionType: "Button", buttonMode: 2, downEffect: 2, downEffectValue: 0.95, pivot: { x: 0.5, y: 0.5 }, pivotAsAnchor: false, opaque: true },
              displayList: [
                makeBaseNode({ kind: "graph", id: "n0", name: "bg", graphType: 1, size: { width: 140, height: 60 }, relations: [{ targetNodeId: "", type: RelationType.Size, usePercent: false }] }),
                makeBaseNode({ kind: "loader", id: "n1", name: "icon", size: { width: 48, height: 48 }, position: { x: 8, y: 6 }, url: "" }),
                makeBaseNode({ kind: "text", id: "n2", name: "title", size: { width: 80, height: 40 }, position: { x: 56, y: 10 }, text: "Tab", fontSize: 20, singleLine: true, autoSize: 3, relations: [{ targetNodeId: "", type: RelationType.Size, usePercent: false }] }),
              ],
              controllers: [{ name: "button", pages: [{ id: "0", name: "up" }, { id: "1", name: "down" }], selectedIndex: 0, actions: [] }],
              transitions: [],
            },
          },
          // 3. Masked sprite-sheet fake icon crop
          {
            kind: "component",
            id: "ART00001",
            name: "ArtSword",
            path: "/Artwork/",
            exported: true,
            favorite: false,
            branch: "",
            branchItemIds: [],
            component: {
              size: { width: 100, height: 100 },
              customData: "",
              properties: { extensionType: "", mask: "n1", overflow: 1, pivot: { x: 0, y: 0 }, pivotAsAnchor: false, opaque: false },
              displayList: [
                makeBaseNode({ kind: "image", id: "n0", name: "Relics", position: { x: -100, y: -200 }, size: { width: 400, height: 400 }, resource: { resourceId: "SHEET001" } }),
                makeBaseNode({ kind: "graph", id: "n1", name: "mask", graphType: 1, size: { width: 100, height: 100 } }),
              ],
              controllers: [],
              transitions: [],
            },
          },
          // 4. Redundant parent mask on scrolling GList + space-padded column item
          {
            kind: "component",
            id: "LST00001",
            name: "MaskedList",
            path: "/",
            exported: true,
            favorite: false,
            branch: "",
            branchItemIds: [],
            component: {
              size: { width: 500, height: 400 },
              customData: "",
              properties: { extensionType: "", mask: "n1", pivot: { x: 0, y: 0 }, pivotAsAnchor: false, opaque: false },
              displayList: [
                makeBaseNode({
                  kind: "list",
                  id: "n0",
                  name: "ranking",
                  size: { width: 500, height: 400 },
                  overflow: 2,
                  defaultItem: "ui://COMM0001BTN00001",
                  listItems: [{ title: "01      Hero      128640", url: "", icon: "" }],
                }),
                makeBaseNode({ kind: "graph", id: "n1", name: "crop", graphType: 1, size: { width: 500, height: 400 } }),
              ],
              controllers: [],
              transitions: [],
            },
          },
          // 5. Screen with trivial Left_Left+Top_Top only, non-uniform BG stretch, floating loader over button,
          //    3 stacked gearDisplay loaders, duplicate names, static pivot spam, overscaled BitmapFont, space-padded text
          {
            kind: "component",
            id: "SCR00001",
            name: "MessyScreen",
            path: "/Screens/",
            exported: true,
            favorite: false,
            branch: "",
            branchItemIds: [],
            component: {
              size: { width: 1920, height: 1080 },
              customData: "",
              properties: { extensionType: "", pivot: { x: 0, y: 0 }, pivotAsAnchor: false, opaque: true },
              displayList: [
                makeBaseNode({ kind: "image", id: "n0", name: "bg", size: { width: 1920, height: 1080 }, resource: { resourceId: "BG000001" }, pivot: { x: 0.5, y: 0.5 }, relations: [{ targetNodeId: "", type: RelationType.Size, usePercent: false }] }),
                makeBaseNode({ kind: "component", id: "n1", name: "btn0", position: { x: 100, y: 100 }, size: { width: 140, height: 60 }, resource: { resourceId: "BTN00001" }, instanceProperties: { extensionType: "Button", title: "Mail", icon: "" }, pivot: { x: 0.5, y: 0.5 }, relations: [{ targetNodeId: "", type: RelationType.Left_Left, usePercent: false }, { targetNodeId: "", type: RelationType.Top_Top, usePercent: false }] }),
                makeBaseNode({ kind: "loader", id: "n2", name: "btn0Icon", position: { x: 108, y: 106 }, size: { width: 48, height: 48 }, url: "ui://COMM0001ART00001", touchable: false, pivot: { x: 0.5, y: 0.5 }, relations: [{ targetNodeId: "", type: RelationType.Left_Left, usePercent: false }] }),
                makeBaseNode({ kind: "loader", id: "n3", name: "art0", position: { x: 1400, y: 300 }, size: { width: 200, height: 200 }, url: "ui://COMM0001ART00001", pivot: { x: 0.5, y: 0.5 }, gears: [{ kind: "display", controllerName: "tab", visibleOnPageIds: ["0"] }], relations: [{ targetNodeId: "", type: RelationType.Left_Left, usePercent: false }] }),
                makeBaseNode({ kind: "loader", id: "n4", name: "art1", position: { x: 1400, y: 300 }, size: { width: 200, height: 200 }, url: "ui://COMM0001ART00001", pivot: { x: 0.5, y: 0.5 }, gears: [{ kind: "display", controllerName: "tab", visibleOnPageIds: ["1"] }], relations: [{ targetNodeId: "", type: RelationType.Left_Left, usePercent: false }] }),
                makeBaseNode({ kind: "loader", id: "n5", name: "art2", position: { x: 1400, y: 300 }, size: { width: 200, height: 200 }, url: "ui://COMM0001ART00001", pivot: { x: 0.5, y: 0.5 }, gears: [{ kind: "display", controllerName: "tab", visibleOnPageIds: ["2"] }], relations: [{ targetNodeId: "", type: RelationType.Left_Left, usePercent: false }] }),
                makeBaseNode({ kind: "graph", id: "n6", name: "rule", graphType: 1, position: { x: 1200, y: 800 }, size: { width: 400, height: 2 }, pivot: { x: 0.5, y: 0.5 }, relations: [{ targetNodeId: "", type: RelationType.Left_Left, usePercent: false }] }),
                makeBaseNode({ kind: "graph", id: "n7", name: "rule", graphType: 1, position: { x: 1200, y: 860 }, size: { width: 400, height: 2 }, pivot: { x: 0.5, y: 0.5 }, relations: [{ targetNodeId: "", type: RelationType.Left_Left, usePercent: false }] }),
                makeBaseNode({ kind: "text", id: "n8", name: "dmg", position: { x: 1200, y: 700 }, size: { width: 400, height: 110 }, text: "46820", font: "ui://COMM0001FONT0001", fontSize: 84, singleLine: true, autoSize: 0, pivot: { x: 0.5, y: 0.5 }, relations: [{ targetNodeId: "", type: RelationType.Left_Left, usePercent: false }] }),
                makeBaseNode({ kind: "text", id: "n9", name: "spaced", position: { x: 100, y: 800 }, size: { width: 500, height: 40 }, text: "岚   彻      Lv.68", fontSize: 22, singleLine: true, autoSize: 0, pivot: { x: 0.5, y: 0.5 }, relations: [{ targetNodeId: "", type: RelationType.Left_Left, usePercent: false }] }),
              ],
              controllers: [{ name: "tab", pages: [{ id: "0", name: "a" }, { id: "1", name: "b" }, { id: "2", name: "c" }], selectedIndex: 0, actions: [] }],
              transitions: [],
            },
          },
        ],
      },
    ],
  } as unknown as UamProject

  const report = lintUamProjectCraft(dirtyProject)
  const rules = new Set(report.issues.map((i) => i.ruleId))
  for (const expectedRule of [
    "slider-grip-missing-bar-relation",
    "radio-button-missing-selected-visual",
    "masked-spritesheet-component",
    "list-redundant-parent-mask",
    "screen-relations-trivial-top-left-only",
    "keyart-background-non-uniform-stretch",
    "button-floating-sibling-loader",
    "stacked-gear-display-loaders",
    "duplicate-sibling-node-names",
    "static-node-pivot-spam",
    "bitmap-font-overscale",
    "space-padded-column-text",
    "common-package-oversized-atlas",
  ]) {
    assert.ok(rules.has(expectedRule), `Expected lint rule "${expectedRule}" to trigger; got: ${[...rules].join(", ")}`)
  }

  // Footprint audit detects Common RGBA bloat, masked components, 0 sounds, and empty publish settings
  const footprint = auditUamProjectFootprint(dirtyProject)
  assert.ok(footprint.summary.totalEstimatedRgbaMB > 20)
  assert.equal(footprint.summary.totalSounds, 0)
  assert.equal(footprint.summary.hasEmptyPublishSettings, true)
  assert.ok(footprint.warnings.length >= 3)

  // Clean slider + clean radio tab with visual Gear + clean screen must score 100/100
  const cleanProject = {
    projectId: "clean-mmorpg",
    version: "5.0",
    branches: [],
    packages: [{
      id: "MAIN0001",
      name: "Main",
      resources: [
        {
          kind: "component",
          id: "SLD_OK",
          name: "CleanSlider",
          path: "/",
          exported: true,
          favorite: false,
          branch: "",
          branchItemIds: [],
          component: {
            size: { width: 320, height: 44 },
            customData: "",
            properties: { extensionType: "Slider", pivot: { x: 0, y: 0 }, pivotAsAnchor: false, opaque: false },
            displayList: [
              makeBaseNode({ kind: "graph", id: "n0", name: "track", graphType: 1, size: { width: 320, height: 12 }, relations: [{ targetNodeId: "", type: RelationType.Width, usePercent: false }] }),
              makeBaseNode({ kind: "graph", id: "n1", name: "bar", graphType: 1, size: { width: 320, height: 12 }, relations: [{ targetNodeId: "", type: RelationType.Width, usePercent: false }] }),
              makeBaseNode({ kind: "graph", id: "n2", name: "grip", graphType: 2, size: { width: 44, height: 44 }, position: { x: 298, y: 0 }, relations: [{ targetNodeId: "n1", type: RelationType.Right_Right, usePercent: false }, { targetNodeId: "", type: RelationType.Middle_Middle, usePercent: false }] }),
            ],
            controllers: [],
            transitions: [],
          },
        },
        {
          kind: "component",
          id: "TAB_OK",
          name: "CleanTab",
          path: "/",
          exported: true,
          favorite: false,
          branch: "",
          branchItemIds: [],
          component: {
            size: { width: 160, height: 52 },
            customData: "",
            properties: { extensionType: "Button", buttonMode: 2, downEffect: 2, downEffectValue: 0.95, pivot: { x: 0.5, y: 0.5 }, pivotAsAnchor: false, opaque: true },
            displayList: [
              makeBaseNode({ kind: "graph", id: "n0", name: "bg", graphType: 1, size: { width: 160, height: 52 }, relations: [{ targetNodeId: "", type: RelationType.Size, usePercent: false }] }),
              makeBaseNode({ kind: "graph", id: "n1", name: "selectedBg", graphType: 1, size: { width: 160, height: 52 }, gears: [{ kind: "display", controllerName: "button", visibleOnPageIds: ["1", "3"] }], relations: [{ targetNodeId: "", type: RelationType.Size, usePercent: false }] }),
              makeBaseNode({ kind: "text", id: "n2", name: "title", size: { width: 140, height: 40 }, position: { x: 10, y: 6 }, text: "属性", fontSize: 20, singleLine: true, autoSize: 3, relations: [{ targetNodeId: "", type: RelationType.Size, usePercent: false }] }),
            ],
            controllers: [{ name: "button", pages: [{ id: "0", name: "up" }, { id: "1", name: "down" }, { id: "2", name: "over" }, { id: "3", name: "selectedOver" }], selectedIndex: 0, actions: [] }],
            transitions: [],
          },
        },
      ],
    }],
  } as unknown as UamProject

  const cleanReport = lintUamProjectCraft(cleanProject)
  assert.equal(cleanReport.summary.totalIssues, 0, JSON.stringify(cleanReport.issues))
  assert.equal(cleanReport.summary.score, 100)
})

test("analyzeResponsiveObservation detects new 4:3 HUD collisions & out-of-bounds clipping while ignoring baseline overlaps", () => {
  const baseline: ViewerObjectSnapshot = {
    id: "/root",
    name: "MainPanel",
    type: "GComponent",
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    visible: true,
    children: [
      { id: "/root/bg", name: "bg", type: "GImage", x: 0, y: 0, width: 1920, height: 1080, visible: true },
      { id: "/root/wallet", name: "wallet", type: "GComponent", x: 524, y: 33, width: 388, height: 64, visible: true },
      { id: "/root/event", name: "celebration", type: "GComponent", x: 1318, y: 21, width: 290, height: 108, visible: true },
      // Intentional overlapping badge at baseline -> must NOT be reported as a new collision
      { id: "/root/mailBtn", name: "topMail", type: "GButton", x: 1300, y: 140, width: 98, height: 108, visible: true },
      { id: "/root/unread", name: "unreadDot", type: "GComponent", x: 1366, y: 137, width: 28, height: 28, visible: true },
    ],
  }

  // At 1024x768: wallet (left-anchored) collides with celebration (right-anchored), and mailBtn is fine while badge still overlaps mailBtn
  const narrow4x3: ViewerObjectSnapshot = {
    id: "/root",
    name: "MainPanel",
    type: "GComponent",
    x: 0,
    y: 0,
    width: 1024,
    height: 768,
    visible: true,
    children: [
      { id: "/root/bg", name: "bg", type: "GImage", x: 0, y: 0, width: 1024, height: 768, visible: true },
      { id: "/root/wallet", name: "wallet", type: "GComponent", x: 524, y: 33, width: 388, height: 64, visible: true },
      { id: "/root/event", name: "celebration", type: "GComponent", x: 422, y: 21, width: 290, height: 108, visible: true },
      { id: "/root/mailBtn", name: "topMail", type: "GButton", x: 960, y: 140, width: 98, height: 108, visible: true },
      { id: "/root/unread", name: "unreadDot", type: "GComponent", x: 1000, y: 137, width: 28, height: 28, visible: true },
    ],
  }

  const audit = analyzeResponsiveObservation(baseline, narrow4x3, { name: "tablet-4x3", width: 1024, height: 768 })
  assert.equal(audit.passed, false)
  assert.equal(audit.newCollisions.length, 1)
  assert.equal(audit.newCollisions[0]!.nodeA, "wallet")
  assert.equal(audit.newCollisions[0]!.nodeB, "celebration")
  // topMail extends to x=1058 > 1024+12 -> out of bounds right!
  assert.ok(audit.outOfBounds.some((o) => o.node === "topMail" && o.overflowEdges.includes("right")))
})

test("buildBitmapFont emits spacing=3,3 and surfaces edge-clipping and missing-punctuation warnings", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "maker-bmfont-warn-"))
  t.after(() => rm(root, { recursive: true, force: true }))

  const projectDir = path.join(root, "proj")
  await mkdir(projectDir, { recursive: true })
  const doc = new Document()
  doc.getRoot().setProjectId("BMF00001").setProjectType(ProjectType.LayaBox)
  doc.createPackage("Common").setId("COMM0001").addResource(doc.createComponent("Main").setId("MAIN0001").setExported(true).setSize(320, 180))
  const fairyPath = path.join(projectDir, "FontWarn.fairy")
  await new NodeIO().writeProject(doc, fairyPath)

  const runtime = createNodeBackendRuntime({ allowedProjectRoots: [root] })
  const opened = await runtime.openSession({ projectPath: fairyPath })
  assert.equal(opened.ok, true)
  if (!opened.ok) return

  // Build digits 0-9 where glyph '0' touches x=0/y=0 edges (edgeClipped) and punctuation is omitted
  const glyphs = "0123456789".split("").map((ch, idx) => ({
    char: ch,
    svg: idx === 0
      ? `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect x="0" y="0" width="32" height="32" fill="#f59e0b"/></svg>`
      : `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect x="6" y="4" width="20" height="24" rx="4" fill="#f59e0b"/></svg>`,
  }))

  const built = await buildBitmapFont({
    runtime,
    sessionId: opened.data.sessionId,
    expectedRevision: opened.data.revision,
    packageId: "COMM0001",
    name: "NumDigits",
    glyphs,
    glyphSize: 32,
  })
  assert.equal(built.ok, true)
  if (!built.ok) return
  assert.ok(Array.isArray(built.warnings) && built.warnings.length >= 2, `Expected edge-clip and missing-punctuation warnings; got ${JSON.stringify(built.warnings)}`)

  const state = runtime.readSessionState({ sessionId: opened.data.sessionId })
  assert.equal(state.ok, true)
  if (!state.ok) return
  const fontRes = state.data.project.packages[0]!.resources.find((r) => r.kind === "font" && r.id === built.fontResourceId)
  assert.ok(fontRes)
  const fntBytes = runtime.readResourceBytes({
    sessionId: opened.data.sessionId,
    expectedRevision: built.revision,
    selector: { packageId: "COMM0001", resourceId: built.fontResourceId },
  })
  assert.equal(fntBytes.ok, true)
  if (fntBytes.ok) {
    const fntText = new TextDecoder().decode(fntBytes.data.sourceBytes)
    assert.match(fntText, /spacing=3,3/, "BMFont header should match 3px inter-glyph padding")
  }
})

test("MCP 3-layer UI craft guardrails: instructions + guide tool, post-transaction craftLintNotice, import warnings, and publish qualitySummary", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "maker-mcp-guardrails-"))
  t.after(() => rm(root, { recursive: true, force: true }))

  // Layer 1 static check on HOST_INSTRUCTIONS
  assert.match(HOST_INSTRUCTIONS, /read_ui_authoring_guide/)
  assert.match(HOST_INSTRUCTIONS, /slice_sprite_sheet_assets/)
  assert.match(HOST_INSTRUCTIONS, /lint_component_craft/)
  assert.match(HOST_INSTRUCTIONS, /GSlider/)
  assert.match(HOST_INSTRUCTIONS, /Player/)

  const projectDir = path.join(root, "proj")
  await mkdir(projectDir, { recursive: true })
  const doc = new Document()
  doc.getRoot().setProjectId("GRD00001").setProjectType(ProjectType.LayaBox)
  const commonPkg = doc.createPackage("Common").setId("COMM0001")
  const mainComp = doc.createComponent("Main").setId("MAIN0001").setExported(true).setSize(320, 180)
  const sliderComp = doc.createComponent("Volume").setId("SLD90001").setExported(true).setSize(320, 40).setExtensionType("Slider")
  const track = doc.createGGraph("track").setId("n0").setGraphType(1).setSize(320, 12)
  track.addRelation({ target: "", type: RelationType.Width, usePercent: false })
  const bar = doc.createGGraph("bar").setId("n1").setGraphType(1).setSize(320, 12)
  bar.addRelation({ target: "", type: RelationType.Width, usePercent: false })
  const grip = doc.createGGraph("grip").setId("n2").setGraphType(1).setXY(300, 2).setSize(36, 36)
  grip.addRelation({ target: "n1", type: RelationType.Right_Right, usePercent: false })
  sliderComp.addChild(track).addChild(bar).addChild(grip)
  commonPkg.addResource(mainComp).addResource(sliderComp)
  const fairyPath = path.join(projectDir, "Guardrail.fairy")
  await new NodeIO().writeProject(doc, fairyPath)

  const sheet768Path = path.join(root, "sheet_768.png")
  await sharp({ create: { width: 768, height: 768, channels: 4, background: { r: 240, g: 120, b: 60, alpha: 1 } } })
    .png()
    .toFile(sheet768Path)
  const bg1280Path = path.join(root, "bg_1280.png")
  await sharp({ create: { width: 1280, height: 720, channels: 4, background: { r: 24, g: 36, b: 58, alpha: 1 } } })
    .png()
    .toFile(bg1280Path)

  const host = await startMakerHost({
    port: 0,
    dataDir: path.join(root, "data"),
    runtime: createNodeBackendRuntime({ allowedProjectRoots: [root] }),
  })
  const client = new Client({ name: "guardrail-test", version: "1.0.0" })
  const transport = new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${host.token}` } },
  })

  try {
    await client.connect(transport)
    assert.match(client.getInstructions() ?? "", /read_ui_authoring_guide/)

    // Layer 1: read_ui_authoring_guide (full + targeted topics)
    const guideAllRes = await client.callTool({ name: "read_ui_authoring_guide", arguments: {} })
    assert.equal(Boolean(guideAllRes.isError), false)
    const guideAll = guideAllRes.structuredContent as { ok: boolean; topic: string; chars: number; markdown: string }
    assert.equal(guideAll.ok, true)
    assert.equal(guideAll.topic, "all")
    assert.ok(guideAll.chars > 1000)

    const guideWidgets = (await client.callTool({ name: "read_ui_authoring_guide", arguments: { topic: "widgets" } })).structuredContent as { ok: boolean; chars: number; markdown: string }
    const guideRelations = (await client.callTool({ name: "read_ui_authoring_guide", arguments: { topic: "relations" } })).structuredContent as { ok: boolean; chars: number; markdown: string }
    const guideAssets = (await client.callTool({ name: "read_ui_authoring_guide", arguments: { topic: "assets" } })).structuredContent as { ok: boolean; chars: number; markdown: string }
    const guideVerify = (await client.callTool({ name: "read_ui_authoring_guide", arguments: { topic: "verification" } })).structuredContent as { ok: boolean; chars: number; markdown: string }
    assert.ok(guideWidgets.ok && guideWidgets.chars < guideAll.chars && /GSlider/.test(guideWidgets.markdown))
    assert.ok(guideRelations.ok && guideRelations.chars < guideAll.chars && /Right_Right/.test(guideRelations.markdown))
    assert.ok(guideAssets.ok && guideAssets.chars < guideAll.chars && /slice_sprite_sheet_assets/.test(guideAssets.markdown))
    assert.ok(guideVerify.ok && guideVerify.chars < guideAll.chars && /lint_component_craft/.test(guideVerify.markdown))

    const openRes = await client.callTool({ name: "openfairygui_backend_open_session", arguments: { projectPath: fairyPath } })
    assert.equal(Boolean(openRes.isError), false)
    const opened = (openRes.structuredContent as { backendResult: { ok: true; data: { sessionId: string; revision: number } } }).backendResult.data
    let rev = opened.revision

    // Layer 3b: publish_artifact includes qualitySummary on a clean saved session
    const publishedRes = await client.callTool({
      name: "publish_artifact",
      arguments: { sessionId: opened.sessionId, expectedRevision: rev },
    })
    assert.equal(Boolean(publishedRes.isError), false, JSON.stringify(publishedRes))
    const published = publishedRes.structuredContent as {
      ok: boolean
      artifact: { artifactId: string }
      qualitySummary?: {
        totalEstimatedRgbaMB: number
        commonRgbaMB?: number
        craftScore: number
        craftErrorCount: number
        craftWarningCount: number
      }
    }
    assert.equal(published.ok, true)
    assert.ok(published.artifact.artifactId)
    assert.ok(published.qualitySummary, "publish_artifact must include qualitySummary")
    assert.equal(typeof published.qualitySummary.totalEstimatedRgbaMB, "number")
    assert.equal(typeof published.qualitySummary.commonRgbaMB, "number")
    assert.equal(published.qualitySummary.craftScore, 100)
    assert.equal(published.qualitySummary.craftErrorCount, 0)

    // Layer 2a: clean transaction must NOT append craftLintNotice and must satisfy strict outputSchema
    const cleanTx = await client.callTool({
      name: "openfairygui_backend_apply_transaction",
      arguments: {
        sessionId: opened.sessionId,
        expectedRevision: rev,
        operations: [{
          kind: "renameResource",
          selector: { packageId: "COMM0001", resourceId: "MAIN0001" },
          newName: "MainClean",
        }],
      },
    })
    assert.equal(Boolean(cleanTx.isError), false, JSON.stringify(cleanTx))
    const cleanContent = cleanTx.content as Array<{ type: string; text?: string }>
    assert.equal(cleanContent.length, 1, "clean transaction should not append craftLintNotice")
    assert.deepEqual(Object.keys(cleanTx.structuredContent as Record<string, unknown>), ["backendResult"])
    assert.deepEqual(JSON.parse(cleanContent[0]!.text!), (cleanTx.structuredContent as { backendResult: unknown }).backendResult)
    rev = (cleanTx.structuredContent as { backendResult: { data: { revision: number } } }).backendResult.data.revision

    // Layer 2b: breaking Slider grip relation (binding to parent "" instead of bar n1) appends content[1] [craftLintNotice]
    // while keeping content[0] and strict structuredContent.backendResult 100% intact.
    const brokenSliderTx = await client.callTool({
      name: "openfairygui_backend_apply_transaction",
      arguments: {
        sessionId: opened.sessionId,
        expectedRevision: rev,
        operations: [{
          kind: "setDisplayNodeProps",
          selector: { packageId: "COMM0001", componentResourceId: "SLD90001", displayNodeId: "n2" },
          props: {
            relations: [{ targetNodeId: "", type: RelationType.Right_Right, usePercent: false }],
          },
        }],
      },
    })
    assert.equal(Boolean(brokenSliderTx.isError), false, JSON.stringify(brokenSliderTx))
    const brokenContent = brokenSliderTx.content as Array<{ type: string; text?: string }>
    assert.deepEqual(Object.keys(brokenSliderTx.structuredContent as Record<string, unknown>), ["backendResult"])
    assert.deepEqual(JSON.parse(brokenContent[0]!.text!), (brokenSliderTx.structuredContent as { backendResult: unknown }).backendResult)
    assert.equal(brokenContent.length, 2, "broken slider edit must append craftLintNotice as content[1]")
    assert.match(brokenContent[1]!.text ?? "", /\[craftLintNotice\]/)
    assert.match(brokenContent[1]!.text ?? "", /slider-grip-missing-bar-relation/)
    rev = (brokenSliderTx.structuredContent as { backendResult: { data: { revision: number } } }).backendResult.data.revision

    // Layer 2c: fixing grip relation to target n1 (bar) clears the notice on subsequent edit
    const fixedSliderTx = await client.callTool({
      name: "openfairygui_backend_apply_transaction",
      arguments: {
        sessionId: opened.sessionId,
        expectedRevision: rev,
        operations: [{
          kind: "setDisplayNodeProps",
          selector: { packageId: "COMM0001", componentResourceId: "SLD90001", displayNodeId: "n2" },
          props: {
            relations: [{ targetNodeId: "n1", type: RelationType.Right_Right, usePercent: false }],
          },
        }],
      },
    })
    assert.equal(Boolean(fixedSliderTx.isError), false, JSON.stringify(fixedSliderTx))
    const fixedContent = fixedSliderTx.content as Array<{ type: string; text?: string }>
    assert.equal(fixedContent.length, 1, "fixing slider grip relation should clear craftLintNotice")
    rev = (fixedSliderTx.structuredContent as { backendResult: { data: { revision: number } } }).backendResult.data.revision

    // Layer 2d-pre: preflight_transaction strips trailing .xml natively via MCP beforeValidate
    const preflightXmlTx = await client.callTool({
      name: "openfairygui_backend_preflight_transaction",
      arguments: {
        sessionId: opened.sessionId,
        expectedRevision: rev,
        operations: [{
          kind: "renameResource",
          selector: { packageId: "COMM0001", resourceId: "MAIN0001" },
          newName: "MainPanel.xml.xml",
        }],
      },
    })
    assert.equal(Boolean(preflightXmlTx.isError), false, JSON.stringify(preflightXmlTx))
    const preflightResult = (preflightXmlTx.structuredContent as { backendResult: { ok: boolean; data?: { changedEntities?: Array<{ resourceId?: string }> } } }).backendResult
    assert.equal(preflightResult.ok, true)

    // Layer 2d: renaming a component with accidental trailing .xml auto-strips .xml to prevent .xml.xml on disk
    const renameXmlTx = await client.callTool({
      name: "openfairygui_backend_apply_transaction",
      arguments: {
        sessionId: opened.sessionId,
        expectedRevision: rev,
        operations: [{
          kind: "renameResource",
          selector: { packageId: "COMM0001", resourceId: "MAIN0001" },
          newName: "MainPanel.xml.xml",
        }],
      },
    })
    assert.equal(Boolean(renameXmlTx.isError), false, JSON.stringify(renameXmlTx))
    const renameXmlContent = renameXmlTx.content as Array<{ type: string; text?: string }>
    assert.deepEqual(Object.keys(renameXmlTx.structuredContent as Record<string, unknown>), ["backendResult"])
    assert.deepEqual(JSON.parse(renameXmlContent[0]!.text!), (renameXmlTx.structuredContent as { backendResult: unknown }).backendResult)
    assert.ok(
      renameXmlContent.some((c) => c.type === "text" && /\[componentNameNormalized\]/.test(c.text ?? "")),
      `Expected [componentNameNormalized] notice in content[], got: ${JSON.stringify(renameXmlContent)}`,
    )
    rev = (renameXmlTx.structuredContent as { backendResult: { data: { revision: number } } }).backendResult.data.revision

    const outlineAfterRename = await client.callTool({
      name: "openfairygui_backend_get_project_outline",
      arguments: { sessionId: opened.sessionId },
    })
    const outlinePkgs = (outlineAfterRename.structuredContent as { backendResult: { data: { packages: Array<{ id: string; resources: Array<{ id: string; name: string }> }> } } }).backendResult.data.packages
    const renamedMain = outlinePkgs.find((p) => p.id === "COMM0001")?.resources.find((r) => r.id === "MAIN0001")
    assert.equal(renamedMain?.name, "MainPanel", "MCP apply_transaction must strip trailing .xml from component names")

    // Layer 3a: import_image_assets returns non-blocking warnings for square sprite-sheet icons & large Common images
    const importedRes = await client.callTool({
      name: "import_image_assets",
      arguments: {
        sessionId: opened.sessionId,
        expectedRevision: rev,
        packageId: "COMM0001",
        items: [
          { filePath: sheet768Path, name: "icon_sheet.png", category: "icon", transparent: false },
          { filePath: bg1280Path, name: "scene_bg.png", category: "background", transparent: false },
        ],
      },
    })
    assert.equal(Boolean(importedRes.isError), false, JSON.stringify(importedRes))
    const imported = importedRes.structuredContent as { ok: boolean; warnings?: string[] }
    assert.equal(imported.ok, true)
    assert.ok(Array.isArray(imported.warnings) && imported.warnings.length >= 2, `Expected 2 warnings, got: ${JSON.stringify(imported.warnings)}`)
    assert.ok(imported.warnings.some((w) => w.includes("slice_sprite_sheet_assets")), `Missing sprite-sheet warning: ${JSON.stringify(imported.warnings)}`)
    assert.ok(imported.warnings.some((w) => w.includes("Common") && w.includes("业务分包")), `Missing Common bloat warning: ${JSON.stringify(imported.warnings)}`)
  } finally {
    await client.close().catch(() => undefined)
    await host.close()
  }
})

test("lintUamProjectCraft flags component-name-trailing-xml as an error", () => {
  const project: UamProject = {
    schemaVersion: "1.0",
    projectId: "XML00001",
    projectType: ProjectType.LayaBox,
    version: "3.0",
    fairyFile: "XmlTrap.fairy",
    branches: [],
    settings: {},
    packages: [{
      id: "COMM0001",
      name: "Common",
      resources: [{
        kind: "component",
        id: "CMP00001",
        name: "BtnPrimary.xml",
        path: "/",
        exported: true,
        favorite: false,
        branch: "",
        branchItemIds: [],
        component: {
          size: { width: 200, height: 64 },
          customData: "",
          properties: { extensionType: "", pivot: { x: 0, y: 0 }, pivotAsAnchor: false, opaque: true },
          displayList: [],
          controllers: [],
          transitions: [],
        },
      }],
    }],
  } as unknown as UamProject

  const report = lintUamProjectCraft(project)
  const hit = report.issues.find((i) => i.ruleId === "component-name-trailing-xml")
  assert.ok(hit, "Expected component-name-trailing-xml issue")
  assert.equal(hit.severity, "error")
  assert.match(hit.suggestion, /BtnPrimary/)
})
