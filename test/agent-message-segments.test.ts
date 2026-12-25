import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Document } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import { MockLanguageModelV4, simulateReadableStream } from "ai/test"

import {
  appendAssistantTextDelta,
  applyStreamingStepUpdate,
  applyStreamingTextDelta,
  buildChatDisplayBlocks,
  upsertAssistantToolStep,
} from "../src/agent-message-segments"
import type { AgentStreamEvent, AgentToolStep, ChatMessage } from "../src/server/agent-runner"
import { parseExternalCliLine } from "../src/server/external-cli-engine"
import { startMakerHost } from "../src/server/index"

const ZERO_USAGE = {
  inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 4, text: 4, reasoning: 0 },
} as const

async function createSampleProject(projectDir: string) {
  const document = new Document()
  document.getRoot().setProjectId("segment-test")
  const mainPkg = document.createPackage("Main").setId("MAIN0001")
  mainPkg.addResource(document.createComponent("Panel").setId("PANL0001").setExported(true).setSize(400, 240))
  await mkdir(projectDir, { recursive: true })
  await new NodeIO().writeProject(document, join(projectDir, "SegmentTest.fairy"))
}

test("segment reducers keep live streaming and server-persisted messages in identical chronological order", () => {
  const serverMsg: ChatMessage = {
    id: "m1",
    role: "assistant",
    text: "",
    createdAt: "2026-12-25T00:00:00.000Z",
    steps: [],
    segments: [],
  }
  let streamMsg: ChatMessage = {
    id: "m1",
    role: "assistant",
    text: "",
    createdAt: "2026-12-25T00:00:00.000Z",
    steps: [],
    segments: [],
  }

  const pushText = (delta: string) => {
    appendAssistantTextDelta(serverMsg, delta)
    streamMsg = applyStreamingTextDelta(streamMsg, delta)
  }
  const pushStep = (step: AgentToolStep) => {
    upsertAssistantToolStep(serverMsg, { ...step })
    streamMsg = applyStreamingStepUpdate(streamMsg, { ...step })
  }

  pushText("先检查")
  pushText("当前组件。")
  pushStep({ id: "s1", toolName: "get_outline", label: "读取大纲", status: "running", inputSummary: "{}" })
  pushStep({ id: "s2", toolName: "query_entity", label: "查询组件", status: "running", inputSummary: '{"id":"PANL0001"}' })
  pushStep({ id: "s1", toolName: "get_outline", label: "读取大纲", status: "done", inputSummary: "{}", outputSummary: "1 pkg" })
  pushStep({ id: "s2", toolName: "query_entity", label: "查询组件", status: "done", inputSummary: '{"id":"PANL0001"}', outputSummary: "400x240" })
  pushText("现在应用修改并渲染预览。")
  pushStep({ id: "s3", toolName: "apply_transaction", label: "修改草稿", status: "running", inputSummary: '{"ops":1}' })
  pushStep({ id: "s3", toolName: "apply_transaction", label: "修改草稿", status: "done", inputSummary: '{"ops":1}', outputSummary: "r1" })
  // Late update on an earlier step must NOT move it to the end of the timeline.
  pushStep({ id: "s1", toolName: "get_outline", label: "读取大纲", status: "done", inputSummary: "{}", outputSummary: "1 pkg (verified)" })
  pushText("全部修改完成。")

  assert.deepEqual(streamMsg, serverMsg)
  assert.equal(serverMsg.text, "先检查当前组件。\n\n现在应用修改并渲染预览。\n\n全部修改完成。")

  const blocks = buildChatDisplayBlocks(serverMsg)
  assert.deepEqual(
    blocks.map((b) => (b.kind === "text" ? { kind: b.kind, text: b.text } : { kind: b.kind, ids: b.steps.map((s) => s.id) })),
    [
      { kind: "text", text: "先检查当前组件。" },
      { kind: "steps", ids: ["s1", "s2"] },
      { kind: "text", text: "现在应用修改并渲染预览。" },
      { kind: "steps", ids: ["s3"] },
      { kind: "text", text: "全部修改完成。" },
    ],
  )
  assert.equal(blocks[1]!.kind === "steps" ? blocks[1]!.steps[0]!.outputSummary : "", "1 pkg (verified)")
})

test("buildChatDisplayBlocks gracefully falls back for legacy saved messages without segments", () => {
  const legacy: ChatMessage = {
    id: "old",
    role: "assistant",
    text: "旧版历史消息",
    createdAt: "2026-12-20T00:00:00.000Z",
    steps: [{ id: "old_s1", toolName: "query_entity", label: "查询实体", status: "done", inputSummary: "" }],
  }
  const blocks = buildChatDisplayBlocks(legacy)
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0]!.kind, "steps")
  assert.equal(blocks[1]!.kind, "text")
  assert.equal(blocks[1]!.kind === "text" ? blocks[1]!.text : "", "旧版历史消息")
})

test("parseExternalCliLine preserves multi-tool Claude blocks and Codex command_execution steps", () => {
  const claudeMulti = parseExternalCliLine(JSON.stringify({
    type: "assistant",
    message: {
      content: [
        { type: "text", text: "先同时读取大纲和能力。" },
        { type: "tool_use", id: "tu_1", name: "mcp__fairygui-maker__openfairygui_backend_get_project_outline", input: { sessionId: "s1" } },
        { type: "tool_use", id: "tu_2", name: "mcp__fairygui-maker__openfairygui_backend_get_capabilities", input: {} },
      ],
    },
  }))
  assert.equal(claudeMulti.textDelta, "先同时读取大纲和能力。")
  assert.equal(claudeMulti.steps?.length, 2)
  assert.equal(claudeMulti.steps?.[0]?.id, "tu_1")
  assert.equal(claudeMulti.steps?.[1]?.id, "tu_2")

  const claudeResults = parseExternalCliLine(JSON.stringify({
    type: "user",
    message: {
      content: [
        { type: "tool_result", tool_use_id: "tu_1", content: "{\"ok\":true}" },
        { type: "tool_result", tool_use_id: "tu_2", content: "failed", is_error: true },
      ],
    },
  }))
  assert.equal(claudeResults.stepResults?.length, 2)
  assert.equal(claudeResults.stepResults?.[0]?.status, "done")
  assert.equal(claudeResults.stepResults?.[1]?.status, "error")

  const codexCmd = parseExternalCliLine(JSON.stringify({
    type: "item.completed",
    item: {
      id: "cmd_1",
      type: "command_execution",
      command: "pnpm typecheck",
      exit_code: 0,
      aggregated_output: "done",
    },
  }))
  assert.equal(codexCmd.step?.toolName, "command_execution")
  assert.equal(codexCmd.step?.status, "done")
  assert.match(codexCmd.step?.summary ?? "", /pnpm typecheck/)
})

test("DesktopAgentService records interleaved text -> tool -> text segments in strict order", async (t) => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-agent-segments-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "SegProject")
  await createSampleProject(projectDir)
  t.after(() => rm(tempRoot, { recursive: true, force: true, maxRetries: 5 }))

  let callCount = 0
  const mockModel = new MockLanguageModelV4({
    doStream: async () => {
      callCount += 1
      if (callCount === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "第一步：先阅读 UI 制作规范。" },
              { type: "text-end", id: "t1" },
              { type: "tool-call", toolCallId: "tc_1", toolName: "read_ui_authoring_guide", input: "{}" },
              { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: ZERO_USAGE },
            ],
          }),
        }
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "t2" },
            { type: "text-delta", id: "t2", delta: "第二步：规范已就绪，可以开始修改。" },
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
  t.after(() => host.close())

  const opened = await host.desktop.openProject(projectDir)
  const events: AgentStreamEvent[] = []
  const thread = await host.desktop.agent.runTurn(
    {
      projectPath: opened.session.canonicalProjectPath,
      projectId: opened.project.projectId,
      sessionId: opened.session.sessionId,
      revision: opened.session.revision,
      packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
      prompt: "先看下规范再回答我",
      modelConfig: { provider: "openai", model: "mock", apiKey: "k", visionEnabled: false },
    },
    (event) => events.push(event),
  )

  const assistant = thread.messages.at(-1)!
  assert.equal(assistant.role, "assistant")
  const blocks = buildChatDisplayBlocks(assistant)
  assert.equal(blocks.length, 3)
  assert.equal(blocks[0]!.kind, "text")
  assert.equal(blocks[0]!.kind === "text" ? blocks[0]!.text : "", "第一步：先阅读 UI 制作规范。")
  assert.equal(blocks[1]!.kind, "steps")
  assert.equal(blocks[1]!.kind === "steps" ? blocks[1]!.steps[0]!.toolName : "", "read_ui_authoring_guide")
  assert.equal(blocks[2]!.kind, "text")
  assert.equal(blocks[2]!.kind === "text" ? blocks[2]!.text : "", "第二步：规范已就绪，可以开始修改。")

  const timelineEventOrder = events
    .filter((e) => e.type === "text-delta" || e.type === "step-update")
    .map((e) => (e.type === "text-delta" ? `text:${e.delta}` : `step:${e.step.toolName}:${e.step.status}`))
  assert.deepEqual(timelineEventOrder, [
    "text:第一步：先阅读 UI 制作规范。",
    "step:read_ui_authoring_guide:running",
    "step:read_ui_authoring_guide:done",
    "text:第二步：规范已就绪，可以开始修改。",
  ])
})

test("ExternalCliAgentEngine preserves interleaved text and command segments across multi-step CLI output", async (t) => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-cli-segments-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "CliSegProject")
  await createSampleProject(projectDir)
  t.after(() => rm(tempRoot, { recursive: true, force: true, maxRetries: 5 }))

  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    externalCliSpawner: () => ({
      stdout: {
        async *[Symbol.asyncIterator]() {
          yield JSON.stringify({ event: "init", conversation_id: "agy_seg_1" })
          yield JSON.stringify({ event: "step_update", step_update: { step_index: 1, text_delta: "先读取工程结构。" } })
          yield JSON.stringify({
            event: "step_update",
            step_update: {
              step_index: 2,
              step_type: "tool",
              tool_name: "openfairygui_backend_get_project_outline",
              state: "RUNNING",
              tool_info: { name: "openfairygui_backend_get_project_outline", parameters: { sessionId: "s1" } },
            },
          })
          yield JSON.stringify({
            event: "step_update",
            step_update: {
              step_index: 2,
              step_type: "tool",
              tool_name: "openfairygui_backend_get_project_outline",
              state: "DONE",
              tool_info: { name: "openfairygui_backend_get_project_outline", output: "{\"ok\":true}" },
            },
          })
          yield JSON.stringify({ event: "step_update", step_update: { step_index: 3, text_delta: "接着刷新画布预览。" } })
          yield JSON.stringify({
            event: "step_update",
            step_update: {
              step_index: 4,
              step_type: "tool",
              tool_name: "render_component_preview",
              state: "DONE",
              tool_info: { name: "render_component_preview", parameters: { packageId: "MAIN0001", componentId: "PANL0001" }, output: "rendered ok" },
            },
          })
          yield JSON.stringify({ event: "step_update", step_update: { step_index: 5, text_delta: "已检查完成。" } })
          yield JSON.stringify({ event: "result", result: { conversation_id: "agy_seg_1", status: "SUCCESS", response: "已检查完成。" } })
        },
      },
      stderr: { async *[Symbol.asyncIterator]() {} },
      waitExit: async () => 0,
      kill: () => undefined,
    }),
  })
  t.after(() => host.close())

  const opened = await host.desktop.openProject(projectDir)
  const thread = await host.desktop.runExternalCliTurn(
    "agy-cli",
    {
      projectPath: opened.session.canonicalProjectPath,
      projectId: opened.project.projectId,
      sessionId: opened.session.sessionId,
      revision: opened.session.revision,
      packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
      prompt: "检查结构并预览",
      modelConfig: { provider: "anthropic", model: "", apiKey: "", visionEnabled: false },
    },
    () => undefined,
  )

  const assistant = thread.messages.at(-1)!
  const blocks = buildChatDisplayBlocks(assistant)
  assert.deepEqual(
    blocks.map((b) => (b.kind === "text" ? `text:${b.text}` : `steps:${b.steps.map((s) => s.toolName).join(",")}`)),
    [
      "text:先读取工程结构。",
      "steps:openfairygui_backend_get_project_outline",
      "text:接着刷新画布预览。",
      "steps:render_component_preview",
      "text:已检查完成。",
    ],
  )
})
