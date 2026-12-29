import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { createNodeBackendRuntime } from "@openfairygui/backend/node"
import { Document, ProjectType, RelationType, type UamProject } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"

import {
  diffLocaleStrings,
  entriesToCsv,
  extractProjectStringsFromUam,
  LocalizationService,
  normalizeLocaleCode,
  parseLocalizationCsv,
  parseStringsXml,
  serializeStringsXml,
} from "../src/server/localization"
import { startMakerHost } from "../src/server/index"
import { lintUamProjectCraft } from "../src/server/ui-craft-linter"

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

test("UI Craft Linter catches pivot, Relations stretch trap, cycle, modal dimmer, 9-slice, touch target, and narrow text issues", () => {
  const project = {
    projectId: "craft-test",
    version: "5.0",
    branches: [],
    packages: [{
      id: "PKG00001",
      name: "Main",
      resources: [
        {
          kind: "image",
          id: "IMG00001",
          name: "card.png",
          path: "/",
          exported: false,
          favorite: false,
          branch: "",
          branchItemIds: [],
          dimensions: { width: 100, height: 100 },
          image: { scaleOption: 0, scale9Grid: null, tileGridIndice: 0 },
        },
        {
          kind: "component",
          id: "BTN00001",
          name: "BadButton",
          path: "/",
          exported: true,
          favorite: false,
          branch: "",
          branchItemIds: [],
          component: {
            size: { width: 200, height: 64 },
            customData: "",
            properties: {
              extensionType: "Button",
              pivot: { x: 0, y: 0 },
              pivotAsAnchor: false,
              downEffect: 2,
              downEffectValue: 0.75,
              opaque: true,
            },
            displayList: [
              makeBaseNode({ kind: "image", id: "n0", name: "bg", size: { width: 200, height: 64 }, resource: { resourceId: "IMG00001" } }),
              makeBaseNode({
                kind: "text",
                id: "n1",
                name: "title",
                size: { width: 80, height: 32 },
                text: "超长的按钮说明文案一定超出宽度",
                fontSize: 22,
                singleLine: true,
                autoSize: 0,
              }),
            ],
            controllers: [],
            transitions: [],
          },
        },
        {
          kind: "component",
          id: "SCR00001",
          name: "BadPopup",
          path: "/",
          exported: true,
          favorite: false,
          branch: "",
          branchItemIds: [],
          component: {
            size: { width: 1280, height: 720 },
            customData: "",
            properties: { extensionType: "", pivot: { x: 0, y: 0 }, pivotAsAnchor: false, opaque: false },
            displayList: [
              makeBaseNode({
                kind: "graph",
                id: "n_dim",
                name: "modal_mask",
                graphType: 1,
                fillColor: "#99000000",
                size: { width: 1280, height: 720 },
                touchable: false,
              }),
              makeBaseNode({
                kind: "graph",
                id: "n_bar",
                name: "topBar",
                graphType: 1,
                fillColor: "#ff111827",
                size: { width: 1200, height: 64 },
                relations: [
                  { targetNodeId: "", type: RelationType.Left_Left, usePercent: false },
                  { targetNodeId: "", type: RelationType.Right_Right, usePercent: false },
                ],
              }),
              makeBaseNode({
                kind: "component",
                id: "n_btn",
                name: "smallBtn",
                size: { width: 32, height: 32 },
                resource: { resourceId: "BTN00001" },
                pivot: { x: 0.2, y: 0.2 },
                pivotAsAnchor: false,
              }),
              makeBaseNode({
                kind: "graph",
                id: "n_anim",
                name: "bounceCard",
                graphType: 1,
                size: { width: 300, height: 200 },
                relations: [{ targetNodeId: "n_cycle_b", type: RelationType.Left_Left, usePercent: false }],
              }),
              makeBaseNode({
                kind: "graph",
                id: "n_cycle_b",
                name: "cycleB",
                graphType: 1,
                size: { width: 100, height: 40 },
                relations: [
                  { targetNodeId: "n_anim", type: RelationType.Left_Left, usePercent: false },
                  { targetNodeId: "n_missing", type: RelationType.Top_Top, usePercent: false },
                ],
              }),
              makeBaseNode({
                kind: "image",
                id: "n_stretch_img",
                name: "stretchedCard",
                size: { width: 420, height: 100 },
                resource: { resourceId: "IMG00001" },
              }),
            ],
            controllers: [],
            transitions: [{
              name: "popIn",
              autoPlay: false,
              autoPlayTimes: 1,
              autoPlayDelay: 0,
              fps: 24,
              options: 0,
              items: [{
                name: "",
                time: 0,
                actionType: 2, // Scale
                targetNodeId: "n_anim",
                tween: true,
                duration: 6,
                startValue: [0.8, 0.8],
                endValue: [1, 1],
                easeType: 5,
                repeat: 0,
                yoyo: false,
                label: "",
                endLabel: "",
                path: "",
              }],
            }],
          },
        },
        {
          kind: "component",
          id: "GOOD0001",
          name: "GoodButton",
          path: "/",
          exported: true,
          favorite: false,
          branch: "",
          branchItemIds: [],
          component: {
            size: { width: 200, height: 64 },
            customData: "",
            properties: {
              extensionType: "Button",
              pivot: { x: 0.5, y: 0.5 },
              pivotAsAnchor: false,
              downEffect: 2,
              downEffectValue: 0.95,
              opaque: true,
            },
            displayList: [
              makeBaseNode({
                kind: "graph",
                id: "n0",
                name: "bg",
                graphType: 1,
                size: { width: 200, height: 64 },
                relations: [{ targetNodeId: "", type: RelationType.Size, usePercent: false }],
              }),
              makeBaseNode({
                kind: "text",
                id: "n1",
                name: "title",
                size: { width: 176, height: 48 },
                text: "开始",
                fontSize: 22,
                singleLine: true,
                autoSize: 3,
                relations: [{ targetNodeId: "", type: RelationType.Size, usePercent: false }],
              }),
            ],
            controllers: [],
            transitions: [],
          },
        },
      ],
    }],
  } as unknown as UamProject

  const badReport = lintUamProjectCraft(project)
  const ruleIds = new Set(badReport.issues.map((i) => i.ruleId))
  assert.ok(ruleIds.has("button-scale-missing-center-pivot"))
  assert.ok(ruleIds.has("button-down-effect-too-harsh"))
  assert.ok(ruleIds.has("reusable-skin-missing-size-relation"))
  assert.ok(ruleIds.has("text-narrow-single-line-risk"))
  assert.ok(ruleIds.has("modal-dimmer-click-through"))
  assert.ok(ruleIds.has("modal-dimmer-missing-size-relation"))
  assert.ok(ruleIds.has("relations-css-stretch-trap"))
  assert.ok(ruleIds.has("relations-cycle"))
  assert.ok(ruleIds.has("relations-dangling-target"))
  assert.ok(ruleIds.has("scaled-node-missing-center-pivot"))
  assert.ok(ruleIds.has("button-instance-pivot-override"))
  assert.ok(ruleIds.has("touch-target-too-small"))
  assert.ok(ruleIds.has("non-uniform-stretch-without-scale9"))
  assert.ok(badReport.summary.score < 50)
  assert.ok(badReport.suggestedFixPrompt.includes("relations-css-stretch-trap"))

  const goodReport = lintUamProjectCraft(project, { packageId: "PKG00001", componentId: "GOOD0001" })
  assert.equal(goodReport.summary.totalIssues, 0)
  assert.equal(goodReport.summary.score, 100)
  assert.equal(goodReport.suggestedFixPrompt, "")
})

test("UI Craft Linter flags atlas BitmapFonts missing disableTrim (project-wide and cross-package component-scoped)", () => {
  const project = {
    projectId: "font-trim-lint",
    version: "5.0",
    branches: [],
    packages: [
      {
        id: "COMMON01",
        name: "Common",
        resources: [
          {
            kind: "image",
            id: "ATL_BAD1",
            name: "legacy_num_atlas.png",
            path: "/fonts/",
            exported: false,
            favorite: false,
            branch: "",
            branchItemIds: [],
            dimensions: { width: 256, height: 256 },
            image: { smoothing: true, duplicatePadding: false, scaleOption: 0, scale9Grid: null, tileGridIndice: 0 },
          },
          {
            kind: "font",
            id: "FNT_BAD1",
            name: "legacy_num",
            path: "/fonts/",
            exported: true,
            favorite: false,
            branch: "",
            branchItemIds: [],
            fileName: "legacy_num.fnt",
            font: { textureId: "ATL_BAD1", ttf: true, tint: false, autoScale: true, hasChannel: false, fontSize: 48, xAdvance: 0, lineHeight: 56, renderMode: "", samplePointSize: 0 },
          },
          {
            kind: "image",
            id: "ATL_OK01",
            name: "safe_num_atlas.png",
            path: "/fonts/",
            exported: false,
            favorite: false,
            branch: "",
            branchItemIds: [],
            dimensions: { width: 256, height: 256 },
            image: { smoothing: true, duplicatePadding: false, disableTrim: true, scaleOption: 0, scale9Grid: null, tileGridIndice: 0 },
          },
          {
            kind: "font",
            id: "FNT_OK01",
            name: "safe_num",
            path: "/fonts/",
            exported: true,
            favorite: false,
            branch: "",
            branchItemIds: [],
            fileName: "safe_num.fnt",
            font: { textureId: "ATL_OK01", ttf: true, tint: false, autoScale: true, hasChannel: false, fontSize: 48, xAdvance: 0, lineHeight: 56, renderMode: "", samplePointSize: 0 },
          },
          {
            kind: "font",
            id: "FNT_LOOS",
            name: "loose_num",
            path: "/fonts/",
            exported: true,
            favorite: false,
            branch: "",
            branchItemIds: [],
            fileName: "loose_num.fnt",
            font: { textureId: "", ttf: false, tint: false, autoScale: true, hasChannel: false, fontSize: 48, xAdvance: 0, lineHeight: 56, renderMode: "", samplePointSize: 0 },
          },
        ],
      },
      {
        id: "BATTLE01",
        name: "Battle",
        resources: [
          {
            kind: "component",
            id: "HUD_BAD1",
            name: "BattleHudLegacy",
            path: "/",
            exported: true,
            favorite: false,
            branch: "",
            branchItemIds: [],
            component: {
              size: { width: 400, height: 120 },
              customData: "",
              properties: { extensionType: "", pivot: { x: 0, y: 0 }, pivotAsAnchor: false, opaque: false },
              displayList: [
                makeBaseNode({ kind: "text", id: "n1", name: "scoreA", font: "ui://COMMON01FNT_BAD1", text: "24,680", fontSize: 32, size: { width: 180, height: 48 }, singleLine: true, autoSize: 3 }),
                makeBaseNode({ kind: "text", id: "n2", name: "scoreB", font: "ui://COMMON01FNT_BAD1", text: "18,450", fontSize: 32, size: { width: 180, height: 48 }, singleLine: true, autoSize: 3 }),
              ],
              controllers: [],
              transitions: [],
            },
          },
          {
            kind: "component",
            id: "HUD_OK01",
            name: "BattleHudSafe",
            path: "/",
            exported: true,
            favorite: false,
            branch: "",
            branchItemIds: [],
            component: {
              size: { width: 400, height: 120 },
              customData: "",
              properties: { extensionType: "", pivot: { x: 0, y: 0 }, pivotAsAnchor: false, opaque: false },
              displayList: [
                makeBaseNode({ kind: "text", id: "n1", name: "scoreSafe", font: "ui://COMMON01FNT_OK01", text: "24,680", fontSize: 32, size: { width: 180, height: 48 }, singleLine: true, autoSize: 3 }),
                makeBaseNode({ kind: "text", id: "n2", name: "scoreLoose", font: "ui://COMMON01FNT_LOOS", text: "99", fontSize: 32, size: { width: 120, height: 48 }, singleLine: true, autoSize: 3 }),
              ],
              controllers: [],
              transitions: [],
            },
          },
        ],
      },
    ],
  } as unknown as UamProject

  // Full project scan reports the untrimmed atlas font exactly once (deduplicated) and ignores disableTrim=true & loose fonts.
  const fullReport = lintUamProjectCraft(project)
  const fontIssues = fullReport.issues.filter((i) => i.ruleId === "bitmap-font-atlas-trim-enabled")
  assert.equal(fontIssues.length, 1)
  assert.equal(fontIssues[0]?.packageName, "Common")
  assert.equal(fontIssues[0]?.componentId, "FNT_BAD1")
  assert.equal(fontIssues[0]?.nodeId, "ATL_BAD1")

  // Cross-package component-scoped scan on BattleHudLegacy catches the untrimmed Common font once.
  const scopedBad = lintUamProjectCraft(project, { packageId: "BATTLE01", componentId: "HUD_BAD1" })
  const scopedFontIssues = scopedBad.issues.filter((i) => i.ruleId === "bitmap-font-atlas-trim-enabled")
  assert.equal(scopedFontIssues.length, 1)
  assert.equal(scopedFontIssues[0]?.componentId, "HUD_BAD1")

  // Safe component referencing disableTrim=true font + loose font scores 100 with zero issues.
  const scopedSafe = lintUamProjectCraft(project, { packageId: "BATTLE01", componentId: "HUD_OK01" })
  assert.equal(scopedSafe.summary.totalIssues, 0)
  assert.equal(scopedSafe.summary.score, 100)
})

test("Localization extracts FairyGUI strings.xml keys, round-trips XML & CSV, and persists per-project locales safely", async () => {
  const project = {
    projectId: "i18n-test",
    version: "5.0",
    branches: ["en", "jp"],
    packages: [{
      id: "PKG1",
      name: "Lobby",
      resources: [{
        kind: "component",
        id: "COMP1",
        name: "Main",
        path: "/",
        exported: true,
        favorite: false,
        branch: "",
        branchItemIds: [],
        component: {
          size: { width: 1280, height: 720 },
          customData: "",
          properties: { extensionType: "" },
          displayList: [
            makeBaseNode({
              kind: "text",
              id: "n0",
              name: "heading",
              size: { width: 320, height: 48 },
              text: "冒险大厅",
              fontSize: 28,
              singleLine: true,
              autoSize: 0,
              tooltips: "点击进入",
              gears: [{
                kind: "text",
                controllerName: "tab",
                states: [{ pageId: "0", value: { text: "大厅" } }, { pageId: "1", value: { text: "商城" } }],
                defaultValue: { text: "默认" },
              }],
            }),
            makeBaseNode({
              kind: "text",
              id: "n_num",
              name: "goldValue",
              size: { width: 120, height: 30 },
              text: "999,999",
              fontSize: 20,
            }),
            makeBaseNode({
              kind: "component",
              id: "n1",
              name: "startBtn",
              size: { width: 220, height: 68 },
              resource: { resourceId: "BTN1" },
              instanceProperties: { extensionType: "Button", title: "开始游戏", selectedTitle: "准备中" },
              propertyOverrides: [{ target: "badge.label", propertyId: 0, value: "新活动" }],
            }),
            makeBaseNode({
              kind: "textInput",
              id: "n2",
              name: "nickInput",
              size: { width: 260, height: 44 },
              text: "勇者",
              promptText: "请输入角色名",
              fontSize: 20,
              singleLine: true,
            }),
            makeBaseNode({
              kind: "list",
              id: "n3",
              name: "taskList",
              size: { width: 400, height: 240 },
              listItems: [
                {
                  title: "每日签到",
                  selectedTitle: "已选中任务",
                  propertyOverrides: [{ target: "desc", propertyId: 0, value: "登录即领" }],
                },
              ],
            }),
            makeBaseNode({
              kind: "comboBox",
              id: "n4",
              name: "langBox",
              size: { width: 200, height: 44 },
              title: "中文",
              items: ["中文", "English"],
            }),
          ],
          controllers: [],
          transitions: [],
        },
      }],
    }],
  } as unknown as UamProject

  const extracted = extractProjectStringsFromUam(project)
  assert.deepEqual(extracted.branches, ["en", "jp"])
  const keys = new Set(extracted.entries.map((e) => e.key))
  assert.ok(keys.has("PKG1COMP1-n0"))
  assert.ok(keys.has("PKG1COMP1-n0-tips"))
  assert.ok(keys.has("PKG1COMP1-n0-texts_0"))
  assert.ok(keys.has("PKG1COMP1-n0-texts_1"))
  assert.ok(keys.has("PKG1COMP1-n0-texts_def"))
  assert.ok(keys.has("PKG1COMP1-n1"))
  // Official FairyGUI TranslationHelper key grammar (via @openfairygui/core):
  assert.ok(keys.has("PKG1COMP1-n1-0"), "Button selectedTitle must use official -0 suffix")
  assert.equal(keys.has("PKG1COMP1-n1-selectedTitle"), false, "Legacy -selectedTitle suffix must not be emitted")
  assert.ok(keys.has("PKG1COMP1-n1-cp-badge.label"))
  assert.ok(keys.has("PKG1COMP1-n2"))
  assert.ok(keys.has("PKG1COMP1-n2-prompt"))
  assert.ok(keys.has("PKG1COMP1-n3-0"), "List item title must use official -<index> suffix")
  assert.ok(keys.has("PKG1COMP1-n3-0-0"), "List item selectedTitle must use official -<index>-0 suffix")
  assert.ok(keys.has("PKG1COMP1-n3-0-desc"), "List item propertyOverride must use official -<index>-<target> suffix")
  assert.ok(keys.has("PKG1COMP1-n4"), "ComboBox title must be extracted")
  assert.ok(keys.has("PKG1COMP1-n4-0"), "ComboBox item title must use official -<index> suffix")
  assert.ok(keys.has("PKG1COMP1-n4-1"))
  assert.equal(keys.has("PKG1COMP1-n_num"), false, "pure numeric string should be skipped by default")
  assert.match(extracted.stringsXml, /mz="startBtn"/, "Serialized strings.xml should emit official mz nodeName attr")
  assert.match(extracted.stringsXml, /<!-- Lobby\/Main -->/, "Serialized strings.xml should emit official package/component group comments")

  // XML round-trip with special characters & UBB markup
  const sampleMap = {
    "PKG1COMP1-n0": '[color=#ffd700]Adventure & "Lobby"[/color]',
    "PKG1COMP1-n1": "Play <Now>",
  }
  const xml = serializeStringsXml(sampleMap)
  assert.deepEqual(parseStringsXml(xml), sampleMap)

  // CSV round-trip with commas and quotes
  const csv = entriesToCsv(extracted.entries, {
    "PKG1COMP1-n0": 'Adventure, "Hall"',
    "PKG1COMP1-n1": "Start Game",
  }, "en-US")
  const parsedCsv = parseLocalizationCsv(csv)
  assert.equal(parsedCsv["PKG1COMP1-n0"], 'Adventure, "Hall"')
  assert.equal(parsedCsv["PKG1COMP1-n1"], "Start Game")

  // Diff & LocalizationService persistence
  const diff = diffLocaleStrings(extracted.entries, sampleMap)
  assert.equal(diff.translatedCount, 2)
  assert.equal(diff.missingCount, extracted.entries.length - 2)

  assert.throws(() => normalizeLocaleCode("../escape"))
  const dataDir = await mkdtemp(join(os.tmpdir(), "fgui-i18n-test-"))
  try {
    const svc = new LocalizationService(dataDir)
    const projectPath = join(dataDir, "MyGame")
    const saved1 = await svc.saveLocaleStrings({
      projectPath,
      locale: "en-US",
      entries: sampleMap,
      projectEntries: extracted.entries,
    })
    assert.equal(saved1.locale, "en-US")
    assert.equal(saved1.stats.translatedCount, 2)

    const saved2 = await svc.saveLocaleStrings({
      projectPath,
      locale: "en-US",
      entries: { "PKG1COMP1-n2-prompt": "Enter hero name" },
      merge: true,
      projectEntries: extracted.entries,
    })
    assert.equal(saved2.stats.translatedCount, 3)
    assert.equal(saved2.translations["PKG1COMP1-n0"], sampleMap["PKG1COMP1-n0"])

    const list = await svc.listLocales(projectPath, extracted.entries)
    assert.equal(list.length, 1)
    assert.equal(list[0]!.locale, "en-US")
    assert.equal(list[0]!.translatedCount, 3)

    assert.equal(await svc.deleteLocale(projectPath, "en-US"), true)
    assert.equal((await svc.listLocales(projectPath, extracted.entries)).length, 0)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test("MCP exposes lint_component_craft, extract_project_strings, save_locale_strings, and list_project_locales end-to-end", async () => {
  const workDir = await mkdtemp(join(os.tmpdir(), "fgui-craft-mcp-"))
  const dataDir = join(workDir, "data")
  const projectDir = join(workDir, "DemoProject")
  const token = "craft-i18n-mcp-test-token-24ch"
  let host: Awaited<ReturnType<typeof startMakerHost>> | undefined
  let client: Client | undefined

  try {
    const doc = new Document()
    doc.getRoot().setProjectId("craft-mcp-proj")
    const pkg = doc.createPackage("Main").setId("MAIN0001")
    const comp = doc.createComponent("Lobby").setId("LOBBY001").setExported(true).setSize(1280, 720)
    comp
      .addChild(doc.createGGraph("bg").setId("n0").setXY(0, 0).setSize(1280, 720).setGraphType(1).setFillColor("#ff1e293b"))
      .addChild(doc.createGTextField("title").setId("n1").setXY(40, 24).setSize(300, 48).setFontSize(28).setText("勇者大厅"))
      .addChild(doc.createGGraph("card").setId("n2").setXY(40, 100).setSize(200, 120).setGraphType(1).setFillColor("#ff334155"))
    pkg.addResource(comp)
    await mkdir(projectDir, { recursive: true })
    const fairyPath = join(projectDir, "Demo.fairy")
    await new NodeIO().writeProject(doc, fairyPath)

    host = await startMakerHost({ port: 0, token, dataDir, runtime: createNodeBackendRuntime({ allowedProjectRoots: [projectDir] }) })
    const transport = new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    })
    client = new Client({ name: "craft-i18n-test", version: "1.0.0" })
    await client.connect(transport)

    const openRes = await client.callTool({ name: "openfairygui_backend_open_session", arguments: { projectPath: projectDir } })
    const opened = JSON.parse((openRes.content as Array<{ text: string }>)[0]!.text) as { ok: boolean; data: { sessionId: string } }
    assert.equal(opened.ok, true)
    const sessionId = opened.data.sessionId

    const lintRes = await client.callTool({ name: "lint_component_craft", arguments: { sessionId } })
    const lintData = JSON.parse((lintRes.content as Array<{ text: string }>)[0]!.text)
    assert.equal(lintData.ok, true)
    assert.ok(lintData.issues.some((i: { ruleId: string }) => i.ruleId === "screen-missing-relations"))

    const extRes = await client.callTool({ name: "extract_project_strings", arguments: { sessionId } })
    const extData = JSON.parse((extRes.content as Array<{ text: string }>)[0]!.text)
    assert.equal(extData.ok, true)
    assert.equal(extData.totalEntries, 1)
    assert.equal(extData.entries[0].key, "MAIN0001LOBBY001-n1")
    assert.equal(extData.entries[0].sourceText, "勇者大厅")

    const saveRes = await client.callTool({
      name: "save_locale_strings",
      arguments: {
        sessionId,
        locale: "en-US",
        entries: { "MAIN0001LOBBY001-n1": "Hero Hall" },
      },
    })
    const saveData = JSON.parse((saveRes.content as Array<{ text: string }>)[0]!.text)
    assert.equal(saveData.ok, true)
    assert.equal(saveData.stats.coveragePercent, 100)

    const listRes = await client.callTool({ name: "list_project_locales", arguments: { sessionId } })
    const listData = JSON.parse((listRes.content as Array<{ text: string }>)[0]!.text)
    assert.equal(listData.ok, true)
    assert.equal(listData.locales.length, 1)
    assert.equal(listData.locales[0].locale, "en-US")
    assert.equal(listData.locales[0].coveragePercent, 100)
  } finally {
    await client?.close().catch(() => undefined)
    await host?.close().catch(() => undefined)
    await rm(workDir, { recursive: true, force: true })
  }
})

test("OpenFairyGUI v0.17.0: lintUamProjectCraft surfaces gear-text-icon-missing-default (including ComboBox items[0]) and saveSession reports incremental writtenPaths/deletedPaths", async () => {
  const gearMissingDefault = (kind: "text" | "icon", value: Record<string, string>) => ({
    kind,
    name: kind === "text" ? "gearText" : "gearIcon",
    controllerName: "state",
    states: [{ pageId: "1", value }],
    defaultValue: null,
    condition: "",
    positionsInPercent: false,
    tween: false,
    tweenDuration: 0.3,
    tweenDelay: 0,
    easeType: 5,
    customEasePath: "",
  })

  const project = {
    projectId: "gear-lint-v17",
    version: "5.0",
    packages: [{
      id: "PKG00001",
      name: "Main",
      resources: [
        {
          kind: "component",
          id: "COMP_BAD",
          name: "StatusCard",
          path: "/",
          exported: true,
          favorite: false,
          branch: "",
          branchItemIds: [],
          component: {
            size: { width: 320, height: 180 },
            customData: "",
            properties: { extensionType: "" },
            controllers: [{
              name: "state",
              selectedIndex: 0,
              autoRadioGroupDepth: false,
              alias: "",
              exported: false,
              homePageType: "default",
              homePage: "",
              pages: [
                { id: "0", name: "Idle", remark: "" },
                { id: "1", name: "Active", remark: "" },
              ],
              actions: [],
            }],
            transitions: [],
            displayList: [
              // Positive: Block-6 text with missing GearText default on uncovered page 0
              makeBaseNode({
                kind: "text",
                id: "n_text",
                name: "statusLabel",
                text: "Initial",
                autoClearText: false,
                gears: [gearMissingDefault("text", { text: "Active" })],
              }),
              // Positive: Block-6 ComboBox with empty title but non-empty items[0] fallback
              makeBaseNode({
                kind: "comboBox",
                id: "n_combo",
                name: "modeCombo",
                title: "",
                icon: "",
                items: ["Easy", "Hard"],
                icons: [],
                values: ["easy", "hard"],
                selectedIndex: 0,
                visibleItemCount: 10,
                popupDirection: 0,
                gears: [gearMissingDefault("text", { text: "Locked" })],
              }),
              // Negative: autoClearText=true has no runtime Block-6 initial text
              makeBaseNode({
                kind: "text",
                id: "n_autoclear",
                name: "tempLabel",
                text: "Placeholder",
                autoClearText: true,
                gears: [gearMissingDefault("text", { text: "Active" })],
              }),
              // Negative: explicit empty defaultValue is intentional
              makeBaseNode({
                kind: "text",
                id: "n_explicit",
                name: "explicitLabel",
                text: "Initial",
                autoClearText: false,
                gears: [{ ...gearMissingDefault("text", { text: "Active" }), defaultValue: { text: "" } }],
              }),
              // Negative: GLoader reads url in Block-5 Setup_BeforeAdd
              makeBaseNode({
                kind: "loader",
                id: "n_loader",
                name: "badgeLoader",
                url: "ui://PKG00001ICON0001",
                gears: [gearMissingDefault("icon", { icon: "ui://PKG00001ICON0002" })],
              }),
            ],
          },
        },
        {
          kind: "component",
          id: "COMP_OK1",
          name: "CleanCard",
          path: "/",
          exported: true,
          favorite: false,
          branch: "",
          branchItemIds: [],
          component: {
            size: { width: 320, height: 180 },
            customData: "",
            properties: { extensionType: "" },
            controllers: [],
            transitions: [],
            displayList: [],
          },
        },
      ],
    }],
  } as unknown as UamProject

  const fullReport = lintUamProjectCraft(project)
  const gearIssues = fullReport.issues.filter((issue) => issue.ruleId === "gear-text-icon-missing-default")
  assert.equal(gearIssues.length, 2)
  assert.deepEqual(gearIssues.map((issue) => issue.nodeId).sort(), ["n_combo", "n_text"])
  assert.equal(gearIssues.every((issue) => issue.severity === "warning" && issue.category === "interaction"), true)
  assert.equal(gearIssues.find((issue) => issue.nodeId === "n_text")?.nodeName, "statusLabel")
  assert.equal(gearIssues.find((issue) => issue.nodeId === "n_combo")?.componentName, "StatusCard")

  // Scoped scan on CleanCard reports zero gear-text-icon-missing-default issues.
  const scopedClean = lintUamProjectCraft(project, { packageId: "PKG00001", componentId: "COMP_OK1" })
  assert.equal(scopedClean.issues.filter((issue) => issue.ruleId === "gear-text-icon-missing-default").length, 0)

  // Verify v0.17.0 incremental saveSession returns writtenPaths & deletedPaths and only rewrites dirty files.
  const workDir = await mkdtemp(join(os.tmpdir(), "fairygui-v17-inc-save-"))
  try {
    const projectDir = join(workDir, "proj")
    const doc = new Document()
    doc.getRoot().setProjectId("v17-inc-save").setProjectType(ProjectType.LayaBox)
    const pkg = doc.createPackage("Main").setId("MAIN0001")
    const compA = doc.createComponent("CompA").setId("COMPA001").setExported(true).setSize(200, 100)
    compA.addChild(doc.createGTextField("title").setId("n0").setXY(0, 0).setSize(200, 40).setText("Before"))
    const compB = doc.createComponent("CompB").setId("COMPB001").setExported(true).setSize(200, 100)
    pkg.addResource(compA).addResource(compB)
    await mkdir(projectDir, { recursive: true })
    await new NodeIO().writeProject(doc, join(projectDir, "Demo.fairy"))

    const runtime = createNodeBackendRuntime({ allowedProjectRoots: [projectDir] })
    const opened = await runtime.openSession({ projectPath: projectDir })
    if (!opened.ok) assert.fail(opened.error.message)

    // No-op save on clean session writes 0 files
    const noopSave = await runtime.saveSession({ sessionId: opened.data.sessionId, expectedRevision: opened.data.revision })
    if (!noopSave.ok) assert.fail(noopSave.error.message)
    assert.deepEqual(noopSave.data.writtenPaths, [])
    assert.deepEqual(noopSave.data.deletedPaths, [])

    // Mutate only CompA -> incremental save rewrites only CompA.xml, leaving CompB.xml untouched
    const edited = await runtime.applyTransaction({
      sessionId: opened.data.sessionId,
      expectedRevision: noopSave.data.revision,
      operations: [{
        kind: "setDisplayNodeProps",
        selector: { packageId: "MAIN0001", componentResourceId: "COMPA001", displayNodeId: "n0" },
        props: { text: "After" },
      }],
    })
    if (!edited.ok) assert.fail(edited.error.message)

    const incSave = await runtime.saveSession({ sessionId: opened.data.sessionId, expectedRevision: edited.data.revision })
    if (!incSave.ok) assert.fail(incSave.error.message)
    assert.ok(incSave.data.writtenPaths.some((p) => p.endsWith("CompA.xml")), `expected CompA.xml in ${JSON.stringify(incSave.data.writtenPaths)}`)
    assert.equal(incSave.data.writtenPaths.some((p) => p.endsWith("CompB.xml")), false, `did not expect untouched CompB.xml in ${JSON.stringify(incSave.data.writtenPaths)}`)
    assert.deepEqual(incSave.data.deletedPaths, [])

    await runtime.closeSession({ sessionId: opened.data.sessionId })
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
})
