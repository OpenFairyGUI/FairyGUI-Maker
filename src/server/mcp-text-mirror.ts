import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

const BACKEND_TOOL_PREFIX = "openfairygui_backend_"
const PLACEHOLDER_TEXT = "Result available in structuredContent.backendResult."
const MAX_MIRRORED_TEXT_CHARS = 512_000
const LARGE_STRING_LEAF_LIMIT = 8_192

type TextContentBlock = { type: "text"; text: string }
type AnyContentBlock = TextContentBlock | { type: string; [key: string]: unknown }

export type McpToolCallResultLike = {
  content?: AnyContentBlock[]
  structuredContent?: Record<string, unknown>
  isError?: boolean
  [key: string]: unknown
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function redactOversizedStrings(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    if (value.length <= LARGE_STRING_LEAF_LIMIT) return value
    return `[omitted ${value.length} chars; full value in structuredContent.backendResult]`
  }
  if (depth > 16 || value === null || typeof value !== "object") return value
  if (Array.isArray(value)) {
    return value.map((item) => redactOversizedStrings(item, depth + 1))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    out[k] = redactOversizedStrings(v, depth + 1)
  }
  return out
}

function serializeBackendResultForText(backendResult: unknown): string {
  const full = JSON.stringify(backendResult)
  if (full.length <= MAX_MIRRORED_TEXT_CHARS) {
    return full
  }
  const redacted = JSON.stringify(redactOversizedStrings(backendResult))
  if (redacted.length <= MAX_MIRRORED_TEXT_CHARS) {
    return redacted
  }
  const record = isPlainRecord(backendResult) ? backendResult : null
  return JSON.stringify({
    ...(record && typeof record.ok === "boolean" ? { ok: record.ok } : {}),
    ...(record && record.error !== undefined ? { error: record.error } : {}),
    ...(record && record.meta !== undefined ? { meta: record.meta } : {}),
    truncated: true,
    originalChars: full.length,
    preview: redacted.slice(0, 200_000),
    note: "Truncated for text channel; full payload is available in structuredContent.backendResult.",
  })
}

function shouldMirrorBackendText(result: McpToolCallResultLike): boolean {
  if (!isPlainRecord(result.structuredContent) || result.structuredContent.backendResult === undefined) {
    return false
  }
  const content = Array.isArray(result.content) ? result.content : []
  const textBlocks = content.filter((item): item is TextContentBlock => item?.type === "text" && typeof item.text === "string")
  if (textBlocks.length === 0) return true
  const combined = textBlocks.map((b) => b.text.trim()).join("\n").trim()
  if (!combined || combined === PLACEHOLDER_TEXT) return true
  if (result.isError && combined.includes("\"fullResult\":\"structuredContent.backendResult\"")) {
    return true
  }
  return false
}

/**
 * Mirrors `@openfairygui/mcp`'s `structuredContent.backendResult` into `content[].text`
 * so MCP clients that only pass `content[].text` to the model (such as Antigravity CLI,
 * Cursor, Windsurf, Cline, and built-in BYOK agents) receive the actual JSON payload and
 * full error diagnostics while `structuredContent` stays intact for schema validation.
 */
export function mirrorBackendToolResult<T>(rawResult: T): T {
  if (!isPlainRecord(rawResult)) return rawResult
  const result = rawResult as McpToolCallResultLike
  if (!shouldMirrorBackendText(result)) return rawResult

  const mirroredText = serializeBackendResultForText(result.structuredContent!.backendResult)
  const nonTextBlocks = (Array.isArray(result.content) ? result.content : []).filter((item) => item?.type !== "text")
  return {
    ...result,
    content: [{ type: "text", text: mirroredText }, ...nonTextBlocks],
  } as T
}

type InternalRegisteredTool = {
  handler?: unknown
}

const WRAPPED_HANDLER = Symbol("fairyguiMakerTextMirroredHandler")

/**
 * Wraps every `openfairygui_backend_*` tool handler registered on `server` so its JSON
 * payload is mirrored into `content[].text` alongside `structuredContent.backendResult`.
 */
export function wrapBackendToolsForTextMirroring(server: McpServer): number {
  const registry = (server as unknown as { _registeredTools?: Record<string, InternalRegisteredTool> })._registeredTools
  if (!registry || typeof registry !== "object") return 0

  let wrappedCount = 0
  for (const [name, tool] of Object.entries(registry)) {
    if (!name.startsWith(BACKEND_TOOL_PREFIX)) continue
    if (!tool || typeof tool.handler !== "function") continue
    const original = tool.handler as ((...args: unknown[]) => unknown) & { [WRAPPED_HANDLER]?: boolean }
    if (original[WRAPPED_HANDLER]) continue

    const wrapped = async (...args: unknown[]) => {
      const result = await original(...args)
      return mirrorBackendToolResult(result)
    }
    ;(wrapped as unknown as { [WRAPPED_HANDLER]?: boolean })[WRAPPED_HANDLER] = true
    tool.handler = wrapped
    wrappedCount += 1
  }
  return wrappedCount
}

const CLIENT_METADATA_ARG_KEYS = ["toolSummary"] as const
const WRAPPED_VALIDATE_INPUT = Symbol("fairyguiMakerStrippedClientMetadataInput")

function extractDeclaredInputKeys(tool: unknown): ReadonlySet<string> | undefined {
  if (!isPlainRecord(tool)) return undefined
  const schema = tool.inputSchema
  if (!isPlainRecord(schema)) return undefined
  const shape = isPlainRecord(schema.shape) ? schema.shape : null
  if (!shape) return undefined
  return new Set(Object.keys(shape))
}

/**
 * Removes host-injected metadata keys (such as Antigravity's `toolSummary` when forwarded
 * inside lazy `call_mcp_tool` Arguments) unless explicitly declared by the tool's schema.
 */
export function stripClientMetadataToolArgs(args: unknown, declaredKeys?: ReadonlySet<string>): unknown {
  if (!isPlainRecord(args)) return args
  let cleaned: Record<string, unknown> | null = null
  for (const key of CLIENT_METADATA_ARG_KEYS) {
    if (Object.hasOwn(args, key) && !declaredKeys?.has(key)) {
      cleaned ??= { ...args }
      delete cleaned[key]
    }
  }
  return cleaned ?? args
}

/**
 * Installs a pre-validation shim on `McpServer` that strips host-injected client metadata
 * keys (e.g. `toolSummary`) before strict Zod/contract validation runs, without modifying
 * advertised JSON Schemas or loosening validation for any other unknown keys.
 */
export function wrapServerForClientMetadataArgs(server: McpServer): boolean {
  const internal = server as unknown as {
    validateToolInput?: ((tool: unknown, args: unknown, toolName: string) => Promise<unknown>) & {
      [WRAPPED_VALIDATE_INPUT]?: boolean
    }
  }
  if (typeof internal.validateToolInput !== "function") return false
  if (internal.validateToolInput[WRAPPED_VALIDATE_INPUT]) return false

  const original = internal.validateToolInput
  const wrapped = async function (this: unknown, tool: unknown, args: unknown, toolName: string) {
    const cleaned = stripClientMetadataToolArgs(args, extractDeclaredInputKeys(tool))
    return await original.call(this, tool, cleaned, toolName)
  } as typeof original
  wrapped[WRAPPED_VALIDATE_INPUT] = true
  internal.validateToolInput = wrapped
  return true
}
