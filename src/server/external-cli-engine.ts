import { spawn, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"

import type {
  AgentEngine,
  AgentEventSink,
  AgentToolStep,
  ChatMessage,
  ChatThread,
  ChatTurnInput,
  DesktopAgentService,
} from "./agent-runner"

export type ExternalCliEngineId = "claude-cli" | "codex-cli"

export type ExternalCliEngineStatus = {
  id: ExternalCliEngineId
  name: string
  command: string
  available: boolean
  version?: string
  note: string
}

export type ExternalCliSpawnRequest = {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  stdinText?: string
}

export type ExternalCliSpawnedProcess = {
  stdout: AsyncIterable<string>
  stderr: AsyncIterable<string>
  waitExit: () => Promise<number | null>
  kill: () => void
}

export type ExternalCliSpawner = (request: ExternalCliSpawnRequest) => ExternalCliSpawnedProcess

function defaultSpawner(request: ExternalCliSpawnRequest): ExternalCliSpawnedProcess {
  const child = spawn(request.command, request.args, {
    cwd: request.cwd,
    env: request.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: process.platform === "win32",
    windowsHide: true,
  })
  if (request.stdinText !== undefined && child.stdin) {
    child.stdin.write(request.stdinText, "utf-8")
    child.stdin.end()
  } else {
    child.stdin?.end()
  }
  const toLineStream = (stream: NodeJS.ReadableStream | null): AsyncIterable<string> => ({
    async *[Symbol.asyncIterator]() {
      if (!stream) return
      let buffer = ""
      for await (const chunk of stream) {
        buffer += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8")
        let idx = buffer.indexOf("\n")
        while (idx !== -1) {
          yield buffer.slice(0, idx)
          buffer = buffer.slice(idx + 1)
          idx = buffer.indexOf("\n")
        }
      }
      if (buffer.trim()) yield buffer
    },
  })
  const exitPromise = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(-1))
    child.once("close", (code) => resolve(code))
  })
  return {
    stdout: toLineStream(child.stdout),
    stderr: toLineStream(child.stderr),
    waitExit: () => exitPromise,
    kill: () => {
      try {
        child.kill("SIGTERM")
      } catch {
        // Ignore already-exited child.
      }
    },
  }
}

function probeCliCommand(command: string): { available: boolean; version?: string } {
  try {
    const res = spawnSync(command, ["--version"], {
      encoding: "utf-8",
      timeout: 2_500,
      shell: process.platform === "win32",
      windowsHide: true,
    })
    if (res.status === 0) {
      const firstLine = String(res.stdout || res.stderr || "").trim().split(/\r?\n/)[0]?.trim()
      return { available: true, version: firstLine || undefined }
    }
    return { available: false }
  } catch {
    return { available: false }
  }
}

export function detectExternalCliEngines(): ExternalCliEngineStatus[] {
  const claude = probeCliCommand("claude")
  const codex = probeCliCommand("codex")
  return [
    {
      id: "claude-cli",
      name: "Claude Code CLI",
      command: "claude",
      available: claude.available,
      version: claude.version,
      note: "复用本机 Claude Code 订阅与配置，直连 FairyGUI Maker 本地 MCP",
    },
    {
      id: "codex-cli",
      name: "Codex CLI",
      command: "codex",
      available: codex.available,
      version: codex.version,
      note: "复用本机 OpenAI Codex CLI，直连 FairyGUI Maker 本地 MCP",
    },
  ]
}

function buildExternalCliPrompt(input: ChatTurnInput): string {
  const pkgList = input.packages.map((pkg) => `- ${pkg.name} (packageId: ${pkg.id}, components: ${pkg.componentCount})`).join("\n")
  const contextLine = input.contextRef
    ? `当前画布聚焦：${input.contextRef.packageName}(${input.contextRef.packageId})/${input.contextRef.componentName}(${input.contextRef.componentId})${input.contextRef.nodeId ? ` -> 节点 ${input.contextRef.nodeName ?? input.contextRef.nodeId} (id=${input.contextRef.nodeId}, type=${input.contextRef.nodeType ?? "GObject"})` : ""}`
    : "尚未聚焦具体节点"
  return [
    "你正在作为 FairyGUI Maker 桌面端的外部 CLI 引擎协助修改当前已打开的 FairyGUI 工程。",
    "请严格通过名为 `fairygui-maker` 的 MCP 工具操作工程，禁止绕过 MCP 直接手改 `.fairy` / XML 文件。",
    `已打开工程上下文：sessionId=${input.sessionId}, projectId=${input.projectId}, revision=${input.revision}`,
    `工程包列表：\n${pkgList || "- （空）"}`,
    contextLine,
    "修改后请调用 open_session_preview 和 render_component_preview 刷新桌面端画布；除非用户明确要求保存，否则保持未保存草稿。",
    ...(input.uiSpecMarkdown?.trim() ? ["", input.uiSpecMarkdown.trim()] : []),
    "",
    "用户需求：",
    input.prompt,
  ].join("\n")
}

/**
 * Parses NDJSON output emitted by Claude Code CLI (`--output-format stream-json`) or Codex CLI (`exec --json`),
 * normalizing text deltas & tool steps into Maker's unified AgentStreamEvent format.
 */
export function parseExternalCliLine(line: string): {
  textDelta?: string
  step?: { id: string; toolName: string; label: string; status: AgentToolStep["status"]; summary?: string }
  finalText?: string
  mutatedSession?: boolean
} {
  const trimmed = line.trim()
  if (!trimmed) return {}
  if (!trimmed.startsWith("{")) {
    return { textDelta: `${trimmed}\n` }
  }
  try {
    const obj = JSON.parse(trimmed) as Record<string, any>
    // Claude Code stream-json format
    if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
      let text = ""
      for (const block of obj.message.content) {
        if (block?.type === "text" && typeof block.text === "string") text += block.text
        if (block?.type === "tool_use" && typeof block.name === "string") {
          const mutated = block.name.includes("apply_transaction") || block.name.includes("save_session")
          return {
            ...(text ? { textDelta: text } : {}),
            step: {
              id: String(block.id ?? `cli_${randomUUID()}`),
              toolName: block.name,
              label: `外部 CLI 调用 ${block.name}`,
              status: "running",
              summary: block.input ? JSON.stringify(block.input).slice(0, 180) : "",
            },
            mutatedSession: mutated,
          }
        }
      }
      if (text) return { textDelta: text }
    }
    if (obj.type === "content_block_delta" && typeof obj.delta?.text === "string") {
      return { textDelta: obj.delta.text }
    }
    if (obj.type === "result" && typeof obj.result === "string") {
      return { finalText: obj.result }
    }
    // Codex CLI `--json` events
    if (obj.type === "item.completed" && obj.item) {
      if (obj.item.type === "agent_message" && typeof obj.item.text === "string") {
        return { textDelta: obj.item.text }
      }
      if (obj.item.type === "mcp_tool_call" || obj.item.type === "tool_call") {
        const name = String(obj.item.tool ?? obj.item.name ?? "mcp_tool")
        return {
          step: {
            id: String(obj.item.id ?? `cli_${randomUUID()}`),
            toolName: name,
            label: `外部 CLI 调用 ${name}`,
            status: obj.item.error ? "error" : "done",
            summary: typeof obj.item.result === "string" ? obj.item.result.slice(0, 180) : "",
          },
          mutatedSession: name.includes("apply_transaction") || name.includes("save_session"),
        }
      }
    }
    if (obj.type === "message" && typeof obj.text === "string") {
      return { textDelta: obj.text }
    }
  } catch {
    return { textDelta: `${trimmed}\n` }
  }
  return {}
}

export class ExternalCliAgentEngine implements AgentEngine {
  readonly id: ExternalCliEngineId
  readonly kind = "external-cli" as const
  private readonly activeProcs = new Map<string, () => void>()

  constructor(
    engineId: ExternalCliEngineId,
    private readonly deps: {
      dataDir: string
      getMcpEndpoint: () => { url: string; token: string }
      threadStore: Pick<DesktopAgentService, "getThread" | "saveThreadExternal">
      createCheckpoint?: (input: {
        projectPath: string
        sessionId: string
        threadId: string
        turnMessageId: string
        label: string
      }) => Promise<{ checkpointId: string; beforeRevision: number } | null>
      getCurrentRevision?: (sessionId: string) => number | null
      spawner?: ExternalCliSpawner
    },
  ) {
    this.id = engineId
  }

  abortTurn(threadId: string) {
    const killer = this.activeProcs.get(threadId)
    if (killer) {
      killer()
      this.activeProcs.delete(threadId)
    }
  }

  async runTurn(input: ChatTurnInput, sink: AgentEventSink, externalSignal?: AbortSignal): Promise<ChatThread> {
    const threadId = input.threadId || `thread_${randomUUID()}`
    const existing = input.threadId ? await this.deps.threadStore.getThread(input.projectPath, input.threadId) : null
    const now = new Date().toISOString()

    const userMessage: ChatMessage = {
      id: `msg_${randomUUID()}`,
      role: "user",
      text: input.prompt,
      createdAt: now,
      contextRef: input.contextRef ?? null,
    }
    const assistantMessage: ChatMessage = {
      id: `msg_${randomUUID()}`,
      role: "assistant",
      text: "",
      createdAt: new Date().toISOString(),
      steps: [],
      engineId: this.id,
    }

    const thread: ChatThread = existing
      ? {
        ...existing,
        updatedAt: now,
        messages: [...existing.messages, userMessage],
        messageCount: existing.messages.length + 1,
      }
      : {
        threadId,
        projectPath: path.resolve(input.projectPath),
        title: input.prompt.trim().slice(0, 42) || "外部 CLI 协作会话",
        updatedAt: now,
        messageCount: 1,
        messages: [userMessage],
      }

    await this.deps.threadStore.saveThreadExternal(thread)
    const checkpoint = await this.deps.createCheckpoint?.({
      projectPath: input.projectPath,
      sessionId: input.sessionId,
      threadId,
      turnMessageId: assistantMessage.id,
      label: input.prompt.trim().slice(0, 60),
    }).catch(() => null)

    sink({ type: "turn-start", threadId, assistantMessageId: assistantMessage.id })

    const mcp = this.deps.getMcpEndpoint()
    const tempDir = path.join(this.deps.dataDir, "external-cli-tmp")
    await mkdir(tempDir, { recursive: true })
    const mcpConfigPath = path.join(tempDir, `mcp-${randomUUID()}.json`)
    const promptText = buildExternalCliPrompt(input)
    let stderrText = ""
    let aborted = false

    try {
      const command = this.id === "claude-cli" ? "claude" : "codex"
      let args: string[]
      if (this.id === "claude-cli") {
        const mcpConfig = {
          mcpServers: {
            "fairygui-maker": {
              type: "http",
              url: mcp.url,
              headers: { Authorization: `Bearer ${mcp.token}` },
            },
          },
        }
        await writeFile(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), { encoding: "utf-8", mode: 0o600 })
        args = ["-p", "--output-format", "stream-json", "--verbose", "--mcp-config", mcpConfigPath]
      } else {
        args = [
          "exec",
          "--json",
          "-c",
          `mcp_servers.fairygui_maker.url="${mcp.url}"`,
          "-c",
          `mcp_servers.fairygui_maker.http_headers.Authorization="Bearer ${mcp.token}"`,
          "-",
        ]
      }

      const spawner = this.deps.spawner ?? defaultSpawner
      const proc = spawner({
        command,
        args,
        cwd: input.projectPath,
        env: { ...process.env },
        stdinText: promptText,
      })

      const killProc = () => {
        aborted = true
        proc.kill()
      }
      this.activeProcs.set(threadId, killProc)
      if (externalSignal) {
        if (externalSignal.aborted) killProc()
        else externalSignal.addEventListener("abort", killProc, { once: true })
      }

      const stderrTask = (async () => {
        for await (const line of proc.stderr) {
          if (stderrText.length < 2000) stderrText += `${line}\n`
        }
      })()

      let fallbackFinalText = ""
      for await (const line of proc.stdout) {
        const parsed = parseExternalCliLine(line)
        if (parsed.textDelta) {
          assistantMessage.text += parsed.textDelta
          sink({ type: "text-delta", threadId, messageId: assistantMessage.id, delta: parsed.textDelta })
        }
        if (parsed.finalText) {
          fallbackFinalText = parsed.finalText
        }
        if (parsed.step) {
          const step: AgentToolStep = {
            id: parsed.step.id,
            toolName: parsed.step.toolName,
            label: parsed.step.label,
            status: parsed.step.status,
            inputSummary: parsed.step.summary ?? "",
          }
          const idx = assistantMessage.steps!.findIndex((s) => s.id === step.id)
          if (idx === -1) assistantMessage.steps!.push(step)
          else assistantMessage.steps![idx] = step
          sink({ type: "step-update", threadId, messageId: assistantMessage.id, step })
        }
        if (parsed.mutatedSession) {
          sink({ type: "canvas-sync", threadId, sync: { kind: "session-updated", projectId: input.projectId } })
        }
      }

      await stderrTask
      const exitCode = await proc.waitExit()
      if (!assistantMessage.text.trim() && fallbackFinalText) {
        assistantMessage.text = fallbackFinalText
        sink({ type: "text-delta", threadId, messageId: assistantMessage.id, delta: fallbackFinalText })
      }

      if (aborted) {
        throw new Error("用户已停止外部 CLI 执行。")
      }
      if (exitCode !== 0 && !assistantMessage.text.trim()) {
        throw new Error(`外部 CLI (${command}) 退出码 ${exitCode}${stderrText.trim() ? `：${stderrText.trim()}` : ""}`)
      }

      const afterRev = this.deps.getCurrentRevision?.(input.sessionId)
      if (checkpoint && afterRev !== null && afterRev !== undefined && afterRev > checkpoint.beforeRevision) {
        assistantMessage.checkpointId = checkpoint.checkpointId
        sink({ type: "canvas-sync", threadId, sync: { kind: "session-updated", projectId: input.projectId, revision: afterRev } })
      }

      thread.messages.push(assistantMessage)
      thread.messageCount = thread.messages.length
      thread.updatedAt = new Date().toISOString()
      await this.deps.threadStore.saveThreadExternal(thread)
      sink({ type: "turn-done", threadId, message: assistantMessage })
      return thread
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      assistantMessage.error = message
      if (!assistantMessage.text.trim()) {
        assistantMessage.text = aborted ? "已停止本次外部 CLI 执行。" : `外部 CLI 执行失败：${message}`
      }
      const afterRev = this.deps.getCurrentRevision?.(input.sessionId)
      if (checkpoint && afterRev !== null && afterRev !== undefined && afterRev > checkpoint.beforeRevision) {
        assistantMessage.checkpointId = checkpoint.checkpointId
      }
      thread.messages.push(assistantMessage)
      thread.messageCount = thread.messages.length
      thread.updatedAt = new Date().toISOString()
      await this.deps.threadStore.saveThreadExternal(thread)
      sink({ type: "turn-error", threadId, messageId: assistantMessage.id, error: message })
      return thread
    } finally {
      this.activeProcs.delete(threadId)
      await rm(mcpConfigPath, { force: true }).catch(() => undefined)
    }
  }
}
