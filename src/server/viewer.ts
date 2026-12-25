import { createHash, randomUUID } from "node:crypto"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import {
  VIEWER_PROTOCOL_VERSION,
  MAX_RENDERER_INTERACTION_BYTES,
  type ViewerBrokerCommand,
  type ViewerInteractionEvent,
  type ViewerObjectSnapshot,
  type ViewerObservation,
  type ViewerProjectCatalog,
  type ViewerRendered,
  type ViewerViewState,
  type RenderCommandResult,
} from "../viewer-protocol"
import type { ArtifactManifest } from "../artifact-protocol"
import { ASSET_RESOURCE_ID_PATTERN, assetResourceKey, summarizeAssetAnalysis, type ProjectAssetAnalysis } from "../asset-analysis"
import { executeUiScenario } from "./ui-scenario"

const MAX_RENDER_REQUESTS_PER_SESSION = 256
const RENDER_SESSION_TTL_MS = 5 * 60_000

const viewerSetPropertySchema = z.object({
  op: z.literal("set-property"),
  targetId: z.string().min(1).max(128),
  property: z.enum(["text", "visible", "enabled", "selected", "value", "selectedIndex", "icon"]),
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
})

const viewerDispatchEventSchema = z.object({
  op: z.literal("dispatch-event"),
  targetId: z.string().min(1).max(128),
  event: z.enum(["click", "input", "scroll"]),
  data: z.object({
    text: z.string().max(100_000).optional(),
    value: z.number().finite().optional(),
    selectedIndex: z.number().int().nonnegative().optional(),
    deltaX: z.number().finite().min(-100_000).max(100_000).optional(),
    deltaY: z.number().finite().min(-100_000).max(100_000).optional(),
  }).optional(),
})

export const viewerOperationSchema = z.discriminatedUnion("op", [
  viewerSetPropertySchema,
  z.object({
    op: z.literal("set-controller-page"),
    targetId: z.string().min(1).max(128),
    controllerName: z.string().min(1).max(128),
    pageId: z.string().min(1).max(128),
  }),
  z.object({
    op: z.literal("play-transition"),
    targetId: z.string().min(1).max(128),
    transitionName: z.string().min(1).max(128),
    times: z.number().int().min(1).max(100).optional(),
  }),
  viewerDispatchEventSchema,
])

export const renderViewSchema = z.object({
  zoom: z.number().finite().min(0.1).max(4).optional(),
  background: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  width: z.number().int().min(1).max(8192).optional(),
  height: z.number().int().min(1).max(8192).optional(),
  fitMode: z.enum(["contain", "fullscreen"]).optional().describe("contain scales root design size into viewport; fullscreen resizes root component to viewport width/height to exercise real FairyGUI Relations"),
  locale: z.string().max(64).optional().describe("Locale code (e.g. en-US, ja-JP) to preview saved translations, or empty string '' to restore source language"),
  stringsXml: z.string().max(512 * 1024).optional().describe("Optional raw FairyGUI TranslationHelper strings.xml (auto-loaded when locale is passed)"),
  branch: z.string().max(128).optional().describe("FairyGUI UI branch name to preview, or empty string '' for default branch"),
}).strict().refine((view) => Object.keys(view).length > 0, "View patch must not be empty")

const versionSchema = z.number().int().nonnegative()
const scenarioTarget = z.string().min(1).max(128)
export const uiScenarioConditionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("exists"), targetId: scenarioTarget, exists: z.boolean() }).strict(),
  z.object({ kind: z.literal("property"), targetId: scenarioTarget,
    property: z.enum(["text", "visible", "enabled", "selected", "value", "selectedIndex", "x", "y", "width", "height"]),
    equals: z.union([z.string().max(16_384), z.number().finite(), z.boolean()]) }).strict(),
  z.object({ kind: z.literal("controller"), targetId: scenarioTarget, controllerName: scenarioTarget, pageId: scenarioTarget }).strict(),
  z.object({ kind: z.literal("interaction"), targetId: scenarioTarget, event: z.enum(["click", "input", "change", "scroll"]) }).strict(),
])
// Agents saw only "Invalid UUID" and gave up; say what the key is for and how to fix it.
export const agentRequestIdSchema = z.string()
  .uuid("requestId must be a UUID such as 0f8fad5b-d9cb-469f-a165-70867728950e: use a new random UUID for each new request, and reuse one only to retry the identical request.")
  .describe("Idempotency key: a new random UUID (for example 0f8fad5b-d9cb-469f-a165-70867728950e) for each new request; reuse the same value only to retry the identical request safely.")

export const uiScenarioInputSchema = z.object({
  renderSessionId: scenarioTarget,
  requestId: agentRequestIdSchema,
  sourceRevision: scenarioTarget,
  expectedStateVersion: versionSchema,
  expectedViewStateVersion: versionSchema,
  timeoutMs: z.number().int().min(100).max(30_000).default(10_000),
  steps: z.array(z.discriminatedUnion("action", [
    z.object({ action: z.literal("update"), operations: z.array(viewerOperationSchema).min(1).max(100) }).strict(),
    z.object({ action: z.literal("assert"), condition: uiScenarioConditionSchema }).strict(),
    z.object({ action: z.literal("wait-for"), condition: uiScenarioConditionSchema, timeoutMs: z.number().int().min(1).max(30_000) }).strict(),
    z.object({ action: z.literal("capture") }).strict(),
  ])).min(1).max(20),
}).strict().refine((input) => input.steps.filter((step) => step.action === "capture").length <= 1, "A scenario can capture at most one PNG")
  .refine((input) => input.steps.reduce((total, step) => total + (step.action === "update" ? step.operations.length : 0), 0) <= 100, "A scenario can apply at most 100 operations")
  .refine((input) => Buffer.byteLength(JSON.stringify(input)) <= 256 * 1024, "A scenario must fit within 256 KiB")

const commandIdentity = { requestId: z.string().uuid() }
export const renderSessionCommandSchema = z.discriminatedUnion("kind", [
  z.object({ ...commandIdentity, kind: z.literal("render"), expectedStateVersion: versionSchema,
    payload: z.object({ packageId: z.string().min(1).max(128), componentId: z.string().min(1).max(128), capture: z.boolean().default(false) }).strict() }).strict(),
  z.object({ ...commandIdentity, kind: z.literal("update"), expectedStateVersion: versionSchema,
    payload: z.object({ operations: z.array(viewerOperationSchema).min(1).max(100) }).strict() }).strict(),
  z.object({ ...commandIdentity, kind: z.literal("view"), expectedViewStateVersion: versionSchema, payload: renderViewSchema }).strict(),
  z.object({ ...commandIdentity, kind: z.enum(["observe", "capture"]), afterStateVersion: versionSchema,
    afterViewStateVersion: versionSchema }).strict(),
])

export const rendererInteractionSchema = z.object({
  runtimeEventSeq: z.number().int().positive(),
  targetId: z.string().min(1).max(128),
  event: z.enum(["click", "input", "change", "scroll"]),
  data: z.record(z.string().max(128), z.union([z.string().max(16_384), z.number().finite(), z.boolean(), z.null()]))
    .refine((data) => Object.keys(data).length <= 32, "Too many interaction fields").optional(),
}).strict().refine((input) => Buffer.byteLength(JSON.stringify(input)) <= MAX_RENDERER_INTERACTION_BYTES, "Interaction exceeds 64 KiB")

const viewerProjectCatalogSchema = z.object({
  schemaVersion: z.literal(1),
  source: z.object({ projectId: z.string().min(1).max(128) }),
  packages: z.array(z.object({
    packageId: z.string().min(1).max(128),
    packageName: z.string().min(1).max(256),
    components: z.array(z.object({
      id: z.string().min(1).max(128),
      name: z.string().min(1).max(256),
    })).max(5_000),
  })).max(5_000),
}).refine((catalog) => catalog.packages.reduce((count, pkg) => count + pkg.components.length, 0) <= 5_000, {
  message: "Viewer catalog exceeds 5,000 components.",
})

export const rendererRegistrationSchema = z.union([
  z.object({
    mode: z.literal("viewer").optional(),
    projectId: z.string().min(1),
    protocolVersion: z.literal(VIEWER_PROTOCOL_VERSION),
    sourceRevision: z.string().min(1).max(128),
    catalog: viewerProjectCatalogSchema.optional(),
    view: renderViewSchema.optional(),
  }),
  z.object({
    mode: z.literal("player"),
    artifactId: z.string().min(1),
    protocolVersion: z.literal(VIEWER_PROTOCOL_VERSION),
    sourceRevision: z.string().min(1).max(128),
    view: renderViewSchema.optional(),
  }),
])

export const rendererResultSchema = z.object({
  commandSeq: z.number().int().positive(),
  requestId: z.string().uuid(),
  ok: z.boolean(),
  value: z.object({ runtimeEventSeq: versionSchema, screenshotBase64: z.string().max(14_000_000).optional() }).loose().optional(),
  error: z.string().max(2_000).optional(),
})

type ViewerProject = {
  projectId: string
  viewerUrl: string
  fairyguiProjectId?: string
  name?: string
  sourceOwner?: "browser" | "host" | "session"
  backendSession?: { sessionId: string; revision: number; lastSavedRevision: number; dirty: boolean }
  sourceRevision: string
  assetManagerUrl?: string
}
type PlayerArtifact = Pick<ArtifactManifest, "artifactId" | "playerUrl" | "digest" | "packages"> & Partial<Pick<ArtifactManifest, "source" | "verification">>
export type RendererTarget = { projectId: string } | { artifactId: string }
type CommandResult = RenderCommandResult
type PendingCommand = {
  resolve(value: CommandResult): void
  reject(error: Error): void
  timeout: ReturnType<typeof setTimeout>
}

export type RendererKind = "interactive" | "headless"

type RenderSession = {
  renderSessionId: string
  mode: "viewer" | "player"
  sourceId: string
  sourceRevision: string
  rendererKind?: RendererKind
  status: "ready" | "running" | "failed" | "closed"
  stateVersion: number
  stateSeq: number
  viewStateVersion: number
  runtimeEventSeq: number
  interactionSeq: number
  commandSeq: number
  rendererLastSeen: number
  commands: ViewerBrokerCommand[]
  pending: Map<string, PendingCommand>
  requests: Map<string, { fingerprint: string; promise: Promise<CommandResult> }>
  scenarios: Map<string, { fingerprint: string; promise: Promise<CommandResult> }>
  activeScenario: string | null
  resultReceipts: Map<number, { requestId: string; digest: string }>
  interactionReceipts: Map<number, string>
  waiters: Set<() => void>
  interactions: Array<ViewerInteractionEvent & { interactionSeq: number; stateVersion: number; at: number }>
  observation: ViewerObservation | null
  rendered: ViewerRendered | null
  view: ViewerViewState
  catalog: ViewerProjectCatalog | null
  /** The renderer page's browser, as sent with its registration request. */
  userAgent: string | null
}

export type ViewerBrokerHooks = {
  onActivity?(source: { mode: "viewer" | "player"; sourceId: string }): void
  onProjectInvalidated?(projectId: string): void
  onSessionRemoved?(session: { mode: "viewer" | "player"; sourceId: string; renderSessionId: string; reason: string; rendererKind?: RendererKind }): void
}

export class ViewerRenderBroker {
  private readonly sessions = new Map<string, RenderSession>()
  private readonly sessionBySource = new Map<string, string>()
  // Keep only bounded reasons, never closed screenshots, observations or pending commands.
  private readonly closedReasons = new Map<string, { message: string; at: number }>()

  constructor(
    private readonly getProject: (projectId: string) => ViewerProject | undefined,
    private readonly getArtifact: (artifactId: string) => PlayerArtifact | null = () => null,
    private readonly hooks: ViewerBrokerHooks = {},
  ) {}

  registerRenderer(input: z.infer<typeof rendererRegistrationSchema>, meta: { userAgent?: string; rendererKind?: RendererKind } = {}) {
    const mode = input.mode === "player" ? "player" : "viewer"
    const sourceId = input.mode === "player" ? input.artifactId : input.projectId
    const expectedRevision = this.sourceRevision(mode, sourceId)
    if (!expectedRevision || input.sourceRevision !== expectedRevision) return null
    if (mode === "viewer" && "catalog" in input && input.catalog) {
      const project = this.getProject(sourceId)
      if (project?.fairyguiProjectId && input.catalog.source.projectId !== project.fairyguiProjectId) return null
    }
    const sourceKey = `${mode}:${sourceId}`
    const currentId = this.sessionBySource.get(sourceKey)
    const current = currentId ? this.currentSession(currentId) : undefined
    // Never let a late-arriving headless renderer kick off a live interactive Desktop/browser renderer on the same revision.
    if (
      current
      && meta.rendererKind === "headless"
      && current.rendererKind === "interactive"
      && current.sourceRevision === input.sourceRevision
      && Date.now() - current.rendererLastSeen <= 45_000
    ) {
      return null
    }
    if (current) this.removeSession(current, `renderer_replaced: A newer ${mode === "viewer" ? "Viewer" : "Player"} renderer replaced this render session.`)
    const session: RenderSession = {
      renderSessionId: `render_${randomUUID()}`,
      mode,
      sourceId,
      sourceRevision: input.sourceRevision,
      rendererKind: meta.rendererKind,
      status: "ready",
      stateVersion: 0,
      stateSeq: 0,
      viewStateVersion: 0,
      runtimeEventSeq: 0,
      interactionSeq: 0,
      commandSeq: 0,
      rendererLastSeen: Date.now(),
      commands: [],
      pending: new Map(),
      requests: new Map(),
      scenarios: new Map(),
      activeScenario: null,
      resultReceipts: new Map(),
      interactionReceipts: new Map(),
      waiters: new Set(),
      interactions: [],
      observation: null,
      rendered: null,
      view: { zoom: 1, background: "#202226", width: 1, height: 1, ...input.view },
      catalog: mode === "viewer" && "catalog" in input ? input.catalog ?? null : null,
      userAgent: meta.userAgent?.slice(0, 512) ?? null,
    }
    this.sessions.set(session.renderSessionId, session)
    this.sessionBySource.set(sourceKey, session.renderSessionId)
    return this.publicSession(session)
  }

  async readCommands(renderSessionId: string, after: number, signal: AbortSignal) {
    const session = this.currentSession(renderSessionId)
    if (!session || session.status === "closed") return null
    session.rendererLastSeen = Date.now()
    const read = () => {
      while (session.commands.length) {
        const command = session.commands[0]
        if (command.commandSeq <= after) return []
        if (!command.executionState) {
          const conflict = this.commandConflict(session, command)
          if (conflict) {
            const pending = session.pending.get(command.requestId)!
            clearTimeout(pending.timeout)
            session.pending.delete(command.requestId)
            session.commands.shift()
            pending.reject(new Error(conflict))
            continue
          }
          command.executionState = { semanticStateVersion: session.stateVersion, viewStateVersion: session.viewStateVersion, runtimeEventSeq: session.runtimeEventSeq }
        }
        return [command]
      }
      session.status = "ready"
      return []
    }
    let commands = read()
    if (commands.length === 0) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timeout)
          session.waiters.delete(done)
          signal.removeEventListener("abort", done)
          resolve()
        }
        const timeout = setTimeout(done, 25_000)
        session.waiters.add(done)
        signal.addEventListener("abort", done, { once: true })
        if (signal.aborted) done()
      })
      if (this.currentSession(renderSessionId) !== session || String(session.status) === "closed") return null
      commands = read()
    }
    session.rendererLastSeen = Date.now()
    return { session: this.publicSession(session), commands }
  }

  submitResult(renderSessionId: string, input: z.infer<typeof rendererResultSchema>) {
    const session = this.currentSession(renderSessionId)
    if (!session) return false
    const digest = wireFingerprint(input)
    const receipt = session.resultReceipts.get(input.commandSeq)
    if (receipt) {
      if (receipt.requestId !== input.requestId || receipt.digest !== digest) throw new Error("result_conflict: command already acknowledged with a different result")
      session.rendererLastSeen = Date.now()
      return true
    }
    const command = session.commands[0]
    const pending = session.pending.get(input.requestId)
    if (!command || command.commandSeq !== input.commandSeq || command.requestId !== input.requestId || !pending) {
      throw new Error("result_conflict: command is stale or out of order")
    }
    const execution = command.executionState
    if (!execution) throw new Error("result_conflict: command was not dispatched")
    const runtimeEventSeq = input.value?.runtimeEventSeq
    if (input.ok && (!Number.isSafeInteger(runtimeEventSeq) || runtimeEventSeq! < execution.runtimeEventSeq || runtimeEventSeq! > session.runtimeEventSeq)) {
      throw new Error("result_conflict: snapshot interaction watermark is not acknowledged")
    }
    // Receipts retain only hashes, never another copy of screenshot/observation payloads.
    session.resultReceipts.set(input.commandSeq, { requestId: input.requestId, digest })
    if (session.resultReceipts.size > MAX_RENDER_REQUESTS_PER_SESSION) session.resultReceipts.delete(session.resultReceipts.keys().next().value!)
    clearTimeout(pending.timeout)
    session.pending.delete(input.requestId)
    session.commands = session.commands.filter(({ commandSeq }) => commandSeq > input.commandSeq)
    session.rendererLastSeen = Date.now()
    this.hooks.onActivity?.({ mode: session.mode, sourceId: session.sourceId })
    const semanticMutation = command.kind === "render" || command.kind === "update"
    session.stateSeq += 1
    // A failed operation batch can have applied a prefix. Invalidate the old version, never imply rollback.
    const conflict = !input.ok && input.error?.startsWith("state_version_conflict:")
    if (!conflict) {
      if (semanticMutation) session.stateVersion += 1
      if (command.kind === "view") session.viewStateVersion += 1
    }
    if (input.ok) {
      const semanticStateVersion = execution.semanticStateVersion + runtimeEventSeq! - execution.runtimeEventSeq + Number(semanticMutation)
      const viewStateVersion = execution.viewStateVersion + Number(command.kind === "view")
      const observation = input.value?.observation
      if (semanticMutation) session.observation = null
      if (isViewerObservation(observation) && semanticStateVersion === session.stateVersion) session.observation = observation
      if (command.kind === "render") session.rendered = input.value?.rendered as ViewerRendered ?? null
      if (command.kind === "view") session.view = { ...session.view, ...command.payload } as ViewerViewState
      session.status = "ready"
      const value = { ...input.value }
      if (typeof value.screenshotBase64 === "string") {
        const rendered = session.rendered
        value.component = rendered ? { packageId: rendered.packageId, componentId: rendered.componentId, packageName: rendered.packageName, componentName: rendered.componentName } : null
        value.view = { ...session.view }
      }
      pending.resolve({ renderSessionId, sourceRevision: session.sourceRevision, stateVersion: semanticStateVersion, semanticStateVersion, viewStateVersion, value })
    } else {
      if (semanticMutation && !conflict) session.observation = null
      if (command.kind === "render" && !conflict) session.rendered = null
      session.status = "failed"
      pending.reject(new Error(input.error || "Viewer renderer command failed."))
      if (command.kind === "view" || input.error?.includes("runtime command timed out")) {
        this.removeSession(session, "render_state_uncertain: the renderer may have changed; reopen Viewer or Player")
      }
    }
    return true
  }

  executeForProject(projectId: string, kind: ViewerBrokerCommand["kind"], payload: Record<string, unknown>, requestId?: string) {
    return this.executeForSource("viewer", projectId, kind, payload, requestId)
  }

  executeForArtifact(artifactId: string, kind: ViewerBrokerCommand["kind"], payload: Record<string, unknown>, requestId?: string) {
    return this.executeForSource("player", artifactId, kind, payload, requestId)
  }

  private executeForSource(mode: "viewer" | "player", sourceId: string, kind: ViewerBrokerCommand["kind"], payload: Record<string, unknown>, requestId?: string) {
    const sessionId = this.sessionBySource.get(`${mode}:${sourceId}`)
    const session = sessionId ? this.currentSession(sessionId) : undefined
    if (!session || Date.now() - session.rendererLastSeen > 45_000) return null
    return this.enqueue(session, kind, payload, requestId)
  }

  executeForSession(renderSessionId: string, expectedStateVersion: number, kind: "update" | "render", payload: Record<string, unknown>, requestId?: string) {
    const session = this.currentSession(renderSessionId)
    if (!session || Date.now() - session.rendererLastSeen > 45_000) return null
    if (!session.requests.has(requestId ?? "") && session.stateVersion !== expectedStateVersion) {
      throw new Error(`state_version_conflict: expected ${expectedStateVersion}, current ${session.stateVersion}`)
    }
    return this.enqueue(session, kind, payload, requestId, { expectedStateVersion })
  }

  executeViewForSession(renderSessionId: string, expectedViewStateVersion: number, payload: z.infer<typeof renderViewSchema>, requestId?: string) {
    const session = this.currentSession(renderSessionId)
    if (!session || Date.now() - session.rendererLastSeen > 45_000) return null
    if (!session.requests.has(requestId ?? "") && session.viewStateVersion !== expectedViewStateVersion) {
      throw new Error(`view_state_version_conflict: expected ${expectedViewStateVersion}, current ${session.viewStateVersion}`)
    }
    return this.enqueue(session, "view", payload, requestId, { expectedViewStateVersion })
  }

  executeCommand(renderSessionId: string, input: z.infer<typeof renderSessionCommandSchema>) {
    if (input.kind === "render" || input.kind === "update") return this.executeForSession(renderSessionId, input.expectedStateVersion, input.kind, input.payload, input.requestId)
    if (input.kind === "view") return this.executeViewForSession(renderSessionId, input.expectedViewStateVersion, input.payload, input.requestId)
    return this.executeReadForSession(renderSessionId, input.afterStateVersion, input.kind, input.requestId, input.afterViewStateVersion)
  }

  executeReadForSession(renderSessionId: string, afterStateVersion: number, kind: "capture" | "observe", requestId?: string, afterViewStateVersion = 0) {
    const session = this.currentSession(renderSessionId)
    if (!session || Date.now() - session.rendererLastSeen > 45_000) return null
    const payload = { afterStateVersion, afterViewStateVersion }
    if (requestId && session.requests.has(requestId)) return this.enqueue(session, kind, payload, requestId)
    if (session.stateVersion < afterStateVersion) {
      throw new Error(`state_version_not_reached: requested ${afterStateVersion}, current ${session.stateVersion}`)
    }
    if (session.viewStateVersion < afterViewStateVersion) throw new Error(`view_state_version_not_reached: requested ${afterViewStateVersion}, current ${session.viewStateVersion}`)
    return this.enqueue(session, kind, payload, requestId)
  }

  getSession(renderSessionId: string) {
    const session = this.currentSession(renderSessionId)
    return session ? this.publicSession(session) : null
  }

  getSessionRendererKind(renderSessionId: string): RendererKind | undefined {
    return this.currentSession(renderSessionId)?.rendererKind
  }

  runScenario(raw: z.input<typeof uiScenarioInputSchema>) {
    const input = uiScenarioInputSchema.parse(raw)
    const session = this.currentSession(input.renderSessionId)
    if (!session) return null
    const fingerprint = wireFingerprint(input)
    const existing = session.scenarios.get(input.requestId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error("request_id_conflict: scenario requestId was already used for different input")
      return existing.promise
    }
    if (Date.now() - session.rendererLastSeen > 45_000) return null
    if (session.activeScenario) throw new Error("scenario_busy: this render session already has a running scenario")
    if (input.sourceRevision !== session.sourceRevision) throw new Error("source_revision_conflict: scenario source does not match the renderer")
    if (input.expectedStateVersion !== session.stateVersion) throw new Error(`state_version_conflict: expected ${input.expectedStateVersion}, current ${session.stateVersion}`)
    if (input.expectedViewStateVersion !== session.viewStateVersion) throw new Error(`view_state_version_conflict: expected ${input.expectedViewStateVersion}, current ${session.viewStateVersion}`)
    if (!session.rendered) throw new Error("component_required: render a component before running a scenario")
    // ponytail: retain eight run receipts per renderer; use a durable evidence store if cross-session replay becomes necessary.
    while (session.scenarios.size >= 8) session.scenarios.delete(session.scenarios.keys().next().value!)
    session.activeScenario = input.requestId
    this.hooks.onActivity?.({ mode: session.mode, sourceId: session.sourceId })
    const promise = executeUiScenario(this, input).finally(() => { session.activeScenario = null })
    session.scenarios.set(input.requestId, { fingerprint, promise })
    return promise
  }

  hasActiveWork(mode: "viewer" | "player", sourceId: string) {
    const id = this.sessionBySource.get(`${mode}:${sourceId}`)
    const session = id ? this.currentSession(id) : undefined
    return Boolean(session && (session.pending.size > 0 || session.activeScenario !== null))
  }

  getInteractionsSince(renderSessionId: string, after: number) {
    const session = this.currentSession(renderSessionId)
    if (!session) throw new Error(this.getSessionError(renderSessionId))
    if (session.interactions[0] && after < session.interactions[0].interactionSeq - 1) {
      throw new Error("interaction_history_lost: the scenario exceeded the retained interaction window")
    }
    return structuredClone(session.interactions.filter((event) => event.interactionSeq > after))
  }

  getSessionError(renderSessionId: string) {
    const reason = this.closedReasons.get(renderSessionId)
    if (reason && Date.now() - reason.at <= RENDER_SESSION_TTL_MS) return reason.message
    this.closedReasons.delete(renderSessionId)
    return "Render session not found"
  }

  getBrowserTarget(renderSessionId: string) {
    const session = this.currentSession(renderSessionId)
    if (!session) return null
    if (session.mode === "viewer") {
      const project = this.getProject(session.sourceId)
      return project ? {
        projectId: session.sourceId,
        sourceRevision: project.sourceRevision,
        viewerUrl: project.viewerUrl,
      } : null
    }
    const artifact = this.getArtifact(session.sourceId)
    return artifact ? {
      artifactId: session.sourceId,
      digest: artifact.digest,
      playerUrl: artifact.playerUrl,
    } : null
  }

  getSessionForArtifact(artifactId: string) {
    const sessionId = this.sessionBySource.get(`player:${artifactId}`)
    const session = sessionId ? this.currentSession(sessionId) : undefined
    return session && Date.now() - session.rendererLastSeen <= 45_000 ? this.publicSession(session) : null
  }

  getViewerRenderer(projectId: string) {
    const sessionId = this.sessionBySource.get(`viewer:${projectId}`)
    const session = sessionId ? this.currentSession(sessionId) : undefined
    if (!session || Date.now() - session.rendererLastSeen > 45_000) return null
    return { session: this.publicSession(session), catalog: session.catalog }
  }

  recordInteraction(renderSessionId: string, input: z.infer<typeof rendererInteractionSchema>) {
    const session = this.currentSession(renderSessionId)
    if (!session || session.status === "closed") return null
    const digest = wireFingerprint(input)
    if (input.runtimeEventSeq <= session.runtimeEventSeq) {
      if (session.interactionReceipts.get(input.runtimeEventSeq) !== digest) throw new Error("interaction_conflict: event differs or its receipt has expired")
      session.rendererLastSeen = Date.now()
      return this.publicSession(session)
    }
    if (input.runtimeEventSeq !== session.runtimeEventSeq + 1) throw new Error(`interaction_sequence_gap: expected ${session.runtimeEventSeq + 1}, received ${input.runtimeEventSeq}`)
    session.runtimeEventSeq = input.runtimeEventSeq
    session.interactionSeq += 1
    session.stateSeq += 1
    session.stateVersion += 1
    session.observation = null
    session.rendererLastSeen = Date.now()
    session.interactionReceipts.set(input.runtimeEventSeq, digest)
    if (session.interactionReceipts.size > MAX_RENDER_REQUESTS_PER_SESSION) session.interactionReceipts.delete(session.interactionReceipts.keys().next().value!)
    session.interactions.push({ ...input, interactionSeq: session.interactionSeq, stateVersion: session.stateVersion, at: Date.now() })
    if (session.interactions.length > 100) session.interactions.splice(0, session.interactions.length - 100)
    this.hooks.onActivity?.({ mode: session.mode, sourceId: session.sourceId })
    return this.publicSession(session)
  }

  disconnectRenderer(renderSessionId: string) {
    const session = this.sessions.get(renderSessionId)
    if (session) this.removeSession(session, "Renderer disconnected. Reopen Viewer or Player to start a new session.")
  }

  invalidateProject(projectId: string) {
    const id = this.sessionBySource.get(`viewer:${projectId}`)
    const session = id ? this.sessions.get(id) : undefined
    if (session) this.removeSession(session, "Project source changed or was removed. Reopen Viewer for the current revision.")
    this.hooks.onProjectInvalidated?.(projectId)
  }

  pruneExpiredSessions() {
    for (const id of this.sessions.keys()) this.currentSession(id)
    for (const id of this.closedReasons.keys()) this.getSessionError(id)
  }

  close() {
    for (const session of this.sessions.values()) {
      this.closeSession(session, "Maker Host closed the render session.")
    }
    this.sessions.clear()
    this.sessionBySource.clear()
    this.closedReasons.clear()
  }

  private enqueue(session: RenderSession, kind: ViewerBrokerCommand["kind"], payload: Record<string, unknown>, requestedId: string = randomUUID(), expected: Pick<ViewerBrokerCommand, "expectedStateVersion" | "expectedViewStateVersion"> = {}) {
    const fingerprint = wireFingerprint({ kind, payload, ...expected })
    const existing = session.requests.get(requestedId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error("request_id_conflict: requestId was already used for a different Viewer command")
      return existing.promise
    }
    this.trimRequestCache(session)
    if (session.requests.size >= MAX_RENDER_REQUESTS_PER_SESSION) {
      throw new Error("render_request_limit_exceeded: too many commands are still pending")
    }
    session.commandSeq += 1
    session.status = "running"
    const command: ViewerBrokerCommand = { commandSeq: session.commandSeq, requestId: requestedId, kind, payload, ...expected }
    session.commands.push(command)
    const promise = new Promise<CommandResult>((resolve, reject) => {
      const timeout = setTimeout(() => {
        // An unacknowledged command may already have mutated the iframe. Never reuse this uncertain session.
        this.removeSession(session, "render_command_timeout: Viewer renderer did not answer within 30 seconds; execution status is unknown. Reopen Viewer or Player.")
      }, 30_000)
      session.pending.set(command.requestId, { resolve, reject, timeout })
    })
    session.requests.set(requestedId, { fingerprint, promise })
    this.hooks.onActivity?.({ mode: session.mode, sourceId: session.sourceId })
    for (const wake of session.waiters) wake()
    return promise
  }

  private trimRequestCache(session: RenderSession) {
    for (const requestId of session.requests.keys()) {
      if (session.requests.size < MAX_RENDER_REQUESTS_PER_SESSION) return
      if (!session.pending.has(requestId)) session.requests.delete(requestId)
    }
  }

  /** What produced a capture: renderer kind, source, browser and view. Used to tell visual-baseline environments apart. */
  rendererEnvironment(renderSessionId: string) {
    const session = this.currentSession(renderSessionId)
    if (!session) return null
    return {
      mode: session.mode,
      ...(session.mode === "viewer" ? { projectId: session.sourceId } : { artifactId: session.sourceId }),
      sourceRevision: session.sourceRevision,
      userAgent: session.userAgent,
      view: { ...session.view },
    }
  }

  private publicSession(session: RenderSession) {
    return {
      renderSessionId: session.renderSessionId,
      mode: session.mode,
      ...(session.mode === "viewer" ? { projectId: session.sourceId } : { artifactId: session.sourceId }),
      sourceRevision: session.sourceRevision,
      status: session.status,
      stateSeq: session.stateSeq,
      stateVersion: session.stateVersion,
      semanticStateVersion: session.stateVersion,
      viewStateVersion: session.viewStateVersion,
      commandSeq: session.commandSeq,
      interactionSeq: session.interactionSeq,
      lastAcceptedRuntimeEventSeq: session.runtimeEventSeq,
      latestInteraction: session.interactions.at(-1) ?? null,
      observation: session.observation,
      rendered: session.rendered,
      view: session.view,
    }
  }

  private commandConflict(session: RenderSession, command: ViewerBrokerCommand) {
    if (command.expectedStateVersion !== undefined && command.expectedStateVersion !== session.stateVersion) return `state_version_conflict: expected ${command.expectedStateVersion}, current ${session.stateVersion}`
    if (command.expectedViewStateVersion !== undefined && command.expectedViewStateVersion !== session.viewStateVersion) return `view_state_version_conflict: expected ${command.expectedViewStateVersion}, current ${session.viewStateVersion}`
    return null
  }

  private sourceRevision(mode: "viewer" | "player", sourceId: string) {
    return mode === "viewer" ? this.getProject(sourceId)?.sourceRevision : this.getArtifact(sourceId)?.digest
  }

  private currentSession(renderSessionId: string) {
    const session = this.sessions.get(renderSessionId)
    if (!session) return undefined
    if (Date.now() - session.rendererLastSeen > RENDER_SESSION_TTL_MS) {
      this.removeSession(session, "Renderer session expired. Reopen Viewer or Player.")
      return undefined
    }
    if (this.sourceRevision(session.mode, session.sourceId) !== session.sourceRevision) {
      this.removeSession(session, "The render source revision changed.")
      return undefined
    }
    return session
  }

  private removeSession(session: RenderSession, message: string) {
    this.closedReasons.set(session.renderSessionId, { message, at: Date.now() })
    if (this.closedReasons.size > MAX_RENDER_REQUESTS_PER_SESSION) this.closedReasons.delete(this.closedReasons.keys().next().value!)
    this.closeSession(session, message)
    this.sessions.delete(session.renderSessionId)
    const sourceKey = `${session.mode}:${session.sourceId}`
    if (this.sessionBySource.get(sourceKey) === session.renderSessionId) this.sessionBySource.delete(sourceKey)
    this.hooks.onSessionRemoved?.({
      mode: session.mode,
      sourceId: session.sourceId,
      renderSessionId: session.renderSessionId,
      reason: message,
      rendererKind: session.rendererKind,
    })
  }

  private closeSession(session: RenderSession, message: string) {
    session.status = "closed"
    for (const pending of session.pending.values()) {
      clearTimeout(pending.timeout)
      pending.reject(new Error(message))
    }
    session.pending.clear()
    session.requests.clear()
    session.scenarios.clear()
    session.activeScenario = null
    session.resultReceipts.clear()
    session.interactionReceipts.clear()
    session.commands = []
    for (const wake of session.waiters) wake()
    session.waiters.clear()
  }
}

function wireFingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value, (_key, item) => (
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
      : item
  ))).digest("hex")
}

const cursorSchema = z.string().regex(/^[a-f0-9]{64}:[0-9]{1,15}$/)

function queryPage(fingerprint: string, cursor: string | undefined, limit: number, total: number) {
  const offset = cursor ? Number(cursor.split(":")[1]) : 0
  if (cursor && (!cursor.startsWith(`${fingerprint}:`) || !Number.isSafeInteger(offset) || offset >= total)) return null
  return { offset, total, nextCursor: offset + limit < total ? `${fingerprint}:${offset + limit}` : null }
}

export function registerViewerMcpTools(
  server: McpServer,
  broker: ViewerRenderBroker,
  getProject: (projectId: string) => ViewerProject | undefined,
  getArtifact: (artifactId: string) => PlayerArtifact | null = () => null,
  listArtifacts: () => PlayerArtifact[] = () => [],
  listProjects: () => ViewerProject[] = () => [],
  getAssetAnalysis: (projectId: string) => ProjectAssetAnalysis | undefined = () => undefined,
  ensureRenderer?: (target: RendererTarget) => Promise<boolean>,
  resolveLocaleStrings?: (source: { mode: "viewer" | "player"; sourceId: string; locale: string }) => Promise<string | null>,
) {
  // Without a connected page, let the Host open one headlessly; failures stay visible next to browser_required.
  const connectRenderer = async (target: RendererTarget): Promise<{ connected: boolean; headlessError?: string }> => {
    if (!ensureRenderer) return { connected: false }
    try {
      return { connected: await ensureRenderer(target) }
    } catch (error) {
      return { connected: false, headlessError: formatError(error) }
    }
  }
  const sessionBrowserRequired = (renderSessionId: string) => {
    const target = broker.getBrowserTarget(renderSessionId)
    return target
      ? toolResult({ ok: false, code: "browser_required", renderSessionId, ...target })
      : toolResult({ ok: false, code: "render_session_not_found", renderSessionId }, true)
  }

  server.registerTool("list_viewer_components", {
    title: "List FairyGUI Viewer components",
    description: "List Viewer projects and their stable package/component IDs. Passing projectId connects a Host headless browser automatically for Host-owned and session-preview projects when headless rendering is enabled; open viewerUrl in a browser and retry if browserRequired is still true.",
    inputSchema: z.object({ projectId: z.string().min(1).optional() }),
    annotations: { readOnlyHint: true },
  }, async ({ projectId }) => {
    const projects = projectId ? [getProject(projectId)].filter((value): value is ViewerProject => value !== undefined) : listProjects()
    if (projectId && projects.length === 0) return toolResult({ ok: false, code: "project_not_found", projectId }, true)
    // Only a request for one project opens a page; listing everything never launches renderers.
    const headlessError = projectId && !broker.getViewerRenderer(projectId)?.catalog ? (await connectRenderer({ projectId })).headlessError : undefined
    return toolResult({
      ok: true,
      ...(headlessError ? { headlessError } : {}),
      projects: projects.map((project) => {
        const renderer = broker.getViewerRenderer(project.projectId)
        return {
          projectId: project.projectId,
          fairyguiProjectId: project.fairyguiProjectId,
          name: project.name,
          sourceOwner: project.sourceOwner,
          ...(project.backendSession ? { backendSession: project.backendSession } : {}),
          sourceRevision: project.sourceRevision,
          viewerUrl: project.viewerUrl,
          browserRequired: renderer?.catalog === null || !renderer,
          renderSession: renderer ? {
            renderSessionId: renderer.session.renderSessionId,
            sourceRevision: renderer.session.sourceRevision,
            status: renderer.session.status,
            stateVersion: renderer.session.stateVersion,
            semanticStateVersion: renderer.session.semanticStateVersion,
            viewStateVersion: renderer.session.viewStateVersion,
          } : null,
          packages: renderer?.catalog?.packages ?? [],
        }
      }),
    })
  })

  server.registerTool("render_component_preview", {
    title: "Render FairyGUI component preview",
    description: "Render a component in Viewer using stable package and component resource IDs, optionally attaching a Canvas PNG screenshot. Connects a Host headless browser automatically for Host-owned and session-preview projects when headless rendering is enabled; returns browser_required with viewerUrl otherwise. Affects render-session memory only.",
    inputSchema: z.object({
      projectId: z.string().min(1),
      requestId: agentRequestIdSchema,
      packageId: z.string().min(1),
      componentId: z.string().min(1),
      capture: z.boolean().default(true),
    }),
    annotations: { readOnlyHint: true },
  }, async ({ projectId, requestId, packageId, componentId, capture }) => {
    const project = getProject(projectId)
    if (!project) return toolResult({ ok: false, code: "project_not_found", projectId }, true)
    try {
      let result = broker.executeForProject(projectId, "render", { packageId, componentId, capture }, requestId)
      let headlessError: string | undefined
      if (!result) {
        const connection = await connectRenderer({ projectId })
        headlessError = connection.headlessError
        if (connection.connected) result = broker.executeForProject(projectId, "render", { packageId, componentId, capture }, requestId)
      }
      if (!result) return toolResult({ ok: false, code: "browser_required", projectId, sourceRevision: project.sourceRevision, viewerUrl: project.viewerUrl, ...(headlessError ? { headlessError } : {}) })
      return commandToolResult(await result)
    } catch (error) {
      return toolResult({ ok: false, code: "render_failed", message: formatError(error) }, true)
    }
  })

  server.registerTool("update_render_session", {
    title: "Update FairyGUI render session",
    description: "Apply whitelisted temporary UI properties, controller changes, transitions, or semantic interactions to a connected Viewer or Player session. Affects render-session memory only; never edits projects or artifacts.",
    inputSchema: z.object({
      renderSessionId: z.string().min(1),
      requestId: agentRequestIdSchema,
      expectedStateVersion: z.number().int().nonnegative(),
      operations: z.array(viewerOperationSchema).min(1).max(100),
    }),
  }, async ({ renderSessionId, requestId, expectedStateVersion, operations }) => {
    try {
      const result = broker.executeForSession(renderSessionId, expectedStateVersion, "update", { operations }, requestId)
      return result ? commandToolResult(await result) : sessionBrowserRequired(renderSessionId)
    } catch (error) {
      return toolResult({ ok: false, code: "render_session_error", message: formatError(error) }, true)
    }
  })

  server.registerTool("set_render_view", {
    title: "Set FairyGUI render view, responsive fitMode, locale, or UI branch",
    description: "Change zoom, background, viewport size, responsive fitMode ('contain' vs 'fullscreen' to trigger real root Relations), live localization (locale / stringsXml), or FairyGUI UI branch through the shared Broker. Uses viewStateVersion, independently of semanticStateVersion (the legacy stateVersion).",
    inputSchema: z.object({ renderSessionId: z.string().min(1), requestId: agentRequestIdSchema, expectedViewStateVersion: versionSchema, view: renderViewSchema }),
  }, async ({ renderSessionId, requestId, expectedViewStateVersion, view }) => {
    try {
      let resolvedView = view
      if (typeof view.locale === "string" && view.stringsXml === undefined) {
        const trimmedLocale = view.locale.trim()
        if (!trimmedLocale) {
          resolvedView = { ...view, locale: "", stringsXml: "" }
        } else if (resolveLocaleStrings) {
          const current = broker.getSession(renderSessionId)
          if (current) {
            const sourceId = "artifactId" in current ? current.artifactId : current.projectId
            const xml = await resolveLocaleStrings({ mode: current.mode, sourceId, locale: trimmedLocale })
            if (xml === null) {
              return toolResult({
                ok: false,
                code: "locale_not_found",
                locale: trimmedLocale,
                message: `未找到已保存的语言包 "${trimmedLocale}"；请先调用 save_locale_strings 保存译文，或直接传入 stringsXml。`,
              }, true)
            }
            resolvedView = { ...view, locale: trimmedLocale, stringsXml: xml }
          }
        }
      }
      const result = broker.executeViewForSession(renderSessionId, expectedViewStateVersion, resolvedView, requestId)
      return result ? commandToolResult(await result) : sessionBrowserRequired(renderSessionId)
    } catch (error) {
      return toolResult({ ok: false, code: "render_session_error", message: formatError(error) }, true)
    }
  })

  server.registerTool("inspect_project_assets", {
    title: "Inspect FairyGUI project assets",
    description: "Page browser-owned advisory issues or one resource's references. Repeat identical selectors with nextCursor until null; use issueId to page all affected resource keys. Cursors bind the analysis snapshot. This is not proof that resources can be safely deleted.",
    inputSchema: z.object({
      projectId: z.string().min(1),
      packageId: z.string().regex(ASSET_RESOURCE_ID_PATTERN).optional(),
      resourceId: z.string().regex(ASSET_RESOURCE_ID_PATTERN).optional(),
      direction: z.enum(["incoming", "outgoing", "both"]).default("both"),
      limit: z.number().int().min(1).max(500).default(100),
      cursor: cursorSchema.optional(),
      issueId: cursorSchema.optional().describe("Read all resource keys for a snapshot-bound issueId returned by an earlier inspection."),
    }),
    annotations: { readOnlyHint: true },
  }, async ({ projectId, packageId, resourceId, direction, limit, cursor, issueId }) => {
    const project = getProject(projectId)
    if (!project) return toolResult({ ok: false, code: "project_not_found", projectId }, true)
    if (project.sourceOwner === "session") return toolResult({ ok: false, code: "asset_analysis_unavailable", message: "Session previews load only the rendered component's resources. Use an authorized saved project for a complete asset analysis." }, true)
    const analysis = getAssetAnalysis(projectId)
    if (!analysis || analysis.sourceRevision !== project.sourceRevision) {
      return toolResult({
        ok: false,
        code: "browser_required",
        projectId,
        sourceRevision: project.sourceRevision,
        assetManagerUrl: project.assetManagerUrl,
        message: "Open Asset Manager to scan and register the current browser-authorized project revision.",
      })
    }
    if ((packageId && !resourceId) || (!packageId && resourceId)) {
      return toolResult({ ok: false, code: "invalid_resource_selector", message: "packageId and resourceId must be provided together." }, true)
    }

    const snapshot = wireFingerprint(analysis)
    const fingerprint = wireFingerprint({ snapshot, projectId, packageId, resourceId, direction, issueId })
    const common = { ok: true, projectId, sourceRevision: analysis.sourceRevision, analysisOwner: analysis.analysisOwner, trust: analysis.trust, assetManagerUrl: project.assetManagerUrl }
    const invalidCursor = () => toolResult({ ok: false, code: "cursor_invalid_or_stale", message: "Restart this query without a cursor; its snapshot or selector changed." }, true)
    if (issueId) {
      if (packageId || resourceId) return toolResult({ ok: false, code: "invalid_resource_selector", message: "Use issueId without packageId/resourceId." }, true)
      const issueIndex = Number(issueId.split(":")[1])
      const issue = analysis.issues[issueIndex]
      if (!issueId.startsWith(`${snapshot}:`) || !issue) return toolResult({ ok: false, code: "issue_invalid_or_stale" }, true)
      const page = queryPage(fingerprint, cursor, limit, issue.resourceKeys.length)
      if (!page) return invalidCursor()
      return toolResult({ ...common, ...page, issue: compactAssetIssue(issue, issueId), resourceKeys: issue.resourceKeys.slice(page.offset, page.offset + limit), truncated: page.nextCursor !== null })
    }

    if (!packageId || !resourceId) {
      const page = queryPage(fingerprint, cursor, limit, analysis.issues.length)
      if (!page) return invalidCursor()
      return toolResult({
        ...common,
        ...page,
        summary: summarizeAssetAnalysis(analysis),
        issues: analysis.issues.slice(page.offset, page.offset + limit).map((issue, index) => compactAssetIssue(issue, `${snapshot}:${page.offset + index}`)),
        truncated: page.nextCursor !== null,
      })
    }

    const key = assetResourceKey(packageId, resourceId)
    const resource = analysis.resources.find((candidate) => candidate.key === key)
    if (!resource) return toolResult({ ok: false, code: "resource_not_found", projectId, packageId, resourceId }, true)
    const resourceByKey = new Map(analysis.resources.map((candidate) => [candidate.key, candidate]))
    const issues = analysis.issues.flatMap((issue, index) => issue.resourceKeys.includes(key) ? [{ issue, issueId: `${snapshot}:${index}` }] : [])
    const incoming = direction === "outgoing" ? [] : analysis.references.filter(({ targetKey }) => targetKey === key)
    const outgoing = direction === "incoming" ? [] : analysis.references.filter(({ sourceKey }) => sourceKey === key)
    const page = queryPage(fingerprint, cursor, limit, Math.max(issues.length, incoming.length, outgoing.length))
    if (!page) return invalidCursor()
    const compactReference = (reference: ProjectAssetAnalysis["references"][number]) => ({
      ...reference,
      source: reference.sourceKey === "project" ? { key: "project", name: "Project settings" } : resourceByKey.get(reference.sourceKey) ?? { key: reference.sourceKey, missing: true },
      target: resourceByKey.get(reference.targetKey) ?? { key: reference.targetKey, missing: true },
    })
    return toolResult({
      ...common,
      ...page,
      resource,
      issues: issues.slice(page.offset, page.offset + limit).map(({ issue, issueId }) => compactAssetIssue(issue, issueId)),
      issuesTotal: issues.length,
      issuesTruncated: issues.length > page.offset + limit,
      references: {
        incoming: incoming.slice(page.offset, page.offset + limit).map(compactReference),
        outgoing: outgoing.slice(page.offset, page.offset + limit).map(compactReference),
        incomingTotal: incoming.length,
        outgoingTotal: outgoing.length,
        truncated: incoming.length > page.offset + limit || outgoing.length > page.offset + limit,
      },
    })
  })

  server.registerTool("list_artifact_components", {
    title: "List published FairyGUI artifact components",
    description: "Page artifact summaries, then pass artifactId to page its package/component catalog. Repeat the same query with nextCursor until null. Host validates content; verification.source is host-published only for publish_artifact outputs, while client-declared sources are not Host-verified publishing provenance.",
    inputSchema: z.object({ artifactId: z.string().min(1).optional(), limit: z.number().int().min(1).max(500).default(100), cursor: cursorSchema.optional() }),
    annotations: { readOnlyHint: true },
  }, async ({ artifactId, limit, cursor }) => {
    const artifacts = artifactId ? [getArtifact(artifactId)].filter((value): value is PlayerArtifact => value !== null) : listArtifacts().sort((a, b) => a.artifactId.localeCompare(b.artifactId))
    if (artifactId && artifacts.length === 0) return toolResult({ ok: false, code: "artifact_not_found", artifactId }, true)
    const fingerprint = wireFingerprint({ artifactId, artifacts })
    const entries = artifactId ? artifacts[0].packages.flatMap((pkg) => (pkg.components.length ? pkg.components : [null]).map((component) => ({ pkg, component }))) : []
    const page = queryPage(fingerprint, cursor, limit, artifactId ? entries.length : artifacts.length)
    if (!page) return toolResult({ ok: false, code: "cursor_invalid_or_stale", message: "Restart this query without a cursor; its catalog or selector changed." }, true)
    return toolResult({ ok: true, ...page, pageKind: artifactId ? "catalog" : "artifacts", artifacts: (artifactId ? artifacts : artifacts.slice(page.offset, page.offset + limit)).map(({ artifactId: id, playerUrl, digest, packages, source, verification }) => {
      const selected = entries.slice(page.offset, page.offset + limit)
      return {
        artifactId: id, playerUrl, digest, source, verification,
        packageCount: packages.length, componentCount: packages.reduce((count, pkg) => count + pkg.components.length, 0),
        ...(artifactId ? { packages: [...new Set(selected.map(({ pkg }) => pkg))].map((pkg) => ({ ...pkg, components: selected.flatMap((entry) => entry.pkg === pkg && entry.component ? [entry.component] : []) })) } : {}),
      }
    }) })
  })

  server.registerTool("open_artifact_player", {
    title: "Open published FairyGUI artifact Player",
    description: "Ensure a Player render session for an immutable artifact and return its playerUrl and renderSession. Connects a Host headless browser automatically when headless rendering is enabled; returns browserRequired: true (plus any headlessError) otherwise. verification.source is host-published only for publish_artifact outputs; client-declared sources are not Host-verified publishing provenance.",
    inputSchema: z.object({ artifactId: z.string().min(1) }),
    annotations: { readOnlyHint: true },
  }, async ({ artifactId }) => {
    const artifact = getArtifact(artifactId)
    if (!artifact) return toolResult({ ok: false, code: "artifact_not_found", artifactId }, true)
    let renderSession = broker.getSessionForArtifact(artifactId)
    let headlessError: string | undefined
    if (!renderSession) {
      const connection = await connectRenderer({ artifactId })
      headlessError = connection.headlessError
      if (connection.connected) renderSession = broker.getSessionForArtifact(artifactId)
    }
    return toolResult({ ok: true, artifactId, digest: artifact.digest, source: artifact.source, verification: artifact.verification, playerUrl: artifact.playerUrl, browserRequired: !renderSession, renderSession, ...(headlessError ? { headlessError } : {}) })
  })

  server.registerTool("render_artifact_component", {
    title: "Render published FairyGUI artifact component",
    description: "Render a component through native UIPackage in Player using stable artifact, package, and component IDs, optionally attaching a Canvas PNG screenshot. Connects a Host headless browser automatically when headless rendering is enabled; returns browser_required with playerUrl otherwise. Affects render-session memory only.",
    inputSchema: z.object({
      artifactId: z.string().min(1),
      requestId: agentRequestIdSchema,
      packageId: z.string().min(1),
      componentId: z.string().min(1),
      capture: z.boolean().default(true),
    }),
    annotations: { readOnlyHint: true },
  }, async ({ artifactId, requestId, packageId, componentId, capture }) => {
    const artifact = getArtifact(artifactId)
    if (!artifact) return toolResult({ ok: false, code: "artifact_not_found", artifactId }, true)
    const component = artifact.packages.find((pkg) => pkg.packageId === packageId)?.components.find((item) => item.id === componentId)
    if (!component) return toolResult({ ok: false, code: "artifact_component_not_found", artifactId, packageId, componentId }, true)
    try {
      let result = broker.executeForArtifact(artifactId, "render", { packageId, componentId, capture }, requestId)
      let headlessError: string | undefined
      if (!result) {
        const connection = await connectRenderer({ artifactId })
        headlessError = connection.headlessError
        if (connection.connected) result = broker.executeForArtifact(artifactId, "render", { packageId, componentId, capture }, requestId)
      }
      if (!result) return toolResult({ ok: false, code: "browser_required", artifactId, digest: artifact.digest, playerUrl: artifact.playerUrl, ...(headlessError ? { headlessError } : {}) })
      return commandToolResult(await result)
    } catch (error) {
      return toolResult({ ok: false, code: "render_failed", message: formatError(error) }, true)
    }
  })

  server.registerTool("get_render_observation", {
    title: "Get FairyGUI render observation",
    description: "Read the current Viewer or Player object tree, controllers, control values, and recent interaction state.",
    inputSchema: z.object({
      renderSessionId: z.string().min(1),
      requestId: agentRequestIdSchema,
      afterStateVersion: z.number().int().nonnegative(),
      afterViewStateVersion: versionSchema.default(0),
    }),
    annotations: { readOnlyHint: true },
  }, async ({ renderSessionId, requestId, afterStateVersion, afterViewStateVersion }) => {
    try {
      const result = broker.executeReadForSession(renderSessionId, afterStateVersion, "observe", requestId, afterViewStateVersion)
      return result ? commandToolResult(await result) : sessionBrowserRequired(renderSessionId)
    } catch (error) {
      return toolResult({ ok: false, code: "render_session_error", message: formatError(error) }, true)
    }
  })

  server.registerTool("capture_render_screenshot", {
    title: "Capture FairyGUI render screenshot",
    description: "Capture the current Viewer or Player LayaAir canvas as a PNG image.",
    inputSchema: z.object({
      renderSessionId: z.string().min(1),
      requestId: agentRequestIdSchema,
      afterStateVersion: z.number().int().nonnegative(),
      afterViewStateVersion: versionSchema.default(0),
    }),
    annotations: { readOnlyHint: true },
  }, async ({ renderSessionId, requestId, afterStateVersion, afterViewStateVersion }) => {
    try {
      const result = broker.executeReadForSession(renderSessionId, afterStateVersion, "capture", requestId, afterViewStateVersion)
      return result ? commandToolResult(await result) : sessionBrowserRequired(renderSessionId)
    } catch (error) {
      return toolResult({ ok: false, code: "render_session_error", message: formatError(error) }, true)
    }
  })

  server.registerTool("run_ui_scenario", {
    title: "Run FairyGUI UI scenario",
    description: "Run up to 20 steps / 100 temporary operations, assertions, condition waits and one optional PNG in a rendered Viewer or Player session (256 KiB input; 30 seconds maximum). Stops at the first failure without rollback. The renderer retains its last eight run receipts: repeat identical input/requestId to retrieve one. Never retry failed actions under a new ID without inspecting state. Does not edit or save a project or Artifact.",
    inputSchema: uiScenarioInputSchema,
  }, async (input) => {
    try {
      const result = broker.runScenario(input)
      if (!result) return sessionBrowserRequired(input.renderSessionId)
      const completed = await result
      return commandToolResult(completed, completed.value.passed === false)
    } catch (error) {
      return toolResult({ ok: false, code: "scenario_rejected", message: formatError(error) }, true)
    }
  })

  server.registerTool("audit_responsive_layout", {
    title: "Audit responsive Relations across target aspect ratios (detects HUD collisions and clipping)",
    description: "Automatically test a rendered Viewer or Player component across target screen resolutions (default: ultrawide 2340×1080 and 4:3 tablet 1024×768) under fitMode='fullscreen' to exercise real FairyGUI Relations, compare visible sibling bounding boxes against the baseline design layout to report NEW HUD collisions and out-of-bounds clipping, and restore the original view afterward. Read-only; affects render-session memory only.",
    inputSchema: z.object({
      renderSessionId: z.string().min(1),
      expectedViewStateVersion: versionSchema,
      viewports: z.array(z.object({
        name: z.string().min(1).max(64),
        width: z.number().int().min(320).max(4096),
        height: z.number().int().min(240).max(4096),
      })).min(1).max(6).optional().describe("Target viewports to test under fullscreen Relations (defaults to ultrawide 2340×1080 and 4:3 1024×768)"),
    }),
    annotations: { readOnlyHint: true },
  }, async ({ renderSessionId, expectedViewStateVersion, viewports }) => {
    const session = broker.getSession(renderSessionId)
    if (!session) return sessionBrowserRequired(renderSessionId)
    if (session.viewStateVersion !== expectedViewStateVersion) {
      return toolResult({
        ok: false,
        code: "view_state_version_conflict",
        expectedViewStateVersion,
        currentViewStateVersion: session.viewStateVersion,
      }, true)
    }
    const originalView = { ...session.view }
    const targets = viewports ?? [
      { name: "ultrawide-21x9", width: 2340, height: 1080 },
      { name: "tablet-4x3", width: 1024, height: 768 },
    ]
    let currentViewVer = session.viewStateVersion
    const semVer = session.semanticStateVersion
    let restored = false
    const restoreOriginalView = async () => {
      if (restored) return
      restored = true
      const restoreCmd = broker.executeViewForSession(
        renderSessionId,
        currentViewVer,
        {
          width: originalView.width,
          height: originalView.height,
          fitMode: originalView.fitMode ?? "contain",
          zoom: originalView.zoom,
        },
        randomUUID(),
      )
      if (restoreCmd) {
        const restoredRes = await restoreCmd
        currentViewVer = restoredRes.viewStateVersion
      }
    }
    try {
      // 1. Observe baseline in contain mode (design size)
      if (originalView.fitMode === "fullscreen") {
        const toContain = broker.executeViewForSession(renderSessionId, currentViewVer, { fitMode: "contain" }, randomUUID())
        if (!toContain) return sessionBrowserRequired(renderSessionId)
        const r = await toContain
        currentViewVer = r.viewStateVersion
      }
      const baseObsCmd = broker.executeReadForSession(renderSessionId, semVer, "observe", randomUUID(), currentViewVer)
      if (!baseObsCmd) return sessionBrowserRequired(renderSessionId)
      const baseObsRes = await baseObsCmd
      const baselineTree = (baseObsRes.value as { observation?: ViewerObservation })?.observation?.objectTree
      if (!baselineTree) {
        return toolResult({ ok: false, code: "no_rendered_component", message: "当前渲染会话尚未渲染组件，请先调用 render_component_preview 或 render_artifact_component。" }, true)
      }

      // 2. Test each target viewport under fullscreen Relations
      const results: ResponsiveViewportAudit[] = []
      for (const vp of targets) {
        const setCmd = broker.executeViewForSession(
          renderSessionId,
          currentViewVer,
          { width: vp.width, height: vp.height, fitMode: "fullscreen" },
          randomUUID(),
        )
        if (!setCmd) return sessionBrowserRequired(renderSessionId)
        const setRes = await setCmd
        currentViewVer = setRes.viewStateVersion

        const obsCmd = broker.executeReadForSession(renderSessionId, semVer, "observe", randomUUID(), currentViewVer)
        if (!obsCmd) return sessionBrowserRequired(renderSessionId)
        const obsRes = await obsCmd
        const targetTree = (obsRes.value as { observation?: ViewerObservation })?.observation?.objectTree
        if (!targetTree) continue
        results.push(analyzeResponsiveObservation(baselineTree, targetTree, vp))
      }

      await restoreOriginalView()

      const allPassed = results.every((r) => r.passed)
      return toolResult({
        ok: true,
        renderSessionId,
        componentName: baselineTree.name,
        baselineSize: { width: baselineTree.width, height: baselineTree.height },
        allPassed,
        results,
        viewStateVersion: currentViewVer,
        hint: allPassed
          ? "所测分辨率下未检测到新增同级 HUD 重叠碰撞或明显出界裁切。"
          : "检测到自适应布局冲突：请根据 newCollisions 与 outOfBounds 调整 Relations 锚点、组件尺寸或窄屏紧凑策略后复检。",
      }, false)
    } catch (error) {
      return toolResult({ ok: false, code: "responsive_audit_error", message: formatError(error) }, true)
    } finally {
      try {
        await restoreOriginalView()
      } catch {
        // Best-effort restoration if renderer closed mid-audit.
      }
    }
  })
}

export type ResponsiveCollisionIssue = {
  nodeA: string
  nodeB: string
  overlapWidth: number
  overlapHeight: number
  overlapRatio: number
}

export type ResponsiveOutOfBoundsIssue = {
  node: string
  x: number
  y: number
  width: number
  height: number
  overflowEdges: Array<"left" | "top" | "right" | "bottom">
}

export type ResponsiveViewportAudit = {
  viewport: { name: string; width: number; height: number }
  rootSize: { width: number; height: number }
  passed: boolean
  newCollisions: ResponsiveCollisionIssue[]
  outOfBounds: ResponsiveOutOfBoundsIssue[]
}

function collectForegroundBoxes(tree: ViewerObjectSnapshot) {
  const rootW = Math.max(1, tree.width)
  const rootH = Math.max(1, tree.height)
  const children = Array.isArray(tree.children) ? tree.children : []
  return children
    .filter((child) => {
      if (child.visible === false) return false
      if (child.width <= 1 || child.height <= 1) return false
      // Exclude full-bleed backgrounds, dimmers, and window frames covering >= 85% of root.
      const coversFull = child.width >= rootW * 0.85 && child.height >= rootH * 0.85
      return !coversFull
    })
    .map((child) => ({
      id: child.id,
      name: child.name || child.id,
      x: child.x,
      y: child.y,
      width: child.width,
      height: child.height,
    }))
}

function computeBoxOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
) {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.width, b.x + b.width)
  const y2 = Math.min(a.y + a.height, b.y + b.height)
  const overlapW = Math.max(0, x2 - x1)
  const overlapH = Math.max(0, y2 - y1)
  const overlapArea = overlapW * overlapH
  const minArea = Math.max(1, Math.min(a.width * a.height, b.width * b.height))
  return { overlapW, overlapH, overlapRatio: overlapArea / minArea }
}

export function analyzeResponsiveObservation(
  baselineTree: ViewerObjectSnapshot,
  targetTree: ViewerObjectSnapshot,
  viewport: { name: string; width: number; height: number },
): ResponsiveViewportAudit {
  const baseBoxes = collectForegroundBoxes(baselineTree)
  const baseOverlappingPairs = new Set<string>()
  for (let i = 0; i < baseBoxes.length; i += 1) {
    for (let j = i + 1; j < baseBoxes.length; j += 1) {
      const a = baseBoxes[i]!
      const b = baseBoxes[j]!
      const ov = computeBoxOverlap(a, b)
      if (ov.overlapW >= 4 && ov.overlapH >= 4) {
        baseOverlappingPairs.add(`${a.id}::${b.id}`)
        baseOverlappingPairs.add(`${b.id}::${a.id}`)
      }
    }
  }

  const targetBoxes = collectForegroundBoxes(targetTree)
  const newCollisions: ResponsiveCollisionIssue[] = []
  for (let i = 0; i < targetBoxes.length; i += 1) {
    for (let j = i + 1; j < targetBoxes.length; j += 1) {
      const a = targetBoxes[i]!
      const b = targetBoxes[j]!
      if (baseOverlappingPairs.has(`${a.id}::${b.id}`)) continue
      const ov = computeBoxOverlap(a, b)
      if (ov.overlapW >= 12 && ov.overlapH >= 12 && ov.overlapRatio >= 0.12) {
        newCollisions.push({
          nodeA: a.name,
          nodeB: b.name,
          overlapWidth: Math.round(ov.overlapW),
          overlapHeight: Math.round(ov.overlapH),
          overlapRatio: Number(ov.overlapRatio.toFixed(2)),
        })
      }
    }
  }

  const outOfBounds: ResponsiveOutOfBoundsIssue[] = []
  const tol = 12
  for (const box of targetBoxes) {
    const edges: ResponsiveOutOfBoundsIssue["overflowEdges"] = []
    if (box.x < -tol) edges.push("left")
    if (box.y < -tol) edges.push("top")
    if (box.x + box.width > viewport.width + tol) edges.push("right")
    if (box.y + box.height > viewport.height + tol) edges.push("bottom")
    if (edges.length > 0) {
      outOfBounds.push({
        node: box.name,
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.round(box.width),
        height: Math.round(box.height),
        overflowEdges: edges,
      })
    }
  }

  return {
    viewport,
    rootSize: { width: Math.round(targetTree.width), height: Math.round(targetTree.height) },
    passed: newCollisions.length === 0 && outOfBounds.length === 0,
    newCollisions: newCollisions.slice(0, 30),
    outOfBounds: outOfBounds.slice(0, 30),
  }
}

function compactAssetIssue(issue: ProjectAssetAnalysis["issues"][number], issueId: string) {
  return {
    issueId,
    kind: issue.kind,
    severity: issue.severity,
    label: issue.label,
    detail: issue.detail,
    resourceCount: issue.resourceKeys.length,
    resourceKeys: issue.resourceKeys.slice(0, 20),
    truncated: issue.resourceKeys.length > 20,
  }
}

function commandToolResult(result: CommandResult, isError = false) {
  const screenshotBase64 = typeof result.value.screenshotBase64 === "string" ? result.value.screenshotBase64 : null
  const { screenshotBase64: _screenshotBase64, ...commandValue } = result.value
  const value = {
    ok: !isError,
    ...result,
    value: commandValue,
    screenshot: screenshotBase64
      ? { attached: true, mimeType: "image/png" }
      : { attached: false },
  }
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(value) },
      ...(screenshotBase64 ? [{ type: "image" as const, data: screenshotBase64, mimeType: "image/png" }] : []),
    ],
    structuredContent: value,
    ...(isError ? { isError: true } : {}),
  }
}

function toolResult(value: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value,
    ...(isError ? { isError: true } : {}),
  }
}

function formatError(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function isViewerObservation(value: unknown): value is ViewerObservation {
  const observation = value as Partial<ViewerObservation> | null
  return !!observation && typeof observation.objectTree === "object" && Array.isArray(observation.controllers)
}
