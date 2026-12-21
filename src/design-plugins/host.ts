import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { randomUUID } from "node:crypto"
import path from "node:path"
import readline from "node:readline"

import {
  DesignPluginError,
  designPluginExtractOptionsSchema,
  designPluginExtractResultSchema,
  designPluginExtractSelectionSchema,
  designPluginHealthResultSchema,
  designPluginInspectResultSchema,
  designPluginProgressEventSchema,
  type DesignPluginExtractOptions,
  type DesignPluginExtractResult,
  type DesignPluginExtractSelection,
  type DesignPluginHealthResult,
  type DesignPluginInspectResult,
  type DesignPluginProgressEvent,
  type DesignPluginRequestMessage,
  type DesignPluginSource,
} from "./protocol"
import type { DesignPluginRegistry, RegisteredDesignPlugin } from "./registry"

const SAFE_ENV_KEYS = [
  "PATH",
  "Path",
  "PATHEXT",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "COMSPEC",
  "ComSpec",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "LANG",
  "LC_ALL",
  "NODE_ENV",
  "TZ",
] as const

const MAX_STDERR_BYTES = 16_384
const MAX_LINE_BYTES = 16 * 1024 * 1024

export type DesignPluginSecretResolver = (keys: string[]) => Promise<Record<string, string>> | Record<string, string>

export function buildMinimalPluginEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of SAFE_ENV_KEYS) {
    const value = process.env[key]
    if (typeof value === "string") env[key] = value
  }
  if (process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = "1"
  }
  return env
}

function buildSpawnArgs(plugin: RegisteredDesignPlugin): string[] {
  if (plugin.isTsSourceEntry) {
    return ["--import", "tsx", plugin.entryPath]
  }
  return [plugin.entryPath]
}

function terminateChild(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode !== null || child.killed) return
  try {
    child.kill("SIGTERM")
  } catch {
    return
  }
  const hardKill = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL")
      } catch {
        // Ignore already-exited process.
      }
    }
  }, 1_500)
  hardKill.unref()
}

export class DesignPluginHost {
  private readonly activeChildren = new Set<ChildProcessWithoutNullStreams>()

  constructor(
    private readonly registry: DesignPluginRegistry,
    private readonly resolveSecrets?: DesignPluginSecretResolver,
  ) {}

  private async getScopedSecrets(plugin: RegisteredDesignPlugin): Promise<Record<string, string>> {
    if (!this.resolveSecrets || plugin.manifest.requiredSecrets.length === 0) return {}
    const resolved = await this.resolveSecrets([...plugin.manifest.requiredSecrets])
    const allowed = new Set(plugin.manifest.requiredSecrets)
    const scoped: Record<string, string> = {}
    for (const [k, v] of Object.entries(resolved)) {
      if (allowed.has(k) && typeof v === "string" && v.length > 0) {
        scoped[k] = v
      }
    }
    return scoped
  }

  private runOneShot<TResult>(
    plugin: RegisteredDesignPlugin,
    request: DesignPluginRequestMessage,
    options: {
      timeoutMs: number
      signal?: AbortSignal
      onProgress?: (event: DesignPluginProgressEvent) => void
    },
    parseResult: (raw: unknown) => TResult,
  ): Promise<TResult> {
    return new Promise<TResult>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new DesignPluginError("CANCELLED", "插件任务已取消。"))
        return
      }

      const child = spawn(process.execPath, buildSpawnArgs(plugin), {
        cwd: plugin.pluginDir,
        stdio: ["pipe", "pipe", "pipe"],
        env: buildMinimalPluginEnv(),
        windowsHide: true,
      })
      this.activeChildren.add(child)

      let settled = false
      let stderrTail = ""
      let lineBytes = 0

      const cleanup = () => {
        clearTimeout(timer)
        options.signal?.removeEventListener("abort", onAbort)
        rl.close()
        try {
          child.stdin.end()
        } catch {
          // Ignore closed pipe.
        }
        this.activeChildren.delete(child)
        terminateChild(child)
      }

      const fail = (error: DesignPluginError) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }

      const succeed = (result: TResult) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(result)
      }

      const onAbort = () => {
        try {
          child.stdin.write(`${JSON.stringify({
            requestId: `cancel_${randomUUID()}`,
            method: "plugin.cancel",
            params: { targetRequestId: request.requestId },
          })}\n`)
        } catch {
          // Ignore closed pipe.
        }
        fail(new DesignPluginError("CANCELLED", "设计源解析任务已取消。"))
      }
      options.signal?.addEventListener("abort", onAbort, { once: true })

      const timer = setTimeout(() => {
        fail(new DesignPluginError("TIMEOUT", `插件 ${plugin.manifest.id} 执行超时（>${options.timeoutMs}ms），已隔离中止。`))
      }, options.timeoutMs)
      timer.unref()

      child.stderr.setEncoding("utf-8")
      child.stderr.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-MAX_STDERR_BYTES)
      })

      child.once("error", (err) => {
        fail(new DesignPluginError("PLUGIN_CRASHED", `无法启动插件进程 ${plugin.manifest.id}：${err.message}`))
      })

      child.once("exit", (code, signal) => {
        if (settled) return
        const detail = stderrTail.trim() ? `：${stderrTail.trim().slice(-400)}` : ""
        fail(new DesignPluginError(
          "PLUGIN_CRASHED",
          `插件 ${plugin.manifest.id} 异常退出（code=${code ?? "null"}, signal=${signal ?? "none"}）${detail}`,
        ))
      })

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
      rl.on("line", (line) => {
        lineBytes += Buffer.byteLength(line, "utf-8")
        if (lineBytes > MAX_LINE_BYTES) {
          fail(new DesignPluginError("BUDGET_EXCEEDED", `插件 ${plugin.manifest.id} 输出超过协议内存预算。`))
          return
        }
        const trimmed = line.trim()
        if (!trimmed) return
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>
        } catch {
          return
        }

        if (msg.event === "plugin.progress") {
          const parsedProgress = designPluginProgressEventSchema.safeParse(msg)
          if (parsedProgress.success && parsedProgress.data.requestId === request.requestId) {
            options.onProgress?.(parsedProgress.data)
          }
          return
        }

        if (msg.requestId !== request.requestId) return
        if (msg.ok === false) {
          const errObj = (msg.error && typeof msg.error === "object" ? msg.error : {}) as { code?: string; message?: string }
          const code = (errObj.code as DesignPluginError["code"]) ?? "DECODE_FAILED"
          fail(new DesignPluginError(code, errObj.message ?? "插件返回未知错误"))
          return
        }
        if (msg.ok === true) {
          try {
            const validated = parseResult(msg.result)
            succeed(validated)
          } catch (error) {
            fail(new DesignPluginError(
              "INVALID_OUTPUT",
              `插件 ${plugin.manifest.id} 返回结构不符合协议：${error instanceof Error ? error.message : String(error)}`,
            ))
          }
        }
      })

      try {
        child.stdin.write(`${JSON.stringify(request)}\n`)
      } catch (error) {
        fail(new DesignPluginError("PLUGIN_CRASHED", `向插件进程写入请求失败：${error instanceof Error ? error.message : String(error)}`))
      }
    })
  }

  async health(pluginId: string, timeoutMs = 10_000): Promise<DesignPluginHealthResult> {
    const plugin = this.registry.get(pluginId)
    if (!plugin) throw new DesignPluginError("UNSUPPORTED_SOURCE", `未找到设计源插件：${pluginId}`)
    return this.runOneShot(
      plugin,
      { requestId: `req_${randomUUID()}`, method: "plugin.health", params: {} },
      { timeoutMs },
      (raw) => designPluginHealthResultSchema.parse(raw),
    )
  }

  async inspect(input: {
    source: DesignPluginSource
    previewDir: string
    pluginId?: string
    timeoutMs?: number
    signal?: AbortSignal
    onProgress?: (event: DesignPluginProgressEvent) => void
  }): Promise<{ plugin: RegisteredDesignPlugin; result: DesignPluginInspectResult }> {
    const plugin = this.registry.resolveForSource(input.source, input.pluginId)
    if (!plugin) {
      const label = input.source.kind === "file" ? path.extname(input.source.path) || input.source.path : input.source.url
      throw new DesignPluginError("UNSUPPORTED_SOURCE", `没有已启用的设计源插件支持该输入：${label}`)
    }
    const secrets = await this.getScopedSecrets(plugin)
    const result = await this.runOneShot(
      plugin,
      {
        requestId: `req_${randomUUID()}`,
        method: "plugin.inspect",
        params: { source: input.source, previewDir: input.previewDir, secrets },
      },
      {
        timeoutMs: input.timeoutMs ?? plugin.manifest.limits.inspectTimeoutMs,
        signal: input.signal,
        onProgress: input.onProgress,
      },
      (raw) => designPluginInspectResultSchema.parse(raw),
    )
    return { plugin, result }
  }

  async extract(input: {
    handoffId: string
    source: DesignPluginSource
    outDir: string
    selection: DesignPluginExtractSelection
    options?: Partial<DesignPluginExtractOptions>
    pluginId?: string
    timeoutMs?: number
    signal?: AbortSignal
    onProgress?: (event: DesignPluginProgressEvent) => void
  }): Promise<{ plugin: RegisteredDesignPlugin; result: DesignPluginExtractResult }> {
    const plugin = this.registry.resolveForSource(input.source, input.pluginId)
    if (!plugin) {
      const label = input.source.kind === "file" ? path.extname(input.source.path) || input.source.path : input.source.url
      throw new DesignPluginError("UNSUPPORTED_SOURCE", `没有已启用的设计源插件支持该输入：${label}`)
    }
    const selection = designPluginExtractSelectionSchema.parse(input.selection)
    const options = designPluginExtractOptionsSchema.parse(input.options ?? {})
    const secrets = await this.getScopedSecrets(plugin)
    const result = await this.runOneShot(
      plugin,
      {
        requestId: `req_${randomUUID()}`,
        method: "plugin.extract",
        params: {
          handoffId: input.handoffId,
          source: input.source,
          outDir: input.outDir,
          selection,
          options,
          secrets,
        },
      },
      {
        timeoutMs: input.timeoutMs ?? plugin.manifest.limits.extractTimeoutMs,
        signal: input.signal,
        onProgress: input.onProgress,
      },
      (raw) => designPluginExtractResultSchema.parse(raw),
    )
    return { plugin, result }
  }

  close(): void {
    for (const child of this.activeChildren) {
      terminateChild(child)
    }
    this.activeChildren.clear()
  }
}
