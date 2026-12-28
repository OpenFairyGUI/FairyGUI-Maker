import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { Document } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import sharp from "sharp"

import { inspectMcpClients, installMcpClientConfig } from "../src/desktop/mcp-installer"
import { startMakerHost } from "../src/server/index"

async function makePng(width: number, height: number, color: { r: number; g: number; b: number }) {
  const buf = await sharp({
    create: { width, height, channels: 4, background: { ...color, alpha: 1 } },
  }).png().toBuffer()
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

async function createSampleProject(projectDir: string) {
  const document = new Document()
  document.getRoot().setProjectId("desktop-p1-test")
  const mainPkg = document.createPackage("Main").setId("MAIN0001")
  mainPkg.addResource(document.createComponent("Panel").setId("PANL0001").setExported(true).setSize(300, 200))
  const commonPkg = document.createPackage("Common").setId("COMM0001")
  commonPkg.addResource(document.createComponent("Button").setId("BTNC0001").setExported(true).setSize(120, 44))
  await mkdir(projectDir, { recursive: true })
  await new NodeIO().writeProject(document, join(projectDir, "DesktopDemo.fairy"))
}

test("desktopMode dynamically authorizes user-picked projects outside cwd, supports save/discard/publish/export (.meta safe) and batch slice import", async () => {
  // Put project under os.tmpdir() — completely outside process.cwd() — to prove dynamic root authorization works.
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-desktop-p1-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "MyGameUI")
  const gameOutputDir = join(tempRoot, "UnityAssetsUI")
  await createSampleProject(projectDir)
  await mkdir(gameOutputDir, { recursive: true })
  const metaPath = join(gameOutputDir, "ExistingKeep.meta")
  await writeFile(metaPath, "fileFormatVersion: 2\nguid: keep-me-intact\n", "utf-8")

  const host = await startMakerHost({ port: 0, dataDir, desktopMode: true })
  const client = new Client({ name: "desktop-p1-test", version: "1" })
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${host.token}` } },
    }))
    const backend = async (method: string, args: Record<string, unknown>) =>
      ((await client.callTool({ name: `openfairygui_backend_${method}`, arguments: args })).structuredContent as any).backendResult

    // 1. Before user picks the project in Desktop, external MCP must be denied access to arbitrary folders.
    const denied = await backend("open_session", { projectPath: projectDir })
    assert.equal(denied.ok, false)

    // 2. Desktop Main Process opens the project once -> authorizes root, opens Backend session, registers Viewer preview, records recent.
    const opened = await host.desktop.openProject(projectDir)
    assert.equal(opened.project.name, "DesktopDemo")
    assert.equal(opened.project.sourceOwner, "session")
    assert.equal(opened.session.dirty, false)
    assert.equal(opened.packages.length, 2)
    assert.equal(host.desktop.listRecentProjects().length, 1)

    // 3. Batch slice import: add two PNGs to Main, then test duplicate detection & same-name replace with dimension change warning.
    const iconA = await makePng(32, 32, { r: 220, g: 80, b: 60 })
    const iconAResized = await makePng(64, 48, { r: 40, g: 180, b: 120 })
    const preview1 = await host.desktop.previewSlices({
      sessionId: opened.session.sessionId,
      expectedRevision: opened.session.revision,
      packageId: "MAIN0001",
      files: [{ name: "icon_coin.png", bytes: iconA }],
    })
    assert.equal(preview1.ok, true)
    assert.equal(preview1.items[0]?.action, "add")
    assert.equal(preview1.items[0]?.width, 32)
    assert.equal(preview1.items[0]?.height, 32)

    const applied1 = await host.desktop.applySlices({
      sessionId: opened.session.sessionId,
      expectedRevision: opened.session.revision,
      packageId: "MAIN0001",
      files: [{ name: "icon_coin.png", bytes: iconA }],
    })
    assert.equal(applied1.ok, true)
    assert.equal(applied1.added.length, 1)
    const originalId = applied1.added[0]!.resourceId
    assert.equal(applied1.summary?.session.dirty, true)
    assert.ok(applied1.summary?.changedPackages.includes("Main"))

    // Replace same-name image with different dimensions + add cross-package duplicate in Common.
    const preview2 = await host.desktop.previewSlices({
      sessionId: opened.session.sessionId,
      expectedRevision: applied1.revision,
      packageId: "MAIN0001",
      files: [{ name: "icon_coin.png", bytes: iconAResized }],
    })
    assert.equal(preview2.ok, true)
    assert.equal(preview2.items[0]?.action, "replace")
    assert.equal(preview2.items[0]?.existingResourceId, originalId)
    assert.equal(preview2.items[0]?.dimensionChanged, true)
    assert.equal(preview2.items[0]?.previousWidth, 32)
    assert.equal(preview2.items[0]?.width, 64)

    const dupPreview = await host.desktop.previewSlices({
      sessionId: opened.session.sessionId,
      expectedRevision: applied1.revision,
      packageId: "COMM0001",
      files: [{ name: "copy_of_coin.png", bytes: iconA }],
    })
    assert.equal(dupPreview.ok, true)
    assert.equal(dupPreview.items[0]?.duplicateOf?.packageId, "MAIN0001")
    assert.equal(dupPreview.items[0]?.duplicateOf?.resourceId, originalId)

    const applied2 = await host.desktop.applySlices({
      sessionId: opened.session.sessionId,
      expectedRevision: applied1.revision,
      packageId: "MAIN0001",
      files: [{ name: "icon_coin.png", bytes: iconAResized }],
    })
    assert.equal(applied2.ok, true)
    assert.equal(applied2.replaced.length, 1)
    assert.equal(applied2.replaced[0]?.resourceId, originalId)
    assert.equal(applied2.replaced[0]?.dimensionChanged, true)

    // 3b. PNG -> JPEG format migration via replaceResourceBytes.fileName keeps resourceId while updating fileName/name.
    const iconJpgBuf = await sharp({
      create: { width: 48, height: 48, channels: 3, background: { r: 210, g: 140, b: 50 } },
    }).jpeg({ quality: 90 }).toBuffer()
    const iconJpg = new Uint8Array(iconJpgBuf.buffer, iconJpgBuf.byteOffset, iconJpgBuf.byteLength)
    const migrated = await host.desktop.applySlices({
      sessionId: opened.session.sessionId,
      expectedRevision: applied2.revision,
      packageId: "MAIN0001",
      files: [{ name: "icon_coin.jpg", bytes: iconJpg, targetResourceId: originalId }],
    })
    assert.equal(migrated.ok, true, JSON.stringify(migrated))
    assert.equal(migrated.replaced.length, 1)
    assert.equal(migrated.replaced[0]?.resourceId, originalId)
    assert.equal(migrated.replaced[0]?.name, "icon_coin.jpg")
    const migratedDisk = await host.desktop.resolveResourceDiskPath({
      sessionId: opened.session.sessionId,
      packageId: "MAIN0001",
      resourceId: originalId,
    })
    assert.ok(migratedDisk?.filePath.endsWith("icon_coin.jpg"), `Expected migrated JPEG path, got ${migratedDisk?.filePath}`)

    // 4. Dirty session must refuse game export until saved.
    const blockedExport = await host.desktop.exportToGame({
      sessionId: opened.session.sessionId,
      expectedRevision: migrated.revision,
      outputDir: gameOutputDir,
      targetType: "unity",
    })
    assert.equal(blockedExport.ok, false)
    assert.equal(blockedExport.error.code, "export_requires_saved_session")

    // 5. Desktop owner save + publish artifact works cleanly without terminal approval token.
    const saved = await host.desktop.saveProject({
      sessionId: opened.session.sessionId,
      expectedRevision: migrated.revision,
      publish: true,
    })
    assert.equal(saved.summary.session.dirty, false)
    assert.ok(saved.artifact?.artifactId.startsWith("artifact_"))

    // 6. Export .fui to game directory (Unity profile) writes _fui.bytes and preserves pre-existing .meta file!
    const exported = await host.desktop.exportToGame({
      sessionId: saved.summary.session.sessionId,
      expectedRevision: saved.summary.session.revision,
      outputDir: gameOutputDir,
      targetType: "unity",
      saveProfile: true,
      exportOnSave: false,
    })
    assert.equal(exported.ok, true, JSON.stringify(exported))
    assert.ok(exported.files.some((file) => file.relativePath.endsWith("_fui.bytes")))
    assert.equal(await readFile(metaPath, "utf-8"), "fileFormatVersion: 2\nguid: keep-me-intact\n", "Unity .meta must never be deleted")
    assert.equal(host.desktop.getExportProfile(projectDir)?.targetType, "unity")

    // 7. Server-side asset health analysis works directly for desktop-opened project.
    const analysis = await host.desktop.analyzeProject(saved.summary.project.projectId)
    assert.ok(analysis.resources.length >= 3)

    // 8. Edit + discard draft reverts cleanly back to saved disk state.
    const renamed = await backend("apply_transaction", {
      sessionId: saved.summary.session.sessionId,
      expectedRevision: saved.summary.session.revision,
      operations: [{ kind: "renameResource", selector: { packageId: "MAIN0001", resourceId: "PANL0001" }, newName: "TempDraftName" }],
    })
    assert.equal(renamed.ok, true)
    const discarded = await host.desktop.discardDraft(saved.summary.session.sessionId)
    assert.equal(discarded.session.dirty, false)
  } finally {
    await client.close().catch(() => undefined)
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("mcp-installer configures Claude Code, Codex, and Cursor without clobbering existing entries", async () => {
  const homeDir = await mkdtemp(join(os.tmpdir(), "fairygui-mcp-home-"))
  try {
    await mkdir(join(homeDir, ".codex"), { recursive: true })
    await mkdir(join(homeDir, ".cursor"), { recursive: true })
    await writeFile(join(homeDir, ".codex", "config.toml"), "[mcp_servers.other]\nurl = \"http://127.0.0.1:9999/mcp\"\n", "utf-8")
    await writeFile(join(homeDir, ".claude.json"), JSON.stringify({ theme: "dark", mcpServers: { existing: { type: "http", url: "http://127.0.0.1:1111" } } }), "utf-8")
    await writeFile(join(homeDir, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { existing: { url: "http://127.0.0.1:2222" } } }), "utf-8")

    const cfg = { mcpEndpoint: "http://127.0.0.1:3847/mcp", token: "desktop-test-token-1234567890", homeDir }
    const before = await inspectMcpClients(cfg)
    assert.ok(before.length >= 9)
    assert.equal(before.every((item) => !item.configured), true)

    const targetIds = ["claude", "codex", "cursor"] as const
    for (const id of targetIds) {
      const installed = await installMcpClientConfig(id, cfg)
      assert.equal(installed.ok, true, JSON.stringify(installed))
    }

    const after = await inspectMcpClients(cfg)
    for (const id of targetIds) {
      const item = after.find((c) => c.id === id)
      assert.ok(item?.configured && item.endpointMatches && item.tokenMatches, `Expected ${id} to be configured and matched`)
    }

    const claudeJson = JSON.parse(await readFile(join(homeDir, ".claude.json"), "utf-8"))
    assert.equal(claudeJson.theme, "dark")
    assert.ok(claudeJson.mcpServers.existing)
    assert.equal(claudeJson.mcpServers["fairygui-maker"].url, cfg.mcpEndpoint)

    const codexToml = await readFile(join(homeDir, ".codex", "config.toml"), "utf-8")
    assert.match(codexToml, /\[mcp_servers\.other\]/)
    assert.match(codexToml, /\[mcp_servers\.fairygui_maker\]/)
  } finally {
    await rm(homeDir, { recursive: true, force: true, maxRetries: 5 })
  }
})
