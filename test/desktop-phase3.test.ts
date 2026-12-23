import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Document } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import { MockLanguageModelV4, simulateReadableStream } from "ai/test"
import sharp from "sharp"

import { checkForDesktopUpdates, compareSemver, resolveDesktopAppVersion } from "../src/desktop/updater"
import type { AgentStreamEvent } from "../src/server/agent-runner"
import { startMakerHost } from "../src/server/index"
import {
  buildOverflowFixPrompt,
  buildStressOperations,
  collectTextSnapshots,
  detectTextOverflows,
  transformStressText,
} from "../src/web/lib/stress-test"
import type { ViewerObjectSnapshot } from "../src/viewer-protocol"

const ZERO_USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
} as const

async function createPhase3SampleProject(projectDir: string) {
  const document = new Document()
  document.getRoot().setProjectId("desktop-p3-test")
  const commonPkg = document.createPackage("Common").setId("COMM0001")
  const pngBytes = await sharp({
    create: { width: 48, height: 48, channels: 4, background: { r: 64, g: 132, b: 255, alpha: 1 } },
  }).png().toBuffer()
  const bgImg = document.createImageResource("btn_bg.png")
    .setId("IMG00001")
    .setPath("/")
    .setFileName("btn_bg.png")
    .setExported(true)
    .setWidth(48)
    .setHeight(48)
  commonPkg.addResource(bgImg)

  const panel = document.createComponent("RewardPanel")
    .setId("PANL0001")
    .setExported(true)
    .setSize(640, 360)

  const bgNode = document.createGImage("bg_card")
    .setId("n1")
    .setSrc("IMG00001")
    .setXY(20, 30)
    .setSize(200, 100)
  panel.addChild(bgNode)

  const titleNode = document.createGTextField("txt_title")
    .setId("n2")
    .setXY(40, 50)
    .setSize(160, 36)
    .setFontSize(24)
    .setColor("#ffffff")
    .setText("Hello")
  panel.addChild(titleNode)

  commonPkg.addResource(panel)
  await mkdir(projectDir, { recursive: true })
  await new NodeIO().writeProject(document, join(projectDir, "Phase3Demo.fairy"))
  await writeFile(join(projectDir, "assets", "Common", "btn_bg.png"), pngBytes)
}

test("Quick Property Micro-Inspector inspects and patches text + image scale9 nodes directly in unsaved draft", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-desktop-p3-inspect-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "InspectProject")
  await createPhase3SampleProject(projectDir)

  const host = await startMakerHost({ port: 0, dataDir, desktopMode: true })
  try {
    const opened = await host.desktop.openProject(projectDir)

    // Root container is read-only in micro-inspector.
    const rootInfo = host.desktop.inspectNode({
      sessionId: opened.session.sessionId,
      packageId: "COMM0001",
      componentId: "PANL0001",
      targetPath: "root",
    })
    assert.equal(rootInfo?.editable, false)

    // Inspect text node n2.
    const txtInfo = host.desktop.inspectNode({
      sessionId: opened.session.sessionId,
      packageId: "COMM0001",
      componentId: "PANL0001",
      targetPath: "root/n2",
    })
    assert.ok(txtInfo?.editable)
    assert.equal(txtInfo.name, "txt_title")
    assert.equal(txtInfo.x, 40)
    assert.equal(txtInfo.y, 50)
    assert.equal(txtInfo.text, "Hello")

    // Patch position (+10px nudge), text, color, alpha, visible in one fast transaction.
    const patchedTxt = await host.desktop.patchNode({
      sessionId: opened.session.sessionId,
      expectedRevision: opened.session.revision,
      packageId: "COMM0001",
      componentId: "PANL0001",
      displayNodeId: "n2",
      targetPath: "root/n2",
      patch: { x: 50, y: 51, width: 220, text: "领取奖励", color: "#ffd700", alpha: 0.85, visible: false },
    })
    assert.equal(patchedTxt.ok, true)
    assert.equal(patchedTxt.revision, 1)
    assert.equal(patchedTxt.node?.x, 50)
    assert.equal(patchedTxt.node?.y, 51)
    assert.equal(patchedTxt.node?.width, 220)
    assert.equal(patchedTxt.node?.text, "领取奖励")
    assert.equal(patchedTxt.node?.color?.toLowerCase(), "#ffd700")
    assert.equal(patchedTxt.node?.alpha, 0.85)
    assert.equal(patchedTxt.node?.visible, false)
    assert.equal(patchedTxt.summary?.session.dirty, true)

    // Inspect & patch image node n1 including Scale-9 grid.
    const imgInfo = host.desktop.inspectNode({
      sessionId: opened.session.sessionId,
      packageId: "COMM0001",
      componentId: "PANL0001",
      targetPath: "root/n1",
    })
    assert.ok(imgInfo?.editable)
    assert.ok(imgInfo.scale9)
    assert.equal(imgInfo.scale9.scaleOption, 0)

    const patchedImg = await host.desktop.patchNode({
      sessionId: opened.session.sessionId,
      expectedRevision: patchedTxt.revision,
      packageId: "COMM0001",
      componentId: "PANL0001",
      displayNodeId: "n1",
      targetPath: "root/n1",
      patch: { color: "#ff8800", scale9: { enabled: true, grid: [12, 12, 24, 24] } },
    })
    assert.equal(patchedImg.ok, true)
    assert.equal(patchedImg.revision, 2)
    assert.equal(patchedImg.node?.color?.toLowerCase(), "#ff8800")
    assert.equal(patchedImg.node?.scale9?.scaleOption, 1)
    assert.deepEqual(patchedImg.node?.scale9?.scale9Grid, [12, 12, 24, 24])
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("Project UI Spec Card auto-scans project, persists, and injects into Built-in Agent system prompt", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-desktop-p3-spec-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "SpecProject")
  await createPhase3SampleProject(projectDir)

  let capturedSystemPrompt = ""
  const mockModel = new MockLanguageModelV4({
    doStream: async (options) => {
      const sysMsg = options.prompt.find((m) => m.role === "system")
      capturedSystemPrompt = typeof sysMsg?.content === "string" ? sysMsg.content : JSON.stringify(sysMsg?.content ?? "")
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "s1" },
            { type: "text-delta", id: "s1", delta: "已按工程 UI 规范卡核对完成。" },
            { type: "text-end", id: "s1" },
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
    const opened = await host.desktop.openProject(projectDir)
    const draft = await host.desktop.generateProjectSpecDraft(opened.session.sessionId, opened.session.canonicalProjectPath)
    assert.ok(draft.commonPackages.includes("Common"))
    assert.match(draft.componentTemplates, /RewardPanel/)
    assert.match(draft.paletteAndTypography, /#ffffff/i)
    assert.match(draft.paletteAndTypography, /24px/)

    await host.desktop.saveProjectSpec({
      projectPath: opened.session.canonicalProjectPath,
      enabled: true,
      commonPackages: ["Common"],
      componentTemplates: draft.componentTemplates,
      paletteAndTypography: "主标题金 #ffd700 28px",
      layoutRules: "1920x1080 基准",
      forbiddenPatterns: "严禁手绘纯色方块替代通用按钮",
      extraNotes: "",
    })

    const reloaded = await host.desktop.getProjectSpec(opened.session.canonicalProjectPath)
    assert.equal(reloaded.paletteAndTypography, "主标题金 #ffd700 28px")

    await host.desktop.agent.runTurn(
      {
        projectPath: opened.session.canonicalProjectPath,
        projectId: opened.project.projectId,
        sessionId: opened.session.sessionId,
        revision: opened.session.revision,
        packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: "检查这个组件是否符合规范",
        modelConfig: { provider: "openai", model: "mock-gpt", apiKey: "mock-key", visionEnabled: false },
      },
      () => undefined,
    )

    assert.match(capturedSystemPrompt, /工程 UI 规范卡/)
    assert.match(capturedSystemPrompt, /严禁手绘纯色方块替代通用按钮/)
    assert.match(capturedSystemPrompt, /主标题金 #ffd700 28px/)
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("Per-Turn Conversation Checkpoint rolls back Turn 2 cleanly to Turn 1 draft and then back to clean disk", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-desktop-p3-ckpt-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "CheckpointProject")
  await createPhase3SampleProject(projectDir)

  let turnNumber = 0
  let stepInTurn = 0
  let activeSessionId = ""
  let expectedRev = 0

  const mockModel = new MockLanguageModelV4({
    doStream: async () => {
      stepInTurn += 1
      if (stepInTurn === 1) {
        const nextText = turnNumber === 1 ? "Turn1Text" : "Turn2BadText"
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: `call-t${turnNumber}`,
                toolName: "openfairygui_backend_apply_transaction",
                input: JSON.stringify({
                  sessionId: activeSessionId,
                  expectedRevision: expectedRev,
                  operations: [{
                    kind: "setDisplayNodeProps",
                    selector: { packageId: "COMM0001", componentResourceId: "PANL0001", displayNodeId: "n2" },
                    props: { text: nextText },
                  }],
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
            { type: "text-start", id: `msg-${turnNumber}` },
            { type: "text-delta", id: `msg-${turnNumber}`, delta: `完成第 ${turnNumber} 轮修改。` },
            { type: "text-end", id: `msg-${turnNumber}` },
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
    const opened = await host.desktop.openProject(projectDir)
    activeSessionId = opened.session.sessionId

    // Turn 1: "Hello" -> "Turn1Text"
    turnNumber = 1
    stepInTurn = 0
    expectedRev = 0
    const t1 = await host.desktop.agent.runTurn(
      {
        projectPath: opened.session.canonicalProjectPath,
        projectId: opened.project.projectId,
        sessionId: opened.session.sessionId,
        revision: 0,
        packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: "第一轮改文案为 Turn1Text",
        modelConfig: { provider: "anthropic", model: "mock-claude", apiKey: "mock-key", visionEnabled: false },
      },
      () => undefined,
    )
    const ckpt1 = t1.messages.at(-1)?.checkpointId
    assert.ok(ckpt1, "Mutating turn 1 must record a rollback checkpointId")

    // Turn 2: "Turn1Text" -> "Turn2BadText"
    turnNumber = 2
    stepInTurn = 0
    expectedRev = 1
    const t2 = await host.desktop.agent.runTurn(
      {
        threadId: t1.threadId,
        projectPath: opened.session.canonicalProjectPath,
        projectId: opened.project.projectId,
        sessionId: opened.session.sessionId,
        revision: 1,
        packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: "第二轮误改为 Turn2BadText",
        modelConfig: { provider: "anthropic", model: "mock-claude", apiKey: "mock-key", visionEnabled: false },
      },
      () => undefined,
    )
    const ckpt2 = t2.messages.at(-1)?.checkpointId
    assert.ok(ckpt2, "Mutating turn 2 must record a rollback checkpointId")
    assert.equal(t2.messages.length, 4)

    const beforeRollback = host.desktop.inspectNode({
      sessionId: opened.session.sessionId,
      packageId: "COMM0001",
      componentId: "PANL0001",
      targetPath: "root/n2",
    })
    assert.equal(beforeRollback?.text, "Turn2BadText")

    // Roll back ONLY Turn 2 -> restores Turn 1 draft ("Turn1Text") via 0.13.1 native checkpoint, still dirty, real lock held!
    const rb2 = await host.desktop.rollbackTurn({
      sessionId: opened.session.sessionId,
      projectPath: opened.session.canonicalProjectPath,
      checkpointId: ckpt2,
    })
    assert.equal(rb2.ok, true)
    assert.equal(rb2.restoredMode, "native-checkpoint")
    assert.equal(rb2.replayedCount, 0)
    assert.equal(rb2.summary.session.sessionId, opened.session.sessionId)
    assert.equal(rb2.summary.session.dirty, true)
    assert.equal(rb2.summary.session.lockHeld, true)
    assert.equal(rb2.thread?.messages.length, 2, "Rolling back Turn 2 must truncate Turn 2 user+assistant messages")

    const afterRb2 = host.desktop.inspectNode({
      sessionId: rb2.summary.session.sessionId,
      packageId: "COMM0001",
      componentId: "PANL0001",
      targetPath: "root/n2",
    })
    assert.equal(afterRb2?.text, "Turn1Text")

    // Now roll back Turn 1 as well -> restores clean disk state ("Hello", dirty: false)!
    const rb1 = await host.desktop.rollbackTurn({
      sessionId: rb2.summary.session.sessionId,
      projectPath: opened.session.canonicalProjectPath,
      checkpointId: ckpt1,
    })
    assert.equal(rb1.ok, true)
    assert.equal(rb1.restoredMode, "native-checkpoint")
    assert.equal(rb1.replayedCount, 0)
    assert.equal(rb1.summary.session.sessionId, opened.session.sessionId)
    assert.equal(rb1.summary.session.dirty, false)
    assert.equal(rb1.thread?.messages.length, 0)

    const afterRb1 = host.desktop.inspectNode({
      sessionId: rb1.summary.session.sessionId,
      packageId: "COMM0001",
      componentId: "PANL0001",
      targetPath: "root/n2",
    })
    assert.equal(afterRb1?.text, "Hello")
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("Stress Test helpers transform pseudo-l10n / big-numbers / empty-text and detect text overflows", () => {
  assert.match(transformStressText("领取奖励", "pseudo-l10n"), /^\[领取奖励·.+\]$/)
  assert.equal(transformStressText("Lv.12", "big-numbers"), "Lv.9999")
  assert.equal(transformStressText("12/100", "big-numbers"), "999,999/999,999")
  assert.equal(transformStressText("+15%", "big-numbers"), "+999.9%")
  assert.equal(transformStressText("任意文本", "empty-text"), "")

  const tree: ViewerObjectSnapshot = {
    id: "root",
    name: "RewardPanel",
    type: "GComponent",
    x: 0,
    y: 0,
    width: 640,
    height: 360,
    visible: true,
    children: [
      {
        id: "root/n2",
        name: "txt_title",
        type: "GTextField",
        x: 40,
        y: 50,
        width: 120,
        height: 28,
        visible: true,
        text: "[领取奖励·多语言超长测试]",
        textWidth: 210,
        textHeight: 28,
        singleLine: true,
        globalBounds: { x: 40, y: 50, width: 120, height: 28 },
      },
      {
        id: "root/n3",
        name: "txt_ok",
        type: "GTextField",
        x: 40,
        y: 100,
        width: 240,
        height: 28,
        visible: true,
        text: "OK",
        textWidth: 28,
        textHeight: 24,
      },
    ],
  }

  const textNodes = collectTextSnapshots(tree)
  assert.equal(textNodes.length, 2)
  const ops = buildStressOperations(new Map(textNodes.map((n) => [n.id, n.text ?? ""])), "empty-text")
  assert.equal(ops.length, 2)
  assert.equal(ops[0]?.value, "")

  const findings = detectTextOverflows(tree)
  assert.equal(findings.length, 1)
  assert.equal(findings[0]?.targetId, "root/n2")
  assert.equal(findings[0]?.overflowX, 90)
  const prompt = buildOverflowFixPrompt("Common/RewardPanel", "pseudo-l10n", findings)
  assert.match(prompt, /txt_title/)
  assert.match(prompt, /\+90px/)
})

test("ExternalCliAgentEngine streams NDJSON output with MCP config and updater compares semver cleanly", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-desktop-p3-cli-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "CliProject")
  await createPhase3SampleProject(projectDir)

  let capturedStdin = ""
  let capturedCommand = ""

  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    externalCliSpawner: (req) => {
      capturedCommand = req.command
      capturedStdin = req.stdinText ?? ""
      const lines = [
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "tu_1", name: "mcp__fairygui-maker__openfairygui_backend_get_project_outline", input: {} },
            ],
          },
        }),
        JSON.stringify({ type: "content_block_delta", delta: { text: "外部 Claude CLI 已完成工程巡检。" } }),
        JSON.stringify({ type: "result", result: "外部 Claude CLI 已完成工程巡检。" }),
      ]
      return {
        stdout: {
          async *[Symbol.asyncIterator]() {
            for (const line of lines) yield line
          },
        },
        stderr: { async *[Symbol.asyncIterator]() {} },
        waitExit: async () => 0,
        kill: () => undefined,
      }
    },
  })

  try {
    const opened = await host.desktop.openProject(projectDir)
    await host.desktop.saveProjectSpec({
      projectPath: opened.session.canonicalProjectPath,
      enabled: true,
      commonPackages: ["Common"],
      componentTemplates: "- Common/RewardPanel",
      paletteAndTypography: "",
      layoutRules: "",
      forbiddenPatterns: "禁止手写绝对像素死锁",
      extraNotes: "",
    })

    const events: AgentStreamEvent[] = []
    const thread = await host.desktop.runExternalCliTurn(
      "claude-cli",
      {
        projectPath: opened.session.canonicalProjectPath,
        projectId: opened.project.projectId,
        sessionId: opened.session.sessionId,
        revision: opened.session.revision,
        packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: "帮我检查组件大纲",
        modelConfig: { provider: "anthropic", model: "", apiKey: "", visionEnabled: false },
      },
      (event) => events.push(event),
    )

    assert.equal(capturedCommand, "claude")
    assert.match(capturedStdin, /禁止手写绝对像素死锁/)
    assert.match(capturedStdin, /sessionId=/)
    assert.ok(events.some((e) => e.type === "step-update"))
    assert.ok(events.some((e) => e.type === "turn-done"))
    assert.match(thread.messages.at(-1)?.text ?? "", /外部 Claude CLI 已完成工程巡检/)
    assert.equal(thread.messages.at(-1)?.engineId, "claude-cli")
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }

  // Semver & desktop update check verification (including prerelease ordering).
  assert.equal(compareSemver("0.2.0", "0.1.2") > 0, true)
  assert.equal(compareSemver("0.2.0", "0.2.0-rc.1") > 0, true)
  assert.equal(compareSemver("0.2.0-rc.2", "0.2.0-rc.1") > 0, true)
  assert.equal(compareSemver("0.2.0-rc.1", "0.2.0-rc.1"), 0)
  assert.equal(compareSemver("0.1.2", "0.1.2"), 0)

  const rcToStable = await checkForDesktopUpdates({
    currentVersion: "0.2.0-rc.1",
    feedUrl: "https://example.invalid/latest",
    fetchImpl: async () => new Response(JSON.stringify({ tag_name: "v0.2.0", html_url: "https://example.invalid/releases/v0.2.0", body: "Stable release" }), { status: 200 }),
  })
  assert.equal(rcToStable.status, "update-available")
  assert.equal(rcToStable.latestVersion, "0.2.0")

  const avail = await checkForDesktopUpdates({
    currentVersion: "0.1.2",
    feedUrl: "https://example.invalid/latest",
    fetchImpl: async () => new Response(JSON.stringify({ tag_name: "v0.3.0", html_url: "https://example.invalid/releases/v0.3.0", body: "Phase 3 release" }), { status: 200 }),
  })
  assert.equal(avail.status, "update-available")
  assert.equal(avail.latestVersion, "0.3.0")

  const current = await checkForDesktopUpdates({
    currentVersion: "0.3.0",
    feedUrl: "https://example.invalid/latest",
    fetchImpl: async () => new Response(JSON.stringify({ tag_name: "v0.3.0" }), { status: 200 }),
  })
  assert.equal(current.status, "up-to-date")

  // Dev/unpackaged mode must never leak Electron runtime version (e.g. 45.8.2) as the app version.
  assert.equal(
    resolveDesktopAppVersion({
      isPackaged: false,
      electronAppVersion: "45.8.2",
      electronRuntimeVersion: "45.8.2",
      packageVersion: "0.1.2",
    }),
    "0.1.2",
  )
  assert.equal(
    resolveDesktopAppVersion({
      isPackaged: true,
      electronAppVersion: "0.2.0",
      electronRuntimeVersion: "45.8.2",
      packageVersion: "0.1.2",
    }),
    "0.2.0",
  )
  assert.equal(
    resolveDesktopAppVersion({
      isPackaged: false,
      electronAppVersion: "45.8.2",
      electronRuntimeVersion: "45.8.2",
      packageVersion: "0.0.0",
    }),
    "0.0.0",
  )
})

test("Native session checkpoints roll back across saves and fall back to journal replay when evicted", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-phase3-native-ckpt-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "SampleProject")
  await createPhase3SampleProject(projectDir)

  let activeSessionId = ""
  let stepInTurn = 0
  const mockModel = new MockLanguageModelV4({
    doStream: async () => {
      stepInTurn += 1
      if (stepInTurn === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: "call-post-save",
                toolName: "openfairygui_backend_apply_transaction",
                input: JSON.stringify({
                  sessionId: activeSessionId,
                  expectedRevision: 0,
                  operations: [
                    {
                      kind: "setDisplayNodeProps",
                      selector: { packageId: "COMM0001", componentResourceId: "PANL0001", displayNodeId: "n2" },
                      props: { text: "SavedAfterTurn1" },
                    },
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
            { type: "text-start", id: "msg-post-save" },
            { type: "text-delta", id: "msg-post-save", delta: "完成修改。" },
            { type: "text-end", id: "msg-post-save" },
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
    const opened = await host.desktop.openProject(projectDir)
    activeSessionId = opened.session.sessionId

    const t1 = await host.desktop.agent.runTurn(
      {
        projectPath: opened.session.canonicalProjectPath,
        projectId: opened.project.projectId,
        sessionId: opened.session.sessionId,
        revision: 0,
        packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: "修改文案为 SavedAfterTurn1",
        modelConfig: { provider: "anthropic", model: "mock-claude", apiKey: "mock-key", visionEnabled: false },
      },
      () => undefined,
    )
    const ckpt1 = t1.messages.at(-1)?.checkpointId
    assert.ok(ckpt1)

    // Persist Turn 1 to disk (advances backend saveEpoch).
    const saved = await host.desktop.saveProject({
      sessionId: opened.session.sessionId,
      expectedRevision: 1,
    })
    assert.equal(saved.summary.session.dirty, false)

    // Native 0.13.1 checkpoint can still roll back to pre-save state, marking session dirty relative to disk.
    const rb = await host.desktop.rollbackTurn({
      sessionId: opened.session.sessionId,
      projectPath: opened.session.canonicalProjectPath,
      checkpointId: ckpt1,
    })
    assert.equal(rb.ok, true)
    assert.equal(rb.restoredMode, "native-checkpoint")
    assert.equal(rb.replayedCount, 0)
    assert.equal(rb.summary.session.sessionId, opened.session.sessionId)
    assert.equal(rb.summary.session.dirty, true)
    assert.equal(rb.summary.session.lockHeld, true)

    const inspected = host.desktop.inspectNode({
      sessionId: rb.summary.session.sessionId,
      packageId: "COMM0001",
      componentId: "PANL0001",
      targetPath: "root/n2",
    })
    assert.equal(inspected?.text, "Hello")

    // Verify journal-replay fallback when a native checkpoint is evicted (notFound).
    const { DesktopCheckpointService } = await import("../src/server/desktop-checkpoints")
    const svc = new DesktopCheckpointService(join(tempRoot, "fallback-data"))
    const appliedOps: unknown[] = []
    let rev = 1
    const fakeRuntime = {
      getSession: () => ({ ok: true as const, data: { sessionId: "s1", revision: rev, lastSavedRevision: 0 } }),
      applyTransaction: async (req: { operations: unknown[] }) => {
        appliedOps.push(req.operations)
        rev += 1
        return { ok: true as const, data: { sessionId: "s1", revision: rev } }
      },
      closeSession: async () => ({ ok: true as const }),
    }
    svc.recordTransaction("s1", {
      fromRevision: 0,
      toRevision: 1,
      operations: [{ kind: "addBranch", branch: "en" }],
    })
    const meta = await svc.createCheckpoint({
      projectPath: projectDir,
      sessionId: "s1",
      threadId: "th1",
      turnMessageId: "m1",
      label: "Fallback test",
      beforeRevision: 1,
      beforeLastSavedRevision: 0,
      backendCheckpointId: "evicted-native-ckpt",
    })
    const fallback = await svc.rollbackToCheckpoint({
      projectPath: projectDir,
      checkpointId: meta.checkpointId,
      currentSessionId: "s1",
      runtime: fakeRuntime as never,
      restoreNativeCheckpoint: async () => ({ ok: false as const, notFound: true, error: "evicted" }),
      revertInPlace: async () => {
        rev += 1
        return { sessionId: "s1", revision: rev, lastSavedRevision: rev }
      },
      reopenCleanSession: async () => ({ sessionId: "s1", revision: 0 }),
    })
    assert.equal(fallback.ok, true)
    assert.equal(fallback.restoredMode, "journal-replay")
    assert.equal(fallback.replayedCount, 1)
    assert.equal(appliedOps.length, 1)
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})
