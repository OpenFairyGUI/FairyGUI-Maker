import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Document } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import type { ModelMessage } from "ai"
import { MockLanguageModelV4, simulateReadableStream } from "ai/test"

import { evictOldImagesFromMessages, type AgentStreamEvent } from "../src/server/agent-runner"
import { startMakerHost } from "../src/server/index"

const ZERO_USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
} as const

async function createSampleProject(projectDir: string) {
  const document = new Document()
  document.getRoot().setProjectId("desktop-p2-test")
  const mainPkg = document.createPackage("Main").setId("MAIN0001")
  mainPkg.addResource(document.createComponent("Panel").setId("PANL0001").setExported(true).setSize(300, 200))
  await mkdir(projectDir, { recursive: true })
  await new NodeIO().writeProject(document, join(projectDir, "AgentDemo.fairy"))
}

test("evictOldImagesFromMessages retains only the N most recent images across user and tool messages", () => {
  const messages: ModelMessage[] = [
    { role: "user", content: [{ type: "text", text: "img1" }, { type: "image", image: "AAAA", mediaType: "image/png" }] },
    { role: "user", content: [{ type: "text", text: "img2" }, { type: "image", image: "BBBB", mediaType: "image/png" }] },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "tc1",
        toolName: "render_component_preview",
        output: {
          type: "content",
          value: [
            { type: "text", text: "rendered" },
            { type: "file", data: { type: "data", data: "CCCC" }, mediaType: "image/png" },
          ],
        },
      }],
    },
    { role: "user", content: [{ type: "text", text: "img4" }, { type: "image", image: "DDDD", mediaType: "image/png" }] },
  ]

  const pruned = evictOldImagesFromMessages(messages, 2)
  const firstParts = pruned[0]!.content as Array<{ type: string; text?: string }>
  const secondParts = pruned[1]!.content as Array<{ type: string; text?: string }>
  const toolPart = (pruned[2]!.content as Array<any>)[0].output.value as Array<{ type: string }>
  const fourthParts = pruned[3]!.content as Array<{ type: string }>

  assert.equal(firstParts[1]?.type, "text")
  assert.match(firstParts[1]?.text ?? "", /已自动归档/)
  assert.equal(secondParts[1]?.type, "text")
  assert.equal(toolPart[1]?.type, "file")
  assert.equal(fourthParts[1]?.type, "image")
})

test("DesktopAgentService runs InMemoryTransport MCP tools, pauses on Save Grant, resumes on approve-and-publish, and persists threads", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-desktop-p2-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "AgentProject")
  await createSampleProject(projectDir)

  let stepIndex = 0
  let activeSessionId = ""
  const mockModel = new MockLanguageModelV4({
    doStream: async () => {
      stepIndex += 1
      if (stepIndex === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: "call-rename",
                toolName: "openfairygui_backend_apply_transaction",
                input: JSON.stringify({
                  sessionId: activeSessionId,
                  expectedRevision: 0,
                  operations: [{ kind: "renameResource", selector: { packageId: "MAIN0001", resourceId: "PANL0001" }, newName: "RewardPanel" }],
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
                toolCallId: "call-save",
                toolName: "openfairygui_backend_save_session",
                input: JSON.stringify({
                  sessionId: activeSessionId,
                  expectedRevision: 1,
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
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "已将 Panel 重命名为 RewardPanel，完成保存并发布原生验收产物。" },
            { type: "text-end", id: "t1" },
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

    const events: AgentStreamEvent[] = []
    const thread = await host.desktop.agent.runTurn(
      {
        projectPath: opened.session.canonicalProjectPath,
        projectId: opened.project.projectId,
        sessionId: opened.session.sessionId,
        revision: opened.session.revision,
        packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: "把 Panel 改成 RewardPanel 并保存发布",
        contextRef: { packageId: "MAIN0001", packageName: "Main", componentId: "PANL0001", componentName: "Panel" },
        modelConfig: { provider: "anthropic", model: "mock-claude", apiKey: "mock-key", visionEnabled: true },
      },
      (event) => {
        events.push(event)
        if (event.type === "approval-required") {
          setTimeout(() => {
            host.desktop.agent.resolveApproval(event.approvalRequestId, "approve-and-publish")
          }, 15)
        }
      },
    )

    assert.ok(events.some((e) => e.type === "approval-required"), "Save must pause and emit approval-required")
    assert.ok(events.some((e) => e.type === "canvas-sync" && e.sync.kind === "session-updated"), "Transaction must emit session-updated canvas-sync")
    assert.ok(events.some((e) => e.type === "canvas-sync" && e.sync.kind === "session-saved"), "Approved save must emit session-saved canvas-sync")
    assert.ok(events.some((e) => e.type === "canvas-sync" && e.sync.kind === "artifact-published"), "approve-and-publish must auto-publish artifact")
    assert.match(thread.messages.at(-1)?.text ?? "", /RewardPanel/)

    const summaryAfter = host.desktop.getProjectSummary(opened.project.projectId)
    assert.equal(summaryAfter?.session.dirty, false)
    assert.equal(summaryAfter?.session.revision, 1)

    // Verify JSON thread persistence & deletion.
    const listed = await host.desktop.agent.listThreads(opened.session.canonicalProjectPath)
    assert.equal(listed.length, 1)
    assert.equal(listed[0]?.threadId, thread.threadId)
    const reloaded = await host.desktop.agent.getThread(opened.session.canonicalProjectPath, thread.threadId)
    assert.equal(reloaded?.messages.length, 2)
    await host.desktop.agent.deleteThread(opened.session.canonicalProjectPath, thread.threadId)
    assert.equal((await host.desktop.agent.listThreads(opened.session.canonicalProjectPath)).length, 0)
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("DesktopAgentService preserves unsaved draft when user declines save approval", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-desktop-p2-decline-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "DeclineProject")
  await createSampleProject(projectDir)

  let stepIndex = 0
  let activeSessionId = ""
  const mockModel = new MockLanguageModelV4({
    doStream: async () => {
      stepIndex += 1
      if (stepIndex === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: "call-rename",
                toolName: "openfairygui_backend_apply_transaction",
                input: JSON.stringify({
                  sessionId: activeSessionId,
                  expectedRevision: 0,
                  operations: [{ kind: "renameResource", selector: { packageId: "MAIN0001", resourceId: "PANL0001" }, newName: "DraftOnlyPanel" }],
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
                toolCallId: "call-save",
                toolName: "openfairygui_backend_save_session",
                input: JSON.stringify({ sessionId: activeSessionId, expectedRevision: 1 }),
              },
              { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: ZERO_USAGE },
            ],
          }),
        }
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "t2" },
            { type: "text-delta", id: "t2", delta: "好的，已按你的选择保持未保存草稿状态。" },
            { type: "text-end", id: "t2" },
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

    const thread = await host.desktop.agent.runTurn(
      {
        projectPath: opened.session.canonicalProjectPath,
        projectId: opened.project.projectId,
        sessionId: opened.session.sessionId,
        revision: opened.session.revision,
        packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: "改成 DraftOnlyPanel 并保存",
        modelConfig: { provider: "openai-compatible", model: "mock-vlm", apiKey: "mock-key", baseUrl: "http://127.0.0.1/v1", visionEnabled: true },
      },
      (event) => {
        if (event.type === "approval-required") {
          setTimeout(() => {
            host.desktop.agent.resolveApproval(event.approvalRequestId, "reject")
          }, 15)
        }
      },
    )

    assert.match(thread.messages.at(-1)?.text ?? "", /草稿/)
    const summaryAfter = host.desktop.getProjectSummary(opened.project.projectId)
    assert.equal(summaryAfter?.session.dirty, true, "Declined save must keep the session dirty and untouched on disk")
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("DesktopAgentService supports archiving, unarchiving, auto-unarchiving on new turn, and deleting threads", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-desktop-p2-archive-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "ArchiveProject")
  await createSampleProject(projectDir)

  const mockModel = new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "收到，已处理。" },
          { type: "text-end", id: "t1" },
          { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: ZERO_USAGE },
        ],
      }),
    }),
  })

  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    createAgentModel: () => mockModel,
  })

  try {
    const opened = await host.desktop.openProject(projectDir)
    const projectPath = opened.session.canonicalProjectPath

    const created = await host.desktop.agent.runTurn(
      {
        projectPath,
        projectId: opened.project.projectId,
        sessionId: opened.session.sessionId,
        revision: opened.session.revision,
        packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: "先检查一下主面板布局",
        modelConfig: { provider: "openai-compatible", model: "mock-vlm", apiKey: "mock-key", baseUrl: "http://127.0.0.1/v1", visionEnabled: false },
      },
      () => undefined,
    )
    assert.equal(created.archivedAt, undefined)

    // Archive thread
    const archived = await host.desktop.agent.setThreadArchived(projectPath, created.threadId, true)
    assert.ok(archived?.archivedAt, "archiving must stamp archivedAt")
    assert.equal(archived?.updatedAt, created.updatedAt, "archiving should preserve updatedAt")
    const afterArchiveList = await host.desktop.agent.listThreads(projectPath)
    assert.equal(afterArchiveList.length, 1)
    assert.equal(afterArchiveList[0]?.archivedAt, archived?.archivedAt)

    // Unarchive thread
    const unarchived = await host.desktop.agent.setThreadArchived(projectPath, created.threadId, false)
    assert.equal(unarchived?.archivedAt, undefined, "unarchiving must clear archivedAt")
    const afterUnarchiveList = await host.desktop.agent.listThreads(projectPath)
    assert.equal(afterUnarchiveList[0]?.archivedAt, undefined)

    // Re-archive, then send a follow-up turn -> should auto-unarchive
    await host.desktop.agent.setThreadArchived(projectPath, created.threadId, true)
    const resumed = await host.desktop.agent.runTurn(
      {
        threadId: created.threadId,
        projectPath,
        projectId: opened.project.projectId,
        sessionId: opened.session.sessionId,
        revision: opened.session.revision,
        packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: "继续优化按钮边距",
        modelConfig: { provider: "openai-compatible", model: "mock-vlm", apiKey: "mock-key", baseUrl: "http://127.0.0.1/v1", visionEnabled: false },
      },
      () => undefined,
    )
    assert.equal(resumed.archivedAt, undefined, "sending a new turn to an archived thread must auto-unarchive it")
    assert.equal(resumed.messages.length, 4)

    // Re-archive and permanently delete
    await host.desktop.agent.setThreadArchived(projectPath, created.threadId, true)
    await host.desktop.agent.deleteThread(projectPath, created.threadId)
    assert.equal((await host.desktop.agent.listThreads(projectPath)).length, 0)
    assert.equal(await host.desktop.agent.setThreadArchived(projectPath, created.threadId, false), null)
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})
