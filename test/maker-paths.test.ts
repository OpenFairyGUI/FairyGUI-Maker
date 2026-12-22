import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { Document } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"

import { DesignPluginRegistry } from "../src/design-plugins/registry"
import { getHostSessionLockPath } from "../src/server/backend-files"
import {
  getMakerConfigDir,
  getMakerConfigFilePaths,
  getMakerLocksDir,
  readConfigTextWithLegacyFallback,
  resolveReadableConfigPath,
  writeConfigFileAtomic,
} from "../src/server/maker-paths"
import { startMakerHost } from "../src/server/index"

test("getHostSessionLockPath consolidates locks under dataDir/locks and normalizes equivalent paths", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-maker-paths-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "MyGameUI")
  await mkdir(projectDir, { recursive: true })
  try {
    const lockA = getHostSessionLockPath(dataDir, projectDir)
    const lockB = getHostSessionLockPath(dataDir, join(projectDir, "."))
    assert.equal(dirname(lockA), getMakerLocksDir(dataDir))
    assert.equal(lockA, lockB)
    if (process.platform === "win32") {
      const lockUpper = getHostSessionLockPath(dataDir, projectDir.toUpperCase())
      assert.equal(lockA, lockUpper)
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("legacy root config files migrate cleanly into dataDir/config without clobbering newer files", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-config-migrate-"))
  const dataDir = join(tempRoot, "maker-data")
  await mkdir(dataDir, { recursive: true })
  try {
    const themePaths = getMakerConfigFilePaths(dataDir, "theme")
    await writeFile(themePaths.legacyPath, JSON.stringify({ theme: "light" }), "utf-8")
    const migratedText = await readConfigTextWithLegacyFallback(themePaths.path, themePaths.legacyPath)
    assert.equal(migratedText, JSON.stringify({ theme: "light" }))
    assert.equal(await readFile(themePaths.path, "utf-8"), JSON.stringify({ theme: "light" }))
    assert.ok(!(await readdir(dataDir)).includes("desktop-theme.json"), "legacy theme file should be removed after migration")

    // Newer consolidated file must take precedence over a stale legacy file.
    const windowPaths = getMakerConfigFilePaths(dataDir, "windowState")
    await writeConfigFileAtomic(windowPaths.path, JSON.stringify({ width: 1600, height: 960, isMaximized: true }))
    await writeFile(windowPaths.legacyPath, JSON.stringify({ width: 1200, height: 800, isMaximized: false }), "utf-8")
    const readable = await resolveReadableConfigPath(windowPaths.path, windowPaths.legacyPath)
    assert.equal(readable, windowPaths.path)
    assert.equal(JSON.parse(await readFile(readable, "utf-8")).width, 1600)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("Desktop host migrates legacy config files to dataDir/config and leaves project parent dir spotless", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-consolidated-host-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectsParent = join(tempRoot, "Documents")
  const projectDir = join(projectsParent, "MyGameUI")
  const exportOutDir = join(tempRoot, "GameExportOut")
  await mkdir(dataDir, { recursive: true })
  await mkdir(projectDir, { recursive: true })
  await mkdir(exportOutDir, { recursive: true })

  const document = new Document()
  document.getRoot().setProjectId("consolidated-test")
  document.createPackage("Main").setId("MAIN0001").addResource(document.createComponent("Home").setId("HOME0001").setSize(320, 200))
  await new NodeIO().writeProject(document, join(projectDir, "MyGameUI.fairy"))

  // Pre-seed legacy root-level JSON configs before starting Host.
  await writeFile(
    join(dataDir, "desktop-recent-projects.json"),
    JSON.stringify([
      {
        projectPath: projectDir,
        fairyFile: "MyGameUI.fairy",
        name: "MyGameUI",
        packageCount: 1,
        lastOpenedAt: "2026-12-22T00:00:00.000Z",
      },
    ], null, 2),
    "utf-8",
  )
  await writeFile(
    join(dataDir, "desktop-export-profiles.json"),
    JSON.stringify([
      {
        projectPath: projectDir,
        outputDir: exportOutDir,
        targetType: "unity",
        exportOnSave: true,
        updatedAt: "2026-12-22T00:00:00.000Z",
      },
    ], null, 2),
    "utf-8",
  )
  await writeFile(
    join(dataDir, "design-plugins-state.json"),
    JSON.stringify({ schemaVersion: 1, externalEnabled: { "sample.plugin": false } }, null, 2),
    "utf-8",
  )

  const host = await startMakerHost({ port: 0, dataDir, desktopMode: true })
  try {
    // 1. Legacy configs were migrated into dataDir/config/ and removed from dataDir root.
    const rootEntries = await readdir(dataDir)
    assert.ok(!rootEntries.includes("desktop-recent-projects.json"))
    assert.ok(!rootEntries.includes("desktop-export-profiles.json"))
    assert.ok(!rootEntries.includes("design-plugins-state.json"))
    const configEntries = await readdir(getMakerConfigDir(dataDir))
    assert.ok(configEntries.includes("recent-projects.json"))
    assert.ok(configEntries.includes("export-profiles.json"))
    assert.ok(configEntries.includes("design-plugins.json"))

    assert.equal(host.desktop.listRecentProjects().length, 1)
    assert.equal(host.desktop.getExportProfile(projectDir)?.targetType, "unity")

    const registry = new DesignPluginRegistry({ dataDir, builtinPluginsDir: null })
    await registry.init()
    assert.deepEqual(
      JSON.parse(await readFile(getMakerConfigFilePaths(dataDir, "designPlugins").path, "utf-8")).externalEnabled,
      { "sample.plugin": false },
    )

    // 2. Opening a project keeps its parent directory (Documents) completely clean.
    const opened = await host.desktop.openProject(projectDir)
    assert.equal(opened.project.name, "MyGameUI")
    assert.deepEqual(await readdir(projectsParent), ["MyGameUI"])

    const lockEntries = await readdir(getMakerLocksDir(dataDir))
    assert.ok(lockEntries.some((name) => name.endsWith(".openfairygui.backend.lock")))

    await host.close()
    assert.deepEqual(await readdir(projectsParent), ["MyGameUI"])
    const lockEntriesAfterClose = await readdir(getMakerLocksDir(dataDir))
    assert.ok(
      !lockEntriesAfterClose.some((name) => name.endsWith(".openfairygui.backend.lock")),
      "closing host must release consolidated backend session locks",
    )
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})
