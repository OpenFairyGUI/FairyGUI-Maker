import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"

import { startMakerHost } from "../src/server/index"

// The first Agent evaluation saw Codex send requestId "render-card-1", get "Invalid UUID" and stop.
test("requestId tells Agents what it is for and how to fix an invalid value", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "maker-request-id-"))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const host = await startMakerHost({ port: 0, dataDir })
  const client = new Client({ name: "request-id-test", version: "1" })
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${host.token}` } } }))
    const { tools } = await client.listTools()
    const withRequestId = tools.filter((tool) => (tool.inputSchema.properties as Record<string, unknown> | undefined)?.requestId)
    assert.ok(withRequestId.length >= 9, withRequestId.map(({ name }) => name).join(", "))
    for (const tool of withRequestId) {
      const requestId = (tool.inputSchema.properties as Record<string, { description?: string; format?: string }>).requestId
      assert.equal(requestId.format, "uuid", tool.name)
      assert.match(requestId.description ?? "", /new random UUID .* for each new request/, tool.name)
    }

    const result = await client.callTool({ name: "render_component_preview", arguments: { projectId: "project_x", packageId: "MAIN0001", componentId: "CARD0001", requestId: "render-card-1" } }) as CallToolResult
    assert.equal(result.isError, true)
    const text = result.content.find((item) => item.type === "text")
    assert.ok(text?.type === "text")
    assert.match(text.text, /requestId must be a UUID such as [0-9a-f-]{36}: use a new random UUID for each new request/)
  } finally {
    await client.close()
    await host.close()
  }
})

test("Maker MCP tools return unified structuredContent and accurate headless descriptions", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "maker-mcp-contracts-"))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const host = await startMakerHost({ port: 0, dataDir })
  const client = new Client({ name: "mcp-contracts-test", version: "1" })
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${host.token}` } } }))
    const { tools } = await client.listTools()
    const byName = new Map(tools.map((tool) => [tool.name, tool]))

    // All 16 Maker tools are registered; entry tools explain headless auto-connection accurately.
    for (const name of ["open_session_preview", "publish_artifact", "list_viewer_components", "render_component_preview", "open_artifact_player", "render_artifact_component"]) {
      assert.match(byName.get(name)?.description ?? "", /headless/i, `${name} should explain headless behavior`)
    }
    assert.match(byName.get("list_artifact_components")?.description ?? "", /host-published/)
    assert.match(byName.get("compare_visual_baseline")?.description ?? "", /Never modifies the stored baseline/)

    // Viewer, Player, Asset, Baseline, and Host tools all emit matching text JSON and structuredContent.
    const successCalls: Array<[string, Record<string, unknown>]> = [
      ["list_viewer_components", {}],
      ["list_artifact_components", {}],
      ["list_visual_baselines", {}],
    ]
    for (const [name, args] of successCalls) {
      const result = await client.callTool({ name, arguments: args }) as CallToolResult
      assert.equal(result.isError, undefined, `${name} success should omit isError`)
      const text = result.content.find((item) => item.type === "text")
      assert.ok(text?.type === "text")
      assert.deepEqual(result.structuredContent, JSON.parse(text.text), `${name} structuredContent must match text JSON`)
    }
    assert.equal((await client.callTool({ name: "list_visual_baselines", arguments: {} }) as CallToolResult & { structuredContent: { truncated: boolean } }).structuredContent.truncated, false)

    const errorCalls: Array<[string, Record<string, unknown>]> = [
      ["list_viewer_components", { projectId: "missing" }],
      ["open_artifact_player", { artifactId: "missing" }],
      ["inspect_project_assets", { projectId: "missing" }],
      ["open_session_preview", { sessionId: "missing", expectedRevision: 0 }],
      ["publish_artifact", { sessionId: "missing", expectedRevision: 0 }],
    ]
    for (const [name, args] of errorCalls) {
      const result = await client.callTool({ name, arguments: args }) as CallToolResult
      assert.equal(result.isError, true, `${name} failure should set isError`)
      const text = result.content.find((item) => item.type === "text")
      assert.ok(text?.type === "text")
      assert.deepEqual(result.structuredContent, JSON.parse(text.text), `${name} error structuredContent must match text JSON`)
    }
  } finally {
    await client.close()
    await host.close()
  }
})
