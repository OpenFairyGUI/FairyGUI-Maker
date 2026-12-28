import assert from "node:assert/strict"
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { Document } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import { MockLanguageModelV4 } from "ai/test"

import { AGENT_PROVIDER_PRESETS, getAgentToolLabel, normalizeMakerToolName } from "../src/agent-catalog"
import { summarizeToolStepOutput } from "../src/agent-step-summary"
import {
  ANTIGRAVITY_EAGER_TOOLS,
  inspectAgentSkills,
  inspectMcpClients,
  installAgentSkill,
  installMcpClientConfig,
  MCP_CLIENT_IDS,
  setupDetectedMcpClients,
  stripJsonCommentsAndTrailingCommas,
  syncConfiguredMcpClients,
  uninstallMcpClientConfig,
  verifyMcpEndpoint,
} from "../src/desktop/mcp-installer"
import { mirrorBackendToolResult } from "../src/server/mcp-text-mirror"
import {
  buildDesktopSystemPrompt,
  createLanguageModelFromConfig,
  listAgentProviderModels,
  type AgentStreamEvent,
} from "../src/server/agent-runner"
import {
  buildExternalCliPrompt,
  detectExternalCliEngines,
  parseExternalCliLine,
  type ExternalCliEngineId,
  type ExternalCliSpawnRequest,
} from "../src/server/external-cli-engine"
import { startMakerHost } from "../src/server/index"

const ZERO_USAGE = {
  inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 2, text: 2, reasoning: 0 },
} as const

async function createSampleProject(projectDir: string) {
  const document = new Document()
  document.getRoot().setProjectId("agent-int-test")
  const mainPkg = document.createPackage("Main").setId("MAIN0001")
  mainPkg.addResource(document.createComponent("Panel").setId("PANL0001").setExported(true).setSize(400, 240))
  await mkdir(projectDir, { recursive: true })
  await new NodeIO().writeProject(document, join(projectDir, "AgentIntegration.fairy"))
}

test("stripJsonCommentsAndTrailingCommas handles JSONC safely without corrupting URLs", () => {
  const raw = `{
    // line comment
    "mcpServers": {
      "other": {
        "url": "http://127.0.0.1:8080/mcp", /* inline comment */
      },
    },
  }`
  const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw))
  assert.equal(parsed.mcpServers.other.url, "http://127.0.0.1:8080/mcp")
})

test("mcp-installer supports all 9 clients, JSONC, tokenMatches, bulk sync, safe uninstall, and Skill installation", async () => {
  const homeDir = await mkdtemp(join(os.tmpdir(), "fairygui-mcp-all-"))
  try {
    // Seed existing configs (including JSONC comments, trailing commas, and pre-existing servers)
    await mkdir(join(homeDir, ".codex"), { recursive: true })
    await writeFile(join(homeDir, ".codex", "config.toml"), "[mcp_servers.keep_me]\nurl = \"http://127.0.0.1:9001/mcp\"\n", "utf-8")

    await mkdir(join(homeDir, ".gemini", "config"), { recursive: true })
    await writeFile(
      join(homeDir, ".gemini", "config", "mcp_config.json"),
      `{\n  // Antigravity user comment\n  "mcpServers": { "keepAgy": { "serverUrl": "http://127.0.0.1:9002/mcp", }, },\n}\n`,
      "utf-8",
    )

    await mkdir(join(homeDir, ".codeium", "windsurf"), { recursive: true })
    await mkdir(join(homeDir, ".config", "opencode"), { recursive: true })
    await writeFile(
      join(homeDir, ".config", "opencode", "opencode.json"),
      JSON.stringify({ mcp: { servers: { keepOc: { type: "remote", url: "http://127.0.0.1:9004/mcp" } } } }),
      "utf-8",
    )

    const cfg1 = {
      mcpEndpoint: "http://127.0.0.1:3847/mcp",
      token: "token-alpha-12345678901234567890",
      homeDir,
      platform: "linux" as const,
    }

    const before = await inspectMcpClients(cfg1)
    assert.equal(before.length, MCP_CLIENT_IDS.length)
    assert.equal(before.find((c) => c.id === "antigravity")?.detected, true)
    assert.equal(before.find((c) => c.id === "windsurf")?.detected, true)
    assert.equal(before.find((c) => c.id === "opencode")?.detected, true)

    // Install all 9 clients
    for (const id of MCP_CLIENT_IDS) {
      const res = await installMcpClientConfig(id, cfg1)
      assert.equal(res.ok, true, `install ${id} failed: ${JSON.stringify(res)}`)
    }

    const afterInstall = await inspectMcpClients(cfg1)
    for (const item of afterInstall) {
      assert.equal(item.configured, true, `${item.id} should be configured`)
      assert.equal(item.endpointMatches, true, `${item.id} endpoint should match`)
      assert.equal(item.tokenMatches, true, `${item.id} token should match`)
      assert.equal(item.configMatches, true, `${item.id} configMatches should be true`)
    }

    // Verify client-specific schema keys & preservation of existing entries
    const agyDoc = JSON.parse(await readFile(join(homeDir, ".gemini", "config", "mcp_config.json"), "utf-8"))
    assert.ok(agyDoc.mcpServers.keepAgy)
    assert.equal(agyDoc.mcpServers["fairygui-maker"].serverUrl, cfg1.mcpEndpoint)
    assert.equal(agyDoc.mcpServers["fairygui-maker"].timeoutSeconds, 180)
    assert.equal(agyDoc.mcpServers["fairygui-maker"].tools?.openfairygui_backend_get_project_outline?.eager, true)
    assert.equal(agyDoc.mcpServers["fairygui-maker"].tools?.openfairygui_backend_get_capabilities?.eager, true)
    assert.equal(agyDoc.mcpServers["fairygui-maker"].tools?.generate_svg_asset?.eager, true)
    assert.equal(agyDoc.mcpServers["fairygui-maker"].tools?.import_image_assets?.eager, true)
    // Heavy 99 KB UAM schemas MUST stay lazy in Antigravity so Antigravity never drops/disables them!
    assert.equal("openfairygui_backend_apply_transaction" in (agyDoc.mcpServers["fairygui-maker"].tools ?? {}), false)
    assert.equal("openfairygui_backend_preflight_transaction" in (agyDoc.mcpServers["fairygui-maker"].tools ?? {}), false)
    assert.equal("openfairygui_backend_open_project_session" in (agyDoc.mcpServers["fairygui-maker"].tools ?? {}), false)
    assert.equal(Object.keys(agyDoc.mcpServers["fairygui-maker"].tools ?? {}).length, ANTIGRAVITY_EAGER_TOOLS.length)

    // Simulate legacy broken Antigravity config where apply_transaction was marked eager -> must flag configMatches=false and auto-heal!
    agyDoc.mcpServers["fairygui-maker"].tools.openfairygui_backend_apply_transaction = { eager: true }
    await writeFile(join(homeDir, ".gemini", "config", "mcp_config.json"), JSON.stringify(agyDoc, null, 2), "utf-8")
    const drifted = (await inspectMcpClients(cfg1)).find((c) => c.id === "antigravity")!
    assert.equal(drifted.endpointMatches, true)
    assert.equal(drifted.tokenMatches, true)
    assert.equal(drifted.configMatches, false)
    assert.match(drifted.configIssue ?? "", /openfairygui_backend_apply_transaction/)
    const healed = await syncConfiguredMcpClients(cfg1)
    assert.deepEqual(healed.updated, ["antigravity"])
    const afterHeal = (await inspectMcpClients(cfg1)).find((c) => c.id === "antigravity")!
    assert.equal(afterHeal.configMatches, true)
    assert.equal(afterHeal.configIssue, undefined)

    const windsurfDoc = JSON.parse(await readFile(join(homeDir, ".codeium", "windsurf", "mcp_config.json"), "utf-8"))
    assert.equal(windsurfDoc.mcpServers["fairygui-maker"].serverUrl, cfg1.mcpEndpoint)

    const vscodeDoc = JSON.parse(await readFile(join(homeDir, ".config", "Code", "User", "mcp.json"), "utf-8"))
    assert.equal(vscodeDoc.servers["fairygui-maker"].type, "http")
    assert.equal(vscodeDoc.servers["fairygui-maker"].url, cfg1.mcpEndpoint)

    const opencodeDoc = JSON.parse(await readFile(join(homeDir, ".config", "opencode", "opencode.json"), "utf-8"))
    assert.ok(opencodeDoc.mcp.servers.keepOc)
    assert.equal(opencodeDoc.mcp.servers["fairygui-maker"].type, "remote")
    assert.equal(opencodeDoc.mcp.servers["fairygui-maker"].oauth, false)

    const clineDoc = JSON.parse(await readFile(join(homeDir, ".cline", "data", "settings", "cline_mcp_settings.json"), "utf-8"))
    assert.equal(clineDoc.mcpServers["fairygui-maker"].type, "streamableHttp")

    const rooDoc = JSON.parse(await readFile(join(homeDir, ".config", "Code", "User", "globalStorage", "rooveterinaryinc.roo-cline", "settings", "mcp_settings.json"), "utf-8"))
    assert.equal(rooDoc.mcpServers["fairygui-maker"].type, "streamableHttp")

    // Rotate token -> tokenMatches must turn false, then syncConfiguredMcpClients must fix all 9
    const cfg2 = { ...cfg1, token: "token-beta-98765432109876543210" }
    const stale = await inspectMcpClients(cfg2)
    assert.equal(stale.every((item) => item.configured && item.endpointMatches && !item.tokenMatches), true)

    const synced = await syncConfiguredMcpClients(cfg2)
    assert.equal(synced.failed.length, 0)
    assert.equal(synced.updated.length, MCP_CLIENT_IDS.length)

    const afterSync = await inspectMcpClients(cfg2)
    assert.equal(afterSync.every((item) => item.configured && item.endpointMatches && item.tokenMatches), true)

    // Uninstall all 9 and confirm existing user entries survive intact
    for (const id of MCP_CLIENT_IDS) {
      const removed = await uninstallMcpClientConfig(id, cfg2)
      assert.equal(removed.ok, true)
      if (removed.ok) assert.equal(removed.removed, true)
    }
    const afterUninstall = await inspectMcpClients(cfg2)
    assert.equal(afterUninstall.every((item) => !item.configured), true)

    const codexTomlAfter = await readFile(join(homeDir, ".codex", "config.toml"), "utf-8")
    assert.match(codexTomlAfter, /\[mcp_servers\.keep_me\]/)
    assert.doesNotMatch(codexTomlAfter, /\[mcp_servers\.fairygui_maker\]/)

    const agyDocAfter = JSON.parse(await readFile(join(homeDir, ".gemini", "config", "mcp_config.json"), "utf-8"))
    assert.ok(agyDocAfter.mcpServers.keepAgy)
    assert.equal("fairygui-maker" in agyDocAfter.mcpServers, false)

    // One-click combo install: MCP config + paired Skill in one call, plus setupDetectedMcpClients
    const comboInstall = await installMcpClientConfig("antigravity", cfg2, { includeSkill: true })
    assert.equal(comboInstall.ok, true)
    if (comboInstall.ok) assert.equal(comboInstall.skillInstalled, true)
    await access(join(homeDir, ".gemini", "config", "skills", "use-fairygui-maker", "SKILL.md"))

    const batchSetup = await setupDetectedMcpClients(cfg2, { includeSkill: true })
    assert.equal(batchSetup.failed.length, 0)
    assert.ok(batchSetup.installed.includes("codex"))
    assert.ok(batchSetup.installed.includes("windsurf"))
    assert.ok(batchSetup.installed.includes("opencode"))
    assert.ok(batchSetup.skillsInstalled.includes("codex"))
    assert.ok(batchSetup.skillsInstalled.includes("agents"))

    // Agent Skill inspection & installation (including Antigravity ~/.gemini/config/skills)
    const skillsAfter = await inspectAgentSkills({ homeDir })
    assert.equal(skillsAfter.length, 5)
    assert.equal(skillsAfter.find((s) => s.id === "agents")?.upToDate, true)
    assert.equal(skillsAfter.find((s) => s.id === "antigravity")?.upToDate, true)
    assert.equal(skillsAfter.find((s) => s.id === "codex")?.upToDate, true)
    await access(join(homeDir, ".agents", "skills", "use-fairygui-maker", "references", "ui-authoring.md"))
    await access(join(homeDir, ".gemini", "config", "skills", "use-fairygui-maker", "SKILL.md"))
  } finally {
    await rm(homeDir, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("parseExternalCliLine normalizes events and Maker tool names across Claude, Codex, Antigravity (agy), OpenCode, and Cursor CLIs", () => {
  assert.equal(normalizeMakerToolName("mcp__fairygui-maker__openfairygui_backend_apply_transaction"), "openfairygui_backend_apply_transaction")
  assert.equal(normalizeMakerToolName("mcp_fairygui-maker_render_component_preview"), "render_component_preview")
  assert.equal(normalizeMakerToolName("fairygui_maker:render_component_preview"), "render_component_preview")
  assert.equal(getAgentToolLabel("mcp__fairygui-maker__openfairygui_backend_apply_transaction"), "修改工程草稿")

  // Claude init + tool_use + tool_result
  const claudeInit = parseExternalCliLine(JSON.stringify({ type: "system", subtype: "init", session_id: "cl_sess_1" }))
  assert.equal(claudeInit.sessionId, "cl_sess_1")
  const claudeTool = parseExternalCliLine(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "tu_9", name: "mcp__fairygui-maker__openfairygui_backend_apply_transaction", input: {} }] },
  }))
  assert.equal(claudeTool.step?.label, "修改工程草稿")
  assert.equal(claudeTool.canvasSyncKind, "session-updated")
  const claudeResult = parseExternalCliLine(JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "tu_9", content: "ok", is_error: false }] },
  }))
  assert.equal(claudeResult.stepResult?.id, "tu_9")
  assert.equal(claudeResult.stepResult?.status, "done")

  // Codex thread.started + mcp_tool_call
  assert.equal(parseExternalCliLine(JSON.stringify({ type: "thread.started", thread_id: "cx_thr_1" })).sessionId, "cx_thr_1")
  const codexStep = parseExternalCliLine(JSON.stringify({
    type: "item.completed",
    item: { id: "it_1", type: "mcp_tool_call", tool: "openfairygui_backend_save_session", result: "saved" },
  }))
  assert.equal(codexStep.step?.label, "保存工程到磁盘")
  assert.equal(codexStep.canvasSyncKind, "session-saved")

  // Antigravity CLI (agy) init + step_update (ACTIVE/DONE tool + text_delta) + result
  assert.equal(
    parseExternalCliLine(JSON.stringify({ event: "init", conversation_id: "agy_conv_1", init: { cwd: "/tmp", tools: [] } })).sessionId,
    "agy_conv_1",
  )
  const agyToolRunning = parseExternalCliLine(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "agy_conv_1",
      step_index: 2,
      state: "ACTIVE",
      step_type: "tool",
      tool_name: "mcp_fairygui-maker_render_component_preview",
      tool_info: { name: "mcp_fairygui-maker_render_component_preview", parameters: { capture: true } },
    },
  }))
  assert.equal(agyToolRunning.step?.id, "agy_step_2")
  assert.equal(agyToolRunning.step?.label, "渲染编辑预览画布")
  assert.equal(agyToolRunning.step?.status, "running")
  assert.equal(agyToolRunning.canvasSyncKind, "preview-rendered")

  const agyToolDone = parseExternalCliLine(JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "agy_conv_1",
      step_index: 2,
      state: "DONE",
      step_type: "tool",
      tool_name: "mcp_fairygui-maker_render_component_preview",
      tool_info: { name: "mcp_fairygui-maker_render_component_preview", parameters: { capture: true }, output: "rendered ok" },
    },
  }))
  assert.equal(agyToolDone.step?.id, "agy_step_2")
  assert.equal(agyToolDone.step?.status, "done")
  assert.equal(agyToolDone.step?.outputSummary, "rendered ok")

  assert.equal(
    parseExternalCliLine(JSON.stringify({
      event: "step_update",
      step_update: { conversation_id: "agy_conv_1", step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "检查完成" },
    })).textDelta,
    "检查完成",
  )
  const agyResult = parseExternalCliLine(JSON.stringify({
    event: "result",
    result: { conversation_id: "agy_conv_1", status: "SUCCESS", response: "全部完成" },
  }))
  assert.equal(agyResult.finalText, "全部完成")
  const agyErr = parseExternalCliLine(JSON.stringify({
    event: "result",
    result: { conversation_id: "agy_conv_1", status: "ERROR", error: "invalid model" },
  }))
  assert.equal(agyErr.errorMessage, "invalid model")

  // OpenCode step_start + tool_use + text
  assert.equal(parseExternalCliLine(JSON.stringify({ type: "step_start", sessionID: "ses_oc_1" })).sessionId, "ses_oc_1")
  const ocTool = parseExternalCliLine(JSON.stringify({
    type: "tool_use",
    sessionID: "ses_oc_1",
    part: { callID: "call_oc_1", tool: "fairygui-maker_publish_artifact", state: { status: "completed", input: {}, output: "ok" } },
  }))
  assert.equal(ocTool.step?.label, "发布原生 .fui 验收产物")
  assert.equal(ocTool.canvasSyncKind, "artifact-published")
  assert.equal(parseExternalCliLine(JSON.stringify({ type: "text", part: { text: "OpenCode 完成。" } })).textDelta, "OpenCode 完成。")

  // Cursor tool_call requested / completed
  const cursorCall = parseExternalCliLine(JSON.stringify({
    type: "tool_call",
    subtype: "requested",
    tool_call_id: "cur_1",
    name: "open_session_preview",
    arguments: {},
    session_id: "cur_sess_1",
  }))
  assert.equal(cursorCall.sessionId, "cur_sess_1")
  assert.equal(cursorCall.step?.label, "同步草稿预览")
  assert.equal(cursorCall.step?.status, "running")
})

test("ExternalCliAgentEngine runs all 5 CLI engines securely without leaking MCP token in args and resumes multi-turn sessions", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-ext-cli-5-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "CliAllProject")
  await createSampleProject(projectDir)

  const requests: ExternalCliSpawnRequest[] = []
  let activeTempFileContent = ""

  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    externalCliSpawner: (req) => {
      requests.push(req)
      const mcpIdx = req.args.indexOf("--mcp-config")
      const settingsIdx = req.args.indexOf("--settings")
      const makeLines = async function* () {
        if (mcpIdx !== -1 && req.args[mcpIdx + 1]) {
          activeTempFileContent = await readFile(req.args[mcpIdx + 1]!, "utf-8")
        }
        if (settingsIdx !== -1 && req.args[settingsIdx + 1]) {
          activeTempFileContent = await readFile(req.args[settingsIdx + 1]!, "utf-8")
        }
        if (req.command.includes("claude")) {
          yield JSON.stringify({ type: "system", subtype: "init", session_id: "claude_s_42" })
          yield JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "c1", name: "mcp__fairygui-maker__openfairygui_backend_get_project_outline", input: {} }] } })
          yield JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "ok" }] } })
          yield JSON.stringify({ type: "content_block_delta", delta: { text: "Claude OK" } })
        } else if (req.command.includes("codex")) {
          yield JSON.stringify({ type: "thread.started", thread_id: "codex_t_99" })
          yield JSON.stringify({ type: "item.completed", item: { id: "x1", type: "agent_message", text: "Codex OK" } })
        } else if (req.command.includes("agy")) {
          yield JSON.stringify({ event: "init", conversation_id: "agy_conv_7", init: { cwd: req.cwd, tools: [] } })
          yield JSON.stringify({
            event: "step_update",
            step_update: {
              conversation_id: "agy_conv_7",
              step_index: 1,
              state: "DONE",
              step_type: "tool",
              tool_name: "mcp_fairygui-maker_openfairygui_backend_get_project_outline",
              tool_info: { name: "mcp_fairygui-maker_openfairygui_backend_get_project_outline", parameters: {}, output: "ok" },
            },
          })
          yield JSON.stringify({
            event: "step_update",
            step_update: { conversation_id: "agy_conv_7", step_index: 2, state: "DONE", step_type: "agent_response", text_delta: "AGY OK" },
          })
          yield JSON.stringify({ event: "result", result: { conversation_id: "agy_conv_7", status: "SUCCESS", response: "AGY OK" } })
        } else if (req.command.includes("opencode")) {
          yield JSON.stringify({ type: "step_start", sessionID: "ses_oc_77" })
          yield JSON.stringify({ type: "text", sessionID: "ses_oc_77", part: { text: "OpenCode OK" } })
        } else {
          yield JSON.stringify({ type: "system", subtype: "init", session_id: "cursor_s_11" })
          yield JSON.stringify({ type: "result", result: "Cursor OK", session_id: "cursor_s_11" })
        }
      }
      return {
        stdout: { [Symbol.asyncIterator]: makeLines },
        stderr: { async *[Symbol.asyncIterator]() {} },
        waitExit: async () => 0,
        kill: () => undefined,
      }
    },
  })

  try {
    const opened = await host.desktop.openProject(projectDir)
    const baseTurn = {
      projectPath: opened.session.canonicalProjectPath,
      projectId: opened.project.projectId,
      sessionId: opened.session.sessionId,
      revision: opened.session.revision,
      packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
      prompt: "巡检工程",
      modelConfig: { provider: "anthropic" as const, model: "", apiKey: "", visionEnabled: false },
    }
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64")

    const engines: ExternalCliEngineId[] = ["claude-cli", "codex-cli", "agy-cli", "opencode-cli", "cursor-cli"]
    for (const engineId of engines) {
      activeTempFileContent = ""
      const events: AgentStreamEvent[] = []
      const turn1 = await host.desktop.runExternalCliTurn(
        engineId,
        {
          ...baseTurn,
          cliModel: "test-model",
          attachments: [{ name: "ref.png", mimeType: "image/png", dataBase64: pngBase64 }],
        },
        (e) => events.push(e),
      )
      const req1 = requests.at(-1)!
      // Security invariant: raw MCP token must NEVER appear in command-line args or temp config file!
      assert.equal(req1.args.join(" ").includes(host.token), false, `${engineId} leaked raw token in args`)
      assert.equal(req1.env.FAIRYGUI_MAKER_MCP_TOKEN, host.token)
      if (activeTempFileContent) {
        assert.equal(activeTempFileContent.includes(host.token), false, `${engineId} leaked raw token into temp file`)
      }
      assert.ok(events.some((e) => e.type === "turn-done"))

      if (engineId === "claude-cli") {
        assert.ok(req1.args.includes("--allowedTools"))
        assert.equal(turn1.cliSessions?.["claude-cli"], "claude_s_42")
        // Verify turn 2 resumes the captured session ID!
        await host.desktop.runExternalCliTurn(engineId, { ...baseTurn, threadId: turn1.threadId, prompt: "继续优化" }, () => undefined)
        const req2 = requests.at(-1)!
        assert.ok(req2.args.includes("--resume") && req2.args.includes("claude_s_42"))
      } else if (engineId === "codex-cli") {
        assert.ok(req1.args.includes("--skip-git-repo-check"))
        assert.ok(req1.args.includes("-i"))
        assert.equal(turn1.cliSessions?.["codex-cli"], "codex_t_99")
        await host.desktop.runExternalCliTurn(engineId, { ...baseTurn, threadId: turn1.threadId, prompt: "继续优化" }, () => undefined)
        const req2 = requests.at(-1)!
        assert.ok(req2.args.includes("resume") && req2.args.includes("codex_t_99"))
      } else if (engineId === "agy-cli") {
        assert.ok(req1.args.includes("--input-format") && req1.args.includes("stream-json"))
        assert.ok(req1.args.includes("--output-format") && req1.args.includes("--disable-slash-commands"))
        assert.ok(req1.args.includes("--settings"))
        assert.notEqual(req1.cwd, opened.session.canonicalProjectPath, "agy-cli should run in an isolated empty workspace")
        const agySettingsDoc = JSON.parse(activeTempFileContent) as {
          toolPermission?: string
          permissions?: { allow?: string[]; deny?: string[] }
        }
        assert.equal(agySettingsDoc.toolPermission, "request-review")
        assert.ok(agySettingsDoc.permissions?.allow?.includes("mcp(fairygui-maker/*)"))
        assert.ok(agySettingsDoc.permissions?.allow?.includes("mcp(fairygui_maker/*)"))
        assert.ok(agySettingsDoc.permissions?.allow?.some((rule) => rule.includes(".gemini/config/skills/use-fairygui-maker")))
        assert.ok(agySettingsDoc.permissions?.allow?.some((rule) => rule.includes(".agents/skills/use-fairygui-maker")))
        assert.ok(agySettingsDoc.permissions?.deny?.includes("write_file(*)"))
        assert.ok(agySettingsDoc.permissions?.deny?.includes("command(*)"))
        const stdinJson = JSON.parse(req1.stdinText!.trim()) as { event: string; message: { content: string } }
        assert.equal(stdinJson.event, "user")
        assert.match(stdinJson.message.content, /巡检工程/)
        assert.match(stdinJson.message.content, /严禁调用任何其他无关 MCP 插件/)
        assert.equal(turn1.cliSessions?.["agy-cli"], "agy_conv_7")
        // Verify turn 2 resumes via --conversation!
        await host.desktop.runExternalCliTurn(engineId, { ...baseTurn, threadId: turn1.threadId, prompt: "继续优化" }, () => undefined)
        const req2 = requests.at(-1)!
        assert.ok(req2.args.includes("--conversation") && req2.args.includes("agy_conv_7"))
      } else if (engineId === "opencode-cli") {
        assert.ok(req1.env.OPENCODE_CONFIG_CONTENT)
        assert.equal(req1.env.OPENCODE_CONFIG_CONTENT.includes(host.token), false)
        assert.match(req1.env.OPENCODE_CONFIG_CONTENT, /"type":"remote"/)
        assert.equal(turn1.cliSessions?.["opencode-cli"], "ses_oc_77")
        await host.desktop.runExternalCliTurn(engineId, { ...baseTurn, threadId: turn1.threadId, prompt: "继续" }, () => undefined)
        const req2 = requests.at(-1)!
        assert.ok(req2.args.includes("--session") && req2.args.includes("ses_oc_77"))
      } else if (engineId === "cursor-cli") {
        assert.ok(req1.args.includes("--approve-mcps"))
        assert.equal(turn1.cliSessions?.["cursor-cli"], "cursor_s_11")
      }
    }

    // Async detection returns all 5 catalog entries without blocking
    const detected = await detectExternalCliEngines()
    assert.equal(detected.length, 5)
    assert.ok(detected.some((d) => d.id === "agy-cli" && d.command === "agy"))
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("ExternalCliAgentEngine fails fast with guidance when linked MCP config for agy-cli is missing or stale", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-agy-preflight-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "PreflightProject")
  await createSampleProject(projectDir)

  let spawned = false
  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    checkLinkedMcpClient: async () => ({
      configured: true,
      endpointMatches: true,
      tokenMatches: false,
      configPath: "/home/user/.gemini/config/mcp_config.json",
    }),
    externalCliSpawner: () => {
      spawned = true
      throw new Error("should not spawn when linked MCP token is stale")
    },
  })

  try {
    const opened = await host.desktop.openProject(projectDir)
    const events: AgentStreamEvent[] = []
    const thread = await host.desktop.runExternalCliTurn(
      "agy-cli",
      {
        projectPath: opened.session.canonicalProjectPath,
        projectId: opened.project.projectId,
        sessionId: opened.session.sessionId,
        revision: opened.session.revision,
        packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: "检查当前界面",
        modelConfig: { provider: "anthropic", model: "", apiKey: "", visionEnabled: false },
      },
      (e) => events.push(e),
    )
    assert.equal(spawned, false)
    assert.ok(events.some((e) => e.type === "turn-error"))
    assert.match(thread.messages.at(-1)?.error ?? "", /MCP 访问令牌已变更/)
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("BYOK and local provider presets support all 15 providers, keyless local runtimes, model discovery, and connection testing", async () => {
  assert.equal(AGENT_PROVIDER_PRESETS.length, 15)

  // Keyless local runtimes work with empty apiKey
  for (const localId of ["ollama", "lmstudio", "vllm", "llamacpp"] as const) {
    const model = createLanguageModelFromConfig({
      provider: localId,
      model: "local-coder-14b",
      apiKey: "",
      visionEnabled: false,
    })
    assert.ok(model, `${localId} should construct without API key`)
  }
  const localCustom = createLanguageModelFromConfig({
    provider: "local-custom",
    model: "my-local-model",
    apiKey: "",
    baseUrl: "http://127.0.0.1:9000/v1",
    visionEnabled: false,
  })
  assert.ok(localCustom)
  assert.throws(
    () => createLanguageModelFromConfig({ provider: "local-custom", model: "my-local-model", apiKey: "", visionEnabled: false }),
    /Base URL/,
  )

  // Live model discovery handles OpenAI /models and Ollama /api/tags fallback
  const lmModels = await listAgentProviderModels(
    { provider: "lmstudio" },
    async (url) => {
      assert.equal(String(url), "http://127.0.0.1:1234/v1/models")
      return new Response(JSON.stringify({ data: [{ id: "qwen2.5-coder-14b" }, { id: "llama-3.2-vision" }] }), { status: 200 })
    },
  )
  assert.equal(lmModels.ok, true)
  if (lmModels.ok) assert.deepEqual(lmModels.models, ["qwen2.5-coder-14b", "llama-3.2-vision"])

  const ollamaCalls: string[] = []
  const ollamaModels = await listAgentProviderModels(
    { provider: "ollama" },
    async (url) => {
      ollamaCalls.push(String(url))
      if (String(url).endsWith("/v1/models")) return new Response("not found", { status: 404 })
      return new Response(JSON.stringify({ models: [{ name: "qwen3:14b" }, { name: "gemma3:27b" }] }), { status: 200 })
    },
  )
  assert.equal(ollamaModels.ok, true)
  if (ollamaModels.ok) assert.deepEqual(ollamaModels.models, ["qwen3:14b", "gemma3:27b"])
  assert.deepEqual(ollamaCalls, ["http://127.0.0.1:11434/v1/models", "http://127.0.0.1:11434/api/tags"])

  // Custom openai-compatible works keyless when baseUrl is given, and fails when baseUrl is missing
  const customGateway = createLanguageModelFromConfig({
    provider: "openai-compatible",
    model: "internal-qwen",
    apiKey: "",
    baseUrl: "http://127.0.0.1:1234/v1",
    visionEnabled: false,
  })
  assert.ok(customGateway)
  assert.throws(
    () => createLanguageModelFromConfig({ provider: "openai-compatible", model: "internal-qwen", apiKey: "", visionEnabled: false }),
    /Base URL/,
  )

  // Cloud presets resolve default baseUrl automatically and require API key
  for (const provider of ["openrouter", "deepseek", "qwen", "zhipu", "moonshot"] as const) {
    assert.throws(
      () => createLanguageModelFromConfig({ provider, model: "", apiKey: "", visionEnabled: false }),
      /API Key/,
    )
    const model = createLanguageModelFromConfig({ provider, model: "", apiKey: "test-key", visionEnabled: true })
    assert.ok(model)
  }

  // Official providers accept optional custom proxy baseUrl
  const proxiedAnthropic = createLanguageModelFromConfig({
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    apiKey: "test-key",
    baseUrl: "https://relay.internal/anthropic/v1",
    visionEnabled: true,
  })
  assert.ok(proxiedAnthropic)

  // Connection test via DesktopAgentService
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-conn-test-"))
  const mockModel = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: "OK" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: ZERO_USAGE,
      warnings: [],
    }),
  })
  const host = await startMakerHost({
    port: 0,
    dataDir: join(tempRoot, "maker-data"),
    desktopMode: true,
    createAgentModel: () => mockModel,
  })
  try {
    const res = await host.desktop.agent.testConnection({
      provider: "deepseek",
      model: "deepseek-chat",
      apiKey: "test-key",
      visionEnabled: false,
    })
    assert.equal(res.ok, true)
    if (res.ok) assert.equal(res.replyPreview, "OK")
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("MCP endpoint tracks connected agent clientName, clientVersion, and X-Maker-Internal-Cli metadata in /api/sessions", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-mcp-meta-"))
  const host = await startMakerHost({ port: 0, dataDir: join(tempRoot, "maker-data"), desktopMode: true })
  const externalClient = new Client({ name: "antigravity-ide", version: "2.36.0" })
  const internalClient = new Client({ name: "claude-code", version: "2.1.0" })
  try {
    await externalClient.connect(new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${host.token}` } },
    }))
    await internalClient.connect(new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${host.token}`,
          "X-Maker-Internal-Cli": "claude-cli",
        },
      },
    }))

    const sessions = await fetch(`${host.origin}/api/sessions`, {
      headers: { Authorization: `Bearer ${host.token}` },
    }).then((r) => r.json()) as {
      mcp: Array<{ clientName: string | null; clientVersion: string | null; internalCli: string | null }>
    }

    const agy = sessions.mcp.find((s) => s.clientName === "antigravity-ide")
    assert.ok(agy, `Expected antigravity-ide in ${JSON.stringify(sessions.mcp)}`)
    assert.equal(agy.clientVersion, "2.36.0")
    assert.equal(agy.internalCli, null)

    const cli = sessions.mcp.find((s) => s.clientName === "claude-code")
    assert.ok(cli, `Expected claude-code in ${JSON.stringify(sessions.mcp)}`)
    assert.equal(cli.internalCli, "claude-cli")
  } finally {
    await externalClient.close().catch(() => undefined)
    await internalClient.close().catch(() => undefined)
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("openfairygui_backend_* MCP tools mirror structuredContent.backendResult into content[].text for both success and error responses", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-mcp-mirror-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "MirrorProject")
  await createSampleProject(projectDir)

  const host = await startMakerHost({ port: 0, dataDir, desktopMode: true })
  const client = new Client({ name: "antigravity-cli", version: "2.39.0" })
  try {
    const opened = await host.desktop.openProject(projectDir)
    const verify = await verifyMcpEndpoint({ mcpEndpoint: `${host.origin}/mcp`, token: host.token })
    assert.equal(verify.ok, true, JSON.stringify(verify))
    if (verify.ok) {
      assert.equal(verify.applyTransactionAvailable, true)
      assert.equal(verify.textMirrorActive, true)
      assert.ok(verify.toolCount >= 20)
    }

    await client.connect(new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${host.token}` } },
    }))

    const extractText = (res: Awaited<ReturnType<typeof client.callTool>>) => {
      const blocks = Array.isArray(res.content) ? res.content : []
      return blocks.find((b): b is { type: "text"; text: string } => b?.type === "text" && typeof b.text === "string")?.text ?? ""
    }

    // Read calls must return real JSON in content[].text (never the placeholder string)
    const outlineRes = await client.callTool({
      name: "openfairygui_backend_get_project_outline",
      arguments: { sessionId: opened.session.sessionId },
    })
    const outlineText = extractText(outlineRes)
    assert.notEqual(outlineText, "Result available in structuredContent.backendResult.")
    const outlineJson = JSON.parse(outlineText) as { ok: boolean; data: { packages: Array<{ id: string }> } }
    assert.equal(outlineJson.ok, true)
    assert.deepEqual(outlineJson, (outlineRes.structuredContent as { backendResult: unknown }).backendResult)
    assert.equal(outlineJson.data.packages[0]?.id, "MAIN0001")

    const queryRes = await client.callTool({
      name: "openfairygui_backend_query_entity",
      arguments: {
        sessionId: opened.session.sessionId,
        target: { kind: "component", selector: { packageId: "MAIN0001", componentResourceId: "PANL0001" } },
      },
    })
    assert.deepEqual(JSON.parse(extractText(queryRes)), (queryRes.structuredContent as { backendResult: unknown }).backendResult)

    // Write transaction (apply_transaction) must succeed and mirror new revision in text
    const applyRes = await client.callTool({
      name: "openfairygui_backend_apply_transaction",
      arguments: {
        sessionId: opened.session.sessionId,
        expectedRevision: opened.session.revision,
        operations: [
          {
            kind: "renameResource",
            selector: { packageId: "MAIN0001", resourceId: "PANL0001" },
            newName: "HomePanel",
          },
        ],
      },
    })
    assert.equal(Boolean(applyRes.isError), false)
    const applyJson = JSON.parse(extractText(applyRes)) as { ok: boolean; data: { revision: number } }
    assert.equal(applyJson.ok, true)
    assert.equal(applyJson.data.revision, opened.session.revision + 1)
    assert.deepEqual(applyJson, (applyRes.structuredContent as { backendResult: unknown }).backendResult)

    // Error response (stale_write) must also mirror complete backendResult JSON into content[].text
    const staleRes = await client.callTool({
      name: "openfairygui_backend_apply_transaction",
      arguments: {
        sessionId: opened.session.sessionId,
        expectedRevision: 0,
        operations: [
          {
            kind: "renameResource",
            selector: { packageId: "MAIN0001", resourceId: "PANL0001" },
            newName: "ShouldFail",
          },
        ],
      },
    })
    assert.equal(Boolean(staleRes.isError), true)
    const staleJson = JSON.parse(extractText(staleRes)) as { ok: boolean; error: { code: string }; fullResult?: string }
    assert.equal(staleJson.ok, false)
    assert.equal(staleJson.error.code, "stale_write")
    assert.equal(staleJson.fullResult, undefined)
    assert.deepEqual(staleJson, (staleRes.structuredContent as { backendResult: unknown }).backendResult)

    // Oversized binary/base64 strings are safely redacted in text while preserving structuredContent intact
    const hugeBase64 = "A".repeat(600_000)
    const mirroredHuge = mirrorBackendToolResult({
      content: [{ type: "text", text: "Result available in structuredContent.backendResult." }],
      structuredContent: { backendResult: { ok: true, data: { sourceBytes: hugeBase64, name: "bg.png" } } },
      isError: false,
    })
    const mirroredParsed = JSON.parse((mirroredHuge.content![0] as { text: string }).text) as { ok: boolean; data: { sourceBytes: string; name: string } }
    assert.equal(mirroredParsed.ok, true)
    assert.equal(mirroredParsed.data.name, "bg.png")
    assert.match(mirroredParsed.data.sourceBytes, /omitted 600000 chars/)
    assert.equal((mirroredHuge.structuredContent!.backendResult as { data: { sourceBytes: string } }).data.sourceBytes.length, 600_000)
  } finally {
    await client.close().catch(() => undefined)
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("ExternalCliAgentEngine auto-syncs stale linked MCP config before spawning agy-cli when syncLinkedMcpClient is wired", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-agy-autosync-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "AutoSyncProject")
  await createSampleProject(projectDir)

  const syncedClients: string[] = []
  let spawned = false
  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    checkLinkedMcpClient: async () => ({
      configured: true,
      endpointMatches: true,
      tokenMatches: true,
      configMatches: false,
      configIssue: "检测到重型事务工具被设为 eager",
      configPath: "/home/user/.gemini/config/mcp_config.json",
    }),
    syncLinkedMcpClient: async (clientId) => {
      syncedClients.push(clientId)
      return { ok: true, message: "已自动同步 Antigravity 配置" }
    },
    externalCliSpawner: () => {
      spawned = true
      return {
        stdout: {
          async *[Symbol.asyncIterator]() {
            yield JSON.stringify({ event: "result", result: { conversation_id: "agy_auto_1", status: "SUCCESS", response: "OK" } })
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
    const thread = await host.desktop.runExternalCliTurn(
      "agy-cli",
      {
        projectPath: opened.session.canonicalProjectPath,
        projectId: opened.project.projectId,
        sessionId: opened.session.sessionId,
        revision: opened.session.revision,
        packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: "搭建三消首页",
        modelConfig: { provider: "anthropic", model: "", apiKey: "", visionEnabled: false },
      },
      () => undefined,
    )
    assert.deepEqual(syncedClients, ["antigravity"])
    assert.equal(spawned, true)
    assert.equal(thread.messages.at(-1)?.error, undefined)
    assert.ok(thread.messages.at(-1)?.steps?.some((s) => s.toolName === "sync_linked_mcp" && s.status === "done"))
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})

function findTupleSchemaPaths(schema: unknown, currentPath = "$"): string[] {
  if (!schema || typeof schema !== "object") return []
  if (Array.isArray(schema)) {
    return schema.flatMap((item, idx) => findTupleSchemaPaths(item, `${currentPath}[${idx}]`))
  }
  const hits: string[] = []
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    const nextPath = `${currentPath}.${key}`
    if (key === "items" && Array.isArray(value)) {
      hits.push(nextPath)
    } else if (key === "prefixItems") {
      hits.push(nextPath)
    }
    hits.push(...findTupleSchemaPaths(value, nextPath))
  }
  return hits
}

test("MCP tools emit tuple-free JSON Schemas and tolerate host-injected toolSummary without weakening strict validation", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-mcp-compat-"))
  const dataDir = join(tempRoot, "maker-data")
  const projectDir = join(tempRoot, "CompatProject")
  await createSampleProject(projectDir)

  const host = await startMakerHost({ port: 0, dataDir, desktopMode: true })
  const client = new Client({ name: "antigravity-compat-test", version: "1.0.0" })
  try {
    const opened = await host.desktop.openProject(projectDir)
    const transport = new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${host.token}` } },
    })
    await client.connect(transport)

    // 1. Every advertised tool inputSchema must avoid tuple-form `"items": [...]` / `prefixItems`
    //    so Antigravity & Gemini MCP parsers never drop asset-import / generation tools.
    const listed = await client.listTools()
    const toolNames = new Set(listed.tools.map((t) => t.name))
    for (const requiredTool of [
      "openfairygui_backend_get_capabilities",
      "generate_svg_asset",
      "import_generated_assets",
      "import_image_assets",
      "generate_image_asset",
      "import_handoff_assets",
    ]) {
      assert.ok(toolNames.has(requiredTool), `expected tool ${requiredTool} to be listed`)
    }
    for (const tool of listed.tools) {
      const tuplePaths = findTupleSchemaPaths(tool.inputSchema)
      assert.deepEqual(
        tuplePaths,
        [],
        `tool ${tool.name} emitted tuple JSON Schema at ${tuplePaths.join(", ")}`,
      )
    }

    // 2. Host-injected `toolSummary` forwarded via lazy `call_mcp_tool` is stripped cleanly
    //    before strict validation on both `@openfairygui/mcp` backend tools and Maker's own strict tools.
    const capRes = await client.callTool({
      name: "openfairygui_backend_get_capabilities",
      arguments: { toolSummary: "Get backend capabilities" },
    })
    assert.equal(Boolean(capRes.isError), false, `expected get_capabilities with toolSummary to succeed: ${JSON.stringify(capRes)}`)
    const capText = (capRes.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")?.text ?? ""
    assert.equal((JSON.parse(capText) as { ok?: boolean }).ok, true)

    const previewRes = await client.callTool({
      name: "open_session_preview",
      arguments: {
        sessionId: opened.session.sessionId,
        expectedRevision: opened.session.revision,
        toolSummary: "Open unsaved preview",
      },
    })
    assert.equal(Boolean(previewRes.isError), false, `expected open_session_preview with toolSummary to succeed: ${JSON.stringify(previewRes)}`)

    // Raw-shape custom Host tool also strips toolSummary via @openfairygui/mcp's registerToolWithClientMetadataStripping.
    const handoffsRes = await client.callTool({
      name: "list_design_handoffs",
      arguments: {
        limit: 5,
        toolSummary: "List staged design handoffs",
      },
    })
    assert.equal(Boolean(handoffsRes.isError), false, `expected list_design_handoffs with toolSummary to succeed: ${JSON.stringify(handoffsRes)}`)

    // 3. Genuine unknown keys are still rejected by strict schema validation.
    const invalidRes = await client.callTool({
      name: "openfairygui_backend_get_capabilities",
      arguments: { unexpectedBogusKey: 123 },
    })
    assert.equal(Boolean(invalidRes.isError), true)
    const invalidText = (invalidRes.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")?.text ?? ""
    assert.match(invalidText, /unexpectedBogusKey|Unrecognized key/i)

    // 4. `generate_svg_asset` exposes a description on `scale9` and accepts boolean aliases (`true` -> auto, `false` -> none).
    const svgTool = listed.tools.find((t) => t.name === "generate_svg_asset")
    const scale9Prop = (svgTool?.inputSchema?.properties as Record<string, { description?: string }> | undefined)?.scale9
    assert.match(scale9Prop?.description ?? "", /9-slice/i)
    const sampleSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect x="4" y="4" width="56" height="56" rx="12" fill="#3b82f6"/></svg>'
    const svgTrueRes = await client.callTool({
      name: "generate_svg_asset",
      arguments: { name: "btn_bool_true.png", svg: sampleSvg, width: 64, height: 64, category: "button", scale9: true, stageOnly: true },
    })
    assert.equal(Boolean(svgTrueRes.isError), false, `expected scale9: true to succeed: ${JSON.stringify(svgTrueRes)}`)
    const svgFalseRes = await client.callTool({
      name: "generate_svg_asset",
      arguments: { name: "btn_bool_false.png", svg: sampleSvg, width: 64, height: 64, category: "button", scale9: false, stageOnly: true },
    })
    assert.equal(Boolean(svgFalseRes.isError), false, `expected scale9: false to succeed: ${JSON.stringify(svgFalseRes)}`)
    const svgFalsePayload = JSON.parse(
      (svgFalseRes.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")?.text ?? "{}",
    ) as { ok?: boolean; appliedScale9Grid?: unknown }
    assert.equal(svgFalsePayload.ok, true)
    assert.equal(svgFalsePayload.appliedScale9Grid, null)
  } finally {
    await client.close().catch(() => undefined)
    await host.close()
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("parseExternalCliLine unwraps agy-cli call_mcp_tool ToolName for labels and live canvas-sync", () => {
  const applyEvent = parseExternalCliLine(JSON.stringify({
    event: "step_update",
    step_update: {
      step_index: 12,
      step_type: "tool",
      tool_name: "call_mcp_tool",
      state: "DONE",
      tool_info: {
        name: "call_mcp_tool",
        parameters: {
          ServerName: "fairygui-maker",
          ToolName: "openfairygui_backend_apply_transaction",
          Arguments: { sessionId: "s1", expectedRevision: 0, operations: [] },
        },
        output: "{\"ok\":true}",
      },
    },
  }))
  assert.equal(applyEvent.step?.toolName, "openfairygui_backend_apply_transaction")
  assert.equal(applyEvent.step?.label, "修改工程草稿")
  assert.equal(applyEvent.canvasSyncKind, "session-updated")
  assert.equal(applyEvent.mutatedSession, true)

  const capEvent = parseExternalCliLine(JSON.stringify({
    event: "step_update",
    step_update: {
      step_index: 10,
      step_type: "tool",
      tool_name: "call_mcp_tool",
      state: "DONE",
      tool_info: {
        name: "call_mcp_tool",
        parameters: "{\"ServerName\":\"fairygui-maker\",\"ToolName\":\"openfairygui_backend_get_capabilities\",\"Arguments\":{}}",
        output: "{\"ok\":true}",
      },
    },
  }))
  assert.equal(capEvent.step?.toolName, "openfairygui_backend_get_capabilities")
  assert.equal(capEvent.step?.label, "读取后端能力清单")
})

test("summarizeToolStepOutput extracts actionable diagnostics, field paths, revisions, and counts", () => {
  // 1. Multi-line MCP -32602 validation error puts exact field path first and drops redundant prefix/schema URI
  const mcp32602 = [
    "MCP error -32602: Input validation error: Invalid arguments for tool openfairygui_backend_preflight_transaction: Invalid input: expected string, received undefined (schema: openfairygui://contracts/operations/addComponent) at operations[24].component.component.displayList[1].group",
    "Invalid input: expected string, received undefined (schema: openfairygui://contracts/operations/addComponent) at operations[25].component.component.displayList[1].group",
    "Invalid input: expected string, received undefined (schema: openfairygui://contracts/operations/addComponent) at operations[26].component.component.displayList[1].group",
  ].join("\n")
  assert.equal(
    summarizeToolStepOutput(mcp32602, { isError: true }),
    "参数校验失败 · operations[24].component.component.displayList[1].group: expected string, received undefined (+2 处)",
  )

  // 2. Antigravity client-side invalid arguments deduplicates repeated path errors
  const clientInvalid = [
    "invalid arguments:",
    "- at '/scale9': got boolean, want string",
    "- at '/scale9': got boolean, want string",
    "- at '/scale9': got boolean, want array",
  ].join("\n")
  assert.equal(
    summarizeToolStepOutput(clientInvalid, { isError: true }),
    "参数校验失败 · /scale9: got boolean, want string / array",
  )

  // 3. Backend diagnostic failure extracts code, path, and message instead of meta boilerplate
  const batchErr = JSON.stringify({
    ok: false,
    meta: {
      requestId: "mxy64idn-mbbj3gxp",
      revision: 3,
      diagnostics: [
        {
          code: "unsupported_operation_batch",
          path: "operations[0].kind",
          severity: "error",
          message: "\"setResourceExported\" must be committed separately.",
        },
      ],
    },
    error: { code: "transaction_unsupported", message: "Phase A failed" },
  })
  assert.equal(
    summarizeToolStepOutput(batchErr, { toolName: "openfairygui_backend_apply_transaction", isError: true }),
    "unsupported_operation_batch (operations[0].kind): \"setResourceExported\" must be committed separately.",
  )

  // 4. Backend success envelopes extract concise revision, counts, and entity details
  assert.equal(
    summarizeToolStepOutput(JSON.stringify({
      ok: true,
      meta: { stage: "authoring", revision: 4 },
      data: { sessionId: "s1", revision: 4, dirty: true },
    }), { toolName: "openfairygui_backend_apply_transaction" }),
    "草稿已更新 · r4 · 未保存",
  )

  assert.equal(
    summarizeToolStepOutput(JSON.stringify({
      ok: true,
      meta: { stage: "authoring", warnings: [], diagnostics: [] },
      data: {
        mode: "execute-and-discard",
        baseRevision: 0,
        projectedRevision: 1,
        impact: { entities: [{}, {}, {}], files: [{}, {}] },
      },
    }), { toolName: "openfairygui_backend_preflight_transaction" }),
    "预检通过 · r0 → r1 · 影响 3 实体 / 2 文件",
  )

  assert.equal(
    summarizeToolStepOutput(JSON.stringify({
      ok: true,
      meta: { revision: 0 },
      data: {
        revision: 0,
        target: { kind: "component", selector: { packageId: "p1", componentResourceId: "lp5qdqpu" } },
        entity: { kind: "component", properties: { size: { width: 1920, height: 1080 } } },
      },
    }), { toolName: "openfairygui_backend_query_entity" }),
    "r0 · component lp5qdqpu (1920×1080)",
  )

  // 5. Maker asset tools extract filename, dimensions, scale9, and import counts
  assert.equal(
    summarizeToolStepOutput(JSON.stringify({
      ok: true,
      assetId: "gen_123456789abc",
      name: "btn_play.png",
      width: 240,
      height: 88,
      appliedScale9Grid: [16, 16, 208, 56],
      revision: 2,
      action: "added",
    }), { toolName: "generate_svg_asset" }),
    "btn_play.png (240×88) · 9宫格 [16,16,208,56] · r2 · added",
  )

  assert.equal(
    summarizeToolStepOutput(JSON.stringify({
      ok: true,
      revision: 3,
      summary: { added: 2, replaced: 1, reused: 1, skipped: 0 },
    }), { toolName: "import_image_assets" }),
    "已导入 4 项（新增 2 / 替换 1 / 复用 1） · r3",
  )

  // 6. Legacy truncated JSON strings in older saved threads still degrade gracefully
  assert.equal(
    summarizeToolStepOutput('{"ok":false,"meta":{"requestId":"abc","revision":3},"diagnostics":[{"code":"stale_write","message":"Revision mismatch"'),
    "stale_write: Revision mismatch",
  )

  // 7. Plain text stays intact (idempotent)
  assert.equal(summarizeToolStepOutput("rendered ok"), "rendered ok")
})

test("use-fairygui-maker skills stay synced across .agents and .claude and encode center-pivot & Relations craft rules", async () => {
  const root = process.cwd()
  const [agentsSkill, claudeSkill, agentsAuthoring, claudeAuthoring] = await Promise.all([
    readFile(join(root, ".agents", "skills", "use-fairygui-maker", "SKILL.md"), "utf-8"),
    readFile(join(root, ".claude", "skills", "use-fairygui-maker", "SKILL.md"), "utf-8"),
    readFile(join(root, ".agents", "skills", "use-fairygui-maker", "references", "ui-authoring.md"), "utf-8"),
    readFile(join(root, ".claude", "skills", "use-fairygui-maker", "references", "ui-authoring.md"), "utf-8"),
  ])

  assert.equal(agentsSkill, claudeSkill, "SKILL.md must remain identical between .agents and .claude")
  assert.equal(agentsAuthoring, claudeAuthoring, "references/ui-authoring.md must remain identical between .agents and .claude")

  for (const doc of [agentsSkill, agentsAuthoring]) {
    assert.match(doc, /pivot:\s*\{\s*x:\s*0\.5,\s*y:\s*0\.5\s*\}/)
    assert.match(doc, /pivotAsAnchor:\s*false/)
    assert.match(doc, /downEffect:\s*2/)
    assert.match(doc, /Size\(24\)/)
    assert.match(doc, /Left_Left\(0\),\s*Right_Right\(6\)/)
    assert.match(doc, /disableTrim:\s*true/)
    assert.match(doc, /trimImage:\s*true/)
  }

  const desktopPrompt = buildDesktopSystemPrompt({
    projectPath: "/tmp/Demo.fairy",
    projectId: "proj-1",
    sessionId: "sess-1",
    revision: 0,
    packages: [{ id: "pkg1", name: "Main", componentCount: 1 }],
    modelConfig: { provider: "openai", apiKey: "", model: "gpt-5", visionEnabled: true },
  })
  assert.match(desktopPrompt, /pivot:\s*\{\s*x:\s*0\.5,\s*y:\s*0\.5\s*\}/)
  assert.match(desktopPrompt, /Size\(24\)/)

  const cliPrompt = buildExternalCliPrompt(
    {
      projectPath: "/tmp/Demo.fairy",
      projectId: "proj-1",
      sessionId: "sess-1",
      revision: 0,
      packages: [{ id: "pkg1", name: "Main", componentCount: 1 }],
      modelConfig: { provider: "openai", apiKey: "", model: "gpt-5", visionEnabled: true },
      prompt: "创建一个弹窗和主按钮",
    },
    { priorMessages: [], hasNativeResume: false, attachmentPaths: [] },
  )
  assert.match(cliPrompt, /pivot:\s*\{\s*x:\s*0\.5,\s*y:\s*0\.5\s*\}/)
  assert.match(cliPrompt, /Size\(24\)/)
})
