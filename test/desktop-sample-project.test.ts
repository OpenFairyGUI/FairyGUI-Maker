import assert from "node:assert/strict"
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { PRIVATE_PROJECT_ERROR } from "../src/server/backend-files"
import { startMakerHost } from "../src/server/index"
import { createHostProjectSnapshot } from "../src/server/project-snapshot"

const repoRoot = process.cwd()

test("Desktop sample project: lists, initializes writable copy, preserves edits, resets cleanly, publishes, and enforces guards", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-sample-proj-"))
  t.after(() => rm(tempRoot, { recursive: true, force: true }))
  const dataDir = path.join(tempRoot, "maker-data")
  const sampleWorkspaceDir = path.join(tempRoot, "examples-workspace")
  await mkdir(sampleWorkspaceDir, { recursive: true })

  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    headless: false,
    sampleProjectsDir: path.join(repoRoot, "examples"),
    sampleWorkspaceDir,
  })
  t.after(() => host.close())

  // 1. Catalog reports both official samples (Jelly Match + Slacker Squad) available and not yet initialized.
  const beforeList = await host.desktop.listSampleProjects()
  assert.equal(beforeList.length, 2)
  const jelly = beforeList.find((item) => item.id === "jelly-match-demo")!
  assert.ok(jelly)
  assert.equal(jelly.available, true)
  assert.equal(jelly.alreadyInitialized, false)
  assert.equal(jelly.packageCount, 7)
  assert.equal(jelly.componentCount, 56)
  assert.equal(jelly.psdRelativePath, "design_sources/DailySignInPopup.psd")

  const slacker = beforeList.find((item) => item.id === "slacker-squad-demo")!
  assert.ok(slacker)
  assert.equal(slacker.available, true)
  assert.equal(slacker.alreadyInitialized, false)
  assert.equal(slacker.designSize, "750×1334")
  assert.equal(slacker.packageCount, 8)
  assert.equal(slacker.componentCount, 59)
  assert.equal(slacker.psdRelativePath, null)

  // 2. First open clones writable working copy, seeds UI spec, opens 7-package session, and publishes cleanly.
  const firstSummary = await host.desktop.openSampleProject({ sampleId: "jelly-match-demo" })
  assert.equal(firstSummary.project.name, "JellyMatchDemo")
  assert.equal(firstSummary.packages.length, 7)
  const totalComponents = firstSummary.packages.reduce((acc, pkg) => acc + pkg.componentCount, 0)
  assert.equal(totalComponents, 56)
  const craftReport = host.desktop.lintComponentCraft({ sessionId: firstSummary.session.sessionId, maxIssues: 500 })
  assert.equal(craftReport.ok, true)
  if (craftReport.ok) {
    assert.deepEqual(
      craftReport.issues.filter((issue) => issue.ruleId === "component-name-trailing-xml"),
      [],
      "Official sample project must not have any component with a redundant trailing .xml suffix",
    )
  }

  const installedDir = firstSummary.session.canonicalProjectPath
  assert.equal(
    await access(path.join(installedDir, "design_sources", "DailySignInPopup.psd")).then(() => true, () => false),
    true,
    "companion PSD must be copied into writable sample workspace",
  )
  assert.equal(
    await access(path.join(installedDir, "i18n", "en-US.xml")).then(() => true, () => false),
    true,
    "i18n strings must be copied into writable sample workspace",
  )

  const spec = await host.desktop.getProjectSpec(installedDir)
  assert.equal(spec.enabled, true)
  assert.deepEqual(spec.commonPackages, ["Common"])

  const published = await host.desktop.publishProject(firstSummary.session.sessionId, firstSummary.session.revision)
  assert.ok(published.artifactId.startsWith("artifact_"))

  const afterFirstList = await host.desktop.listSampleProjects()
  assert.equal(afterFirstList[0]?.alreadyInitialized, true)

  // 3. Read-only snapshot also succeeds on the official example (including Spine atlasNames stem).
  const snapshot = await createHostProjectSnapshot(installedDir)
  assert.ok(snapshot.readFile("assets/Common/spine/jelly_mascot.atlas"))
  assert.ok(snapshot.readFile("assets/Common/spine/jelly_mascot.png"))
  assert.ok(snapshot.readFile("assets/Common/BtnPrimary.xml"))
  assert.equal(snapshot.readFile("assets/Common/BtnPrimary.xml.xml"), null)

  // 4. Re-opening without reset preserves user modifications in the working copy.
  const sentinelPath = path.join(installedDir, "user-note.txt")
  await writeFile(sentinelPath, "keep-my-experiment", "utf-8")
  const secondSummary = await host.desktop.openSampleProject({ sampleId: "jelly-match-demo", reset: false })
  assert.equal(secondSummary.session.canonicalProjectPath, installedDir)
  assert.equal(await readFile(sentinelPath, "utf-8"), "keep-my-experiment")

  // 5. Explicit reset=true cleanly replaces the working copy from the read-only template.
  const resetSummary = await host.desktop.openSampleProject({ sampleId: "jelly-match-demo", reset: true })
  assert.equal(resetSummary.packages.length, 7)
  assert.equal(await access(sentinelPath).then(() => true, () => false), false, "reset=true must wipe prior experiment files")

  // 6. Portrait official sample (slacker-squad-demo) also initializes, passes zero-error Craft Lint, snapshots, publishes, and resets cleanly.
  const slackerSummary = await host.desktop.openSampleProject({ sampleId: "slacker-squad-demo" })
  assert.equal(slackerSummary.project.name, "SlackerSquadDemo")
  assert.equal(slackerSummary.packages.length, 8)
  const slackerComponents = slackerSummary.packages.reduce((acc, pkg) => acc + pkg.componentCount, 0)
  assert.equal(slackerComponents, 59)
  const slackerCraft = host.desktop.lintComponentCraft({ sessionId: slackerSummary.session.sessionId, maxIssues: 500 })
  assert.equal(slackerCraft.ok, true)
  if (slackerCraft.ok) {
    assert.deepEqual(
      slackerCraft.issues.filter((issue) => issue.severity === "error"),
      [],
      "Official SlackerSquadDemo sample project must have 0 Craft Lint errors",
    )
  }
  const slackerDir = slackerSummary.session.canonicalProjectPath
  assert.equal(
    await access(path.join(slackerDir, "i18n", "en-US.xml")).then(() => true, () => false),
    true,
    "SlackerSquadDemo en-US strings must be copied into writable sample workspace",
  )
  assert.equal(
    await access(path.join(slackerDir, "i18n", "ja-JP.xml")).then(() => true, () => false),
    true,
    "SlackerSquadDemo ja-JP strings must be copied into writable sample workspace",
  )
  const slackerSpec = await host.desktop.getProjectSpec(slackerDir)
  assert.equal(slackerSpec.enabled, true)
  assert.deepEqual(slackerSpec.commonPackages, ["Common"])
  const slackerPublished = await host.desktop.publishProject(slackerSummary.session.sessionId, slackerSummary.session.revision)
  assert.ok(slackerPublished.artifactId.startsWith("artifact_"))
  const slackerSnapshot = await createHostProjectSnapshot(slackerDir)
  assert.ok(slackerSnapshot.readFile("assets/Common/BtnPrimary.xml"))
  assert.ok(slackerSnapshot.readFile("assets/Common/spine/slacker_mascot.atlas"))
  assert.ok(slackerSnapshot.readFile("assets/App/GameShell.xml"))
  assert.ok(slackerSnapshot.readFile("assets/Main/HomePanel.xml"))
  assert.ok(slackerSnapshot.readFile("assets/Growth/HeroPanel.xml"))
  assert.ok(slackerSnapshot.readFile("assets/Growth/ChestPanel.xml"))
  assert.ok(slackerSnapshot.readFile("assets/Growth/SquadPopup.xml"))
  assert.ok(slackerSnapshot.readFile("assets/Growth/EquipForgePopup.xml"))
  assert.ok(slackerSnapshot.readFile("assets/Campaign/TowerPanel.xml"))
  assert.ok(slackerSnapshot.readFile("assets/Activity/WelfarePanel.xml"))
  assert.ok(slackerSnapshot.readFile("assets/Social/RankAndClubPopup.xml"))
  assert.ok(slackerSnapshot.readFile("assets/System/SettingsPopup.xml"))

  // 7. Security guards: unknown/traversal sampleId and private dataDir targets are rejected.
  await assert.rejects(
    () => host.desktop.openSampleProject({ sampleId: "../secret" }),
    /未找到内置示例工程/,
  )
  await assert.rejects(
    () => host.desktop.openSampleProject({ sampleId: "jelly-match-demo", targetParentDir: dataDir }),
    { code: PRIVATE_PROJECT_ERROR },
  )
})

test("Website online demo archive jelly-match-demo.zip is valid PKZIP with POSIX forward-slash entry paths", async () => {
  const zipPath = path.join(repoRoot, "website", "public", "demos", "jelly-match-demo.zip")
  const buf = await readFile(zipPath)
  assert.equal(buf.readUInt32LE(0), 0x04034b50, "ZIP must start with local file header signature")
  assert.ok(buf.byteLength > 100_000, "ZIP must contain real sample assets")

  // Locate End-of-Central-Directory record and verify all entry names use POSIX '/' separators.
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  assert.ok(eocdOffset >= 0, "ZIP must contain a valid EOCD record")
  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  assert.ok(totalEntries >= 100, `Expected >=100 demo archive entries, got ${totalEntries}`)

  const names: string[] = []
  let cursor = cdOffset
  for (let i = 0; i < totalEntries; i += 1) {
    assert.equal(buf.readUInt32LE(cursor), 0x02014b50, `Central directory header ${i} signature mismatch`)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8")
    assert.equal(name.includes("\\"), false, `ZIP entry must use POSIX '/' paths, got: ${name}`)
    names.push(name)
    cursor += 46 + nameLen + extraLen + commentLen
  }

  assert.ok(names.includes("JellyMatchDemo/JellyMatchDemo.fairy"))
  assert.ok(names.includes("JellyMatchDemo/i18n/en-US.xml"))
  assert.ok(names.includes("JellyMatchDemo/i18n/ja-JP.xml"))
  assert.ok(names.includes("JellyMatchDemo/assets/Common/spine/jelly_mascot.atlas"))
  assert.ok(names.includes("JellyMatchDemo/assets/Common/BtnPrimary.xml"))
  assert.ok(names.includes("JellyMatchDemo/assets/Main/ai_generated/jelly_logo_en.png"))
  assert.deepEqual(
    names.filter((entry) => /\.xml\.xml$/i.test(entry)),
    [],
    "Demo archive must never contain double .xml.xml component files",
  )
})

test("Website online demo archive slacker-squad-demo.zip is valid PKZIP with POSIX forward-slash entry paths", async () => {
  const zipPath = path.join(repoRoot, "website", "public", "demos", "slacker-squad-demo.zip")
  const buf = await readFile(zipPath)
  assert.equal(buf.readUInt32LE(0), 0x04034b50, "ZIP must start with local file header signature")
  assert.ok(buf.byteLength > 100_000, "ZIP must contain real sample assets")
  assert.ok(buf.byteLength <= 6.5 * 1024 * 1024, `slacker-squad-demo.zip should remain compact, got ${buf.byteLength} bytes`)

  let eocdOffset = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  assert.ok(eocdOffset >= 0, "ZIP must contain a valid EOCD record")
  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  assert.ok(totalEntries >= 80, `Expected >=80 slacker demo archive entries, got ${totalEntries}`)

  const names: string[] = []
  let cursor = cdOffset
  for (let i = 0; i < totalEntries; i += 1) {
    assert.equal(buf.readUInt32LE(cursor), 0x02014b50, `Central directory header ${i} signature mismatch`)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8")
    assert.equal(name.includes("\\"), false, `ZIP entry must use POSIX '/' paths, got: ${name}`)
    names.push(name)
    cursor += 46 + nameLen + extraLen + commentLen
  }

  assert.ok(names.includes("SlackerSquadDemo/SlackerSquadDemo.fairy"))
  assert.ok(names.includes("SlackerSquadDemo/i18n/zh-CN.xml"))
  assert.ok(names.includes("SlackerSquadDemo/i18n/en-US.xml"))
  assert.ok(names.includes("SlackerSquadDemo/i18n/ja-JP.xml"))
  assert.ok(names.includes("SlackerSquadDemo/assets/Common/BtnPrimary.xml"))
  assert.ok(names.includes("SlackerSquadDemo/assets/Common/spine/slacker_mascot.atlas"))
  assert.ok(names.includes("SlackerSquadDemo/assets/App/GameShell.xml"))
  assert.ok(names.includes("SlackerSquadDemo/assets/Main/HomePanel.xml"))
  assert.ok(names.includes("SlackerSquadDemo/assets/Growth/HeroPanel.xml"))
  assert.ok(names.includes("SlackerSquadDemo/assets/Growth/ChestPanel.xml"))
  assert.ok(names.includes("SlackerSquadDemo/assets/Growth/SquadPopup.xml"))
  assert.ok(names.includes("SlackerSquadDemo/assets/Growth/EquipForgePopup.xml"))
  assert.ok(names.includes("SlackerSquadDemo/assets/Campaign/TowerPanel.xml"))
  assert.ok(names.includes("SlackerSquadDemo/assets/Activity/WelfarePanel.xml"))
  assert.ok(names.includes("SlackerSquadDemo/assets/Social/RankAndClubPopup.xml"))
  assert.ok(names.includes("SlackerSquadDemo/assets/System/SettingsPopup.xml"))
  assert.deepEqual(
    names.filter((entry) => /\.xml\.xml$/i.test(entry)),
    [],
    "SlackerSquadDemo archive must never contain double .xml.xml component files",
  )
})
