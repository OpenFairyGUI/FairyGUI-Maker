import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"

import { lintUamProjectCraft, type CraftLintIssue } from "./ui-craft-linter"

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
 * @deprecated `@openfairygui/mcp` >= 0.13.1 natively mirrors bounded JSON into `content[].text`
 * via `textContentMode: "json"` (default). Kept as a compatibility helper for legacy unit tests
 * and custom tool result adapters.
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
 * @deprecated `@openfairygui/mcp` >= 0.13.1 natively supports `textContentMode: "json"`.
 * Maker Host now relies on the upstream option rather than monkey-patching `_registeredTools`.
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

const APPLY_TRANSACTION_TOOL = "openfairygui_backend_apply_transaction"
const PREFLIGHT_TRANSACTION_TOOL = "openfairygui_backend_preflight_transaction"
const WRAPPED_CRAFT_LINT = Symbol("fairyguiMakerPostTransactionCraftLint")
const WRAPPED_PREFLIGHT_NORMALIZE = Symbol("fairyguiMakerPreflightComponentNameNormalize")

export type NormalizedComponentNameEntry = {
  opKind: "addComponent" | "renameResource"
  from: string
  to: string
}

/**
 * Strips redundant trailing `.xml` extension(s) from a FairyGUI component logical name.
 * FairyGUI `ProjectWriter` unconditionally appends `.xml` when writing component files
 * and `package.xml`, so a logical component name like `"BtnPrimary.xml"` would otherwise
 * be written to disk as `"BtnPrimary.xml.xml"`.
 */
export function normalizeComponentNameExtension(name: string): string {
  if (!/\.xml$/i.test(name)) return name
  const stripped = name.replace(/(?:\.xml)+$/i, "")
  return stripped.trim() ? stripped : name
}

/**
 * Immutably strips accidental trailing `.xml` suffixes from component logical names in
 * `addComponent` and component-targeted `renameResource` operations without affecting
 * binary/misc asset resources that genuinely carry file extensions.
 */
export function normalizeTransactionComponentNames(
  args: unknown,
  runtime: OpenFairyGuiBackendRuntime,
): { args: unknown; normalized: NormalizedComponentNameEntry[] } {
  if (!isPlainRecord(args) || !Array.isArray(args.operations)) {
    return { args, normalized: [] }
  }
  const sessionId = typeof args.sessionId === "string" ? args.sessionId : ""
  let sessionProject: ReturnType<OpenFairyGuiBackendRuntime["readSessionState"]> | null = null
  const isTargetComponent = (packageId: string, resourceId: string): boolean => {
    if (!sessionId || !packageId || !resourceId) return false
    if (!sessionProject) {
      sessionProject = runtime.readSessionState({ sessionId })
    }
    if (!sessionProject.ok) return false
    const pkg = sessionProject.data.project.packages.find((p) => p.id === packageId)
    return Boolean(pkg?.resources.some((r) => r.kind === "component" && r.id === resourceId))
  }

  const normalized: NormalizedComponentNameEntry[] = []
  let changed = false
  const nextOps = args.operations.map((op) => {
    if (!isPlainRecord(op) || typeof op.kind !== "string") return op
    if (op.kind === "addComponent" && isPlainRecord(op.component) && typeof op.component.name === "string") {
      const cleaned = normalizeComponentNameExtension(op.component.name)
      if (cleaned !== op.component.name) {
        changed = true
        normalized.push({ opKind: "addComponent", from: op.component.name, to: cleaned })
        return {
          ...op,
          component: {
            ...op.component,
            name: cleaned,
          },
        }
      }
      return op
    }
    if (
      op.kind === "renameResource"
      && typeof op.newName === "string"
      && isPlainRecord(op.selector)
      && typeof op.selector.packageId === "string"
      && typeof op.selector.resourceId === "string"
      && /\.xml$/i.test(op.newName)
      && isTargetComponent(op.selector.packageId, op.selector.resourceId)
    ) {
      const cleaned = normalizeComponentNameExtension(op.newName)
      if (cleaned !== op.newName) {
        changed = true
        normalized.push({ opKind: "renameResource", from: op.newName, to: cleaned })
        return {
          ...op,
          newName: cleaned,
        }
      }
    }
    return op
  })

  if (!changed) return { args, normalized: [] }
  return {
    args: { ...args, operations: nextOps },
    normalized,
  }
}

const COMPONENT_MUTATING_OP_KINDS = new Set([
  "addComponent",
  "moveComponent",
  "setComponentProps",
  "setDisplayNodeProps",
  "attachDisplayNode",
  "detachDisplayNode",
  "moveDisplayNode",
  "addController",
  "updateController",
  "removeController",
  "addTransition",
  "updateTransition",
  "removeTransition",
  "addLookGear",
  "updateLookGear",
  "removeLookGear",
  "addGear",
  "updateGear",
  "removeGear",
])

export type CraftLintTransactionNotice = {
  checkedComponents: Array<{ packageId: string; componentId?: string }>
  errorCount: number
  warningCount: number
  totalActionable: number
  issues: CraftLintIssue[]
  hint: string
}

function collectAffectedComponentScopes(
  args: unknown,
): { sessionId: string; scopes: Array<{ packageId: string; componentId?: string }> } | null {
  if (!isPlainRecord(args) || typeof args.sessionId !== "string" || !args.sessionId) return null
  const exactScopes = new Map<string, { packageId: string; componentId?: string }>()
  const touchedPackagesWithoutComp = new Set<string>()

  const ops = Array.isArray(args.operations) ? args.operations : []
  for (const op of ops) {
    if (!isPlainRecord(op) || typeof op.kind !== "string") continue
    if (!COMPONENT_MUTATING_OP_KINDS.has(op.kind)) continue
    const selector = isPlainRecord(op.selector) ? op.selector : null
    const pkgId = (selector && typeof selector.packageId === "string" ? selector.packageId : undefined)
      ?? (typeof op.packageId === "string" ? op.packageId : undefined)
    if (!pkgId) continue

    const compId = (selector && typeof selector.componentResourceId === "string" ? selector.componentResourceId : undefined)
      ?? (selector && typeof selector.componentId === "string" ? selector.componentId : undefined)
      ?? (isPlainRecord(op.component) && typeof op.component.id === "string" ? op.component.id : undefined)
    if (compId) {
      exactScopes.set(`${pkgId}/${compId}`, { packageId: pkgId, componentId: compId })
    } else if (op.kind === "addComponent") {
      touchedPackagesWithoutComp.add(pkgId)
    }
  }

  const scopes: Array<{ packageId: string; componentId?: string }> = [...exactScopes.values()]
  for (const pkgId of touchedPackagesWithoutComp) {
    if (!scopes.some((s) => s.packageId === pkgId)) {
      scopes.push({ packageId: pkgId })
    }
  }
  return scopes.length > 0 ? { sessionId: args.sessionId, scopes: scopes.slice(0, 8) } : null
}

export function buildPostTransactionCraftLintNotice(
  args: unknown,
  runtime: OpenFairyGuiBackendRuntime,
): CraftLintTransactionNotice | null {
  const target = collectAffectedComponentScopes(args)
  if (!target) return null

  const state = runtime.readSessionState({ sessionId: target.sessionId })
  if (!state.ok) return null

  const project = state.data.project
  const seenIssueKeys = new Set<string>()
  const actionable: CraftLintIssue[] = []
  const checkedComponents: Array<{ packageId: string; componentId?: string }> = []

  for (const scope of target.scopes) {
    const pkg = project.packages.find((p) => p.id === scope.packageId)
    if (!pkg) continue
    if (scope.componentId) {
      const isComp = pkg.resources.some((r) => r.kind === "component" && r.id === scope.componentId)
      if (!isComp) continue
    }
    checkedComponents.push(scope)
    const report = lintUamProjectCraft(project, {
      packageId: scope.packageId,
      componentId: scope.componentId,
      maxIssues: 40,
    })
    for (const issue of report.issues) {
      if (issue.severity !== "error" && issue.severity !== "warning") continue
      const key = `${issue.ruleId}|${issue.packageId}|${issue.componentId}|${issue.nodeId ?? ""}`
      if (seenIssueKeys.has(key)) continue
      seenIssueKeys.add(key)
      actionable.push(issue)
    }
  }

  if (actionable.length === 0) return null

  actionable.sort((a, b) => (a.severity === "error" ? 0 : 1) - (b.severity === "error" ? 0 : 1))
  const errorCount = actionable.filter((i) => i.severity === "error").length
  const warningCount = actionable.filter((i) => i.severity === "warning").length
  return {
    checkedComponents,
    errorCount,
    warningCount,
    totalActionable: actionable.length,
    issues: actionable.slice(0, 5),
    hint: "以上为本次写入涉及组件的即时 UI 工艺诊断（不影响事务已提交）；建议立即顺手修复后复检，或调用 lint_component_craft 查看完整报告。",
  }
}

export function attachPostTransactionCraftLintNotice<T>(
  rawResult: T,
  args: unknown,
  runtime: OpenFairyGuiBackendRuntime,
): T {
  if (!isPlainRecord(rawResult)) return rawResult
  const result = rawResult as McpToolCallResultLike
  if (result.isError) return rawResult
  const structured = isPlainRecord(result.structuredContent) ? result.structuredContent : null
  const backendResult = structured && isPlainRecord(structured.backendResult) ? structured.backendResult : null
  if (!backendResult || backendResult.ok !== true) return rawResult

  const notice = buildPostTransactionCraftLintNotice(args, runtime)
  if (!notice) return rawResult

  const lines = [
    `[craftLintNotice] 本次修改组件检出 ${notice.errorCount} 个 error、${notice.warningCount} 个 warning（共 ${notice.totalActionable} 项）：`,
    ...notice.issues.map((i, idx) => `${idx + 1}. [${i.severity.toUpperCase()} ${i.ruleId}] ${i.packageName}/${i.componentName}${i.nodeName ? `->${i.nodeName}` : ""}: ${i.message} → ${i.suggestion}`),
    ...(notice.totalActionable > notice.issues.length ? [`（其余 ${notice.totalActionable - notice.issues.length} 项可调用 lint_component_craft 查看）`] : []),
    `提示：${notice.hint}`,
  ]

  // Preserve content[0] and structuredContent 100% untouched: @openfairygui/mcp registers
  // outputSchema as z.strictObject({ backendResult }), so extra keys in structuredContent
  // would fail MCP SDK validateToolOutput(). Appending content[1] stays strictly schema-valid
  // while surfacing immediate actionable craft diagnostics to every MCP client and agent.
  const existingContent = Array.isArray(result.content) ? result.content : []
  return {
    ...result,
    content: [...existingContent, { type: "text", text: lines.join("\n") }],
  } as T
}

function attachComponentNameNormalizationNotice<T>(
  rawResult: T,
  normalized: readonly NormalizedComponentNameEntry[],
): T {
  if (normalized.length === 0 || !isPlainRecord(rawResult)) return rawResult
  const result = rawResult as McpToolCallResultLike
  if (result.isError) return rawResult
  const structured = isPlainRecord(result.structuredContent) ? result.structuredContent : null
  const backendResult = structured && isPlainRecord(structured.backendResult) ? structured.backendResult : null
  if (!backendResult || backendResult.ok !== true) return rawResult

  const preview = normalized.slice(0, 6).map((item) => `${item.from} → ${item.to}`).join("、")
  const suffix = normalized.length > 6 ? ` 等 ${normalized.length} 处` : ""
  const text = `[componentNameNormalized] 已自动剥离组件逻辑名末尾多余的 .xml 后缀（防止落盘生成 .xml.xml）：${preview}${suffix}。后续调用 addComponent / renameResource 时，组件逻辑名请勿携带 .xml 后缀。`
  const existingContent = Array.isArray(result.content) ? result.content : []
  return {
    ...result,
    content: [...existingContent, { type: "text", text }],
  } as T
}

/**
 * Wraps `openfairygui_backend_apply_transaction` (and `preflight_transaction`) on the MCP server:
 * 1. Automatically strips accidental trailing `.xml` extensions from component logical names
 *    (`addComponent` and component-targeted `renameResource`) before execution to prevent `.xml.xml` files.
 * 2. Appends lightweight incremental `craftLintNotice` / `componentNameNormalized` text blocks
 *    (`content[1+]`) on success, keeping `content[0]` and `structuredContent` 100% untouched.
 */
export function wrapApplyTransactionWithCraftLint(server: McpServer, runtime: OpenFairyGuiBackendRuntime): boolean {
  const registry = (server as unknown as { _registeredTools?: Record<string, InternalRegisteredTool> })._registeredTools
  if (!registry || typeof registry !== "object") return false
  let wrappedAny = false

  const preflightTool = registry[PREFLIGHT_TRANSACTION_TOOL]
  if (preflightTool && typeof preflightTool.handler === "function") {
    const originalPreflight = preflightTool.handler as ((...handlerArgs: unknown[]) => Promise<unknown>) & {
      [WRAPPED_PREFLIGHT_NORMALIZE]?: boolean
    }
    if (!originalPreflight[WRAPPED_PREFLIGHT_NORMALIZE]) {
      const wrappedPreflight = async (...handlerArgs: unknown[]) => {
        const { args: normalizedArgs } = normalizeTransactionComponentNames(handlerArgs[0], runtime)
        return await originalPreflight(normalizedArgs, ...handlerArgs.slice(1))
      }
      ;(wrappedPreflight as unknown as { [WRAPPED_PREFLIGHT_NORMALIZE]?: boolean })[WRAPPED_PREFLIGHT_NORMALIZE] = true
      preflightTool.handler = wrappedPreflight
      wrappedAny = true
    }
  }

  const tool = registry[APPLY_TRANSACTION_TOOL]
  if (!tool || typeof tool.handler !== "function") return wrappedAny
  const original = tool.handler as ((...handlerArgs: unknown[]) => Promise<unknown>) & { [WRAPPED_CRAFT_LINT]?: boolean }
  if (original[WRAPPED_CRAFT_LINT]) return wrappedAny

  const wrapped = async (...handlerArgs: unknown[]) => {
    const { args: normalizedArgs, normalized } = normalizeTransactionComponentNames(handlerArgs[0], runtime)
    const rawResult = await original(normalizedArgs, ...handlerArgs.slice(1))
    try {
      const withCraft = attachPostTransactionCraftLintNotice(rawResult, normalizedArgs, runtime)
      return attachComponentNameNormalizationNotice(withCraft, normalized)
    } catch {
      return rawResult
    }
  }
  ;(wrapped as unknown as { [WRAPPED_CRAFT_LINT]?: boolean })[WRAPPED_CRAFT_LINT] = true
  tool.handler = wrapped
  return true
}
