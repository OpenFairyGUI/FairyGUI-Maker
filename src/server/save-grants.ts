import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { BACKEND_CAPABILITY_SCHEMA_VERSION, BACKEND_CONTRACT_VERSION } from "@openfairygui/backend"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import { z } from "zod"

export const SAVE_GRANT_TTL_MS = 5 * 60_000
export const MAX_SAVE_APPROVALS = 128
type SaveOperation = "saveSession" | "materializeSession"
const commonInput = {
  sessionId: z.string().min(1).max(128),
  // Enforced in both advertised MCP schema (toolPolicies.requiredFields) and HostSaveGrants defense-in-depth, including for force-save.
  expectedRevision: z.number().int().nonnegative(),
}
const saveInputs = {
  saveSession: z.object({ ...commonInput, targetPath: z.string().min(1).max(4_096).optional(), force: z.boolean().optional(), mode: z.literal("materializeCleanSession").optional() }).strict(),
  materializeSession: z.object({ ...commonInput, mode: z.literal("fullProject").optional(), reason: z.string().min(1).max(1_000).optional() }).strict(),
}

const saveApprovalSchema = z.strictObject({
  approvalRequestId: z.string().uuid(), sessionId: commonInput.sessionId, revision: commonInput.expectedRevision,
  operation: z.enum(["saveSession", "materializeSession"]), canonicalProjectPath: z.string().max(4_096),
  targetPath: z.string().max(4_096).nullable(), force: z.boolean(), mode: z.string().nullable(), reason: z.string().max(1_000).nullable(),
  operationDigest: z.string().regex(/^[a-f0-9]{64}$/),
  scope: z.enum(["once", "session"]),
  sessionEligible: z.boolean(),
  status: z.enum(["pending", "approved", "consumed", "rejected", "revoked", "expired", "stale"]),
  createdAt: z.string().datetime(), expiresAt: z.string().datetime().nullable(), approvalGrantId: z.string().uuid().optional(),
  decidedAt: z.string().datetime().optional(), consumedAt: z.string().datetime().optional(),
})
export type SaveApproval = z.infer<typeof saveApprovalSchema>

export const saveGrantFailureSchema = z.strictObject({
  ok: z.literal(false),
  meta: z.strictObject({
    requestId: z.string().uuid(), durationMs: z.number().nonnegative(), warnings: z.tuple([]), diagnostics: z.tuple([]),
    stage: z.literal("runtime"), contractVersion: z.literal(BACKEND_CONTRACT_VERSION), capabilitySchemaVersion: z.literal(BACKEND_CAPABILITY_SCHEMA_VERSION),
  }),
  error: z.strictObject({
    code: z.enum(["save_input_invalid", "save_target_invalid", "save_session_unavailable", "save_session_closing", "save_revision_stale", "save_approval_limit", "save_approval_required"]),
    message: z.string(), approval: saveApprovalSchema.optional(), approvalPath: z.literal("/#save-approvals").optional(),
  }),
})

export function hostBackendFailure(code: string, message: string, approval?: SaveApproval) {
  return {
    ok: false as const,
    meta: {
      requestId: randomUUID(), durationMs: 0, warnings: [], diagnostics: [], stage: "runtime" as const,
      contractVersion: BACKEND_CONTRACT_VERSION, capabilitySchemaVersion: BACKEND_CAPABILITY_SCHEMA_VERSION,
    },
    error: { code, message, ...(approval ? { approval: { ...approval }, approvalPath: "/#save-approvals" } : {}) },
  }
}

const active = (request: SaveApproval) => request.status === "pending" || request.status === "approved"

function samePath(left: string, right: string) {
  const [a, b] = [path.resolve(left), path.resolve(right)]
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
}

function isOrdinarySave(request: Pick<SaveApproval, "operation" | "targetPath" | "force" | "mode">) {
  return request.operation === "saveSession" && request.targetPath === null && !request.force && request.mode === null
}

// Host-local authority; neither owner verification nor grants are exposed as MCP tools or persisted.
export class HostSaveGrants {
  private readonly requests = new Map<string, SaveApproval>()
  private readonly closing = new Map<string, number>()

  private readonly preauthorizedProjects: string[]

  // Owner-chosen at Host start (--allow-save) or Desktop owner toggle; covers ordinary saves to exactly these canonical project directories.
  constructor(private readonly runtime: Pick<OpenFairyGuiBackendRuntime, "getSession">, preauthorizedProjects: readonly string[] = []) {
    this.preauthorizedProjects = [...preauthorizedProjects]
  }

  preauthorized() {
    return [...this.preauthorizedProjects]
  }

  setPreauthorizedProject(canonicalProjectPath: string, enabled: boolean) {
    const index = this.preauthorizedProjects.findIndex((project) => samePath(project, canonicalProjectPath))
    if (enabled && index === -1) this.preauthorizedProjects.push(canonicalProjectPath)
    if (!enabled && index !== -1) this.preauthorizedProjects.splice(index, 1)
    return this.preauthorized()
  }

  list() {
    this.prune()
    return [...this.requests.values()].reverse().map((request) => ({ ...request }))
  }

  prune() {
    for (const request of this.requests.values()) {
      if (!active(request)) continue
      if (request.expiresAt !== null && Date.parse(request.expiresAt) <= Date.now()) { request.status = "expired"; continue }
      const session = this.runtime.getSession({ sessionId: request.sessionId })
      if (this.closing.has(request.sessionId) || !session.ok || (request.scope === "once" && session.data.revision !== request.revision)
        || session.data.canonicalProjectPath !== request.canonicalProjectPath) request.status = "stale"
    }
  }

  invalidateSession(sessionId: string) {
    for (const request of this.requests.values()) {
      if (request.sessionId === sessionId && active(request)) request.status = "stale"
    }
  }

  beginClose(sessionId: string) {
    this.closing.set(sessionId, (this.closing.get(sessionId) ?? 0) + 1)
    this.invalidateSession(sessionId)
  }

  endClose(sessionId: string) {
    const count = (this.closing.get(sessionId) ?? 1) - 1
    if (count) this.closing.set(sessionId, count)
    else this.closing.delete(sessionId)
    this.invalidateSession(sessionId)
  }

  decide(id: string, decision: "approve" | "approve-session" | "reject" | "revoke") {
    this.prune()
    const request = this.requests.get(id)
    if (!request) return { error: "Save approval not found", status: 404 as const }
    if ((decision === "revoke" && request.status !== "approved") || (decision !== "revoke" && request.status !== "pending")) {
      return { error: `Save approval is ${request.status}; request a fresh approval if needed`, status: 409 as const }
    }
    if (decision === "approve-session" && !isOrdinarySave(request)) {
      return { error: "Only ordinary saves to the original project can receive session permission", status: 409 as const }
    }
    const approved = decision === "approve" || decision === "approve-session"
    request.status = approved ? "approved" : decision === "reject" ? "rejected" : "revoked"
    request.decidedAt = new Date().toISOString()
    if (approved) request.approvalGrantId = randomUUID()
    if (decision === "approve-session") { request.scope = "session"; request.expiresAt = null }
    return { approval: { ...request } }
  }

  authorize(operation: SaveOperation, input: unknown) {
    const parsed = saveInputs[operation].safeParse(input)
    if (!parsed.success) return hostBackendFailure("save_input_invalid", "Host saves require an explicit nonnegative expectedRevision and bounded save options. Read getSession and retry with supported arguments.")
    const { sessionId, expectedRevision: revision } = parsed.data
    const snapshot = this.runtime.getSession({ sessionId })
    if (!snapshot.ok) return hostBackendFailure("save_session_unavailable", "The session is unavailable; open the project before requesting save approval.")
    if (snapshot.data.canonicalProjectPath.length > 4_096) return hostBackendFailure("save_target_invalid", "The session target exceeds the Host approval path limit.")
    if (this.closing.has(sessionId)) return hostBackendFailure("save_session_closing", "The session is closing; no save can be approved.")
    if (snapshot.data.revision !== revision) return hostBackendFailure("save_revision_stale", "The session revision changed. Read getSession and re-plan before requesting approval.")
    this.prune()
    const details = {
      sessionId, revision, operation, canonicalProjectPath: snapshot.data.canonicalProjectPath,
      targetPath: "targetPath" in parsed.data ? parsed.data.targetPath ?? null : null,
      force: "force" in parsed.data ? parsed.data.force ?? false : false,
      mode: parsed.data.mode ?? null,
      reason: "reason" in parsed.data ? parsed.data.reason ?? null : null,
    }
    const operationDigest = createHash("sha256").update(JSON.stringify(details)).digest("hex")
    if (isOrdinarySave(details) && this.preauthorizedProjects.some((project) => samePath(project, details.canonicalProjectPath))) return undefined
    if (isOrdinarySave(details) && [...this.requests.values()].some((candidate) => candidate.scope === "session" && candidate.status === "approved"
      && candidate.sessionId === sessionId && candidate.canonicalProjectPath === details.canonicalProjectPath)) return undefined
    let request = [...this.requests.values()].find((candidate) => candidate.scope === "once" && active(candidate) && candidate.operationDigest === operationDigest)
    if (request?.status === "approved") {
      // Consume synchronously; the MCP policy delegates the one Backend call after authorization.
      request.status = "consumed"
      request.consumedAt = new Date().toISOString()
      return undefined
    }
    if (!request) {
      if (this.requests.size >= MAX_SAVE_APPROVALS) {
        const terminal = [...this.requests.values()].find((candidate) => !active(candidate))
        if (terminal) this.requests.delete(terminal.approvalRequestId)
        else return hostBackendFailure("save_approval_limit", "Too many pending save approvals. Resolve them in Workbench or wait for expiry.")
      }
      request = {
        ...details, operationDigest, approvalRequestId: randomUUID(), status: "pending", scope: "once", sessionEligible: isOrdinarySave(details),
        createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + SAVE_GRANT_TTL_MS).toISOString(),
      }
      this.requests.set(request.approvalRequestId, request)
    }
    return hostBackendFailure("save_approval_required", "No files were written. Ask the Host owner to verify once in Workbench, then approve this save or permit ordinary saves for this project session. Force-save, explicit target paths and materialization always need one-time approval. Retry the same tool arguments after confirmation; never obtain the owner's credentials or approve yourself.", request)
  }

  close() {
    this.requests.clear()
    this.closing.clear()
  }
}
