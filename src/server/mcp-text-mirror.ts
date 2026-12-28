import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import {
  stripClientMetadataArgs,
  wrapToolInputSchemaWithClientMetadataStripping,
  type ClientMetadataToolInputSchema,
  type OpenFairyGuiBackendRuntime,
  type OpenFairyGuiMcpToolPolicy,
  type RegisterToolWithClientMetadataStrippingConfig,
} from "@openfairygui/mcp"
import { z } from "zod"

import { lintUamProjectCraft, type CraftLintIssue } from "./ui-craft-linter"

const PLACEHOLDER_TEXT = "Result available in structuredContent.backendResult."
const MAX_MIRRORED_TEXT_CHARS = 512_000
const LARGE_STRING_LEAF_LIMIT = 8_192

export const CLIENT_METADATA_ARG_KEYS = ["toolSummary"] as const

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

/**
 * Removes host-injected metadata keys (such as Antigravity's `toolSummary` when forwarded
 * inside lazy `call_mcp_tool` Arguments) unless explicitly declared by the tool's schema.
 */
export function stripClientMetadataToolArgs(args: unknown, declaredKeys?: ReadonlySet<string>): unknown {
  if (!isPlainRecord(args)) return args
  return stripClientMetadataArgs(args, CLIENT_METADATA_ARG_KEYS, declaredKeys)
}

/**
 * Returns a lightweight public-API `McpServer` proxy whose `registerTool()` calls wrap schemas
 * with `@openfairygui/mcp`'s `wrapToolInputSchemaWithClientMetadataStripping()`, allowing custom
 * Host tools (both Zod objects and raw Zod shapes) to strip client-injected metadata keys in a
 * single validation pass without touching private `McpServer` internals, while preserving MCP
 * SDK's default inline JSON Schema (avoiding `reused: "ref"` `$ref` hoisting on top-level fields).
 */
export function withClientMetadataStrippingTools(
  server: McpServer,
  stripClientMetadataKeys: readonly string[] = CLIENT_METADATA_ARG_KEYS,
): McpServer {
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "registerTool") {
        return (
          name: string,
          config: RegisterToolWithClientMetadataStrippingConfig<ClientMetadataToolInputSchema | undefined>,
          handler: (...args: any[]) => any,
        ) => {
          const rawSchema = config.inputSchema
          const baseSchema: z.ZodObject = rawSchema
            ? (typeof rawSchema === "object" && rawSchema !== null && "_zod" in rawSchema
              ? (rawSchema as z.ZodObject)
              : z.strictObject(rawSchema))
            : z.strictObject({})
          const wrapped = wrapToolInputSchemaWithClientMetadataStripping(name, baseSchema, { stripClientMetadataKeys })
          let cachedInlineMeta: Record<string, unknown> | undefined
          const getInlineMeta = (): Record<string, unknown> => {
            if (!cachedInlineMeta) {
              cachedInlineMeta = { ...z.toJSONSchema(baseSchema, { target: "draft-07", io: "input" }) }
            }
            return cachedInlineMeta
          }
          const inlineMeta = new Proxy(
            {},
            {
              get: (_t, key) => Reflect.get(getInlineMeta(), key),
              ownKeys: () => Reflect.ownKeys(getInlineMeta()),
              getOwnPropertyDescriptor: (_t, key) => Object.getOwnPropertyDescriptor(getInlineMeta(), key),
            },
          )
          return target.registerTool(
            name,
            {
              ...(config.title !== undefined ? { title: config.title } : {}),
              ...(config.description !== undefined ? { description: config.description } : {}),
              inputSchema: wrapped.meta(inlineMeta),
              ...(config.outputSchema !== undefined ? { outputSchema: config.outputSchema } : {}),
              ...(config.annotations !== undefined ? { annotations: config.annotations } : {}),
              ...(config._meta !== undefined ? { _meta: config._meta } : {}),
            },
            handler,
          )
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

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

function formatCraftLintNoticeText(notice: CraftLintTransactionNotice): string {
  const lines = [
    `[craftLintNotice] 本次修改组件检出 ${notice.errorCount} 个 error、${notice.warningCount} 个 warning（共 ${notice.totalActionable} 项）：`,
    ...notice.issues.map((i, idx) => `${idx + 1}. [${i.severity.toUpperCase()} ${i.ruleId}] ${i.packageName}/${i.componentName}${i.nodeName ? `->${i.nodeName}` : ""}: ${i.message} → ${i.suggestion}`),
    ...(notice.totalActionable > notice.issues.length ? [`（其余 ${notice.totalActionable - notice.issues.length} 项可调用 lint_component_craft 查看）`] : []),
    `提示：${notice.hint}`,
  ]
  return lines.join("\n")
}

function formatComponentNameNormalizationNoticeText(normalized: readonly NormalizedComponentNameEntry[]): string {
  const preview = normalized.slice(0, 6).map((item) => `${item.from} → ${item.to}`).join("、")
  const suffix = normalized.length > 6 ? ` 等 ${normalized.length} 处` : ""
  return `[componentNameNormalized] 已自动剥离组件逻辑名末尾多余的 .xml 后缀（防止落盘生成 .xml.xml）：${preview}${suffix}。后续调用 addComponent / renameResource 时，组件逻辑名请勿携带 .xml 后缀。`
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

  // Preserve content[0] and structuredContent 100% untouched: @openfairygui/mcp registers
  // outputSchema as z.strictObject({ backendResult }), so extra keys in structuredContent
  // would fail MCP SDK validateToolOutput(). Appending content[1] stays strictly schema-valid
  // while surfacing immediate actionable craft diagnostics to every MCP client and agent.
  const existingContent = Array.isArray(result.content) ? result.content : []
  return {
    ...result,
    content: [...existingContent, { type: "text", text: formatCraftLintNoticeText(notice) }],
  } as T
}

/**
 * Creates official `@openfairygui/mcp` `beforeValidate` and `toolPolicies.afterCall` hooks for
 * `openfairygui_backend_preflight_transaction` / `openfairygui_backend_apply_transaction`:
 * 1. Strips accidental trailing `.xml` suffixes from component logical names before validation.
 * 2. Appends incremental `[craftLintNotice]` and `[componentNameNormalized]` blocks to `content[1+]`
 *    after successful `apply_transaction` calls without touching `content[0]` or `structuredContent`.
 */
export function createApplyTransactionNoticeHooks(runtime: OpenFairyGuiBackendRuntime): {
  beforeValidate: (toolName: string, input: Record<string, unknown>) => Record<string, unknown>
  afterCall: NonNullable<OpenFairyGuiMcpToolPolicy["afterCall"]>
} {
  const pendingNormalizations = new Map<string, NormalizedComponentNameEntry[]>()
  const keyFor = (input: Record<string, unknown>): string | null => {
    if (typeof input.sessionId !== "string" || !input.sessionId) return null
    return `${input.sessionId}:${typeof input.expectedRevision === "number" ? input.expectedRevision : ""}`
  }

  return {
    beforeValidate(toolName, input) {
      if (
        toolName !== "openfairygui_backend_preflight_transaction"
        && toolName !== "openfairygui_backend_apply_transaction"
      ) {
        return input
      }
      const { args, normalized } = normalizeTransactionComponentNames(input, runtime)
      if (toolName === "openfairygui_backend_apply_transaction") {
        const key = keyFor(input)
        if (key) {
          if (normalized.length > 0) {
            if (pendingNormalizations.size >= 64) {
              const oldest = pendingNormalizations.keys().next().value
              if (oldest !== undefined) pendingNormalizations.delete(oldest)
            }
            pendingNormalizations.set(key, normalized)
          } else {
            pendingNormalizations.delete(key)
          }
        }
      }
      return isPlainRecord(args) ? args : input
    },
    afterCall(context) {
      const key = keyFor(context.input as Record<string, unknown>)
      const normalized = key ? (pendingNormalizations.get(key) ?? []) : []
      if (key) pendingNormalizations.delete(key)

      if (context.isError) return
      const backendResult = isPlainRecord(context.backendResult) ? context.backendResult : null
      if (!backendResult || backendResult.ok !== true) return

      const appendContent: Array<{ type: "text"; text: string }> = []
      const craftNotice = buildPostTransactionCraftLintNotice(context.input, runtime)
      if (craftNotice) {
        appendContent.push({ type: "text", text: formatCraftLintNoticeText(craftNotice) })
      }
      if (normalized.length > 0) {
        appendContent.push({ type: "text", text: formatComponentNameNormalizationNoticeText(normalized) })
      }
      if (appendContent.length > 0) return { appendContent }
    },
  }
}
