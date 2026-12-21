import assert from "node:assert/strict"
import { access, mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { createNodeBackendRuntime } from "@openfairygui/backend/node"
import { Document } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"

import { DesignPluginHost } from "../../src/design-plugins/host"
import { DesignPluginRegistry } from "../../src/design-plugins/registry"
import { readCliArguments, runCli } from "../../src/server/cli"
import { DesignHandoffStore } from "../../src/server/design-handoff"
import { startMakerHost } from "../../src/server/index"

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(TEST_DIR, "../..")
const FIXTURES_DIR = path.resolve(TEST_DIR, "../fixtures/design-import")
const EXAMPLE_PLUGIN_DIR = path.resolve(REPO_ROOT, "docs/examples/external-design-plugin")

async function createExistingGameProject(projectDir: string) {
  const document = new Document()
  document.getRoot().setProjectId("phase-d-e2e-proj")
  const commonPkg = document.createPackage("Common").setId("COMM0001")
  commonPkg.addResource(document.createComponent("BtnPrimary").setId("BTNP0001").setExported(true).setSize(200, 64))
  const activityPkg = document.createPackage("Activity").setId("ACTV0001")
  activityPkg.addResource(document.createComponent("PromoPanel").setId("PRMO0001").setExported(true).setSize(960, 640))
  await mkdir(projectDir, { recursive: true })
  const fairyPath = path.join(projectDir, "ExistingGame.fairy")
  await new NodeIO().writeProject(document, fairyPath)
  return fairyPath
}

async function runCliQuiet<T>(argv: string[]): Promise<T> {
  const origWrite = process.stdout.write.bind(process.stdout)
  process.stdout.write = (() => true) as typeof process.stdout.write
  try {
    return (await runCli(argv)) as T
  } finally {
    process.stdout.write = origWrite
  }
}

test("Phase D CLI argument parser handles handoff subcommands and rejects invalid flags", () => {
  const inspected = readCliArguments(["handoff", "inspect", "demo.psd", "--plugin", "maker.builtin.psd", "--data-dir", "/tmp/d"])
  assert.equal("handoffAction" in inspected && inspected.handoffAction, "inspect")

  const extracted = readCliArguments([
    "handoff",
    "extract",
    "demo.fig",
    "--board",
    "1:2",
    "--board",
    "1:3",
    "--merge",
    "2:1",
    "--ignore",
    "2:9",
    "--data-dir",
    "/tmp/d",
  ])
  assert.equal("handoffAction" in extracted && extracted.handoffAction, "extract")
  if ("handoffAction" in extracted && extracted.handoffAction === "extract") {
    assert.deepEqual(extracted.boardIds, ["1:2", "1:3"])
    assert.deepEqual(extracted.mergeNodeIds, ["2:1"])
    assert.deepEqual(extracted.ignoreNodeIds, ["2:9"])
  }

  const compiledDry = readCliArguments(["handoff", "compile", "ho_123", "--dry-run"])
  assert.equal("handoffAction" in compiledDry && compiledDry.handoffAction, "compile")

  assert.throws(() => readCliArguments(["handoff", "compile", "ho_123", "--dry-run", "--out", "./out"]))
  assert.throws(() => readCliArguments(["import", "demo.psd", "--out", "./out", "--board", "1:2"]))
})

test("Phase D E2E (External Agent): out-of-band CLI handoff extract -> live Host /mcp incremental assembly -> Save Grant still enforced -> P3 handoff compile", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-phase-d-mcp-"))
  const dataDir = path.join(tempRoot, "maker-data")
  const existingProjectDir = path.join(tempRoot, "ExistingGame")
  const compiledProjectDir = path.join(tempRoot, "CompiledNewProject")
  const fairyPath = await createExistingGameProject(existingProjectDir)
  const psdPath = path.join(FIXTURES_DIR, "racing-ui-showcase.psd")

  const runtime = createNodeBackendRuntime({ allowedProjectRoots: [tempRoot] })
  const host = await startMakerHost({ port: 0, dataDir, runtime })
  const client = new Client({ name: "phase-d-external-agent", version: "1.0.0" })

  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${host.token}` } },
      }),
    )

    // 1. Verify MCP handoff tools are registered and start empty.
    const tools = await client.listTools()
    const toolNames = new Set(tools.tools.map((t) => t.name))
    assert.ok(toolNames.has("list_design_handoffs"))
    assert.ok(toolNames.has("inspect_design_handoff"))
    assert.ok(toolNames.has("import_handoff_assets"))

    const initialListRes = await client.callTool({ name: "list_design_handoffs", arguments: {} })
    const initialList = initialListRes.structuredContent as { ok: boolean; handoffs: unknown[] }
    assert.equal(initialList.ok, true)
    assert.equal(initialList.handoffs.length, 0)

    // 2. Run `fairygui-maker handoff inspect` and `extract` out-of-band via CLI into the same dataDir while Host is running.
    const cliInspect = await runCliQuiet<{
      pluginId: string
      boards: Array<{ boardId: string; name: string }>
    }>(["handoff", "inspect", psdPath, "--data-dir", dataDir])
    assert.equal(cliInspect.pluginId, "maker.builtin.psd")
    assert.ok(cliInspect.boards.length >= 1)
    const targetBoardId = cliInspect.boards[0]!.boardId

    const cliExtract = await runCliQuiet<{
      handoff: { handoffId: string; assetCount: number }
      bundlePath: string
    }>(["handoff", "extract", psdPath, "--board", targetBoardId, "--data-dir", dataDir])
    assert.ok(cliExtract.handoff.handoffId.startsWith("ho_"))
    assert.ok(cliExtract.handoff.assetCount >= 1)

    const cliList = await runCliQuiet<{
      handoffs: Array<{ handoffId: string }>
      plugins: Array<{ id: string }>
    }>(["handoff", "list", "--data-dir", dataDir])
    assert.ok(cliList.handoffs.some((h) => h.handoffId === cliExtract.handoff.handoffId))
    assert.ok(cliList.plugins.some((p) => p.id === "maker.builtin.psd"))

    // 3. Running Host /mcp immediately discovers the out-of-band CLI handoff via syncFromDisk().
    const liveListRes = await client.callTool({ name: "list_design_handoffs", arguments: {} })
    const liveList = liveListRes.structuredContent as { ok: boolean; handoffs: Array<{ handoffId: string }> }
    assert.equal(liveList.ok, true)
    assert.ok(liveList.handoffs.some((h) => h.handoffId === cliExtract.handoff.handoffId))

    // 4. Open existing project session over /mcp, inspect handoff (getting tree + reference PNG), and selectively import 1 slice.
    const openRes = await client.callTool({
      name: "openfairygui_backend_open_session",
      arguments: { projectPath: fairyPath },
    })
    const opened = (openRes.structuredContent as { backendResult: { ok: boolean; data: { sessionId: string; revision: number } } }).backendResult
    assert.equal(opened.ok, true)
    const { sessionId, revision } = opened.data

    const activityDiskBefore = await readdir(path.join(existingProjectDir, "assets", "Activity"))

    const inspectedRes = await client.callTool({
      name: "inspect_design_handoff",
      arguments: {
        handoffId: cliExtract.handoff.handoffId,
        boardId: targetBoardId,
        sessionId,
        includeReferenceImage: true,
      },
    })
    const inspectedPayload = inspectedRes.structuredContent as {
      ok: boolean
      assets: Array<{ assetId: string }>
      referenceImageIncluded: boolean
    }
    assert.equal(inspectedPayload.ok, true)
    assert.equal(inspectedPayload.referenceImageIncluded, true)
    assert.ok(inspectedPayload.assets.length >= 1)
    assert.ok(
      Array.isArray(inspectedRes.content) &&
        inspectedRes.content.some((part) => part.type === "image" && part.mimeType === "image/png"),
      "inspect_design_handoff should include an image/png block when includeReferenceImage is true",
    )

    const importedRes = await client.callTool({
      name: "import_handoff_assets",
      arguments: {
        handoffId: cliExtract.handoff.handoffId,
        sessionId,
        expectedRevision: revision,
        packageId: "ACTV0001",
        folderPath: "/Promo/",
        items: [{ assetId: inspectedPayload.assets[0]!.assetId, targetName: "promo_hero.png", conflictPolicy: "reuse-exact" }],
      },
    })
    const imported = importedRes.structuredContent as {
      ok: boolean
      revision: number
      summary: { added: number; reused: number; replaced: number; skipped: number }
    }
    assert.equal(imported.ok, true)
    assert.equal(imported.summary.added, 1)
    assert.ok(imported.revision > revision)

    // Project on disk remains completely untouched, and saving without owner approval is still refused.
    const activityDiskAfter = await readdir(path.join(existingProjectDir, "assets", "Activity"))
    assert.deepEqual(activityDiskAfter, activityDiskBefore)
    const saveRes = await client.callTool({
      name: "openfairygui_backend_save_session",
      arguments: { sessionId, expectedRevision: imported.revision },
    })
    const saveBackend = (saveRes.structuredContent as { backendResult?: { ok: boolean } } | undefined)?.backendResult
    assert.ok(saveRes.isError || saveBackend?.ok === false, "Saving over /mcp without Save Grant must still be refused")

    // 5. P3 Whole-Project Compile Bridge: dry-run then materialize a brand-new .fairy project from <handoffDir>/bundle/.
    const dryCompiled = await runCliQuiet<{ dryRun: boolean; draft: { status: string } }>([
      "handoff",
      "compile",
      cliExtract.handoff.handoffId,
      "--dry-run",
      "--data-dir",
      dataDir,
    ])
    assert.equal(dryCompiled.dryRun, true)
    assert.equal(dryCompiled.draft.status, "compiled")

    const materialized = await runCliQuiet<{ dryRun: boolean; fairyPath: string; outputDirectory: string }>([
      "handoff",
      "compile",
      cliExtract.handoff.handoffId,
      "--out",
      compiledProjectDir,
      "--data-dir",
      dataDir,
    ])
    assert.equal(materialized.dryRun, false)
    assert.equal(path.resolve(materialized.outputDirectory), path.resolve(compiledProjectDir))
    await access(materialized.fairyPath)
    const loadedNewProject = await new NodeIO().readProject(materialized.fairyPath)
    assert.ok(loadedNewProject.getRoot().listPackages().length >= 1)
  } finally {
    await client.close().catch(() => undefined)
    await host.close().catch(() => undefined)
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
  }
})

test("Phase D External Plugin Ecosystem: install runnable example plugin -> disabled by default -> enable -> extract strict Bundle v1 -> P3 compile -> uninstall", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-phase-d-ext-"))
  const dataDir = path.join(tempRoot, "maker-data")
  const compiledOutDir = path.join(tempRoot, "ExampleCompiledProject")
  const sampleFile = path.join(EXAMPLE_PLUGIN_DIR, "sample.uidesign")

  const registry = new DesignPluginRegistry({ dataDir })
  await registry.init()
  const pluginHost = new DesignPluginHost(registry)
  const store = new DesignHandoffStore(dataDir, registry, pluginHost)
  await store.init()

  try {
    // 1. Install external example plugin from docs/examples/external-design-plugin (zero changes to Maker core).
    const installed = await store.installExternalPlugin(EXAMPLE_PLUGIN_DIR)
    assert.equal(installed.id, "example.thirdparty.uidesign")
    assert.equal(installed.kind, "external")
    assert.equal(installed.enabled, false, "Newly installed external plugins must start disabled by default")
    assert.deepEqual(installed.extensions, [".uidesign"])

    // While disabled, source resolution and inspection must refuse to run the plugin.
    assert.equal(registry.resolveForSource({ kind: "file", path: sampleFile }), null)
    await assert.rejects(
      () => store.inspectSource({ source: { kind: "file", path: sampleFile } }),
      /插件/,
    )

    // Duplicate install is refused; builtin uninstall is refused.
    await assert.rejects(() => store.installExternalPlugin(EXAMPLE_PLUGIN_DIR), /已存在/)
    await assert.rejects(() => store.uninstallExternalPlugin("maker.builtin.psd"), /不支持卸载/)

    // 2. Opt-in enable external plugin and inspect/extract sample.uidesign.
    const enabledInfo = await store.setExternalPluginEnabled(installed.id, true)
    assert.equal(enabledInfo.enabled, true)

    const inspected = await store.inspectSource({ source: { kind: "file", path: sampleFile } })
    assert.equal(inspected.pluginId, "example.thirdparty.uidesign")
    assert.equal(inspected.result.boards.length, 1)
    assert.equal(inspected.result.boards[0]!.boardId, "board-reward")
    assert.ok(inspected.boardPreviews["board-reward"]?.startsWith("data:image/png;base64,"))

    // Extract verifies strict Maker Import Bundle v1 + handoff-meta.json + reference PNG.
    const handoff = await store.extractToHandoff({
      source: { kind: "file", path: sampleFile },
      pluginId: installed.id,
      selection: {
        boardIds: ["board-reward"],
        mergeNodeIds: [],
        ignoreNodeIds: [],
        rasterizeNodeIds: [],
        cropFromReferenceNodeIds: [],
      },
    })
    assert.equal(handoff.pluginId, "example.thirdparty.uidesign")
    assert.equal(handoff.assetCount, 2)
    assert.equal(handoff.textCount, 1)

    const agentView = await store.inspectForAgent({
      handoffId: handoff.handoffId,
      includeReferenceImage: true,
    })
    assert.ok(!("error" in agentView), "inspectForAgent should succeed for third-party plugin handoff")
    if (!("error" in agentView)) {
      assert.ok(agentView.referenceImageBase64 && agentView.referenceImageBase64.length > 20)
      const iconNode = agentView.payload.tree?.children?.find((c) => c.id === "node-icon")
      assert.equal(iconNode?.componentHint, "Common/ItemSlot")
    }

    // 3. P3 Compile Bridge works identically for third-party plugins producing Bundle v1.
    const compiled = await store.compileHandoffToProject({
      handoffId: handoff.handoffId,
      outputDir: compiledOutDir,
    })
    assert.equal(compiled.dryRun, false)
    if (!compiled.dryRun) {
      await access(compiled.fairyPath)
      const doc = await new NodeIO().readProject(compiled.fairyPath)
      assert.ok(doc.getRoot().listPackages().length >= 1)
    }

    // 4. Uninstall cleanly removes the external plugin directory and unregisters it.
    const removed = await store.uninstallExternalPlugin(installed.id)
    assert.equal(removed, true)
    assert.equal(registry.get(installed.id), undefined)
    await assert.rejects(() => access(path.join(registry.getExternalPluginsDir(), "example.thirdparty.uidesign")))
  } finally {
    pluginHost.close()
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
  }
})
