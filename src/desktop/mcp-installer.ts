import { randomUUID } from "node:crypto"
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import type { McpClientId, McpClientStatus, McpInstallResult } from "./ipc-contract"

type McpEndpointConfig = {
  mcpEndpoint: string
  token: string
  homeDir?: string
}

async function pathExists(target: string): Promise<boolean> {
  return await access(target).then(() => true, () => false)
}

async function atomicWriteUtf8(filePath: string, content: string) {
  await mkdir(path.dirname(filePath), { recursive: true })
  const temp = `${filePath}.${randomUUID()}.tmp`
  await writeFile(temp, content, "utf-8")
  await rename(temp, filePath)
}

function escapeTomlString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")
}

function renderCodexBlock(endpoint: string, token: string): string {
  return [
    "[mcp_servers.fairygui_maker]",
    `url = "${escapeTomlString(endpoint)}"`,
    `http_headers = { Authorization = "Bearer ${escapeTomlString(token)}" }`,
    "tool_timeout_sec = 60",
  ].join("\n")
}

function upsertTomlSection(source: string, header: string, block: string): string {
  const lines = source.replaceAll("\r\n", "\n").split("\n")
  const headerIndex = lines.findIndex((line) => line.trim() === header)
  if (headerIndex === -1) {
    const trimmed = source.trimEnd()
    return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`
  }
  let endIndex = headerIndex + 1
  while (endIndex < lines.length && !/^\s*\[/.test(lines[endIndex]!)) {
    endIndex += 1
  }
  const before = lines.slice(0, headerIndex).join("\n").trimEnd()
  const after = lines.slice(endIndex).join("\n").trimStart()
  return [before, block, after].filter(Boolean).join("\n\n") + "\n"
}

function extractCodexUrl(source: string): string | null {
  const lines = source.replaceAll("\r\n", "\n").split("\n")
  const headerIndex = lines.findIndex((line) => line.trim() === "[mcp_servers.fairygui_maker]")
  if (headerIndex === -1) return null
  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]!.trim()
    if (/^\[/.test(line)) break
    const match = /^url\s*=\s*"([^"]+)"/.exec(line)
    if (match) return match[1]!
  }
  return null
}

async function readJsonRecord(filePath: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf-8"))
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    throw new Error(`配置文件不是合法 JSON 对象：${filePath}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {}
    throw error
  }
}

function clientConfigPaths(homeDir: string) {
  return {
    claude: {
      name: "Claude Code",
      detectPath: path.join(homeDir, ".claude"),
      configPath: path.join(homeDir, ".claude.json"),
    },
    codex: {
      name: "Codex",
      detectPath: path.join(homeDir, ".codex"),
      configPath: path.join(homeDir, ".codex", "config.toml"),
    },
    cursor: {
      name: "Cursor",
      detectPath: path.join(homeDir, ".cursor"),
      configPath: path.join(homeDir, ".cursor", "mcp.json"),
    },
  } as const
}

function previewForClient(clientId: McpClientId, endpoint: string, token: string): string {
  if (clientId === "codex") return renderCodexBlock(endpoint, token)
  if (clientId === "claude") {
    return JSON.stringify({
      mcpServers: {
        "fairygui-maker": {
          type: "http",
          url: endpoint,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    }, null, 2)
  }
  return JSON.stringify({
    mcpServers: {
      "fairygui-maker": {
        url: endpoint,
        headers: { Authorization: `Bearer ${token}` },
      },
    },
  }, null, 2)
}

export async function inspectMcpClients(config: McpEndpointConfig): Promise<McpClientStatus[]> {
  const homeDir = config.homeDir ?? os.homedir()
  const targets = clientConfigPaths(homeDir)
  const statuses: McpClientStatus[] = []

  for (const id of ["claude", "codex", "cursor"] as const) {
    const meta = targets[id]
    const detected = (await pathExists(meta.detectPath)) || (await pathExists(meta.configPath))
    let configured = false
    let endpointMatches = false
    if (await pathExists(meta.configPath)) {
      try {
        if (id === "codex") {
          const content = await readFile(meta.configPath, "utf-8")
          const url = extractCodexUrl(content)
          configured = url !== null
          endpointMatches = url === config.mcpEndpoint
        } else {
          const json = await readJsonRecord(meta.configPath)
          const servers = (json.mcpServers && typeof json.mcpServers === "object" ? json.mcpServers : {}) as Record<string, Record<string, unknown>>
          const entry = servers["fairygui-maker"]
          if (entry && typeof entry === "object") {
            configured = true
            endpointMatches = entry.url === config.mcpEndpoint
          }
        }
      } catch {
        configured = false
        endpointMatches = false
      }
    }
    statuses.push({
      id,
      name: meta.name,
      configPath: meta.configPath,
      detected,
      configured,
      endpointMatches,
      previewSnippet: previewForClient(id, config.mcpEndpoint, config.token),
    })
  }
  return statuses
}

export async function installMcpClientConfig(clientId: McpClientId, config: McpEndpointConfig): Promise<McpInstallResult> {
  const homeDir = config.homeDir ?? os.homedir()
  const target = clientConfigPaths(homeDir)[clientId]
  try {
    if (clientId === "codex") {
      const existing = await readFile(target.configPath, "utf-8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return ""
        throw error
      })
      const next = upsertTomlSection(existing, "[mcp_servers.fairygui_maker]", renderCodexBlock(config.mcpEndpoint, config.token))
      await atomicWriteUtf8(target.configPath, next)
    } else {
      const existing = await readJsonRecord(target.configPath)
      const currentServers = (existing.mcpServers && typeof existing.mcpServers === "object" && !Array.isArray(existing.mcpServers))
        ? { ...(existing.mcpServers as Record<string, unknown>) }
        : {}
      currentServers["fairygui-maker"] = clientId === "claude"
        ? { type: "http", url: config.mcpEndpoint, headers: { Authorization: `Bearer ${config.token}` } }
        : { url: config.mcpEndpoint, headers: { Authorization: `Bearer ${config.token}` } }
      await atomicWriteUtf8(target.configPath, `${JSON.stringify({ ...existing, mcpServers: currentServers }, null, 2)}\n`)
    }
    return {
      ok: true,
      clientId,
      configPath: target.configPath,
      message: `已写入 ${target.name} MCP 配置（${target.configPath}），重启或刷新该客户端后即可连接。`,
    }
  } catch (error) {
    return {
      ok: false,
      clientId,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
