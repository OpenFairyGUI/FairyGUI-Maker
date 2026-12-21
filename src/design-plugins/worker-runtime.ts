import readline from "node:readline"

import {
  DesignPluginError,
  designPluginExtractOptionsSchema,
  designPluginExtractSelectionSchema,
  designPluginSourceSchema,
  type DesignPluginExtractOptions,
  type DesignPluginExtractResult,
  type DesignPluginExtractSelection,
  type DesignPluginHealthResult,
  type DesignPluginInspectResult,
  type DesignPluginProgressEvent,
  type DesignPluginResponseMessage,
  type DesignPluginSource,
} from "./protocol"

export type DesignPluginWorkerContext = {
  requestId: string
  signal: AbortSignal
  reportProgress: (event: Omit<DesignPluginProgressEvent, "event" | "requestId">) => void
}

export type DesignPluginWorkerHandlers = {
  health: () => Promise<DesignPluginHealthResult> | DesignPluginHealthResult
  inspect: (
    params: {
      source: DesignPluginSource
      previewDir: string
      secrets: Record<string, string>
    },
    ctx: DesignPluginWorkerContext,
  ) => Promise<DesignPluginInspectResult>
  extract: (
    params: {
      handoffId: string
      source: DesignPluginSource
      outDir: string
      selection: DesignPluginExtractSelection
      options: DesignPluginExtractOptions
      secrets: Record<string, string>
    },
    ctx: DesignPluginWorkerContext,
  ) => Promise<DesignPluginExtractResult>
}

function writeLine(payload: DesignPluginResponseMessage | DesignPluginProgressEvent) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

function asPluginError(error: unknown): { code: DesignPluginError["code"]; message: string } {
  if (error instanceof DesignPluginError) {
    return { code: error.code, message: error.message }
  }
  const message = error instanceof Error ? error.message : String(error)
  if (/abort|cancel/i.test(message)) {
    return { code: "CANCELLED", message }
  }
  return { code: "DECODE_FAILED", message }
}

/**
 * Shared NDJSON over stdio runner for DesignSourcePlugin v1 child processes.
 */
export function runDesignPluginWorker(handlers: DesignPluginWorkerHandlers): void {
  const controllers = new Map<string, AbortController>()
  let stdinClosed = false
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

  const maybeExit = () => {
    if (stdinClosed && controllers.size === 0) {
      process.exit(0)
    }
  }

  rl.on("line", (rawLine) => {
    const trimmed = rawLine.trim()
    if (!trimmed) return
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      writeLine({
        requestId: "unknown",
        ok: false,
        error: { code: "INVALID_REQUEST", message: "Malformed JSON request line" },
      })
      return
    }

    const requestId = typeof parsed.requestId === "string" && parsed.requestId ? parsed.requestId : "unknown"
    const method = typeof parsed.method === "string" ? parsed.method : ""
    const params = (parsed.params && typeof parsed.params === "object" ? parsed.params : {}) as Record<string, unknown>

    if (method === "plugin.cancel") {
      const targetId = typeof params.targetRequestId === "string" ? params.targetRequestId : ""
      controllers.get(targetId)?.abort(new DesignPluginError("CANCELLED", "Cancelled by host"))
      writeLine({ requestId, ok: true, result: { cancelled: Boolean(targetId && controllers.has(targetId)) } })
      return
    }

    const controller = new AbortController()
    controllers.set(requestId, controller)
    const ctx: DesignPluginWorkerContext = {
      requestId,
      signal: controller.signal,
      reportProgress(progress) {
        if (!controller.signal.aborted) {
          writeLine({ event: "plugin.progress", requestId, ...progress })
        }
      },
    }

    void (async () => {
      try {
        if (method === "plugin.health") {
          const result = await handlers.health()
          writeLine({ requestId, ok: true, result })
          return
        }
        if (method === "plugin.inspect") {
          const source = designPluginSourceSchema.parse(params.source)
          const previewDir = typeof params.previewDir === "string" && params.previewDir ? params.previewDir : ""
          if (!previewDir) throw new DesignPluginError("INVALID_REQUEST", "previewDir is required")
          const secrets = (params.secrets && typeof params.secrets === "object" ? params.secrets : {}) as Record<string, string>
          const result = await handlers.inspect({ source, previewDir, secrets }, ctx)
          writeLine({ requestId, ok: true, result })
          return
        }
        if (method === "plugin.extract") {
          const handoffId = typeof params.handoffId === "string" && params.handoffId ? params.handoffId : ""
          if (!handoffId) throw new DesignPluginError("INVALID_REQUEST", "handoffId is required")
          const source = designPluginSourceSchema.parse(params.source)
          const outDir = typeof params.outDir === "string" && params.outDir ? params.outDir : ""
          if (!outDir) throw new DesignPluginError("INVALID_REQUEST", "outDir is required")
          const selection = designPluginExtractSelectionSchema.parse(params.selection)
          const options = designPluginExtractOptionsSchema.parse(params.options ?? {})
          const secrets = (params.secrets && typeof params.secrets === "object" ? params.secrets : {}) as Record<string, string>
          const result = await handlers.extract({ handoffId, source, outDir, selection, options, secrets }, ctx)
          writeLine({ requestId, ok: true, result })
          return
        }
        throw new DesignPluginError("INVALID_REQUEST", `Unsupported plugin method: ${method}`)
      } catch (error) {
        writeLine({ requestId, ok: false, error: asPluginError(error) })
      } finally {
        controllers.delete(requestId)
        maybeExit()
      }
    })()
  })

  rl.on("close", () => {
    stdinClosed = true
    maybeExit()
  })
}
