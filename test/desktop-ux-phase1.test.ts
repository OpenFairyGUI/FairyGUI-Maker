import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path, { join } from "node:path"
import test from "node:test"
import { Document } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import sharp from "sharp"

import { startMakerHost } from "../src/server/index"

async function makePng(width: number, height: number, color: { r: number; g: number; b: number }) {
  const buf = await sharp({
    create: { width, height, channels: 4, background: { ...color, alpha: 1 } },
  }).png().toBuffer()
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

async function createSampleUxProject(projectDir: string) {
  const document = new Document()
  document.getRoot().setProjectId("desktop-ux-p1-test")
  const mainPkg = document.createPackage("Main").setId("MAIN0001")

  const panel = document.createComponent("Panel")
    .setId("PANL0001")
    .setPath("/")
    .setExported(true)
    .setSize(640, 360)
  panel.addChild(
    document.createGTextField("txt_title")
      .setId("n1")
      .setXY(10, 20)
      .setSize(120, 32)
      .setText("Initial"),
  )
  mainPkg.addResource(panel)

  const nestedComp = document.createComponent("RewardModal")
    .setId("MODL0001")
    .setPath("/modals/")
    .setExported(false)
    .setSize(480, 320)
  mainPkg.addResource(nestedComp)

  const iconImg = document.createImageResource("icon_star.png")
    .setId("IMG00001")
    .setPath("/icons/")
    .setFileName("icon_star.png")
    .setExported(true)
    .setWidth(32)
    .setHeight(32)
  mainPkg.addResource(iconImg)

  await mkdir(projectDir, { recursive: true })
  await new NodeIO().writeProject(document, join(projectDir, "UxDemo.fairy"))
  const pngBytes = await makePng(32, 32, { r: 240, g: 196, b: 25 })
  await mkdir(join(projectDir, "assets", "Main", "icons"), { recursive: true })
  await writeFile(join(projectDir, "assets", "Main", "icons", "icon_star.png"), pngBytes)
}

test("resolveResourceDiskPath resolves packages, nested components, images, and unsaved draft fallbacks safely", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-desktop-ux-p1-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "UxDemoProject")
  await createSampleUxProject(projectDir)

  const host = await startMakerHost({ port: 0, dataDir, desktopMode: true })
  try {
    const opened = await host.desktop.openProject(projectDir)
    const sessionId = opened.session.sessionId

    // 1. Package directory & package.xml resolution
    const pkgResolved = await host.desktop.resolveResourceDiskPath({ sessionId, packageId: "MAIN0001" })
    assert.ok(pkgResolved)
    assert.equal(pkgResolved.existsOnDisk, true)
    assert.equal(path.basename(pkgResolved.packageDir), "Main")
    assert.equal(path.basename(pkgResolved.packageXmlPath), "package.xml")

    // 2. Saved root component .xml
    const rootComp = await host.desktop.resolveResourceDiskPath({
      sessionId,
      packageId: "MAIN0001",
      resourceId: "PANL0001",
    })
    assert.ok(rootComp)
    assert.equal(rootComp.existsOnDisk, true)
    assert.equal(path.basename(rootComp.filePath), "Panel.xml")

    // 3. Saved nested component .xml under /modals/
    const nestedComp = await host.desktop.resolveResourceDiskPath({
      sessionId,
      packageId: "MAIN0001",
      resourceId: "MODL0001",
    })
    assert.ok(nestedComp)
    assert.equal(nestedComp.existsOnDisk, true)
    assert.ok(nestedComp.filePath.endsWith(join("Main", "modals", "RewardModal.xml")))

    // 4. Saved nested image resource under /icons/
    const savedImg = await host.desktop.resolveResourceDiskPath({
      sessionId,
      packageId: "MAIN0001",
      resourceId: "IMG00001",
    })
    assert.ok(savedImg)
    assert.equal(savedImg.existsOnDisk, true)
    assert.ok(savedImg.filePath.endsWith(join("Main", "icons", "icon_star.png")))

    // 5. Newly imported unsaved slice -> existsOnDisk is false until saved, fallbackDir points to packageDir
    const newSliceBytes = await makePng(24, 24, { r: 80, g: 200, b: 120 })
    const applied = await host.desktop.applySlices({
      sessionId,
      expectedRevision: opened.session.revision,
      packageId: "MAIN0001",
      folderPath: "/fresh/",
      files: [{ name: "badge_new.png", bytes: newSliceBytes }],
    })
    assert.equal(applied.ok, true)
    const newResId = applied.added[0]!.resourceId

    const unsavedImg = await host.desktop.resolveResourceDiskPath({
      sessionId,
      packageId: "MAIN0001",
      resourceId: newResId,
    })
    assert.ok(unsavedImg)
    assert.equal(unsavedImg.existsOnDisk, false)
    assert.equal(unsavedImg.fallbackDirExists, true)
    assert.equal(unsavedImg.fallbackDir, unsavedImg.packageDir)

    // After saving, the newly added slice exists on disk at its exact path
    const saved = await host.desktop.saveProject({
      sessionId,
      expectedRevision: applied.revision,
    })
    assert.equal(saved.summary.session.dirty, false)
    const persistedImg = await host.desktop.resolveResourceDiskPath({
      sessionId,
      packageId: "MAIN0001",
      resourceId: newResId,
    })
    assert.ok(persistedImg)
    assert.equal(persistedImg.existsOnDisk, true)
    assert.ok(persistedImg.filePath.endsWith(join("Main", "fresh", "badge_new.png")))

    // 6. Unknown package/resource returns null cleanly
    assert.equal(await host.desktop.resolveResourceDiskPath({ sessionId, packageId: "UNKNOWN" }), null)
    assert.equal(await host.desktop.resolveResourceDiskPath({ sessionId, packageId: "MAIN0001", resourceId: "NOPE" }), null)
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("getSessionGuardSnapshot tracks clean, dirty after patchNode, and clean after saveProject", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-desktop-ux-guard-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "GuardProject")
  await createSampleUxProject(projectDir)

  const host = await startMakerHost({ port: 0, dataDir, desktopMode: true })
  try {
    const opened = await host.desktop.openProject(projectDir)
    const sessionId = opened.session.sessionId

    const initialGuard = host.desktop.getSessionGuardSnapshot(sessionId)
    assert.ok(initialGuard)
    assert.equal(initialGuard.dirty, false)
    assert.equal(initialGuard.revision, 0)
    assert.equal(initialGuard.projectName, "UxDemo")

    const patched = await host.desktop.patchNode({
      sessionId,
      expectedRevision: 0,
      packageId: "MAIN0001",
      componentId: "PANL0001",
      displayNodeId: "n1",
      targetPath: "root/n1",
      patch: { x: 42, y: 64 },
    })
    assert.equal(patched.ok, true)

    const dirtyGuard = host.desktop.getSessionGuardSnapshot(sessionId)
    assert.ok(dirtyGuard)
    assert.equal(dirtyGuard.dirty, true)
    assert.equal(dirtyGuard.revision, 1)

    await host.desktop.saveProject({ sessionId, expectedRevision: dirtyGuard.revision })
    const cleanGuard = host.desktop.getSessionGuardSnapshot(sessionId)
    assert.ok(cleanGuard)
    assert.equal(cleanGuard.dirty, false)
    assert.equal(cleanGuard.revision, 1)

    assert.equal(host.desktop.getSessionGuardSnapshot("non-existent-session"), null)
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})
