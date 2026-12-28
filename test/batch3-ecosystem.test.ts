import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { createNodeBackendRuntime } from "@openfairygui/backend/node"
import {
  Document,
  ImageResource,
  Package,
  ProjectType,
  Component as FguiComponent,
  GImage,
  GTextField,
  Controller,
} from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"

import { dedupeDuplicateAssets, pruneUnusedAssets } from "../src/server/asset-governance"
import { GameExportService } from "../src/server/export-game"
import { startMakerHost } from "../src/server/index"

// Valid 1x1 red PNG
const PNG_A = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64",
)
// Valid 1x1 blue PNG (distinct bytes)
const PNG_B = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==",
  "base64",
)
// Valid 1x1 green PNG (distinct bytes)
const PNG_C = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
)

async function createCodegenFixtureProject(projectDir: string) {
  await mkdir(projectDir, { recursive: true })
  const doc = new Document()
  doc.getRoot().setProjectId("codegen-fixture").setProjectType(ProjectType.LayaBox).setVersion("5.0")

  const pkg = doc.createPackage("Main")
  pkg.setId("MAIN0001")
  pkg.setGenCode(true)

  const panel = doc.createComponent("MainPanel")
  panel.setId("PNL00001")
  panel.setPath("/")
  panel.setExported(true)
  panel.setSize(640, 360)

  const ctrl = doc.createController("tab")
  ctrl.addPage(doc.createControllerPage("home").setId("0"))
  ctrl.addPage(doc.createControllerPage("shop").setId("1"))
  panel.addController(ctrl)

  const title = doc.createGTextField("titleLabel")
  title.setId("n0_title")
  title.setXY(24, 24)
  title.setSize(200, 40)
  title.setText("Hello")
  panel.addChild(title)

  const unnamed = doc.createGTextField("n1")
  unnamed.setId("n1_noname")
  unnamed.setXY(24, 80)
  unnamed.setSize(120, 30)
  unnamed.setText("Ignored")
  panel.addChild(unnamed)

  pkg.addResource(panel)

  const fairyPath = path.join(projectDir, "CodegenDemo.fairy")
  await new NodeIO().writeProject(doc, fairyPath)
  return fairyPath
}

async function createGovernanceFixtureProject(projectDir: string) {
  await mkdir(projectDir, { recursive: true })
  const doc = new Document()
  doc.getRoot().setProjectId("gov-fixture").setProjectType(ProjectType.LayaBox).setVersion("5.0")

  // Common package with canonical exported image (PNG_A)
  const commonPkg: Package = doc.createPackage("Common")
  commonPkg.setId("COMM0001")
  const commonImg: ImageResource = doc.createImageResource("btn_common.png")
  commonImg.setId("IMGCOM01")
  commonImg.setPath("/")
  commonImg.setFileName("btn_common.png")
  commonImg.setExported(true)
  commonPkg.addResource(commonImg)

  // Lobby package with duplicate, exported duplicate, scale9 duplicate, unused, exported unused
  const lobbyPkg: Package = doc.createPackage("Lobby")
  lobbyPkg.setId("LOBB0001")

  const dupImg = doc.createImageResource("btn_dup.png")
  dupImg.setId("IMGDUP01")
  dupImg.setPath("/")
  dupImg.setFileName("btn_dup.png")
  dupImg.setExported(false)
  lobbyPkg.addResource(dupImg)

  const dupExportedImg = doc.createImageResource("btn_dup_exported.png")
  dupExportedImg.setId("IMGDUP02")
  dupExportedImg.setPath("/")
  dupExportedImg.setFileName("btn_dup_exported.png")
  dupExportedImg.setExported(true)
  lobbyPkg.addResource(dupExportedImg)

  const dupScale9Img = doc.createImageResource("btn_dup_scale9.png")
  dupScale9Img.setId("IMGDUP03")
  dupScale9Img.setPath("/")
  dupScale9Img.setFileName("btn_dup_scale9.png")
  dupScale9Img.setExported(false)
  dupScale9Img.setScaleOption(1)
  dupScale9Img.setScale9Grid([2, 2, 4, 4])
  lobbyPkg.addResource(dupScale9Img)

  const unusedImg = doc.createImageResource("orphan_unused.png")
  unusedImg.setId("IMGUNU01")
  unusedImg.setPath("/")
  unusedImg.setFileName("orphan_unused.png")
  unusedImg.setExported(false)
  lobbyPkg.addResource(unusedImg)

  const exportedUnusedImg = doc.createImageResource("exported_unused.png")
  exportedUnusedImg.setId("IMGEXP01")
  exportedUnusedImg.setPath("/")
  exportedUnusedImg.setFileName("exported_unused.png")
  exportedUnusedImg.setExported(true)
  lobbyPkg.addResource(exportedUnusedImg)

  const lobbyPanel: FguiComponent = doc.createComponent("LobbyPanel")
  lobbyPanel.setId("PNLLOB01")
  lobbyPanel.setPath("/")
  lobbyPanel.setExported(true)
  lobbyPanel.setSize(400, 300)

  const imgNode: GImage = doc.createGImage("dupBg")
  imgNode.setId("n0_bg")
  imgNode.setSrc("IMGDUP01")
  imgNode.setXY(0, 0)
  imgNode.setSize(200, 80)
  lobbyPanel.addChild(imgNode)

  const s9Node: GImage = doc.createGImage("s9Bg")
  s9Node.setId("n1_s9")
  s9Node.setSrc("IMGDUP03")
  s9Node.setXY(0, 100)
  s9Node.setSize(200, 80)
  lobbyPanel.addChild(s9Node)

  lobbyPkg.addResource(lobbyPanel)

  const fairyPath = path.join(projectDir, "GovDemo.fairy")
  await new NodeIO().writeProject(doc, fairyPath)
  await writeFile(path.join(projectDir, "assets", "Common", "btn_common.png"), PNG_A)
  await writeFile(path.join(projectDir, "assets", "Lobby", "btn_dup.png"), PNG_A)
  await writeFile(path.join(projectDir, "assets", "Lobby", "btn_dup_exported.png"), PNG_A)
  await writeFile(path.join(projectDir, "assets", "Lobby", "btn_dup_scale9.png"), PNG_A)
  await writeFile(path.join(projectDir, "assets", "Lobby", "orphan_unused.png"), PNG_B)
  await writeFile(path.join(projectDir, "assets", "Lobby", "exported_unused.png"), PNG_C)
  return fairyPath
}

test("GameExportService generates LayaBox TypeScript and Unity C# binding code while preserving .meta and custom files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fairygui-batch3-codegen-"))
  const projectDir = path.join(root, "project")
  const dataDir = path.join(root, "data")
  const outFui = path.join(root, "game-fui")
  const outCodeTs = path.join(root, "game-code-ts")
  const outCodeCs = path.join(root, "game-code-cs")
  try {
    await createCodegenFixtureProject(projectDir)
    const runtime = createNodeBackendRuntime({ allowedProjectRoots: [root] })
    const opened = await runtime.openSession({ projectPath: projectDir })
    if (!opened.ok) assert.fail(opened.error.message)
    const stateBeforeExport = runtime.readSessionState({ sessionId: opened.data.sessionId })
    if (!stateBeforeExport.ok) assert.fail(stateBeforeExport.error.message)

    const exporter = new GameExportService(runtime, dataDir, runtime)
    await exporter.init()

    // Pre-create Unity .meta and custom helper inside code output dir to prove non-destructive atomic copy.
    await mkdir(path.join(outCodeTs, "Main"), { recursive: true })
    await writeFile(path.join(outCodeTs, "Main", "UI_MainPanel.ts.meta"), "fileFormatVersion: 2\nguid: abcdef123456\n")
    await writeFile(path.join(outCodeTs, "Main", "CustomHelper.ts"), "export const keepMe = true;\n")

    const tsResult = await exporter.exportSession({
      sessionId: opened.data.sessionId,
      expectedRevision: opened.data.revision,
      outputDir: outFui,
      targetType: "layabox",
      generateCode: true,
      codeOutputDir: outCodeTs,
      codeNamespace: "Game.UI",
      codeIgnoreNoname: true,
      codeGetMemberByName: true,
    })
    if (!tsResult.ok) assert.fail(tsResult.error.message)

    assert.equal(tsResult.codeEmitterId, "layabox-typescript")
    assert.ok(tsResult.codeFiles && tsResult.codeFiles.length >= 2, "must emit MainBinder.ts and UI_MainPanel.ts")
    const tsPanelPath = path.join(outCodeTs, "Main", "UI_MainPanel.ts")
    const tsBinderPath = path.join(outCodeTs, "Main", "MainBinder.ts")
    const tsPanelCode = await readFile(tsPanelPath, "utf8")
    const tsBinderCode = await readFile(tsBinderPath, "utf8")
    assert.match(tsPanelCode, /class UI_MainPanel/, "generated TS class must exist")
    assert.match(tsPanelCode, /m_titleLabel/, "named child must be emitted")
    assert.doesNotMatch(tsPanelCode, /m_n1\b/, "ignoreNoname must exclude default n1 node")
    assert.match(tsPanelCode, /getChild\("titleLabel"\)/, "getMemberByName must emit getChild by name")
    assert.match(tsBinderCode, /MainBinder/, "generated binder must exist")

    // Verify pre-existing .meta and handwritten files were untouched!
    assert.equal(await readFile(path.join(outCodeTs, "Main", "UI_MainPanel.ts.meta"), "utf8"), "fileFormatVersion: 2\nguid: abcdef123456\n")
    assert.equal(await readFile(path.join(outCodeTs, "Main", "CustomHelper.ts"), "utf8"), "export const keepMe = true;\n")

    // Unity C# code generation
    const csResult = await exporter.exportSession({
      sessionId: opened.data.sessionId,
      expectedRevision: opened.data.revision,
      outputDir: path.join(root, "game-fui-unity"),
      targetType: "unity",
      generateCode: true,
      codeOutputDir: outCodeCs,
      codeNamespace: "MyGame.UI",
    })
    if (!csResult.ok) assert.fail(csResult.error.message)
    assert.equal(csResult.codeEmitterId, "unity-csharp")
    const csPanelCode = await readFile(path.join(outCodeCs, "Main", "UI_MainPanel.cs"), "utf8")
    assert.match(csPanelCode, /namespace MyGame\.UI\.Main/, "Unity C# namespace must apply")
    assert.match(csPanelCode, /public partial class UI_MainPanel/, "Unity C# partial class must be generated")

    // Verify non-destructive PublishCodeGenerationOverrides left session settings & dirty flag completely untouched
    const sessionAfterExport = runtime.getSession({ sessionId: opened.data.sessionId })
    assert.equal(sessionAfterExport.ok, true)
    if (sessionAfterExport.ok) {
      assert.equal(sessionAfterExport.data.dirty, false)
      assert.equal(sessionAfterExport.data.revision, opened.data.revision)
    }
    const stateAfterExport = runtime.readSessionState({ sessionId: opened.data.sessionId })
    assert.equal(stateAfterExport.ok, true)
    if (stateAfterExport.ok) {
      assert.deepEqual(stateAfterExport.data.project.settings, stateBeforeExport.data.project.settings)
      assert.deepEqual(stateAfterExport.data.project.packages[0]?.publish, stateBeforeExport.data.project.packages[0]?.publish)
    }

    // Verify fallback publishNode path (without backendRuntime) also emits code via non-destructive overrides
    const outCodeFallback = path.join(root, "game-code-fallback")
    const fallbackExporter = new GameExportService(runtime, dataDir)
    await fallbackExporter.init()
    const fallbackResult = await fallbackExporter.exportSession({
      sessionId: opened.data.sessionId,
      expectedRevision: opened.data.revision,
      outputDir: path.join(root, "game-fui-fallback"),
      targetType: "layabox",
      generateCode: true,
      codeOutputDir: outCodeFallback,
      codeNamespace: "Fallback.UI",
    })
    if (!fallbackResult.ok) assert.fail(fallbackResult.error.message)
    assert.equal(fallbackResult.codeEmitterId, "layabox-typescript")
    assert.match(await readFile(path.join(outCodeFallback, "Main", "UI_MainPanel.ts"), "utf8"), /class UI_MainPanel/)

    // Export profile round-trip persists codegen fields
    const savedProfile = await exporter.saveProfile({
      projectPath: projectDir,
      outputDir: outFui,
      targetType: "unity",
      exportOnSave: true,
      generateCode: true,
      codeOutputDir: outCodeCs,
      codeNamespace: "MyGame.UI",
      codeIgnoreNoname: true,
      codeGetMemberByName: false,
    })
    assert.equal(savedProfile.generateCode, true)
    assert.equal(savedProfile.codeNamespace, "MyGame.UI")
    const reloaded = new GameExportService(runtime, dataDir, runtime)
    await reloaded.init()
    const loadedProfile = reloaded.getProfile(projectDir)
    assert.equal(loadedProfile?.generateCode, true)
    assert.equal(loadedProfile?.codeOutputDir, path.resolve(outCodeCs))
    assert.equal(loadedProfile?.codeNamespace, "MyGame.UI")

    await runtime.closeSession({ sessionId: opened.data.sessionId })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("dedupeDuplicateAssets and pruneUnusedAssets perform safe atomic draft transactions respecting exported & 9-slice guards", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fairygui-batch3-gov-"))
  const projectDir = path.join(root, "project")
  try {
    await createGovernanceFixtureProject(projectDir)
    const runtime = createNodeBackendRuntime({ allowedProjectRoots: [root] })
    const opened = await runtime.openSession({ projectPath: projectDir })
    if (!opened.ok) assert.fail(opened.error.message)
    const sessionId = opened.data.sessionId
    const rev0 = opened.data.revision

    // 1. Dry-run dedupe
    const dedupeDry = await dedupeDuplicateAssets({ runtime, sessionId, expectedRevision: rev0, dryRun: true })
    if (!dedupeDry.ok) assert.fail(dedupeDry.message)
    assert.equal(dedupeDry.dryRun, true)
    assert.equal(dedupeDry.revision, rev0, "dryRun must not advance revision")
    assert.equal(dedupeDry.mergedCount, 1, "only non-exported matching-metadata duplicate should be merged")
    assert.equal(dedupeDry.retargetedReferenceCount, 1, "LobbyPanel reference should be planned for retarget")
    assert.equal(dedupeDry.skippedCount, 2, "exported duplicate + scale9 duplicate must be skipped")
    assert.equal(dedupeDry.groups[0]?.canonical.packageId, "COMM0001", "Common exported resource must be chosen as canonical")

    // 2. Apply dedupe
    const dedupeApplied = await dedupeDuplicateAssets({ runtime, sessionId, expectedRevision: rev0, dryRun: false })
    if (!dedupeApplied.ok) assert.fail(dedupeApplied.message)
    assert.equal(dedupeApplied.mergedCount, 1)
    assert.equal(dedupeApplied.dirty, true, "mutation must stay in unsaved draft")
    assert.ok(dedupeApplied.revision > rev0)

    // Verify LobbyPanel node now points to Common/IMGCOM01, IMGDUP01 removed, IMGDUP02 & IMGDUP03 kept
    const afterDedupeState = runtime.readSessionState({ sessionId })
    if (!afterDedupeState.ok) assert.fail(afterDedupeState.error.message)
    const lobbyPkg = afterDedupeState.data.project.packages.find((p) => p.id === "LOBB0001")!
    assert.equal(lobbyPkg.resources.some((r) => r.id === "IMGDUP01"), false, "duplicate IMGDUP01 must be removed")
    assert.equal(lobbyPkg.resources.some((r) => r.id === "IMGDUP02"), true, "exported duplicate IMGDUP02 must be preserved")
    assert.equal(lobbyPkg.resources.some((r) => r.id === "IMGDUP03"), true, "scale9 duplicate IMGDUP03 must be preserved")
    const lobbyComp = lobbyPkg.resources.find((r) => r.kind === "component" && r.id === "PNLLOB01")!
    assert.equal(lobbyComp.kind, "component")
    if (lobbyComp.kind === "component") {
      const bgNode = lobbyComp.component.displayList.find((n) => n.id === "n0_bg")!
      assert.equal(bgNode.kind, "image")
      if (bgNode.kind === "image") {
        assert.equal(bgNode.resource.packageId, "COMM0001", "retargeted image must point to Common package")
        assert.equal(bgNode.resource.resourceId, "IMGCOM01", "retargeted image must point to canonical IMGCOM01")
      }
    }

    // 3. Dry-run prune
    const pruneDry = await pruneUnusedAssets({ runtime, sessionId, expectedRevision: dedupeApplied.revision, dryRun: true })
    if (!pruneDry.ok) assert.fail(pruneDry.message)
    assert.equal(pruneDry.removedCount, 1, "only orphan_unused.png should be prunable")
    assert.equal(pruneDry.removed[0]?.resourceId, "IMGUNU01")

    // 4. Apply prune
    const pruneApplied = await pruneUnusedAssets({ runtime, sessionId, expectedRevision: dedupeApplied.revision, dryRun: false })
    if (!pruneApplied.ok) assert.fail(pruneApplied.message)
    assert.equal(pruneApplied.removedCount, 1)
    assert.ok(pruneApplied.revision > dedupeApplied.revision)

    const afterPruneState = runtime.readSessionState({ sessionId })
    if (!afterPruneState.ok) assert.fail(afterPruneState.error.message)
    const lobbyAfterPrune = afterPruneState.data.project.packages.find((p) => p.id === "LOBB0001")!
    assert.equal(lobbyAfterPrune.resources.some((r) => r.id === "IMGUNU01"), false, "orphan_unused.png must be pruned")
    assert.equal(lobbyAfterPrune.resources.some((r) => r.id === "IMGEXP01"), true, "exported_unused.png must be preserved")
    assert.equal(lobbyAfterPrune.resources.some((r) => r.id === "PNLLOB01"), true, "component must never be pruned")

    const validated = runtime.validateSession({ sessionId })
    if (!validated.ok) assert.fail(validated.error.message)
    assert.equal(validated.data.status, "valid")

    await runtime.closeSession({ sessionId })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("MCP tools dedupe_duplicate_assets and prune_unused_assets execute cleanly over StreamableHTTP", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fairygui-batch3-mcp-"))
  const projectDir = path.join(root, "project")
  const dataDir = path.join(root, "data")
  let host: Awaited<ReturnType<typeof startMakerHost>> | null = null
  let client: Client | null = null
  try {
    await createGovernanceFixtureProject(projectDir)
    const runtime = createNodeBackendRuntime({ allowedProjectRoots: [root] })
    host = await startMakerHost({
      port: 0,
      dataDir,
      runtime,
      headless: false,
    })

    const transport = new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${host.token}` } },
    })
    client = new Client({ name: "batch3-test", version: "1.0.0" })
    await client.connect(transport)

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await client!.callTool({ name, arguments: args })
      assert.equal(res.isError ?? false, false, `Tool ${name} failed: ${JSON.stringify(res)}`)
      return (res.structuredContent ?? JSON.parse((res.content as Array<{ text: string }>)[0]!.text)) as Record<string, any>
    }

    const openedRaw = await callTool("openfairygui_backend_open_session", { projectPath: projectDir })
    const opened = (openedRaw.backendResult ?? openedRaw) as { ok: boolean; data?: { sessionId: string; revision: number } }
    assert.equal(opened.ok, true, `open_session failed: ${JSON.stringify(openedRaw)}`)
    const sessionId = opened.data!.sessionId
    const rev0 = opened.data!.revision

    const dedupeRes = await callTool("dedupe_duplicate_assets", { sessionId, expectedRevision: rev0, dryRun: false })
    assert.equal(dedupeRes.ok, true)
    assert.equal(dedupeRes.mergedCount, 1)
    assert.equal(dedupeRes.retargetedReferenceCount, 1)

    const pruneRes = await callTool("prune_unused_assets", { sessionId, expectedRevision: dedupeRes.revision, dryRun: false })
    assert.equal(pruneRes.ok, true)
    assert.equal(pruneRes.removedCount, 1)

    await callTool("openfairygui_backend_close_session", { sessionId })
  } finally {
    await client?.close().catch(() => undefined)
    await host?.close().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})
