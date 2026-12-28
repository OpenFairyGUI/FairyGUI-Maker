import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { Document } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import { MockLanguageModelV4, simulateReadableStream } from "ai/test"

import { AGENT_TOOL_LABELS } from "../src/agent-catalog"
import { buildDesktopSystemPrompt, type AgentStreamEvent } from "../src/server/agent-runner"
import {
  GeneratedAssetStore,
  rasterizeSvgAsset,
  validateAndNormalizeSvg,
} from "../src/server/generated-assets"
import { startMakerHost } from "../src/server/index"

const ZERO_USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
} as const

const PANEL_SVG = `
<svg viewBox="0 0 120 64" width="120" height="64">
  <defs>
    <linearGradient id="panelBg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#2c3e6b"/>
      <stop offset="100%" stop-color="#2c3e6b"/>
    </linearGradient>
  </defs>
  <rect x="2" y="2" width="116" height="60" rx="12" ry="12" fill="url('#panelBg')" stroke="#f5c542" stroke-width="4"/>
</svg>
`.trim()

const PANEL_SVG_ALT = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 64" width="120" height="64">
  <rect x="2" y="2" width="116" height="60" rx="12" ry="12" fill="#1e293b" stroke="#38bdf8" stroke-width="4"/>
</svg>
`.trim()

const PADDED_ICON_SVG = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">
  <circle cx="64" cy="64" r="24" fill="#fbbf24" stroke="#b45309" stroke-width="4"/>
</svg>
`.trim()

async function createSampleProject(projectDir: string) {
  const document = new Document()
  document.getRoot().setProjectId("gen-asset-test-proj")
  const pkg = document.createPackage("Activity").setId("ACTV0001")
  pkg.addResource(document.createComponent("MainPanel").setId("MAIN0001").setExported(true).setSize(960, 640))
  await mkdir(projectDir, { recursive: true })
  await new NodeIO().writeProject(document, path.join(projectDir, "DemoGame.fairy"))
}

async function connectMcp(origin: string, token: string) {
  const client = new Client({ name: "generated-assets-test", version: "1.0.0" })
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", origin), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  })
  await client.connect(transport)
  return {
    client,
    close: async () => {
      await client.close()
      await transport.close()
    },
  }
}

test("validateAndNormalizeSvg delegates to @openfairygui/core validateSafeSvgSource while allowing safe inline styles and internal #id refs", () => {
  const badCases: Array<[string, string]> = [
    ["<svg><script>alert(1)</script></svg>", "svg_unsafe_element"],
    ["<svg><foreignObject><div>x</div></foreignObject></svg>", "svg_unsafe_element"],
    ['<svg><a href="javascript:alert(1)"><rect width="10" height="10"/></a></svg>', "svg_unsafe_element"],
    ['<svg><image href="https://evil.example/a.png" width="10" height="10"/></svg>', "svg_unsafe_element"],
    ['<svg><image xlink:href="file:///etc/passwd" width="10" height="10"/></svg>', "svg_unsafe_element"],
    ['<svg onload="alert(1)"><rect width="10" height="10"/></svg>', "svg_unsafe_event"],
    ['<svg><use href="javascript:alert(1)"/></svg>', "svg_unsafe_protocol"],
    ['<svg><use href="&#106;avascript:alert(1)"/></svg>', "svg_unsafe_external_ref"],
    ['<svg><use href="https://evil.example/a.svg#dot"/></svg>', "svg_unsafe_external_ref"],
    ['<svg xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="file:///etc/passwd"/></svg>', "svg_unsafe_external_ref"],
    ['<svg><rect fill="url(https://evil.example/g.svg#a)" width="10" height="10"/></svg>', "svg_unsafe_external_ref"],
    ['<svg><rect fill="\\75rl(https://evil.example/g.svg#a)" width="10" height="10"/></svg>', "svg_unsafe_external_ref"],
    ['<svg><rect style="background-image:url(https://evil.example/a.png)" width="10" height="10"/></svg>', "svg_unsafe_style"],
    ['<svg><rect style="fill:red !important" width="10" height="10"/></svg>', "svg_unsafe_style"],
    ['<!DOCTYPE svg [<!ENTITY x "1">]><svg><rect width="10" height="10"/></svg>', "svg_unsafe_dtd"],
    ['<svg><rect width="10" height="10"/>', "svg_invalid_root"],
    [`<svg>${"a".repeat(130 * 1024)}</svg>`, "svg_too_large"],
  ]
  for (const [svg, expectedCode] of badCases) {
    const result = validateAndNormalizeSvg(svg, 64, 64)
    assert.equal(result.ok, false, `Expected failure for ${expectedCode} on ${svg.slice(0, 80)}`)
    if (!result.ok) {
      assert.equal(result.error.code, expectedCode, `Unexpected code for ${svg.slice(0, 80)}: ${result.error.message}`)
    }
  }

  // Valid internal fragment refs with single/double/unquoted url(...) and missing xmlns should normalize cleanly.
  const okSingle = validateAndNormalizeSvg(PANEL_SVG, 120, 64)
  assert.equal(okSingle.ok, true)
  if (okSingle.ok) {
    assert.match(okSingle.svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
  }
  const okUse = validateAndNormalizeSvg(
    '<svg viewBox="0 0 64 64"><defs><circle id="dot" cx="32" cy="32" r="10"/></defs><use href="#dot" fill="url(#dot)"/></svg>',
    64,
    64,
  )
  assert.equal(okUse.ok, true)
  // Benign W3C SVG 1.1 public DOCTYPE, empty <style>, and safe static inline style properties should pass & sanitize cleanly.
  const okW3cAndStyle = validateAndNormalizeSvg(
    '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg viewBox="0 0 32 32"><style type="text/css"></style><rect width="32" height="32" style="fill:#38bdf8;opacity:0.9"/></svg>',
    32,
    32,
  )
  assert.equal(okW3cAndStyle.ok, true, okW3cAndStyle.ok ? "" : okW3cAndStyle.error.message)
  if (okW3cAndStyle.ok) {
    assert.doesNotMatch(okW3cAndStyle.svg, /<!DOCTYPE/i)
    assert.doesNotMatch(okW3cAndStyle.svg, /<style/i)
  }
})

test("rasterizeSvgAsset produces exact PNG dimensions, auto-detects 9-slice for panels, trims icons, and rejects empty renders", async () => {
  const panel = await rasterizeSvgAsset({
    svg: PANEL_SVG,
    width: 120,
    height: 64,
    category: "panel",
  })
  assert.equal(panel.ok, true)
  if (panel.ok) {
    assert.equal(panel.width, 120)
    assert.equal(panel.height, 64)
    assert.equal(panel.hasAlpha, true)
    assert.ok(panel.suggestedScale9Grid, "Panel should auto-detect a 9-slice grid")
    assert.deepEqual(panel.appliedScale9Grid, panel.suggestedScale9Grid)
  }

  const trimmedIcon = await rasterizeSvgAsset({
    svg: PADDED_ICON_SVG,
    width: 128,
    height: 128,
    category: "icon",
    trimTransparent: true,
  })
  assert.equal(trimmedIcon.ok, true)
  if (trimmedIcon.ok) {
    assert.ok(trimmedIcon.width < 80 && trimmedIcon.height < 80, `Expected trimmed icon bounds, got ${trimmedIcon.width}x${trimmedIcon.height}`)
    assert.equal(trimmedIcon.appliedScale9Grid, null, "Icon should not auto-apply 9-slice unless explicitly requested")
  }

  const empty = await rasterizeSvgAsset({
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"></svg>',
    width: 64,
    height: 64,
    category: "icon",
  })
  assert.equal(empty.ok, false)
  if (!empty.ok) {
    assert.equal(empty.error.code, "svg_rendered_empty")
  }

  const badScale9 = await rasterizeSvgAsset({
    svg: PANEL_SVG,
    width: 120,
    height: 64,
    category: "panel",
    scale9: [100, 10, 40, 20],
  })
  assert.equal(badScale9.ok, false)
  if (!badScale9.ok) {
    assert.equal(badScale9.error.code, "invalid_scale9_grid")
  }
})

test("buildDesktopSystemPrompt includes SVG asset generation guidance and catalog has Chinese labels", () => {
  assert.equal(AGENT_TOOL_LABELS.generate_svg_asset, "生成矢量 UI 切图")
  assert.equal(AGENT_TOOL_LABELS.import_generated_assets, "导入暂存生成素材")
  const prompt = buildDesktopSystemPrompt({
    projectPath: "D:/Game/UI",
    projectId: "proj_1",
    sessionId: "sess_1",
    revision: 1,
    packages: [{ id: "ACTV0001", name: "Activity", componentCount: 1 }],
    contextRef: null,
    handoffRef: null,
    modelConfig: { provider: "openai", model: "gpt-5", apiKey: "k", visionEnabled: true },
  })
  assert.match(prompt, /generate_svg_asset/)
  assert.match(prompt, /\/ai_generated\//)
})

test("viewOnly Host does not register generate_svg_asset or import_generated_assets", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-gen-viewonly-"))
  const dataDir = path.join(tempRoot, "maker-data")
  const projectDir = path.join(tempRoot, "DemoGame")
  await createSampleProject(projectDir)

  const host = await startMakerHost({
    port: 0,
    dataDir,
    projectPath: projectDir,
    headless: false,
  })
  const mcp = await connectMcp(host.origin, host.token)
  try {
    const { tools } = await mcp.client.listTools()
    const names = new Set(tools.map((tool) => tool.name))
    assert.equal(names.has("generate_svg_asset"), false)
    assert.equal(names.has("import_generated_assets"), false)
    assert.equal(names.has("import_image_assets"), false)
    assert.equal(names.has("generate_image_asset"), false)
  } finally {
    await mcp.close()
    await host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("MCP stageOnly -> import_generated_assets -> replace preserves resourceId -> reuse-exact deduplicates -> store persists across restart", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-gen-mcp-"))
  const dataDir = path.join(tempRoot, "maker-data")
  const projectDir = path.join(tempRoot, "DemoGame")
  await createSampleProject(projectDir)

  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    headless: false,
  })
  const mcp = await connectMcp(host.origin, host.token)
  try {
    await host.desktop.authorizeProjectRoot(projectDir)
    const opened = await host.desktop.openProject(projectDir)

    const { sessionId } = opened.session
    let revision = opened.session.revision

    // 1. Stage only first
    const stagedCall = await mcp.client.callTool({
      name: "generate_svg_asset",
      arguments: {
        name: "reward_card_bg",
        svg: PANEL_SVG,
        width: 120,
        height: 64,
        category: "panel",
        description: "签到奖励卡片底板",
        stageOnly: true,
      },
    })
    assert.equal(stagedCall.isError, undefined)
    const stagedPayload = stagedCall.structuredContent as {
      ok: boolean
      assetId: string
      status: string
      action: string
      appliedScale9Grid: [number, number, number, number] | null
    }
    assert.equal(stagedPayload.ok, true)
    assert.equal(stagedPayload.status, "staged")
    assert.equal(stagedPayload.action, "staged")
    assert.ok(stagedPayload.appliedScale9Grid, "Panel should carry auto-detected 9-slice grid")
    assert.ok(
      Array.isArray(stagedCall.content) && stagedCall.content.some((part) => part.type === "image" && part.mimeType === "image/png"),
      "Tool response should attach PNG preview image",
    )

    // Verify store reload persistence on disk
    const reloadedStore = new GeneratedAssetStore(dataDir)
    await reloadedStore.init()
    const reloadedMeta = reloadedStore.get(stagedPayload.assetId)
    assert.ok(reloadedMeta, "Staged asset should persist across store restarts")
    assert.equal(reloadedMeta.name, "reward_card_bg.png")
    assert.ok(await reloadedStore.getImageBytes(stagedPayload.assetId))

    // 2. Import staged asset into unsaved session
    const importedCall = await mcp.client.callTool({
      name: "import_generated_assets",
      arguments: {
        sessionId,
        expectedRevision: revision,
        packageId: "ACTV0001",
        items: [{ assetId: stagedPayload.assetId }],
      },
    })
    assert.equal(importedCall.isError, undefined)
    const importedPayload = importedCall.structuredContent as {
      ok: boolean
      revision: number
      summary: { added: number; replaced: number; reused: number; skipped: number }
      results: Array<{ status: string; resourceId?: string; path?: string; name?: string }>
    }
    assert.equal(importedPayload.ok, true)
    assert.equal(importedPayload.summary.added, 1)
    const firstResourceId = importedPayload.results[0]?.resourceId
    assert.ok(firstResourceId)
    assert.equal(importedPayload.results[0]?.path, "/ai_generated/")
    revision = importedPayload.revision

    // 3. Regenerate same name with different SVG -> replaces bytes while preserving resourceId
    const replacedCall = await mcp.client.callTool({
      name: "generate_svg_asset",
      arguments: {
        sessionId,
        expectedRevision: revision,
        packageId: "ACTV0001",
        name: "reward_card_bg.png",
        svg: PANEL_SVG_ALT,
        width: 120,
        height: 64,
        category: "panel",
        conflictPolicy: "replace",
      },
    })
    assert.equal(replacedCall.isError, undefined)
    const replacedPayload = replacedCall.structuredContent as {
      ok: boolean
      action: string
      resourceId: string
      revision: number
      assetId: string
    }
    assert.equal(replacedPayload.ok, true)
    assert.equal(replacedPayload.action, "replaced")
    assert.equal(replacedPayload.resourceId, firstResourceId, "Same-name replace must preserve original resourceId")
    revision = replacedPayload.revision

    // Verify lookup by imported resource returns the latest provenance record
    const found = host.desktop.findGeneratedAssetByResource("ACTV0001", firstResourceId)
    assert.ok(found)
    assert.equal(found.assetId, replacedPayload.assetId)

    // 4. Exact duplicate with reuse-exact should reuse without adding a second copy
    const reusedCall = await mcp.client.callTool({
      name: "generate_svg_asset",
      arguments: {
        sessionId,
        expectedRevision: revision,
        packageId: "ACTV0001",
        name: "reward_card_bg_copy.png",
        svg: PANEL_SVG_ALT,
        width: 120,
        height: 64,
        category: "panel",
        conflictPolicy: "reuse-exact",
      },
    })
    assert.equal(reusedCall.isError, undefined)
    const reusedPayload = reusedCall.structuredContent as {
      ok: boolean
      action: string
      resourceId: string
      revision: number
    }
    assert.equal(reusedPayload.ok, true)
    assert.equal(reusedPayload.action, "reused")
    assert.equal(reusedPayload.resourceId, firstResourceId)
    assert.equal(reusedPayload.revision, revision, "Exact reuse should not bump revision unnecessarily")
  } finally {
    await mcp.close()
    await host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("Phase A E2E: built-in Agent generates SVG panel asset, mounts GImage into component, triggers canvas-sync, and discard leaves zero disk residue", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-gen-e2e-"))
  const dataDir = path.join(tempRoot, "maker-data")
  const projectDir = path.join(tempRoot, "DemoGame")
  await createSampleProject(projectDir)

  const diskBefore = await readdir(path.join(projectDir, "assets", "Activity"))

  let stepIndex = 0
  let capturedSessionId = ""
  let capturedRevision = 0
  let generatedResourceId = ""

  const mockModel = new MockLanguageModelV4({
    doStream: async (options) => {
      stepIndex += 1
      if (stepIndex === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: "tc-gen-svg",
                toolName: "generate_svg_asset",
                input: JSON.stringify({
                  sessionId: capturedSessionId,
                  expectedRevision: capturedRevision,
                  packageId: "ACTV0001",
                  name: "signin_frame.png",
                  svg: PANEL_SVG,
                  width: 120,
                  height: 64,
                  category: "panel",
                  description: "深蓝金边弹窗底框",
                }),
              },
              { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: ZERO_USAGE },
            ],
          }),
        }
      }
      if (stepIndex === 2) {
        // Parse resourceId and new revision returned by step 1 from prompt tool output.
        const toolMsg = [...options.prompt].reverse().find((msg) => msg.role === "tool")
        const rawParts = Array.isArray(toolMsg?.content) ? toolMsg.content : []
        for (const part of rawParts) {
          if (part.type !== "tool-result") continue
          const output = part.output as
            | { type: "text"; value: string }
            | { type: "content"; value: Array<{ type: string; text?: string }> }
          const jsonText = output.type === "text"
            ? output.value
            : output.value.find((item) => item.type === "text" && typeof item.text === "string")?.text
          if (!jsonText) continue
          const parsed = JSON.parse(jsonText) as { resourceId?: string; revision?: number }
          if (parsed.resourceId) generatedResourceId = parsed.resourceId
          if (typeof parsed.revision === "number") capturedRevision = parsed.revision
        }

        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: "tc-add-image-node",
                toolName: "openfairygui_backend_apply_transaction",
                input: JSON.stringify({
                  sessionId: capturedSessionId,
                  expectedRevision: capturedRevision,
                  operations: [
                    {
                      kind: "attachDisplayNode",
                      selector: { packageId: "ACTV0001", componentResourceId: "MAIN0001" },
                      atIndex: 0,
                      node: {
                        kind: "image",
                        id: "n_bg",
                        name: "bgFrame",
                        position: { x: 40, y: 40 },
                        size: { width: 480, height: 320 },
                        locked: false,
                        aspect: false,
                        minSize: { width: 0, height: 0 },
                        maxSize: { width: 0, height: 0 },
                        scale: { x: 1, y: 1 },
                        skew: { x: 0, y: 0 },
                        visible: true,
                        touchable: true,
                        grayed: false,
                        alpha: 1,
                        rotation: 0,
                        tooltips: "",
                        blendMode: "normal",
                        filter: "",
                        filterData: "",
                        customData: "",
                        relations: [],
                        gears: [],
                        group: "",
                        color: "#FFFFFF",
                        flip: 0,
                        fillMethod: 0,
                        fillOrigin: 0,
                        fillClockwise: true,
                        fillAmount: 1,
                        resource: { resourceId: generatedResourceId },
                      },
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
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "已为你生成深蓝金边底板并挂载到 MainPanel 草稿中。" },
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
    headless: false,
    createAgentModel: () => mockModel,
  })
  try {
    await host.desktop.authorizeProjectRoot(projectDir)
    const opened = await host.desktop.openProject(projectDir)

    capturedSessionId = opened.session.sessionId
    capturedRevision = opened.session.revision
    const activityBeforeCount = opened.packages.find((p) => p.id === "ACTV0001")!.resourceCount

    const events: AgentStreamEvent[] = []
    const thread = await host.desktop.agent.runTurn(
      {
        projectPath: projectDir,
        projectId: opened.project.projectId,
        sessionId: capturedSessionId,
        revision: capturedRevision,
        packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: "从零帮我生成一个深蓝金边的签到面板底板并放进 MainPanel",
        modelConfig: { provider: "openai", model: "gpt-5", apiKey: "test-key", visionEnabled: true },
      },
      (event) => events.push(event),
    )

    assert.ok(generatedResourceId, "Agent should have created a generated image resource")
    const assistantMsg = thread.messages.at(-1)
    assert.equal(assistantMsg?.role, "assistant")
    const genStep = assistantMsg?.steps?.find((s) => s.toolName === "generate_svg_asset")
    assert.ok(genStep, "Assistant steps should record generate_svg_asset")
    assert.equal(genStep.label, "生成矢量 UI 切图")
    assert.equal(genStep.status, "done")
    assert.ok(genStep.screenshotDataUrl?.startsWith("data:image/png;base64,"), "Step should carry inline PNG thumbnail")

    const syncEvents = events.filter((e) => e.type === "canvas-sync" && e.sync.kind === "session-updated")
    assert.ok(syncEvents.length >= 2, "Both generate_svg_asset and apply_transaction should emit session-updated canvas-sync")

    const afterSummary = await host.desktop.getProjectSummary(opened.project.projectId)
    assert.equal(afterSummary?.session.dirty, true)
    assert.equal(afterSummary?.packages.find((p) => p.id === "ACTV0001")?.resourceCount, activityBeforeCount + 1)

    // Verify unsaved draft stays out of disk, and discard cleans everything cleanly.
    const diskDuringDraft = await readdir(path.join(projectDir, "assets", "Activity"))
    assert.deepEqual(diskDuringDraft, diskBefore, "Unsaved generated asset must never write directly to project disk")

    const discarded = await host.desktop.discardDraft(capturedSessionId)
    assert.equal(discarded.session.dirty, false)
    const diskAfterDiscard = await readdir(path.join(projectDir, "assets", "Activity"))
    assert.deepEqual(diskAfterDiscard, diskBefore)
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})
