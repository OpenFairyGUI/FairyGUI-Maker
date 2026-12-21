import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { Document } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import { MockLanguageModelV4, simulateReadableStream } from "ai/test"

import { buildDesktopSystemPrompt } from "../src/server/agent-runner"
import { startMakerHost } from "../src/server/index"

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures/design-import")

const ZERO_USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
} as const

async function createExistingGameProject(projectDir: string) {
  const document = new Document()
  document.getRoot().setProjectId("handoff-e2e-proj")
  const commonPkg = document.createPackage("Common").setId("COMM0001")
  commonPkg.addResource(document.createComponent("BtnYellow").setId("BTNY0001").setExported(true).setSize(220, 72))
  commonPkg.addResource(document.createComponent("BtnClose").setId("BTNC0001").setExported(true).setSize(56, 56))
  const activityPkg = document.createPackage("Activity").setId("ACTV0001")
  activityPkg.addResource(document.createComponent("EmptyPanel").setId("PNL00001").setExported(true).setSize(960, 640))
  await mkdir(projectDir, { recursive: true })
  await new NodeIO().writeProject(document, path.join(projectDir, "LargeGameUI.fairy"))
}

test("buildDesktopSystemPrompt injects 4-step incremental assembly guidance when handoffRef is attached", () => {
  const prompt = buildDesktopSystemPrompt({
    projectPath: "D:/Game/UI",
    projectId: "proj_1",
    sessionId: "sess_1",
    revision: 3,
    packages: [{ id: "COMM0001", name: "Common", componentCount: 12 }],
    contextRef: null,
    handoffRef: {
      handoffId: "ho_abc123",
      name: "SignInPopup.psd",
      sourceKind: "psd",
      boardId: "psd:1001",
      boardName: "七日签到弹窗",
      width: 960,
      height: 640,
      assetCount: 14,
      textCount: 9,
      warningCount: 1,
    },
    modelConfig: { provider: "anthropic", model: "claude-sonnet-4-5", apiKey: "k", visionEnabled: true },
  })
  assert.match(prompt, /ho_abc123/)
  assert.match(prompt, /inspect_design_handoff/)
  assert.match(prompt, /import_handoff_assets/)
  assert.match(prompt, /Common/)
})

test("Phase A E2E: inspect PSD -> extract handoff -> built-in Agent reuses Common exact duplicate & imports only exclusive slices -> discard leaves zero disk residue", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-handoff-e2e-"))
  const dataDir = path.join(tempRoot, "maker-data")
  const projectDir = path.join(tempRoot, "LargeGameUI")
  await createExistingGameProject(projectDir)

  const psdPath = path.join(FIXTURES_DIR, "racing-ui-showcase.psd")

  let stepIndex = 0
  let capturedSessionId = ""
  let capturedRevision = 0
  let capturedHandoffId = ""
  let capturedBoardId = ""
  let duplicateAssetId = ""
  let exclusiveAssetId = ""

  const mockModel = new MockLanguageModelV4({
    doStream: async () => {
      stepIndex += 1
      if (stepIndex === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: "tc-inspect-handoff",
                toolName: "inspect_design_handoff",
                input: JSON.stringify({
                  handoffId: capturedHandoffId,
                  boardId: capturedBoardId,
                  sessionId: capturedSessionId,
                  includeReferenceImage: true,
                }),
              },
              { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: ZERO_USAGE },
            ],
          }),
        }
      }
      if (stepIndex === 2) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: "tc-import-assets",
                toolName: "import_handoff_assets",
                input: JSON.stringify({
                  handoffId: capturedHandoffId,
                  sessionId: capturedSessionId,
                  expectedRevision: capturedRevision,
                  packageId: "ACTV0001",
                  folderPath: "/SignIn/",
                  items: [
                    { assetId: duplicateAssetId, conflictPolicy: "reuse-exact" },
                    { assetId: exclusiveAssetId, targetName: "exclusive_banner.png", conflictPolicy: "reuse-exact" },
                  ],
                }),
              },
              { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: ZERO_USAGE },
            ],
          }),
        }
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "txt-1" },
            { type: "text-delta", id: "txt-1", delta: "已复用 Common 重复资源并仅按需导入专属切图到 Activity 草稿。" },
            { type: "text-end", id: "txt-1" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: ZERO_USAGE },
          ],
        }),
      }
    },
  })

  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    createAgentModel: () => mockModel,
  })

  try {
    // 1. Open existing large project.
    const opened = await host.desktop.openProject(projectDir)
    assert.equal(opened.packages.length, 2)
    assert.equal(opened.session.dirty, false)
    const activityDirBefore = await readdir(path.join(projectDir, "assets", "Activity"))

    // 2. Inspect real PSD through builtin plugin child process.
    const inspected = await host.desktop.inspectDesignSource({
      source: { kind: "file", path: psdPath },
    })
    assert.equal(inspected.pluginId, "maker.builtin.psd")
    assert.ok(inspected.result.boards.length >= 1)
    const board = inspected.result.boards[0]!
    assert.ok(inspected.boardPreviews[board.boardId]?.startsWith("data:image/png;base64,"))

    // 3. Extract single board to private DesignHandoffStore (project remains untouched & clean).
    const handoff = await host.desktop.extractDesignHandoff({
      source: { kind: "file", path: psdPath },
      pluginId: inspected.pluginId,
      selection: {
        boardIds: [board.boardId],
        mergeNodeIds: [],
        ignoreNodeIds: [],
        rasterizeNodeIds: [],
        cropFromReferenceNodeIds: [],
      },
    })
    assert.ok(handoff.assetCount >= 2, `Expected at least 2 extracted assets, got ${handoff.assetCount}`)
    assert.equal((await host.desktop.getProjectSummary(opened.project.projectId))?.session.dirty, false)

    const refImage = await host.desktop.getHandoffReferenceImage(handoff.handoffId, board.boardId)
    assert.ok(refImage?.dataUrl.startsWith("data:image/png;base64,"))

    // 4. Pre-seed one exact matching PNG into Common package to simulate an existing shared asset, then save Common.
    const handoffMetaRaw = JSON.parse(
      await readFile(path.join(dataDir, "design-handoffs", handoff.handoffId, "handoff-meta.json"), "utf-8"),
    ) as { assetsMeta: Record<string, { assetId: string; assetPath: string; suggestedName: string }> }
    const assetEntries = Object.values(handoffMetaRaw.assetsMeta).sort((a, b) => a.assetId.localeCompare(b.assetId))
    duplicateAssetId = assetEntries[0]!.assetId
    exclusiveAssetId = assetEntries[1]!.assetId

    const dupBytes = await readFile(path.join(dataDir, "design-handoffs", handoff.handoffId, "bundle", assetEntries[0]!.assetPath))
    const seeded = await host.desktop.applySlices({
      sessionId: opened.session.sessionId,
      expectedRevision: opened.session.revision,
      packageId: "COMM0001",
      files: [{ name: "common_existing.png", bytes: Uint8Array.from(dupBytes) }],
    })
    assert.equal(seeded.ok, true)
    const savedSeed = await host.desktop.saveProject({
      sessionId: opened.session.sessionId,
      expectedRevision: seeded.revision,
    })
    assert.equal(savedSeed.summary.session.dirty, false)

    capturedSessionId = savedSeed.summary.session.sessionId
    capturedRevision = savedSeed.summary.session.revision
    capturedHandoffId = handoff.handoffId
    capturedBoardId = board.boardId

    // 5. Run Built-in Agent turn with handoffRef attached.
    const toolSteps: Array<{ toolName: string; status: string; outputSummary?: string }> = []
    let sawSessionSync = false
    const thread = await host.desktop.agent.runTurn(
      {
        projectPath: projectDir,
        projectId: savedSeed.summary.project.projectId,
        sessionId: capturedSessionId,
        revision: capturedRevision,
        packages: savedSeed.summary.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: "按设计稿增量拼装活动页，优先复用 Common。",
        handoffRef: {
          handoffId: handoff.handoffId,
          name: handoff.name,
          sourceKind: handoff.sourceKind,
          boardId: board.boardId,
          boardName: board.name,
          width: board.width,
          height: board.height,
          assetCount: handoff.assetCount,
          textCount: handoff.textCount,
          warningCount: handoff.warningCount,
        },
        modelConfig: { provider: "anthropic", model: "claude-sonnet-4-5", apiKey: "test-key", visionEnabled: true },
      },
      (event) => {
        if (event.type === "step-update" && event.step.status === "done") {
          toolSteps.push({ toolName: event.step.toolName, status: event.step.status, outputSummary: event.step.outputSummary })
        }
        if (event.type === "canvas-sync" && event.sync.kind === "session-updated") {
          sawSessionSync = true
        }
      },
    )

    assert.equal(thread.messages.length, 2)
    assert.ok(toolSteps.some((s) => s.toolName === "inspect_design_handoff"))
    const importStep = toolSteps.find((s) => s.toolName === "import_handoff_assets")
    assert.ok(importStep, "Agent should have invoked import_handoff_assets")
    assert.match(importStep.outputSummary ?? "", /"reused":1/)
    assert.match(importStep.outputSummary ?? "", /"added":1/)
    assert.equal(sawSessionSync, true)

    // Verify unsaved session is dirty with only the 1 exclusive slice added to Activity (Common resource count unchanged).
    const commonBeforeCount = savedSeed.summary.packages.find((p) => p.id === "COMM0001")!.resourceCount
    const activityBeforeCount = savedSeed.summary.packages.find((p) => p.id === "ACTV0001")!.resourceCount
    const afterSummary = await host.desktop.getProjectSummary(savedSeed.summary.project.projectId)
    assert.equal(afterSummary?.session.dirty, true)
    assert.ok(afterSummary?.changedPackages.includes("Activity"))
    assert.equal(afterSummary?.packages.find((p) => p.id === "COMM0001")?.resourceCount, commonBeforeCount)
    assert.equal(afterSummary?.packages.find((p) => p.id === "ACTV0001")?.resourceCount, activityBeforeCount + 1)

    // 6. Discard draft -> Activity directory on disk still matches pre-turn snapshot (zero pollution!).
    const discarded = await host.desktop.discardDraft(capturedSessionId)
    assert.equal(discarded.session.dirty, false)
    const activityDirAfter = await readdir(path.join(projectDir, "assets", "Activity"))
    assert.deepEqual(activityDirAfter, activityDirBefore)
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})
