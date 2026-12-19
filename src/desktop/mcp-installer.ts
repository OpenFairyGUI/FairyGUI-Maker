import { randomUUID } from "node:crypto"
import { access, cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import type { AgentSkillTargetId, McpClientCategory, McpClientId } from "../agent-catalog"
import type {
  AgentSkillInstallResult,
  AgentSkillTargetStatus,
  McpClientStatus,
  McpInstallResult,
  McpSyncAllResult,
  McpUninstallResult,
} from "./ipc-contract"

export type McpEndpointConfig = {
  mcpEndpoint: string
  token: string
  homeDir?: string
  platform?: NodeJS.Platform
  appDataDir?: string
}

export type AgentSkillInstallOptions = {
  homeDir?: string
  skillSourceDir?: string
}

export const MCP_CLIENT_IDS: readonly McpClientId[] = [
  "claude",
  "codex",
  "cursor",
  "antigravity",
  "windsurf",
  "vscode",
  "opencode",
  "cline",
  "roo-code",
] as const

const SERVER_KEY = "fairygui-maker"
const CODEX_SECTION_HEADER = "[mcp_servers.fairygui_maker]"

async function pathExists(target: string): Promise<boolean> {
  return await access(target).then(() => true, () => false)
}

async function atomicWriteUtf8(filePath: string, content: string) {
  await mkdir(path.dirname(filePath), { recursive: true })
  const temp = `${filePath}.${randomUUID()}.tmp`
  await writeFile(temp, content, "utf-8")
  await rename(temp, filePath)
}

/**
 * Strips // line comments, /* block comments, and trailing commas outside JSON string literals
 * so VS Code / OpenCode / Windsurf JSONC configs parse safely without mangling URLs like http://...
 */
export function stripJsonCommentsAndTrailingCommas(input: string): string {
  let out = ""
  let inString = false
  let escaped = false
  let i = 0
  while (i < input.length) {
    const ch = input[i]!
    const next = input[i + 1]
    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === "\"") {
        inString = false
      }
      i += 1
      continue
    }
    if (ch === "\"") {
      inString = true
      out += ch
      i += 1
      continue
    }
    if (ch === "/" && next === "/") {
      i += 2
      while (i < input.length && input[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i += 1
      i += 2
      continue
    }
    out += ch
    i += 1
  }

  // Second pass: drop trailing commas before } or ] outside strings.
  let cleaned = ""
  inString = false
  escaped = false
  for (let idx = 0; idx < out.length; idx += 1) {
    const ch = out[idx]!
    if (inString) {
      cleaned += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === "\"") inString = false
      continue
    }
    if (ch === "\"") {
      inString = true
      cleaned += ch
      continue
    }
    if (ch === ",") {
      let lookahead = idx + 1
      while (lookahead < out.length && /\s/.test(out[lookahead]!)) lookahead += 1
      const follower = out[lookahead]
      if (follower === "}" || follower === "]") {
        continue
      }
    }
    cleaned += ch
  }
  return cleaned
}

function escapeTomlString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")
}

function renderCodexBlock(endpoint: string, token: string): string {
  return [
    CODEX_SECTION_HEADER,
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

function removeTomlSection(source: string, header: string): { content: string; removed: boolean } {
  const lines = source.replaceAll("\r\n", "\n").split("\n")
  const headerIndex = lines.findIndex((line) => line.trim() === header)
  if (headerIndex === -1) return { content: source, removed: false }
  let endIndex = headerIndex + 1
  while (endIndex < lines.length && !/^\s*\[/.test(lines[endIndex]!)) {
    endIndex += 1
  }
  const before = lines.slice(0, headerIndex).join("\n").trimEnd()
  const after = lines.slice(endIndex).join("\n").trimStart()
  const joined = [before, after].filter(Boolean).join("\n\n")
  return { content: joined ? `${joined}\n` : "", removed: true }
}

function extractCodexEntry(source: string): { url: string | null; authHeader: string | null; usesEnvToken: boolean } {
  const lines = source.replaceAll("\r\n", "\n").split("\n")
  const headerIndex = lines.findIndex((line) => line.trim() === CODEX_SECTION_HEADER)
  if (headerIndex === -1) return { url: null, authHeader: null, usesEnvToken: false }
  let url: string | null = null
  let authHeader: string | null = null
  let usesEnvToken = false
  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]!.trim()
    if (/^\[/.test(line)) break
    const urlMatch = /^url\s*=\s*"([^"]+)"/.exec(line)
    if (urlMatch) url = urlMatch[1]!
    const headerMatch = /Authorization\s*=\s*"([^"]+)"/i.exec(line)
    if (headerMatch) authHeader = headerMatch[1]!
    if (/^bearer_token_env_var\s*=\s*"[^"]+"/.test(line)) usesEnvToken = true
  }
  return { url, authHeader, usesEnvToken }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

async function readJsonRecord(filePath: string): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(filePath, "utf-8")
    const stripped = stripJsonCommentsAndTrailingCommas(raw).trim()
    if (!stripped) return {}
    const parsed = JSON.parse(stripped)
    if (isPlainObject(parsed)) return parsed
    throw new Error(`配置文件不是合法 JSON 对象：${filePath}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {}
    throw error
  }
}

function extractAuthHeader(entry: Record<string, unknown>): string | null {
  if (!isPlainObject(entry.headers)) return null
  for (const [key, value] of Object.entries(entry.headers)) {
    if (key.toLowerCase() === "authorization" && typeof value === "string") {
      return value
    }
  }
  return null
}

function resolveVsCodeUserDir(homeDir: string, platform: NodeJS.Platform, customAppDataDir?: string, usingCustomHome?: boolean): string {
  if (platform === "win32") {
    const appData = customAppDataDir ?? (!usingCustomHome && process.env.APPDATA ? process.env.APPDATA : path.join(homeDir, "AppData", "Roaming"))
    return path.join(appData, "Code", "User")
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Code", "User")
  }
  const xdgConfig = customAppDataDir ?? (!usingCustomHome && process.env.XDG_CONFIG_HOME ? process.env.XDG_CONFIG_HOME : path.join(homeDir, ".config"))
  return path.join(xdgConfig, "Code", "User")
}

function resolveOpenCodeConfigDir(homeDir: string, customAppDataDir?: string, usingCustomHome?: boolean): string {
  if (customAppDataDir) return path.join(customAppDataDir, "opencode")
  const xdgConfig = !usingCustomHome && process.env.XDG_CONFIG_HOME ? process.env.XDG_CONFIG_HOME : path.join(homeDir, ".config")
  return path.join(xdgConfig, "opencode")
}

type ResolvedClientTarget = {
  id: McpClientId
  name: string
  category: McpClientCategory
  transportNote: string
  detectPaths: string[]
  configPath: string
}

async function resolveClientTargets(config: McpEndpointConfig): Promise<Record<McpClientId, ResolvedClientTarget>> {
  const usingCustomHome = Boolean(config.homeDir)
  const homeDir = config.homeDir ?? os.homedir()
  const platform = config.platform ?? process.platform
  const vscodeUserDir = resolveVsCodeUserDir(homeDir, platform, config.appDataDir, usingCustomHome)
  const openCodeDir = resolveOpenCodeConfigDir(homeDir, config.appDataDir, usingCustomHome)

  // Antigravity: prefer current ~/.gemini/config/mcp_config.json, fall back to legacy ~/.gemini/antigravity/mcp_config.json if present.
  const agyModernConfig = path.join(homeDir, ".gemini", "config", "mcp_config.json")
  const agyModernDir = path.join(homeDir, ".gemini", "config")
  const agyLegacyConfig = path.join(homeDir, ".gemini", "antigravity", "mcp_config.json")
  const agyLegacyDir = path.join(homeDir, ".gemini", "antigravity")
  const agyConfigPath = (await pathExists(agyModernConfig)) || (await pathExists(agyModernDir))
    ? agyModernConfig
    : ((await pathExists(agyLegacyConfig)) || (await pathExists(agyLegacyDir)) ? agyLegacyConfig : agyModernConfig)

  // Cline: prefer current ~/.cline/data/settings/cline_mcp_settings.json, fall back to VS Code globalStorage if present.
  const clineModernDir = path.join(homeDir, ".cline")
  const clineModernConfig = path.join(clineModernDir, "data", "settings", "cline_mcp_settings.json")
  const clineLegacyDir = path.join(vscodeUserDir, "globalStorage", "saoudrizwan.claude-dev")
  const clineLegacyConfig = path.join(clineLegacyDir, "settings", "cline_mcp_settings.json")
  const clineConfigPath = (await pathExists(clineModernConfig)) || (await pathExists(clineModernDir))
    ? clineModernConfig
    : ((await pathExists(clineLegacyConfig)) || (await pathExists(clineLegacyDir)) ? clineLegacyConfig : clineModernConfig)

  // OpenCode: honor existing opencode.jsonc if opencode.json does not exist.
  const openCodeJson = path.join(openCodeDir, "opencode.json")
  const openCodeJsonc = path.join(openCodeDir, "opencode.jsonc")
  const openCodeConfigPath = !(await pathExists(openCodeJson)) && (await pathExists(openCodeJsonc))
    ? openCodeJsonc
    : openCodeJson

  const rooDir = path.join(vscodeUserDir, "globalStorage", "rooveterinaryinc.roo-cline")

  return {
    claude: {
      id: "claude",
      name: "Claude Code",
      category: "cli",
      transportNote: "Streamable HTTP (type: http)",
      detectPaths: [path.join(homeDir, ".claude"), path.join(homeDir, ".claude.json")],
      configPath: path.join(homeDir, ".claude.json"),
    },
    codex: {
      id: "codex",
      name: "Codex",
      category: "cli",
      transportNote: "Streamable HTTP (TOML)",
      detectPaths: [path.join(homeDir, ".codex"), path.join(homeDir, ".codex", "config.toml")],
      configPath: path.join(homeDir, ".codex", "config.toml"),
    },
    cursor: {
      id: "cursor",
      name: "Cursor",
      category: "ide",
      transportNote: "Streamable HTTP (url)",
      detectPaths: [path.join(homeDir, ".cursor"), path.join(homeDir, ".cursor", "mcp.json")],
      configPath: path.join(homeDir, ".cursor", "mcp.json"),
    },
    antigravity: {
      id: "antigravity",
      name: "Antigravity (App / IDE / agy CLI)",
      category: "ide",
      transportNote: "Streamable HTTP (serverUrl)",
      detectPaths: [
        agyModernDir,
        agyModernConfig,
        path.join(homeDir, ".gemini", "antigravity-cli"),
        agyLegacyDir,
        agyLegacyConfig,
      ],
      configPath: agyConfigPath,
    },
    windsurf: {
      id: "windsurf",
      name: "Windsurf",
      category: "ide",
      transportNote: "Streamable HTTP (serverUrl)",
      detectPaths: [path.join(homeDir, ".codeium", "windsurf"), path.join(homeDir, ".codeium", "windsurf", "mcp_config.json")],
      configPath: path.join(homeDir, ".codeium", "windsurf", "mcp_config.json"),
    },
    vscode: {
      id: "vscode",
      name: "VS Code (Copilot)",
      category: "ide",
      transportNote: "Streamable HTTP (servers / type: http)",
      detectPaths: [vscodeUserDir, path.join(vscodeUserDir, "mcp.json")],
      configPath: path.join(vscodeUserDir, "mcp.json"),
    },
    opencode: {
      id: "opencode",
      name: "OpenCode",
      category: "cli",
      transportNote: "Streamable HTTP (type: remote)",
      detectPaths: [openCodeDir, openCodeJson, openCodeJsonc],
      configPath: openCodeConfigPath,
    },
    cline: {
      id: "cline",
      name: "Cline",
      category: "extension",
      transportNote: "Streamable HTTP (type: streamableHttp)",
      detectPaths: [clineModernDir, clineModernConfig, clineLegacyDir, clineLegacyConfig],
      configPath: clineConfigPath,
    },
    "roo-code": {
      id: "roo-code",
      name: "Roo Code",
      category: "extension",
      transportNote: "Streamable HTTP (type: streamableHttp)",
      detectPaths: [rooDir, path.join(rooDir, "settings", "mcp_settings.json")],
      configPath: path.join(rooDir, "settings", "mcp_settings.json"),
    },
  }
}

function buildJsonServerEntry(clientId: Exclude<McpClientId, "codex">, endpoint: string, token: string): Record<string, unknown> {
  const headers = { Authorization: `Bearer ${token}` }
  switch (clientId) {
    case "claude":
    case "vscode":
      return { type: "http", url: endpoint, headers }
    case "cursor":
      return { url: endpoint, headers }
    case "antigravity":
    case "windsurf":
      return { serverUrl: endpoint, headers }
    case "opencode":
      return { type: "remote", url: endpoint, oauth: false, enabled: true, headers }
    case "cline":
    case "roo-code":
      return { type: "streamableHttp", url: endpoint, headers, disabled: false }
  }
}

function previewForClient(clientId: McpClientId, endpoint: string, token: string): string {
  if (clientId === "codex") return renderCodexBlock(endpoint, token)
  const entry = buildJsonServerEntry(clientId, endpoint, token)
  if (clientId === "vscode") {
    return JSON.stringify({ servers: { [SERVER_KEY]: entry } }, null, 2)
  }
  if (clientId === "opencode") {
    return JSON.stringify({ mcp: { servers: { [SERVER_KEY]: entry } } }, null, 2)
  }
  return JSON.stringify({ mcpServers: { [SERVER_KEY]: entry } }, null, 2)
}

function extractEntryFromJson(clientId: Exclude<McpClientId, "codex">, json: Record<string, unknown>): Record<string, unknown> | null {
  if (clientId === "vscode") {
    const servers = isPlainObject(json.servers) ? json.servers : null
    const entry = servers?.[SERVER_KEY]
    return isPlainObject(entry) ? entry : null
  }
  if (clientId === "opencode") {
    const mcp = isPlainObject(json.mcp) ? json.mcp : null
    if (!mcp) return null
    const v2Servers = isPlainObject(mcp.servers) ? mcp.servers : null
    if (v2Servers && isPlainObject(v2Servers[SERVER_KEY])) {
      return v2Servers[SERVER_KEY] as Record<string, unknown>
    }
    if (isPlainObject(mcp[SERVER_KEY])) {
      return mcp[SERVER_KEY] as Record<string, unknown>
    }
    return null
  }
  const servers = isPlainObject(json.mcpServers) ? json.mcpServers : null
  const entry = servers?.[SERVER_KEY]
  return isPlainObject(entry) ? entry : null
}

function extractEntryUrl(clientId: Exclude<McpClientId, "codex">, entry: Record<string, unknown>): string | null {
  if (clientId === "windsurf" || clientId === "antigravity") {
    return typeof entry.serverUrl === "string" ? entry.serverUrl : (typeof entry.url === "string" ? entry.url : null)
  }
  return typeof entry.url === "string" ? entry.url : null
}

export async function inspectMcpClients(config: McpEndpointConfig): Promise<McpClientStatus[]> {
  const targets = await resolveClientTargets(config)
  const expectedAuth = `Bearer ${config.token}`
  const statuses: McpClientStatus[] = []

  for (const id of MCP_CLIENT_IDS) {
    const meta = targets[id]
    let detected = false
    for (const candidate of meta.detectPaths) {
      if (await pathExists(candidate)) {
        detected = true
        break
      }
    }

    let configured = false
    let endpointMatches = false
    let tokenMatches = false

    if (await pathExists(meta.configPath)) {
      try {
        if (id === "codex") {
          const content = await readFile(meta.configPath, "utf-8")
          const parsed = extractCodexEntry(content)
          configured = parsed.url !== null
          endpointMatches = parsed.url === config.mcpEndpoint
          tokenMatches = parsed.authHeader === expectedAuth || parsed.usesEnvToken
        } else {
          const json = await readJsonRecord(meta.configPath)
          const entry = extractEntryFromJson(id, json)
          if (entry) {
            configured = true
            endpointMatches = extractEntryUrl(id, entry) === config.mcpEndpoint
            tokenMatches = extractAuthHeader(entry) === expectedAuth
          }
        }
      } catch {
        configured = false
        endpointMatches = false
        tokenMatches = false
      }
    }

    statuses.push({
      id,
      name: meta.name,
      category: meta.category,
      transportNote: meta.transportNote,
      configPath: meta.configPath,
      detected,
      configured,
      endpointMatches,
      tokenMatches,
      previewSnippet: previewForClient(id, config.mcpEndpoint, config.token),
    })
  }
  return statuses
}

export async function installMcpClientConfig(clientId: McpClientId, config: McpEndpointConfig): Promise<McpInstallResult> {
  const targets = await resolveClientTargets(config)
  const target = targets[clientId]
  try {
    if (clientId === "codex") {
      const existing = await readFile(target.configPath, "utf-8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return ""
        throw error
      })
      const next = upsertTomlSection(existing, CODEX_SECTION_HEADER, renderCodexBlock(config.mcpEndpoint, config.token))
      await atomicWriteUtf8(target.configPath, next)
    } else {
      const existing = await readJsonRecord(target.configPath)
      const entry = buildJsonServerEntry(clientId, config.mcpEndpoint, config.token)
      let nextDoc: Record<string, unknown>

      if (clientId === "vscode") {
        const currentServers = isPlainObject(existing.servers) ? { ...existing.servers } : {}
        currentServers[SERVER_KEY] = entry
        nextDoc = { ...existing, servers: currentServers }
      } else if (clientId === "opencode") {
        const currentMcp = isPlainObject(existing.mcp) ? { ...existing.mcp } : {}
        const hasV2Servers = isPlainObject(currentMcp.servers)
        const hasV1Entries = !hasV2Servers && Object.keys(currentMcp).some((key) => isPlainObject(currentMcp[key]))
        if (hasV1Entries) {
          currentMcp[SERVER_KEY] = entry
        } else {
          const servers = hasV2Servers ? { ...(currentMcp.servers as Record<string, unknown>) } : {}
          servers[SERVER_KEY] = entry
          currentMcp.servers = servers
        }
        nextDoc = { ...existing, mcp: currentMcp }
      } else {
        const currentServers = isPlainObject(existing.mcpServers) ? { ...existing.mcpServers } : {}
        currentServers[SERVER_KEY] = entry
        nextDoc = { ...existing, mcpServers: currentServers }
      }

      await atomicWriteUtf8(target.configPath, `${JSON.stringify(nextDoc, null, 2)}\n`)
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

export async function uninstallMcpClientConfig(clientId: McpClientId, config: McpEndpointConfig): Promise<McpUninstallResult> {
  const targets = await resolveClientTargets(config)
  const target = targets[clientId]
  try {
    if (!(await pathExists(target.configPath))) {
      return { ok: true, clientId, configPath: target.configPath, removed: false, message: `${target.name} 尚未写入配置，无需移除。` }
    }
    if (clientId === "codex") {
      const existing = await readFile(target.configPath, "utf-8")
      const { content, removed } = removeTomlSection(existing, CODEX_SECTION_HEADER)
      if (removed) await atomicWriteUtf8(target.configPath, content)
      return {
        ok: true,
        clientId,
        configPath: target.configPath,
        removed,
        message: removed ? `已从 ${target.name} 移除 FairyGUI Maker MCP 配置。` : `${target.name} 中未发现 FairyGUI Maker 配置。`,
      }
    }

    const existing = await readJsonRecord(target.configPath)
    let removed = false
    const nextDoc: Record<string, unknown> = { ...existing }

    if (clientId === "vscode") {
      if (isPlainObject(existing.servers) && SERVER_KEY in existing.servers) {
        const servers = { ...existing.servers }
        delete servers[SERVER_KEY]
        nextDoc.servers = servers
        removed = true
      }
    } else if (clientId === "opencode") {
      if (isPlainObject(existing.mcp)) {
        const mcp = { ...existing.mcp }
        if (isPlainObject(mcp.servers) && SERVER_KEY in mcp.servers) {
          const servers = { ...(mcp.servers as Record<string, unknown>) }
          delete servers[SERVER_KEY]
          mcp.servers = servers
          removed = true
        }
        if (SERVER_KEY in mcp) {
          delete mcp[SERVER_KEY]
          removed = true
        }
        nextDoc.mcp = mcp
      }
    } else if (isPlainObject(existing.mcpServers) && SERVER_KEY in existing.mcpServers) {
      const servers = { ...existing.mcpServers }
      delete servers[SERVER_KEY]
      nextDoc.mcpServers = servers
      removed = true
    }

    if (removed) {
      await atomicWriteUtf8(target.configPath, `${JSON.stringify(nextDoc, null, 2)}\n`)
    }
    return {
      ok: true,
      clientId,
      configPath: target.configPath,
      removed,
      message: removed ? `已从 ${target.name} 移除 FairyGUI Maker MCP 配置。` : `${target.name} 中未发现 FairyGUI Maker 配置。`,
    }
  } catch (error) {
    return {
      ok: false,
      clientId,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export async function syncConfiguredMcpClients(config: McpEndpointConfig): Promise<McpSyncAllResult> {
  const statuses = await inspectMcpClients(config)
  const stale = statuses.filter((item) => item.configured && (!item.endpointMatches || !item.tokenMatches))
  const updated: McpClientId[] = []
  const failed: Array<{ clientId: McpClientId; error: string }> = []
  for (const client of stale) {
    const res = await installMcpClientConfig(client.id, config)
    if (res.ok) updated.push(client.id)
    else failed.push({ clientId: client.id, error: res.error })
  }
  return {
    updated,
    failed,
    message: failed.length > 0
      ? `已同步 ${updated.length} 个客户端，${failed.length} 个失败。`
      : updated.length > 0
        ? `已将当前端口与令牌同步到 ${updated.length} 个已配置客户端。`
        : "所有已配置客户端均已是最新地址与令牌。",
  }
}

const SKILL_TARGETS: ReadonlyArray<{
  id: AgentSkillTargetId
  name: string
  description: string
  relDir: string[]
  detectRelDir: string[]
}> = [
  {
    id: "agents",
    name: "通用 Agent Skills (~/.agents)",
    description: "被 Codex、OpenCode、Antigravity 等遵循 Agent Skills 标准的客户端共同读取",
    relDir: [".agents", "skills", "use-fairygui-maker"],
    detectRelDir: [".agents"],
  },
  {
    id: "claude",
    name: "Claude Code (~/.claude/skills)",
    description: "Claude Code 全局用户级 Skill 目录",
    relDir: [".claude", "skills", "use-fairygui-maker"],
    detectRelDir: [".claude"],
  },
  {
    id: "codex",
    name: "Codex (~/.codex/skills)",
    description: "OpenAI Codex CLI / Desktop 用户级 Skill 目录",
    relDir: [".codex", "skills", "use-fairygui-maker"],
    detectRelDir: [".codex"],
  },
  {
    id: "antigravity",
    name: "Antigravity (~/.gemini/config/skills)",
    description: "Antigravity App、IDE 与 agy CLI 共享的用户级全局 Skill 目录",
    relDir: [".gemini", "config", "skills", "use-fairygui-maker"],
    detectRelDir: [".gemini", "config"],
  },
  {
    id: "cursor",
    name: "Cursor (~/.cursor/skills)",
    description: "Cursor 全局用户级 Skill 目录",
    relDir: [".cursor", "skills", "use-fairygui-maker"],
    detectRelDir: [".cursor"],
  },
] as const

export async function resolveBundledSkillSourceDir(customSourceDir?: string): Promise<string | null> {
  if (customSourceDir) {
    return (await pathExists(path.join(customSourceDir, "SKILL.md"))) ? customSourceDir : null
  }
  const baseDir = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.resolve(baseDir, "../../.agents/skills/use-fairygui-maker"),
    path.resolve(baseDir, "../.agents/skills/use-fairygui-maker"),
    path.resolve(process.cwd(), ".agents/skills/use-fairygui-maker"),
    ...(typeof process.resourcesPath === "string"
      ? [
        path.resolve(process.resourcesPath, "app.asar/.agents/skills/use-fairygui-maker"),
        path.resolve(process.resourcesPath, "app/.agents/skills/use-fairygui-maker"),
      ]
      : []),
  ]
  for (const candidate of candidates) {
    if (await pathExists(path.join(candidate, "SKILL.md"))) return candidate
  }
  return null
}

export async function inspectAgentSkills(options: AgentSkillInstallOptions = {}): Promise<AgentSkillTargetStatus[]> {
  const homeDir = options.homeDir ?? os.homedir()
  const sourceDir = await resolveBundledSkillSourceDir(options.skillSourceDir)
  const sourceSkillMd = sourceDir ? await readFile(path.join(sourceDir, "SKILL.md"), "utf-8").catch(() => null) : null

  const results: AgentSkillTargetStatus[] = []
  for (const target of SKILL_TARGETS) {
    const targetDir = path.join(homeDir, ...target.relDir)
    const detectDir = path.join(homeDir, ...target.detectRelDir)
    const detected = await pathExists(detectDir)
    const targetSkillPath = path.join(targetDir, "SKILL.md")
    const installedSkillMd = await readFile(targetSkillPath, "utf-8").catch(() => null)
    const installed = installedSkillMd !== null
    const upToDate = Boolean(installed && sourceSkillMd && installedSkillMd.replaceAll("\r\n", "\n") === sourceSkillMd.replaceAll("\r\n", "\n"))
    results.push({
      id: target.id,
      name: target.name,
      description: target.description,
      targetDir,
      detected,
      installed,
      upToDate,
    })
  }
  return results
}

export async function installAgentSkill(targetId: AgentSkillTargetId, options: AgentSkillInstallOptions = {}): Promise<AgentSkillInstallResult> {
  const homeDir = options.homeDir ?? os.homedir()
  const target = SKILL_TARGETS.find((item) => item.id === targetId)
  if (!target) {
    return { ok: false, targetId, error: `未知的 Skill 目标：${targetId}` }
  }
  const sourceDir = await resolveBundledSkillSourceDir(options.skillSourceDir)
  if (!sourceDir) {
    return { ok: false, targetId, error: "未找到内置的 use-fairygui-maker Skill 源文件。" }
  }
  const targetDir = path.join(homeDir, ...target.relDir)
  try {
    await mkdir(path.dirname(targetDir), { recursive: true })
    await rm(targetDir, { recursive: true, force: true })
    await cp(sourceDir, targetDir, { recursive: true, force: true })
    return {
      ok: true,
      targetId,
      targetDir,
      message: `已将 FairyGUI Maker Skill 安装到 ${target.name}（${targetDir}）。`,
    }
  } catch (error) {
    return {
      ok: false,
      targetId,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
