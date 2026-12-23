/**
 * Semantic, concise single-line summary extractor for AI agent tool step outputs
 * (shared across External CLI engines, built-in BYOK agent runner, and Desktop Chat UI).
 *
 * Prioritizes actionable diagnostics, schema error field paths, revisions, and counts
 * instead of showing raw JSON boilerplate like `{"ok":false,"meta":{"requestId":...}}`.
 */

export type SummarizeToolStepOptions = {
  toolName?: string
  isError?: boolean
  limit?: number
}

const DEFAULT_LIMIT = 240

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function truncateText(text: string, limit: number): string {
  const compact = text.replace(/\s+/g, " ").trim()
  if (!compact) return ""
  return compact.length > limit ? `${compact.slice(0, limit)}…` : compact
}

function stripRuntimeWrappers(raw: string): string {
  let text = raw.trim()
  text = text.replace(/^(?:Created At:\s*[^\n]+\r?\n)?(?:Completed At:\s*[^\n]+\r?\n)?/i, "").trim()
  for (const prefix of [
    "Encountered error in step execution:",
    "Error invalid tool call:",
  ]) {
    if (text.startsWith(prefix)) {
      text = text.slice(prefix.length).trim()
    }
  }
  return text
}

function unwrapToolValue(value: unknown): unknown {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") {
    const cleaned = stripRuntimeWrappers(value)
    if (!cleaned) return ""
    if (cleaned.startsWith("{") || cleaned.startsWith("[")) {
      try {
        return JSON.parse(cleaned)
      } catch {
        return cleaned
      }
    }
    return cleaned
  }
  if (isPlainRecord(value)) {
    if (isPlainRecord(value.structuredContent) && value.structuredContent.backendResult !== undefined) {
      return value.structuredContent.backendResult
    }
    if (Array.isArray(value.content)) {
      const textBlock = value.content.find(
        (item): item is { type: string; text: string } =>
          isPlainRecord(item) && item.type === "text" && typeof item.text === "string" && item.text.trim().length > 0,
      )
      if (textBlock) return unwrapToolValue(textBlock.text)
    }
  }
  return value
}

function formatDiagnostic(diag: Record<string, unknown>): string {
  const code = typeof diag.code === "string" ? diag.code.trim() : ""
  const pathStr = typeof diag.path === "string" ? diag.path.trim() : ""
  const message = typeof diag.message === "string" ? diag.message.trim() : ""
  const head = [code, pathStr ? `(${pathStr})` : ""].filter(Boolean).join(" ")
  if (head && message) return `${head}: ${message}`
  return message || head
}

function collectDiagnostics(obj: Record<string, unknown>): Record<string, unknown>[] {
  const buckets: unknown[] = [
    isPlainRecord(obj.meta) ? obj.meta.diagnostics : undefined,
    obj.diagnostics,
    isPlainRecord(obj.error) ? obj.error.diagnostics : undefined,
    isPlainRecord(obj.error) ? obj.error.issues : undefined,
  ]
  for (const bucket of buckets) {
    if (Array.isArray(bucket) && bucket.length > 0) {
      const records = bucket.filter(isPlainRecord)
      if (records.length > 0) return records
    }
  }
  return []
}

function formatErrorObject(obj: Record<string, unknown>): string | null {
  const diagnostics = collectDiagnostics(obj)
  const primaryDiag = diagnostics.find((d) => d.severity === "error") ?? diagnostics[0]
  if (primaryDiag) {
    const formatted = formatDiagnostic(primaryDiag)
    if (formatted) {
      const extra = diagnostics.length > 1 ? ` (+${diagnostics.length - 1} 项)` : ""
      return `${formatted}${extra}`
    }
  }

  if (typeof obj.error === "string" && obj.error.trim()) {
    return obj.error.trim()
  }
  if (isPlainRecord(obj.error)) {
    const code = typeof obj.error.code === "string" ? obj.error.code.trim() : ""
    const message = typeof obj.error.message === "string" ? obj.error.message.trim() : ""
    if (code && message) return `${code}: ${message}`
    if (message || code) return message || code
  }
  if (typeof obj.message === "string" && obj.message.trim()) {
    return obj.message.trim()
  }
  return null
}

function formatBackendSuccess(obj: Record<string, unknown>, toolName?: string): string | null {
  const data = isPlainRecord(obj.data) ? obj.data : null
  if (!data) return null
  const meta = isPlainRecord(obj.meta) ? obj.meta : null
  const rev = typeof data.revision === "number"
    ? data.revision
    : (typeof meta?.revision === "number" ? meta.revision : undefined)
  const revTag = rev !== undefined ? `r${rev}` : ""
  const metaWarnings = Array.isArray(meta?.warnings) ? meta.warnings.length : 0
  const metaDiags = Array.isArray(meta?.diagnostics) ? meta.diagnostics.length : 0

  if (typeof data.contractVersion === "string" && Array.isArray(data.methods)) {
    const schemaVer = data.capabilitySchemaVersion !== undefined ? ` (schema ${data.capabilitySchemaVersion})` : ""
    return `Backend v${data.contractVersion}${schemaVer} · ${data.methods.length} 个方法`
  }

  if (Array.isArray(data.packages)) {
    const pkgs = data.packages.filter(isPlainRecord)
    const names = pkgs
      .map((p) => (typeof p.name === "string" ? p.name : ""))
      .filter(Boolean)
    const shownNames = names.slice(0, 4).join(", ") + (names.length > 4 ? " 等" : "")
    let compCount = 0
    let resCount = 0
    for (const pkg of pkgs) {
      if (Array.isArray(pkg.resources)) {
        resCount += pkg.resources.length
        for (const r of pkg.resources) {
          if (isPlainRecord(r) && r.kind === "component") compCount += 1
        }
      }
    }
    const parts = [
      revTag,
      `${pkgs.length} 个包${shownNames ? `（${shownNames}）` : ""}`,
      `${compCount} 个组件`,
      resCount > compCount ? `${resCount} 项资源` : "",
    ].filter(Boolean)
    return parts.join(" · ")
  }

  if (isPlainRecord(data.target) && isPlainRecord(data.entity)) {
    const kind = typeof data.target.kind === "string" ? data.target.kind : "entity"
    const selector = isPlainRecord(data.target.selector) ? data.target.selector : null
    const props = isPlainRecord(data.entity.properties) ? data.entity.properties : null
    const idLabel =
      (typeof selector?.displayNodeId === "string" && selector.displayNodeId)
      || (typeof selector?.controllerName === "string" && selector.controllerName)
      || (typeof selector?.transitionName === "string" && selector.transitionName)
      || (typeof selector?.componentResourceId === "string" && selector.componentResourceId)
      || (typeof selector?.resourceId === "string" && selector.resourceId)
      || (typeof selector?.packageId === "string" && selector.packageId)
      || (typeof props?.projectId === "string" && props.projectId)
      || ""
    const details: string[] = []
    if (isPlainRecord(props?.size) && typeof props.size.width === "number" && typeof props.size.height === "number") {
      details.push(`${props.size.width}×${props.size.height}`)
    }
    if (typeof props?.name === "string" && props.name && props.name !== idLabel) {
      details.push(props.name)
    }
    if (Array.isArray(props?.pages)) {
      details.push(`${props.pages.length} 页`)
    }
    const detailSuffix = details.length > 0 ? ` (${details.join(", ")})` : ""
    return [revTag, `${kind}${idLabel ? ` ${idLabel}` : ""}${detailSuffix}`].filter(Boolean).join(" · ")
  }

  if (data.mode === "execute-and-discard" && isPlainRecord(data.impact)) {
    const baseRev = typeof data.baseRevision === "number" ? data.baseRevision : rev
    const projectedRev = typeof data.projectedRevision === "number" ? data.projectedRevision : undefined
    const entityCount = Array.isArray(data.impact.entities) ? data.impact.entities.length : 0
    const fileCount = Array.isArray(data.impact.files) ? data.impact.files.length : 0
    const revTransition = baseRev !== undefined && projectedRev !== undefined ? `r${baseRev} → r${projectedRev}` : revTag
    const parts = [
      "预检通过",
      revTransition,
      `影响 ${entityCount} 实体 / ${fileCount} 文件`,
      metaWarnings > 0 ? `${metaWarnings} 警告` : "",
      metaDiags > 0 ? `${metaDiags} 诊断` : "",
    ].filter(Boolean)
    return parts.join(" · ")
  }

  if (typeof data.valid === "boolean") {
    const diags = Array.isArray(data.diagnostics) ? data.diagnostics.length : metaDiags
    const status = data.valid ? "校验通过" : "校验未通过"
    const completeness = data.complete === false ? "（不完整）" : ""
    return [status + completeness, revTag, diags > 0 ? `${diags} 条诊断` : "0 错误"].filter(Boolean).join(" · ")
  }

  if (typeof data.revision === "number" || typeof data.sessionId === "string") {
    const stage = typeof meta?.stage === "string" ? meta.stage : ""
    const dirty = typeof data.dirty === "boolean" ? data.dirty : undefined
    if (toolName === "openfairygui_backend_close_session") {
      return "会话已关闭"
    }
    if (toolName === "openfairygui_backend_save_session" || stage === "persistence") {
      return ["已保存", revTag, dirty === false ? "已同步磁盘" : (dirty ? "仍有未保存修改" : "")].filter(Boolean).join(" · ")
    }
    if (toolName === "openfairygui_backend_apply_transaction" || stage === "authoring") {
      return ["草稿已更新", revTag, dirty ? "未保存" : ""].filter(Boolean).join(" · ")
    }
    if (toolName === "openfairygui_backend_materialize_session") {
      return ["已物化工程", revTag].filter(Boolean).join(" · ")
    }
    return ["会话就绪", revTag, dirty ? "未保存草稿" : (dirty === false ? "已同步" : "")].filter(Boolean).join(" · ")
  }

  return null
}

function formatMakerToolSuccess(obj: Record<string, unknown>): string | null {
  if (typeof obj.assetId === "string" && typeof obj.name === "string" && typeof obj.width === "number" && typeof obj.height === "number") {
    const scale9 = Array.isArray(obj.appliedScale9Grid) ? `9宫格 [${obj.appliedScale9Grid.join(",")}]` : ""
    const rev = typeof obj.revision === "number" ? `r${obj.revision}` : ""
    const action = typeof obj.action === "string" ? obj.action : ""
    return [`${obj.name} (${obj.width}×${obj.height})`, scale9, rev, action].filter(Boolean).join(" · ")
  }

  if (isPlainRecord(obj.summary)) {
    const s = obj.summary
    const added = typeof s.added === "number" ? s.added : 0
    const replaced = typeof s.replaced === "number" ? s.replaced : 0
    const reused = typeof s.reused === "number" ? s.reused : 0
    const skipped = typeof s.skipped === "number" ? s.skipped : 0
    if (
      typeof s.added === "number"
      || typeof s.replaced === "number"
      || typeof s.reused === "number"
      || typeof s.skipped === "number"
    ) {
      const total = added + replaced + reused
      const breakdown = [
        added > 0 ? `新增 ${added}` : "",
        replaced > 0 ? `替换 ${replaced}` : "",
        reused > 0 ? `复用 ${reused}` : "",
        skipped > 0 ? `跳过 ${skipped}` : "",
      ].filter(Boolean).join(" / ")
      const rev = typeof obj.revision === "number" ? ` · r${obj.revision}` : ""
      return `已导入 ${total} 项${breakdown ? `（${breakdown}）` : ""}${rev}`
    }
  }

  if (isPlainRecord(obj.project) && typeof obj.project.projectId === "string") {
    const name = typeof obj.project.name === "string" ? obj.project.name : obj.project.projectId
    return `预览会话就绪 · ${name}${obj.browserRequired ? "（等待浏览器连接）" : ""}`
  }

  if (isPlainRecord(obj.artifact) && typeof obj.artifact.artifactId === "string") {
    const name = typeof obj.artifact.name === "string" ? obj.artifact.name : obj.artifact.artifactId
    const pkgCount = Array.isArray(obj.artifact.packages) ? ` · ${obj.artifact.packages.length} 个包` : ""
    return `已发布产物 · ${name}${pkgCount}`
  }

  if (typeof obj.identical === "boolean") {
    const status = obj.identical
      ? "视觉基线完全一致"
      : (obj.withinTolerance === true ? "视觉基线在容差内" : "视觉基线存在差异")
    const metrics = isPlainRecord(obj.metrics) ? obj.metrics : null
    const diffPx = typeof metrics?.differentPixels === "number" ? ` · ${metrics.differentPixels} 像素差异` : ""
    return `${status}${diffPx}`
  }

  if (Array.isArray(obj.handoffs)) {
    return `已发现 ${obj.handoffs.length} 个设计交付包`
  }
  if (isPlainRecord(obj.board) && typeof obj.board.name === "string") {
    const dims = typeof obj.board.width === "number" && typeof obj.board.height === "number"
      ? ` (${Math.round(obj.board.width)}×${Math.round(obj.board.height)})`
      : ""
    return `设计稿 ${obj.board.name}${dims}`
  }

  if (typeof obj.renderSessionId === "string" || typeof obj.stateVersion === "number") {
    const version = typeof obj.stateVersion === "number" ? `v${obj.stateVersion}` : ""
    const comp = typeof obj.componentName === "string"
      ? obj.componentName
      : (typeof obj.componentId === "string" ? obj.componentId : "")
    const captured = obj.captured === true || typeof obj.screenshotBytes === "number" ? "已截图" : ""
    return ["渲染完成", version, comp, captured].filter(Boolean).join(" · ")
  }

  if (Array.isArray(obj.projects)) {
    return `已列出 ${obj.projects.length} 个预览工程`
  }
  if (Array.isArray(obj.artifacts)) {
    return `已列出 ${obj.artifacts.length} 个发布产物`
  }

  if (isPlainRecord(obj.summary) && typeof obj.summary.score === "number" && Array.isArray(obj.issues)) {
    const score = obj.summary.score
    const errs = typeof obj.summary.errorCount === "number" ? obj.summary.errorCount : 0
    const warns = typeof obj.summary.warningCount === "number" ? obj.summary.warningCount : 0
    return `工艺评分 ${score} 分 · ${errs} 错误 / ${warns} 警告（共 ${obj.issues.length} 项）`
  }

  if (typeof obj.totalEntries === "number" && Array.isArray(obj.entries)) {
    const diff = isPlainRecord(obj.localeDiff) ? obj.localeDiff : null
    const diffTag = diff && typeof diff.locale === "string" && typeof diff.coveragePercent === "number"
      ? ` · ${diff.locale} 覆盖 ${diff.coveragePercent}%`
      : ""
    return `已提取 ${obj.totalEntries} 条多语言词条${diffTag}`
  }

  if (typeof obj.locale === "string" && isPlainRecord(obj.stats) && typeof obj.stats.coveragePercent === "number") {
    return `已保存 ${obj.locale} 译文 · 覆盖率 ${obj.stats.coveragePercent}%（${obj.stats.translatedCount ?? 0}/${obj.stats.total ?? 0}）`
  }

  if (Array.isArray(obj.locales) && typeof obj.totalTranslatableEntries === "number") {
    const branches = Array.isArray(obj.branches) && obj.branches.length > 0 ? ` · ${obj.branches.length} 个分支` : ""
    return `${obj.locales.length} 个语言包 · ${obj.totalTranslatableEntries} 条原文${branches}`
  }

  if (typeof obj.mergedCount === "number" && typeof obj.retargetedReferenceCount === "number" && Array.isArray(obj.groups)) {
    const prefix = obj.dryRun === true ? "预演重复合并" : "已合并重复资源"
    const saved = typeof obj.savedBytes === "number" && obj.savedBytes > 0 ? ` · 节省 ${(obj.savedBytes / 1024).toFixed(1)} KB` : ""
    const rev = obj.dryRun !== true && typeof obj.revision === "number" ? ` · r${obj.revision}` : ""
    return `${prefix} ${obj.mergedCount} 项（重定向 ${obj.retargetedReferenceCount} 引用）${saved}${rev}`
  }

  if (typeof obj.removedCount === "number" && Array.isArray(obj.removed)) {
    const prefix = obj.dryRun === true ? "预演清理未用资源" : "已清理未用资源"
    const saved = typeof obj.savedBytes === "number" && obj.savedBytes > 0 ? ` · 释放 ${(obj.savedBytes / 1024).toFixed(1)} KB` : ""
    const rev = obj.dryRun !== true && typeof obj.revision === "number" ? ` · r${obj.revision}` : ""
    return `${prefix} ${obj.removedCount} 项${saved}${rev}`
  }

  if (typeof obj.message === "string" && obj.message.trim()) {
    return obj.message.trim()
  }
  return null
}

function formatMcpValidationErrorText(text: string): string | null {
  const mcpMatch = /^MCP error -32602:\s*(?:Input validation error:\s*)?(?:Invalid arguments for tool [^:\r\n]+:\s*)?([\s\S]+)$/i.exec(text)
  if (mcpMatch) {
    const body = mcpMatch[1]!.trim()
    const rawLines = body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    if (rawLines.length === 0) return "参数校验失败"
    const formattedLines = rawLines.map((line) => {
      const noSchema = line.replace(/\s*\(schema:\s*[^)]+\)/g, "").trim()
      const atMatch = /^(.*?)\s+at\s+(\S+)$/.exec(noSchema)
      if (atMatch) {
        const msg = atMatch[1]!.replace(/^Invalid input:\s*/i, "").trim()
        const fieldPath = atMatch[2]!.trim()
        return `${fieldPath}: ${msg}`
      }
      return noSchema.replace(/^Invalid input:\s*/i, "").trim()
    })
    const extra = formattedLines.length > 1 ? ` (+${formattedLines.length - 1} 处)` : ""
    return `参数校验失败 · ${formattedLines[0]}${extra}`
  }

  const clientMatch = /^invalid arguments:\s*([\s\S]+)$/i.exec(text)
  if (clientMatch) {
    const items = clientMatch[1]!
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^-\s*/, ""))
      .filter((line) => line && !/^\(and \d+ more\)$/i.test(line))
    if (items.length === 0) return "参数校验失败"
    const firstAt = /^at\s+'([^']+)':\s*(.+)$/.exec(items[0]!)
    if (firstAt) {
      const targetPath = firstAt[1]!
      const samePath = items
        .map((line) => /^at\s+'([^']+)':\s*(.+)$/.exec(line))
        .filter((m): m is RegExpExecArray => Boolean(m && m[1] === targetPath))
      if (samePath.length === items.length && samePath.length > 1) {
        const wantParts = new Set<string>()
        let gotPrefix = ""
        let allGotWant = true
        for (const m of samePath) {
          const gw = /^(got [^,]+,\s*want)\s+(.+)$/.exec(m[2]!)
          if (gw) {
            gotPrefix = gw[1]!
            wantParts.add(gw[2]!.trim())
          } else {
            allGotWant = false
            break
          }
        }
        if (allGotWant && gotPrefix && wantParts.size > 0) {
          return `参数校验失败 · ${targetPath}: ${gotPrefix} ${[...wantParts].join(" / ")}`
        }
      }
      const extraCount = items.length - 1
      const moreMatch = /\(and (\d+) more\)/i.exec(text)
      const totalExtra = extraCount + (moreMatch ? Number(moreMatch[1]) : 0)
      return `参数校验失败 · ${targetPath}: ${firstAt[2]}${totalExtra > 0 ? ` (+${totalExtra} 项)` : ""}`
    }
    return `参数校验失败 · ${items[0]}${items.length > 1 ? ` (+${items.length - 1} 项)` : ""}`
  }

  const notEnabled = /tool\s+([a-zA-Z0-9_.-]+)\s+is not enabled for server\s+([a-zA-Z0-9_.-]+)/i.exec(text)
  if (notEnabled) {
    return `工具未启用：${notEnabled[1]} (${notEnabled[2]})`
  }

  if (/^The tool's output was truncated due to being too long/i.test(text)) {
    return "输出较长，已转存至临时文件"
  }

  if (text.startsWith("{\"ok\":")) {
    const isErr = text.startsWith("{\"ok\":false")
    const codeMatch = /"code"\s*:\s*"([^"]+)"/.exec(text)
    const msgMatch = /"message"\s*:\s*"([^"]+)"/.exec(text)
    const revMatch = /"revision"\s*:\s*(\d+)/.exec(text)
    if (isErr && (codeMatch || msgMatch)) {
      const parts = [codeMatch?.[1], msgMatch?.[1]].filter(Boolean)
      return parts.join(": ")
    }
    if (!isErr && revMatch) {
      return `完成 · r${revMatch[1]}`
    }
  }

  return null
}

/**
 * Extracts a concise, human-readable summary from any tool result or error payload.
 * Safe and idempotent on plain text, JSON strings, MCP `CallToolResult` objects, and legacy truncated JSON.
 */
export function summarizeToolStepOutput(value: unknown, options: SummarizeToolStepOptions = {}): string {
  const limit = options.limit ?? DEFAULT_LIMIT
  const unwrapped = unwrapToolValue(value)
  if (unwrapped === "" || unwrapped === undefined || unwrapped === null) return ""

  if (isPlainRecord(unwrapped)) {
    const looksFailed = options.isError === true || unwrapped.ok === false || (unwrapped.ok !== true && unwrapped.error !== undefined)
    if (looksFailed) {
      const errSummary = formatErrorObject(unwrapped)
      if (errSummary) return truncateText(errSummary, limit)
    }
    if (unwrapped.ok === true) {
      const backendSummary = formatBackendSuccess(unwrapped, options.toolName)
      if (backendSummary) return truncateText(backendSummary, limit)
      const makerSummary = formatMakerToolSuccess(unwrapped)
      if (makerSummary) return truncateText(makerSummary, limit)
    }
    const keys = Object.keys(unwrapped)
    if (keys.includes("meta") && keys.length > 1) {
      const { meta: _omitted, ...rest } = unwrapped
      return truncateText(JSON.stringify(rest), limit)
    }
    return truncateText(JSON.stringify(unwrapped), limit)
  }

  if (typeof unwrapped === "string") {
    const formattedText = formatMcpValidationErrorText(unwrapped)
    if (formattedText) return truncateText(formattedText, limit)
    return truncateText(unwrapped, limit)
  }

  return truncateText(JSON.stringify(unwrapped), limit)
}
