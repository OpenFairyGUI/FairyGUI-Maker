import { randomBytes, randomUUID } from "node:crypto"
import { access, realpath, stat } from "node:fs/promises"
import { basename, dirname, resolve } from "node:path"
import { serve, type ServerType } from "@hono/node-server"
import { serveStatic } from "@hono/node-server/serve-static"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import {
  BackendRuntime,
  createNodeBackendHostController,
  createNodeBackendRuntime,
  type BackendMethodCallEvent,
  type BackendSessionEvent,
} from "@openfairygui/backend/node"
import { createOpenFairyGuiMcpServer, type OpenFairyGuiMcpToolPolicy } from "@openfairygui/mcp"
import { Hono } from "hono"
import { HTTPException } from "hono/http-exception"
import { z } from "zod"

import { EXTERNAL_CLI_CATALOG } from "../agent-catalog"
import type { ProjectAssetAnalysis } from "../asset-analysis"
import { ImportDraftStore } from "../design-import/draft-store"
import { DesignPluginHost } from "../design-plugins/host"
import { DesignPluginRegistry } from "../design-plugins/registry"
import { UploadError } from "../upload"
import { registerApi } from "./api"
import { DesktopAgentService } from "./agent-runner"
import { ArtifactStore } from "./artifacts"
import { createPublicAssetMatcher, hostGuard, tokensMatch } from "./auth"
import { createHostBackendFileSystem, assertNotPrivateMakerPath } from "./backend-files"
import { createTrackedRuntime, recordBackendActivity, trackBackendResult } from "./backend-tracking"
import { BoardCaptureService } from "./board-capture"
import { SessionCompiledPreviewService } from "./compiled-preview"
import { DesignHandoffStore, registerDesignHandoffTools } from "./design-handoff"
import { DesktopCheckpointService, MAX_CHECKPOINTS_PER_PROJECT } from "./desktop-checkpoints"
import { DesktopProjectService } from "./desktop-projects"
import { detectExternalCliEngines, ExternalCliAgentEngine, type ExternalCliEngineId } from "./external-cli-engine"
import { GameExportService } from "./export-game"
import { GeneratedAssetStore, registerGeneratedAssetTools } from "./generated-assets"
import { registerCraftAndI18nTools } from "./craft-and-i18n-tools"
import { registerExternalMediaTools } from "./external-media-tools"
import {
  entriesToCsv,
  extractProjectStringsFromUam,
  extractSessionStrings,
  LocalizationService,
  parseLocalizationCsv,
} from "./localization"
import { HOST_INSTRUCTIONS, PACKAGE_VERSION, VIEW_ONLY_INSTRUCTIONS, WEB_DIST, logger } from "./host-config"
import type { BackendActivity, BackendSession, McpSession, RegisteredProject, StartMakerHostOptions } from "./host-types"
import { testImageProviderConnection, type ImageGenRuntimeConfig } from "./image-providers"
import { createMcpEndpoint } from "./mcp-endpoint"
import {
  CLIENT_METADATA_ARG_KEYS,
  createApplyTransactionNoticeHooks,
  withClientMetadataStrippingTools,
} from "./mcp-text-mirror"
import { auditSessionFootprint, lintSessionCraft } from "./ui-craft-linter"
import { createHostProjectSnapshot, type HostProjectSnapshot } from "./project-snapshot"
import { formatProjectUiSpecForPrompt, ProjectSpecService } from "./project-spec"
import { createSessionPublisher, sessionPublishInput } from "./publish"
import { createHeadlessBrowser, type HeadlessBrowser } from "./headless-browser"
import { HostSaveGrants, saveGrantFailureSchema } from "./save-grants"
import { advanceSessionPreview, sessionPreviewInput, sessionPreviewResult } from "./session-preview"
import { uploadLimits } from "./upload-limits"
import { ViewerRenderBroker, registerViewerMcpTools, type RendererTarget } from "./viewer"
import { MAKER_SESSION_READ_LIMITS } from "../viewer-protocol"
import { VisualBaselineStore, registerVisualBaselineTools } from "./visual-baselines"

// A cold browser start plus LayaAir runtime boot; well under the MCP client timeout.
const HEADLESS_RENDERER_TIMEOUT_MS = 30_000
// When an interactive renderer (e.g. Desktop Studio) was just invalidated by a session edit,
// give its in-place hot-swap a brief window to reconnect before spawning a redundant hidden headless window.
const INTERACTIVE_HOTSWAP_RECENT_WINDOW_MS = 5_000
const INTERACTIVE_HOTSWAP_GRACE_MS = 2_000

const hostOptionsSchema = z.object({
  port: z.number().int().min(0).max(65_535),
  token: z.string().min(24, "FAIRYGUI_MAKER_TOKEN must contain at least 24 characters").optional(),
  approvalToken: z.string().min(24, "FAIRYGUI_MAKER_APPROVAL_TOKEN must contain at least 24 characters").max(256).optional(),
})

export async function startMakerHost(options: StartMakerHostOptions = {}) {
  const webDist = resolve(options.webDist ?? WEB_DIST)
  await access(resolve(webDist, "index.html")).catch(() => {
    throw new Error("FairyGUI Maker web assets are missing. Reinstall the package or run `pnpm build`.")
  })
  // Only installed build outputs are anonymous/CORS-readable; never user uploads or APIs.
  // Refresh on miss for safe top-level `/assets/<file>` paths so rebuilding `dist/web/` never breaks CORS.
  const publicAssets = await createPublicAssetMatcher(webDist)
  const parsed = hostOptionsSchema.parse({
    port: options.port ?? Number(process.env.FAIRYGUI_MAKER_PORT ?? 3847),
    token: options.token ?? process.env.FAIRYGUI_MAKER_TOKEN,
    approvalToken: options.approvalToken ?? process.env.FAIRYGUI_MAKER_APPROVAL_TOKEN,
  })
  const host = "127.0.0.1"
  const token = parsed.token ?? randomBytes(24).toString("base64url")
  const approvalToken = parsed.approvalToken ?? randomBytes(24).toString("base64url")
  if (tokensMatch(approvalToken, token)) throw new Error("FAIRYGUI_MAKER_APPROVAL_TOKEN must differ from FAIRYGUI_MAKER_TOKEN")
  const startedAt = new Date().toISOString()
  const backendSessions = new Map<string, BackendSession>()
  const backendActivity: BackendActivity[] = []
  const mcpSessions = new Map<string, McpSession>()
  const projects = new Map<string, RegisteredProject>()
  const projectSources = new Map<string, HostProjectSnapshot>()
  const assetAnalyses = new Map<string, ProjectAssetAnalysis>()
  const projectSource = options.projectPath ? await createHostProjectSnapshot(options.projectPath) : null
  const dataDir = resolve(options.dataDir ?? process.env.FAIRYGUI_MAKER_DATA_DIR ?? ".fairygui-maker")
  const artifactStore = new ArtifactStore(dataDir)
  const importDraftStore = new ImportDraftStore(dataDir)
  await artifactStore.init()
  await importDraftStore.init()
  let origin = ""
  let headless: HeadlessBrowser | null = null
  const headlessSessionByUrl = new Map<string, string>()
  const recentInteractiveInvalidatedAt = new Map<string, number>()
  const connectingRenderers = new Map<string, Promise<boolean>>()
  const sourceUrl = (mode: "viewer" | "player", sourceId: string) => mode === "viewer"
    ? projects.get(sourceId)?.viewerUrl ?? (origin ? `${origin}/projects/${sourceId}/viewer` : "")
    : artifactStore.get(sourceId)?.playerUrl ?? (origin ? `${origin}/artifacts/${sourceId}/player` : "")
  const parseSourceUrl = (url: string): { mode: "viewer" | "player"; sourceId: string } | null => {
    try {
      const { pathname } = new URL(url)
      const viewerMatch = /^\/projects\/([^/]+)\/viewer$/.exec(pathname)
      if (viewerMatch) return { mode: "viewer", sourceId: decodeURIComponent(viewerMatch[1]) }
      const playerMatch = /^\/artifacts\/([^/]+)\/player$/.exec(pathname)
      if (playerMatch) return { mode: "player", sourceId: decodeURIComponent(playerMatch[1]) }
    } catch {
      return null
    }
    return null
  }
  const renderBroker = new ViewerRenderBroker(
    (projectId) => projects.get(projectId),
    (artifactId) => artifactStore.get(artifactId),
    {
      onActivity({ mode, sourceId }) {
        const url = sourceUrl(mode, sourceId)
        if (url) headless?.touch(url)
      },
      onProjectInvalidated(projectId) {
        const url = sourceUrl("viewer", projectId)
        if (!url) return
        headlessSessionByUrl.delete(url)
        void headless?.closePage(url)
      },
      onSessionRemoved({ mode, sourceId, renderSessionId, reason, rendererKind }) {
        if (rendererKind === "interactive" && reason.includes("Project source changed or was removed")) {
          recentInteractiveInvalidatedAt.set(`${mode}:${sourceId}`, Date.now())
        }
        const url = sourceUrl(mode, sourceId)
        if (!url || headlessSessionByUrl.get(url) !== renderSessionId) return
        headlessSessionByUrl.delete(url)
        void headless?.closePage(url)
      },
    },
  )
  const desktopMode = options.desktopMode === true
  const allowedProjectRoots: string[] = desktopMode
    ? (options.projectPath ? [await realpath(options.projectPath)] : [])
    : [await realpath(options.projectPath ?? process.cwd())]
  const authorizeProjectRoot = (canonicalDir: string) => {
    const normalized = process.platform === "win32" ? canonicalDir.toLowerCase() : canonicalDir
    const exists = allowedProjectRoots.some((root) => (process.platform === "win32" ? root.toLowerCase() : root) === normalized)
    if (!exists) allowedProjectRoots.push(canonicalDir)
  }
  let handleSessionEvent: ((event: BackendSessionEvent) => void) | null = null
  let handleMethodCall: ((event: BackendMethodCallEvent) => void) | null = null
  const ownedBackend = options.runtime
    ? null
    : createNodeBackendRuntime({
      allowedProjectRoots,
      fileSystem: await createHostBackendFileSystem(dataDir),
      sessionReadLimits: MAKER_SESSION_READ_LIMITS,
      maxSessionCheckpoints: MAX_CHECKPOINTS_PER_PROJECT,
      // Desktop Studio keeps an open project alive until the user explicitly closes it or exits the app;
      // never expire clean sessions on an idle timer while the Studio window is open.
      ...(desktopMode ? { idleSessionTimeoutMs: 0 } : {}),
      onSessionEvent: (event) => handleSessionEvent?.(event),
      onMethodCall: (event) => handleMethodCall?.(event),
    })
  const backend = options.runtime ?? ownedBackend!
  const nativeBackend = backend instanceof BackendRuntime ? backend : undefined
  const hostController = nativeBackend ? createNodeBackendHostController(nativeBackend) : undefined
  if (options.allowSave?.length && projectSource) throw new Error("--allow-save needs the full Host; view mode never writes projects")
  const preauthorizedProjects = await Promise.all((options.allowSave ?? []).map(async (input) => {
    const target = await realpath(resolve(input)).catch(() => { throw new Error(`--allow-save project not found: ${input}`) })
    // A .fairy path names its project directory, which is what Backend sessions report.
    return (await stat(target)).isFile() ? dirname(target) : target
  }))
  const saveGrants = new HostSaveGrants(backend, preauthorizedProjects)
  const ownerSessions = new Set<string>()
  const savePolicy = (operation: "saveSession" | "materializeSession"): OpenFairyGuiMcpToolPolicy => ({
    requiredFields: ["expectedRevision"],
    failureSchema: saveGrantFailureSchema,
    beforeCall(input) {
      const failure = saveGrants.authorize(operation, input)
      if (failure) trackBackendResult(backendSessions, backendActivity, operation, input, failure)
      return failure
    },
  })
  const checkpoints = new DesktopCheckpointService(dataDir)
  const projectSpecs = new ProjectSpecService(dataDir)
  const localization = new LocalizationService(dataDir)
  const resolveProjectPathForRenderSource = (source: { mode: "viewer" | "player"; sourceId: string }): string | null => {
    if (source.mode === "viewer") {
      const project = projects.get(source.sourceId)
      if (project?.backendSession?.sessionId) {
        const snap = runtime.getSession({ sessionId: project.backendSession.sessionId })
        if (snap.ok) return snap.data.canonicalProjectPath
      }
      if (project?.fairyPath) return dirname(project.fairyPath)
      return null
    }
    const artifact = artifactStore.get(source.sourceId)
    if (artifact?.source?.kind === "host-publish" && artifact.source.sessionId) {
      const snap = runtime.getSession({ sessionId: artifact.source.sessionId })
      if (snap.ok && snap.data.canonicalProjectPath) return snap.data.canonicalProjectPath
      for (const project of projects.values()) {
        if (project.backendSession?.sessionId === artifact.source.sessionId && project.fairyPath) {
          return dirname(project.fairyPath)
        }
      }
    }
    const projectPath = (artifact?.source as { projectPath?: string } | undefined)?.projectPath
    return typeof projectPath === "string" && projectPath ? projectPath : null
  }
  const resolveLocaleStringsForRender = async (source: { mode: "viewer" | "player"; sourceId: string; locale: string }): Promise<string | null> => {
    const projectPath = resolveProjectPathForRenderSource(source)
    if (!projectPath) return null
    return localization.getLocaleStringsXml(projectPath, source.locale)
  }
  let invalidateBoardForProject: ((projectId: string) => void) | null = null
  let invalidateCompiledPreviewForSession: ((sessionId: string) => void) | null = null
  handleSessionEvent = (event) => {
    if (event.kind === "idleExpired" || event.kind === "closed") {
      backendSessions.delete(event.sessionId)
      saveGrants.invalidateSession(event.sessionId)
      checkpoints.clearSession(event.sessionId)
      invalidateCompiledPreviewForSession?.(event.sessionId)
      for (const project of projects.values()) {
        if (project.backendSession?.sessionId !== event.sessionId) continue
        projects.delete(project.projectId)
        assetAnalyses.delete(project.projectId)
        renderBroker.invalidateProject(project.projectId)
        invalidateBoardForProject?.(project.projectId)
      }
      return
    }
    if (event.kind === "reverted" || event.kind === "checkpointRestored") {
      invalidateCompiledPreviewForSession?.(event.sessionId)
      const now = new Date().toISOString()
      const current = backendSessions.get(event.sessionId) ?? {
        id: event.sessionId,
        projectName: event.canonicalProjectPath ? basename(event.canonicalProjectPath) : "In-memory project",
        createdAt: now,
      }
      backendSessions.set(event.sessionId, {
        ...current,
        projectName: event.canonicalProjectPath ? basename(event.canonicalProjectPath) : current.projectName,
        revision: event.revision,
        lastSavedRevision: event.lastSavedRevision,
        dirty: event.dirty,
        lockHeld: event.lockHeld,
        lastActivityAt: now,
        lastMethod: event.kind,
        lastError: null,
      })
      for (const project of projects.values()) {
        if (project.backendSession?.sessionId !== event.sessionId) continue
        projects.set(project.projectId, advanceSessionPreview(project, {
          sessionId: event.sessionId,
          revision: event.revision,
          lastSavedRevision: event.lastSavedRevision,
          dirty: event.dirty,
        }))
        assetAnalyses.delete(project.projectId)
        renderBroker.invalidateProject(project.projectId)
        invalidateBoardForProject?.(project.projectId)
      }
    }
  }
  handleMethodCall = (event) => {
    if (event.method === "closeSession" && event.sessionId) {
      if (event.phase === "before") saveGrants.beginClose(event.sessionId)
      else saveGrants.endClose(event.sessionId)
    }
    if (event.phase === "after") {
      recordBackendActivity(backendActivity, {
        method: event.method,
        sessionId: event.sessionId ?? null,
        errorCode: event.ok === false ? (event.errorCode ?? "backend_error") : null,
      })
    }
  }
  const runtime = createTrackedRuntime(backend, backendSessions, backendActivity, saveGrants, (method, input, result) => {
    if (!result?.ok || !["openSession", "openProjectSession", "applyTransaction", "saveSession", "materializeSession", "closeSession"].includes(method)) return
    const sessionId = result.data?.sessionId ?? input?.sessionId
    if (sessionId) {
      invalidateCompiledPreviewForSession?.(sessionId)
      if (method === "applyTransaction" && Array.isArray(input?.operations)) {
        checkpoints.recordTransaction(sessionId, {
          fromRevision: typeof input.expectedRevision === "number" ? input.expectedRevision : Math.max(0, (result.data?.revision ?? 1) - 1),
          toRevision: typeof result.data?.revision === "number" ? result.data.revision : 0,
          operations: input.operations,
        })
      } else if (method === "saveSession") {
        checkpoints.markSessionSaved(sessionId)
      } else if (method === "closeSession") {
        checkpoints.clearSession(sessionId)
      }
    }
    for (const project of projects.values()) {
      if (project.backendSession?.sessionId !== sessionId) continue
      if (["openSession", "openProjectSession", "closeSession"].includes(method)) projects.delete(project.projectId)
      else projects.set(project.projectId, advanceSessionPreview(project, result.data))
      assetAnalyses.delete(project.projectId)
      renderBroker.invalidateProject(project.projectId)
      invalidateBoardForProject?.(project.projectId)
    }
  }, { observeViaNativeHook: Boolean(ownedBackend) })
  const viewOnly = projectSource !== null
  const compiledPreview = new SessionCompiledPreviewService({ runtime, backendRuntime: nativeBackend })
  invalidateCompiledPreviewForSession = (sessionId) => compiledPreview.invalidateSession(sessionId)
  const publisher = createSessionPublisher({ runtime, backendRuntime: nativeBackend, artifactStore, workRoot: resolve(dataDir, "publishes") })
  await publisher.init()
  const gameExport = new GameExportService(runtime, dataDir, nativeBackend)
  await gameExport.init()
  const visualBaselines = new VisualBaselineStore(dataDir)
  await visualBaselines.init()
  const designPluginRegistry = new DesignPluginRegistry({
    dataDir,
    builtinPluginsDir: options.builtinPluginsDir,
  })
  await designPluginRegistry.init()
  const designPluginHost = new DesignPluginHost(designPluginRegistry, options.resolveDesignPluginSecrets)
  const designHandoffs = new DesignHandoffStore(dataDir, designPluginRegistry, designPluginHost, nativeBackend)
  await designHandoffs.init()
  const generatedAssets = new GeneratedAssetStore(dataDir, nativeBackend)
  await generatedAssets.init()
  let hostImageGenConfig: ImageGenRuntimeConfig | null = options.imageGenConfig ?? null
  const app = new Hono()
  let allowedHosts = new Set<string>()
  let allowedOrigins = new Set<string>()
  let closing = false

  const ensureSessionPreview = (
    sessionId: string,
    expectedRevision: number,
    meta?: { name?: string; directoryName?: string; fairyPath?: string },
  ) => {
    const result = sessionPreviewResult(runtime, sessionId, expectedRevision)
    if (!result.ok) return result
    const existing = [...projects.values()].find((project) => project.backendSession?.sessionId === sessionId)
    if (existing && existing.backendSession?.revision === result.state.revision && existing.backendSession.dirty === result.state.dirty
      && existing.backendSession.lastSavedRevision === result.state.lastSavedRevision) return { ok: true as const, project: existing }
    const now = new Date().toISOString()
    const projectId = existing?.projectId ?? `project_${randomUUID()}`
    const project = advanceSessionPreview({
      projectId, bindingId: existing?.bindingId ?? randomUUID(), fairyguiProjectId: result.state.project.projectId,
      name: meta?.name ?? existing?.name ?? backendSessions.get(sessionId)?.projectName ?? "Backend session",
      directoryName: meta?.directoryName ?? existing?.directoryName ?? "Backend session",
      fairyPath: meta?.fairyPath ?? existing?.fairyPath ?? "",
      revision: existing?.revision ?? 0, sourceRevision: "", sourceOwner: "session", access: "read-only", status: "ready",
      viewerUrl: `${origin}/projects/${projectId}/viewer`,
      assetManagerUrl: existing?.assetManagerUrl ?? `${origin}/projects/${projectId}/assets`,
      createdAt: existing?.createdAt ?? now, updatedAt: now,
    }, result.state)
    projects.set(projectId, project)
    renderBroker.invalidateProject(projectId)
    return { ok: true as const, project }
  }
  const desktopProjects = new DesktopProjectService({
    dataDir,
    runtime,
    backendRuntime: nativeBackend,
    projects,
    assetAnalyses,
    saveGrants,
    publisher,
    gameExport,
    checkpoints,
    projectSpecs,
    sampleProjectsDir: options.sampleProjectsDir,
    sampleWorkspaceDir: options.sampleWorkspaceDir,
    authorizeProjectRoot,
    ensureSessionPreview,
  })
  await desktopProjects.init()

  const headlessOptions = options.headless && typeof options.headless === "object" ? options.headless : {}
  headless = options.headless
    ? createHeadlessBrowser({
      token,
      channel: headlessOptions.channel,
      maxPages: headlessOptions.maxPages,
      idleTtlMs: headlessOptions.idleTtlMs,
      launchBrowser: headlessOptions.launchBrowser,
      now: headlessOptions.now,
      isBusy(url) {
        const source = parseSourceUrl(url)
        return source ? renderBroker.hasActiveWork(source.mode, source.sourceId) : false
      },
      onPageClosed(url) {
        const sessionId = headlessSessionByUrl.get(url)
        headlessSessionByUrl.delete(url)
        if (sessionId) renderBroker.disconnectRenderer(sessionId)
      },
    })
    : null
  const resolveHeadlessTarget = (target: RendererTarget) => {
    if ("projectId" in target) {
      const project = projects.get(target.projectId)
      // Browser-authorized projects are read through the person's own directory handle, which a Host browser cannot use.
      if (!project || project.sourceOwner === "browser") return null
      return {
        key: `viewer:${target.projectId}:${project.sourceRevision}`,
        url: project.viewerUrl,
        revision: project.sourceRevision,
        currentRevision: () => projects.get(target.projectId)?.sourceRevision ?? null,
        connectedSessionId: () => {
          const renderer = renderBroker.getViewerRenderer(target.projectId)
          return renderer?.catalog ? renderer.session.renderSessionId : null
        },
      }
    }
    const artifact = artifactStore.get(target.artifactId)
    if (!artifact) return null
    return {
      key: `player:${target.artifactId}:${artifact.digest}`,
      url: artifact.playerUrl,
      revision: artifact.digest,
      currentRevision: () => artifactStore.get(target.artifactId)?.digest ?? null,
      connectedSessionId: () => renderBroker.getSessionForArtifact(target.artifactId)?.renderSessionId ?? null,
    }
  }
  const ensureRenderer = headless ? async (target: RendererTarget) => {
    const resolved = resolveHeadlessTarget(target)
    if (!resolved) return false
    const sourceKey = "projectId" in target ? `viewer:${target.projectId}` : `player:${target.artifactId}`
    if (resolved.connectedSessionId()) {
      recentInteractiveInvalidatedAt.delete(sourceKey)
      headless.touch(resolved.url)
      return true
    }
    const inFlight = connectingRenderers.get(resolved.key)
    if (inFlight) return inFlight
    const pending = (async () => {
      // If an interactive Desktop/browser renderer was just invalidated by a session edit,
      // briefly wait for its in-place hot-swap to reconnect before launching a hidden headless window.
      const invalidatedAt = recentInteractiveInvalidatedAt.get(sourceKey)
      if (invalidatedAt !== undefined && Date.now() - invalidatedAt <= INTERACTIVE_HOTSWAP_RECENT_WINDOW_MS) {
        const graceDeadline = Date.now() + INTERACTIVE_HOTSWAP_GRACE_MS
        while (Date.now() < graceDeadline) {
          if (closing || resolved.currentRevision() !== resolved.revision) return false
          if (resolved.connectedSessionId()) {
            recentInteractiveInvalidatedAt.delete(sourceKey)
            return true
          }
          await new Promise((done) => setTimeout(done, 50))
        }
        recentInteractiveInvalidatedAt.delete(sourceKey)
      }
      if (closing || resolved.currentRevision() !== resolved.revision) return false
      if (resolved.connectedSessionId()) return true
      // No renderer is connected for this target, so replace any stale or errored headless tab at the same URL.
      await headless.open(resolved.url, { reload: true })
      for (const deadline = Date.now() + HEADLESS_RENDERER_TIMEOUT_MS; Date.now() < deadline; await new Promise((done) => setTimeout(done, 100))) {
        if (closing || resolved.currentRevision() !== resolved.revision) return false
        const sessionId = resolved.connectedSessionId()
        if (sessionId) {
          if (headless.hasPage(resolved.url)) {
            if (renderBroker.getSessionRendererKind(sessionId) === "interactive") {
              // An interactive renderer (e.g. Desktop Studio) connected first; never bind it to the headless page and close the unneeded hidden tab.
              void headless.closePage(resolved.url)
            } else {
              headlessSessionByUrl.set(resolved.url, sessionId)
            }
          }
          return true
        }
      }
      if (resolved.currentRevision() === resolved.revision) await headless.closePage(resolved.url)
      return false
    })().finally(() => {
      if (connectingRenderers.get(resolved.key) === pending) connectingRenderers.delete(resolved.key)
    })
    connectingRenderers.set(resolved.key, pending)
    return pending
  } : undefined

  const createMcpServer = () => {
    const applyTransactionHooks = viewOnly ? null : createApplyTransactionNoticeHooks(runtime)
    const server = viewOnly
      ? new McpServer({ name: "fairygui-maker", version: PACKAGE_VERSION }, { instructions: VIEW_ONLY_INSTRUCTIONS })
      : createOpenFairyGuiMcpServer({
        runtime,
        name: "fairygui-maker",
        version: PACKAGE_VERSION,
        instructions: HOST_INSTRUCTIONS,
        textContentMode: "json",
        stripClientMetadataKeys: [...CLIENT_METADATA_ARG_KEYS],
        beforeValidate: applyTransactionHooks!.beforeValidate,
        toolPolicies: {
          openfairygui_backend_save_session: savePolicy("saveSession"),
          openfairygui_backend_materialize_session: savePolicy("materializeSession"),
          openfairygui_backend_apply_transaction: {
            afterCall: applyTransactionHooks!.afterCall,
          },
        },
      })
    const toolServer = withClientMetadataStrippingTools(server)
    registerViewerMcpTools(
      toolServer,
      renderBroker,
      (projectId) => projects.get(projectId),
      (artifactId) => artifactStore.get(artifactId),
      () => artifactStore.list(artifactStore.count()).map(({ artifactId }) => artifactStore.get(artifactId)!),
      () => [...projects.values()],
      (projectId) => assetAnalyses.get(projectId),
      ensureRenderer,
      resolveLocaleStringsForRender,
    )
    // Baselines live in Maker's data directory, never in projects, so view mode offers them too.
    registerVisualBaselineTools(toolServer, renderBroker, visualBaselines)
    registerDesignHandoffTools(toolServer, designHandoffs, runtime, viewOnly)
    registerGeneratedAssetTools(toolServer, generatedAssets, runtime, viewOnly, {
      getImageGenConfig: () => hostImageGenConfig,
      generateImage: options.generateImage,
    })
    registerExternalMediaTools(toolServer, runtime, viewOnly, { dataDir })
    registerCraftAndI18nTools(toolServer, runtime, localization, viewOnly, projectSpecs, nativeBackend)
    if (!viewOnly) toolServer.registerTool("open_session_preview", {
      title: "Open an unsaved Backend session in Viewer",
      description: "Create a read-only Viewer source for an explicit Backend session revision. Uses public session-model and resource-byte reads; does not save files or request a Save Grant. Call list_viewer_components or render_component_preview next: with headless rendering enabled the Host connects automatically; otherwise open viewerUrl in a browser. Edits and saves invalidate the previous renderer.",
      inputSchema: sessionPreviewInput,
      annotations: { readOnlyHint: true },
    }, async ({ sessionId, expectedRevision }) => {
      const result = ensureSessionPreview(sessionId, expectedRevision)
      const value = result.ok ? { ok: true, project: result.project, browserRequired: !renderBroker.getViewerRenderer(result.project.projectId) } : result
      return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value, ...(result.ok ? {} : { isError: true }) }
    })
    if (!viewOnly) toolServer.registerTool("publish_artifact", {
      title: "Publish a saved Backend session as a Player artifact",
      description: "Publish the saved project of an explicit, clean Backend session revision with the Player's LayaAir profile and import the output as an immutable artifact (verification.source host-published). Save first; unsaved edits are refused. Writes only Maker's private data directory, never the project, and skips project plugins and code generation. Call open_artifact_player or render_artifact_component next: with headless rendering enabled the Host connects automatically; otherwise open playerUrl in a browser.",
      inputSchema: sessionPublishInput,
    }, async (input) => {
      const result = await publisher.publish(input)
      let qualitySummary: Record<string, unknown> | undefined
      if (result.ok) {
        const footprint = auditSessionFootprint({ runtime, sessionId: input.sessionId })
        const craft = lintSessionCraft({ runtime, sessionId: input.sessionId, maxIssues: 20 })
        if (footprint.ok && craft.ok) {
          const commonPkg = footprint.packages.find((p) => p.isSharedPackage)
          const topErrors = craft.issues
            .filter((i) => i.severity === "error")
            .slice(0, 3)
            .map((i) => `[${i.ruleId}] ${i.packageName}/${i.componentName}${i.nodeName ? `->${i.nodeName}` : ""}: ${i.message}`)
          qualitySummary = {
            totalEstimatedRgbaMB: footprint.summary.totalEstimatedRgbaMB,
            ...(commonPkg ? { commonRgbaMB: commonPkg.estimatedRgbaMB } : {}),
            craftScore: craft.summary.score,
            craftErrorCount: craft.summary.errorCount,
            craftWarningCount: craft.summary.warningCount,
            ...(topErrors.length > 0 ? { topCraftErrors: topErrors } : {}),
            ...(footprint.warnings.length > 0 ? { footprintWarnings: footprint.warnings.slice(0, 4) } : {}),
          }
        }
      }
      const value = result.ok ? {
        ok: true,
        artifact: {
          artifactId: result.artifact.artifactId, importId: result.artifact.importId, name: result.artifact.name, digest: result.artifact.digest,
          source: result.artifact.source, verification: result.artifact.verification, playerUrl: result.artifact.playerUrl,
          packages: result.artifact.packages.map(({ packageId, packageName, components }) => ({ packageId, packageName, components: components.length })),
        },
        browserRequired: !renderBroker.getSessionForArtifact(result.artifact.artifactId),
        ...(qualitySummary ? { qualitySummary } : {}),
      } : result
      return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value, ...(result.ok ? {} : { isError: true }) }
    })
    return server
  }
  const mcp = createMcpEndpoint(mcpSessions, createMcpServer)
  const boardCapture = new BoardCaptureService({
    getProject: (projectId) => projects.get(projectId),
    renderBroker,
    ensureRenderer,
    resolveLocaleStrings: (projectId, locale) => resolveLocaleStringsForRender({ mode: "viewer", sourceId: projectId, locale }),
  })
  invalidateBoardForProject = (projectId) => boardCapture.invalidateProject(projectId)
  const createTurnCheckpoint = async (ckptInput: {
    projectPath: string
    sessionId: string
    threadId: string
    turnMessageId: string
    label: string
  }) => {
    const snap = runtime.getSession({ sessionId: ckptInput.sessionId })
    if (!snap.ok) return null
    let backendCheckpointId: string | undefined
    if (hostController) {
      const captured = await hostController.createCheckpoint({
        sessionId: ckptInput.sessionId,
        expectedRevision: snap.data.revision,
        label: ckptInput.label.trim().slice(0, 80) || "AI 修改前检查点",
      })
      if (captured.ok) backendCheckpointId = captured.data.checkpointId
    }
    const meta = await checkpoints.createCheckpoint({
      ...ckptInput,
      beforeRevision: snap.data.revision,
      beforeLastSavedRevision: snap.data.lastSavedRevision,
      ...(backendCheckpointId ? { backendCheckpointId } : {}),
    })
    return { checkpointId: meta.checkpointId, beforeRevision: meta.beforeRevision }
  }
  const getSessionRevision = (sessionId: string) => {
    const snap = runtime.getSession({ sessionId })
    return snap.ok ? snap.data.revision : null
  }
  const resolveUiSpecMarkdown = async (projectPath: string) => formatProjectUiSpecForPrompt(await projectSpecs.getSpec(projectPath))
  const desktopAgent = new DesktopAgentService({
    dataDir,
    createMcpServer,
    decideSaveApproval: (approvalRequestId, decision) => saveGrants.decide(approvalRequestId, decision),
    createModel: options.createAgentModel,
    resolveUiSpecMarkdown,
    createTurnCheckpoint,
    getSessionRevision,
    generatedAssets,
    importGeneratedAssets: (importInput) => generatedAssets.importAssetsToSession(importInput, runtime),
    generateImage: options.generateImage,
  })
  const externalCliEngines = Object.fromEntries(
    EXTERNAL_CLI_CATALOG.map((item) => [
      item.id,
      new ExternalCliAgentEngine(item.id, {
        dataDir,
        getMcpEndpoint: () => ({ url: `${origin}/mcp`, token }),
        threadStore: desktopAgent,
        createCheckpoint: createTurnCheckpoint,
        getCurrentRevision: getSessionRevision,
        checkLinkedMcpClient: options.checkLinkedMcpClient,
        syncLinkedMcpClient: options.syncLinkedMcpClient,
        spawner: options.externalCliSpawner,
      }),
    ]),
  ) as Record<ExternalCliEngineId, ExternalCliAgentEngine>

  const previewProjectId = (draftId: string) => `project_${draftId.slice("draft_".length)}`
  const draftPreviewGenerations = new Map<string, string>()
  const ensureDraftPreview = async (draftId: string) => {
    const projectId = previewProjectId(draftId)
    const draft = importDraftStore.get(draftId)
    const generatedRoot = importDraftStore.getGeneratedProjectPath(draftId)
    if (!draft?.generated || !generatedRoot) throw new Error("Import draft has not been compiled")
    const existing = projects.get(projectId)
    if (existing && draftPreviewGenerations.get(projectId) === generatedRoot) return existing
    if (existing) removeDraftPreview(draftId)
    const source = await createHostProjectSnapshot(generatedRoot)
    if (importDraftStore.getGeneratedProjectPath(draftId) !== generatedRoot) throw new Error("Import draft generation changed during preview loading")
    const now = new Date().toISOString()
    const project: RegisteredProject = {
      projectId,
      fairyguiProjectId: source.fairyguiProjectId,
      bindingId: draftId.slice("draft_".length),
      name: `${draft.input.name} Preview`,
      directoryName: "Import Draft",
      fairyPath: source.fairyPath,
      revision: 1,
      sourceRevision: source.sourceRevision,
      sourceOwner: "host",
      access: "read-only",
      status: "ready",
      viewerUrl: `${origin}/projects/${projectId}/viewer`,
      assetManagerUrl: `${origin}/projects/${projectId}/assets`,
      createdAt: now,
      updatedAt: now,
    }
    projects.set(projectId, project)
    projectSources.set(projectId, source)
    draftPreviewGenerations.set(projectId, generatedRoot)
    return project
  }
  const removeDraftPreview = (draftId: string) => {
    const projectId = previewProjectId(draftId)
    projects.delete(projectId)
    projectSources.delete(projectId)
    draftPreviewGenerations.delete(projectId)
    assetAnalyses.delete(projectId)
    renderBroker.invalidateProject(projectId)
    compiledPreview.invalidateProject(projectId)
  }

  app.use("*", hostGuard({
    token,
    publicAssets,
    isClosing: () => closing,
    allowedHosts: () => allowedHosts,
    allowedOrigins: () => allowedOrigins,
  }))

  app.use("*", uploadLimits())

  app.all("/mcp", mcp.handle)

  registerApi(app, () => ({
    origin,
    startedAt,
    mcpSessions,
    backendSessions,
    backendActivity,
    projects,
    projectSources,
    assetAnalyses,
    renderBroker,
    artifactStore,
    importDraftStore,
    visualBaselines,
    importsEnabled: !viewOnly,
    desktopMode,
    saveGrants,
    approvalToken,
    ownerSessions,
    saveApprovalsEnabled: !viewOnly,
    runtime,
    compiledPreview,
    ensureSessionPreview,
    ensureDraftPreview,
    removeDraftPreview,
  }))

  app.get("/assets/*", serveStatic({ root: webDist }))
  app.get("/viewer-runtime/*", serveStatic({ root: webDist }))
  app.get("/viewer-runtime.html", serveStatic({ root: webDist, path: "viewer-runtime.html" }))
  app.get("/player-runtime.html", serveStatic({ root: webDist, path: "player-runtime.html" }))
  app.get("/favicon.svg", serveStatic({ root: webDist, path: "favicon.svg" }))
  const indexFile = serveStatic({ root: webDist, path: "index.html" })
  app.get("/", indexFile)
  app.get("/viewer", indexFile)
  app.get("/player", indexFile)
  app.get("/asset-manager", indexFile)
  app.get("/visual-baselines", indexFile)
  app.get("/design-import", indexFile)
  app.get("/imports/:draftId", indexFile)
  app.get("/artifacts/:artifactId/player", indexFile)
  app.get("/projects/:projectId/viewer", indexFile)
  app.get("/projects/:projectId/assets", indexFile)
  app.notFound((c) => c.json({ error: "Not found" }, 404))
  app.onError((error, c) => {
    if (error instanceof UploadError) return c.json({ error: error.message }, error.status)
    if (error instanceof HTTPException) return c.json({ error: error.message }, error.status)
    logger.error({ err: error, method: c.req.method, path: c.req.path }, "Maker Host request failed")
    return c.json({ error: "Internal server error" }, 500)
  })

  let httpServer!: ServerType
  const address = await new Promise<{ port: number }>((resolve, reject) => {
    httpServer = serve({ fetch: app.fetch, hostname: host, port: parsed.port }, resolve)
    httpServer.once("error", reject)
  })
  if (options.onHttpRequest) {
    const notifyRequest = options.onHttpRequest
    httpServer.on("request", (req) => {
      const header = (name: string) => {
        const value = req.headers[name]
        return Array.isArray(value) ? value[0] : value
      }
      notifyRequest({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        secFetchDest: header("sec-fetch-dest"),
        secFetchSite: header("sec-fetch-site"),
        origin: header("origin"),
        hasCookie: Boolean(req.headers.cookie),
        hasAuthorization: Boolean(req.headers.authorization),
      })
    })
  }
  // External MCP Agents often pause >5s between tool calls while reasoning; raise keep-alive above Node's 5s default to prevent ECONNRESET races.
  if ("keepAliveTimeout" in httpServer) httpServer.keepAliveTimeout = 65_000
  if ("headersTimeout" in httpServer) httpServer.headersTimeout = 66_000
  origin = `http://${host}:${address.port}`
  artifactStore.setOrigin(origin)
  allowedHosts = new Set([`${host}:${address.port}`, `localhost:${address.port}`])
  allowedOrigins = new Set([origin, `http://localhost:${address.port}`])
  const uploadCleanup = setInterval(() => {
    renderBroker.pruneExpiredSessions()
    saveGrants.prune()
    void Promise.allSettled([mcp.prune(), artifactStore.pruneExpiredImports(), importDraftStore.pruneExpiredUploads(), headless?.prune()])
  }, 60_000)
  uploadCleanup.unref()

  const project = projectSource ? {
    projectId: `project_${randomUUID()}`,
    fairyguiProjectId: projectSource.fairyguiProjectId,
    bindingId: randomUUID(),
    name: projectSource.name,
    directoryName: projectSource.rootName,
    fairyPath: projectSource.fairyPath,
    revision: 1,
    sourceRevision: projectSource.sourceRevision,
    sourceOwner: "host" as const,
    access: "read-only" as const,
    status: "ready" as const,
    viewerUrl: "",
    assetManagerUrl: "",
    createdAt: startedAt,
    updatedAt: startedAt,
  } : null
  if (project && projectSource) {
    project.viewerUrl = `${origin}/projects/${project.projectId}/viewer`
    project.assetManagerUrl = `${origin}/projects/${project.projectId}/assets`
    projects.set(project.projectId, project)
    projectSources.set(project.projectId, projectSource)
  }

  return {
    origin,
    token,
    approvalToken,
    project,
    visualBaselines,
    preauthorizedProjects,
    desktop: {
      enabled: desktopMode,
      async authorizeProjectRoot(dirPath: string) {
        const canonical = await realpath(resolve(dirPath))
        await assertNotPrivateMakerPath(canonical, dataDir)
        authorizeProjectRoot(canonical)
        return canonical
      },
      listRecentProjects: () => desktopProjects.listRecent(),
      removeRecentProject: (projectPath: string) => desktopProjects.removeRecent(projectPath),
      listSampleProjects: (targetParentDir?: string) => desktopProjects.listSampleProjects(targetParentDir),
      openSampleProject: (input?: Parameters<DesktopProjectService["openSampleProject"]>[0]) =>
        desktopProjects.openSampleProject(input),
      createProject: (input: Parameters<DesktopProjectService["createProject"]>[0]) => desktopProjects.createProject(input),
      openProject: (projectPath: string) => desktopProjects.openProject(projectPath),
      getProjectSummary: (projectId: string) => desktopProjects.getProjectSummary(projectId),
      saveProject: (input: Parameters<DesktopProjectService["saveProject"]>[0]) => desktopProjects.saveProject(input),
      discardDraft: (sessionId: string) => desktopProjects.discardDraft(sessionId),
      publishProject: (sessionId: string, expectedRevision: number) => desktopProjects.publishProject(sessionId, expectedRevision),
      exportToGame: (input: Parameters<DesktopProjectService["exportToGame"]>[0]) => desktopProjects.exportToGame(input),
      getExportProfile: (projectPath: string) => gameExport.getProfile(projectPath),
      saveExportProfile: (input: Parameters<GameExportService["saveProfile"]>[0]) => gameExport.saveProfile(input),
      analyzeProject: (projectId: string) => desktopProjects.analyzeProject(projectId),
      dedupeDuplicateAssets: (input: Parameters<DesktopProjectService["dedupeDuplicateAssets"]>[0]) => desktopProjects.dedupeDuplicateAssets(input),
      pruneUnusedAssets: (input: Parameters<DesktopProjectService["pruneUnusedAssets"]>[0]) => desktopProjects.pruneUnusedAssets(input),
      previewSlices: (input: Parameters<DesktopProjectService["previewSlices"]>[0]) => desktopProjects.previewSlices(input),
      applySlices: (input: Parameters<DesktopProjectService["applySlices"]>[0]) => desktopProjects.applySlices(input),
      importMediaFiles: (input: Parameters<DesktopProjectService["importMediaFiles"]>[0]) => desktopProjects.importMediaFiles(input),
      listDesignPlugins: () => designHandoffs.listPlugins(),
      checkDesignPluginHealth: (pluginId: string, timeoutMs?: number) => designPluginHost.health(pluginId, timeoutMs),
      setDesignPluginEnabled: (pluginId: string, enabled: boolean) => designHandoffs.setExternalPluginEnabled(pluginId, enabled),
      installExternalDesignPlugin: (sourceDir: string) => designHandoffs.installExternalPlugin(sourceDir),
      uninstallExternalDesignPlugin: (pluginId: string) => designHandoffs.uninstallExternalPlugin(pluginId),
      reloadDesignPlugins: () => designHandoffs.reloadPlugins(),
      getExternalDesignPluginsDir: () => designHandoffs.getExternalPluginsDir(),
      inspectDesignSource: (input: Parameters<DesignHandoffStore["inspectSource"]>[0]) => designHandoffs.inspectSource(input),
      extractDesignHandoff: (input: Parameters<DesignHandoffStore["extractToHandoff"]>[0]) => designHandoffs.extractToHandoff(input),
      compileHandoffToProject: (input: Parameters<DesignHandoffStore["compileHandoffToProject"]>[0]) => designHandoffs.compileHandoffToProject(input),
      listDesignHandoffs: (limit?: number) => designHandoffs.list(limit),
      getDesignHandoff: (handoffId: string) => designHandoffs.get(handoffId)?.summary ?? null,
      deleteDesignHandoff: (handoffId: string) => designHandoffs.delete(handoffId),
      getHandoffReferenceImage: (handoffId: string, boardId?: string) => designHandoffs.getReferenceImage(handoffId, boardId),
      listGeneratedAssets: (limit?: number) => generatedAssets.list(limit),
      getGeneratedAsset: (assetId: string) => generatedAssets.get(assetId),
      getGeneratedAssetImage: (assetId: string) => generatedAssets.getImageBytes(assetId),
      findGeneratedAssetByResource: (packageId: string, resourceId: string) => generatedAssets.findByImportedResource(packageId, resourceId),
      importGeneratedAssets: (input: Parameters<GeneratedAssetStore["importAssetsToSession"]>[0]) => generatedAssets.importAssetsToSession(input, runtime),
      deleteGeneratedAsset: (assetId: string) => generatedAssets.delete(assetId),
      setHostImageGenConfig: (config: ImageGenRuntimeConfig | null) => {
        hostImageGenConfig = config?.enabled ? { ...config } : null
        return Boolean(hostImageGenConfig?.enabled)
      },
      getHostImageGenConfigured: () => Boolean(hostImageGenConfig?.enabled),
      testImageGenConnection: (config: ImageGenRuntimeConfig) => testImageProviderConnection(config),
      regenerateGeneratedResource: async (input: {
        projectId?: string
        sessionId: string
        expectedRevision: number
        packageId: string
        resourceId: string
        prompt: string
        transparent?: boolean
        scale9?: Parameters<GeneratedAssetStore["regenerateImportedResource"]>[0]["scale9"]
        category?: Parameters<GeneratedAssetStore["regenerateImportedResource"]>[0]["category"]
        config: ImageGenRuntimeConfig
      }) => {
        const result = await generatedAssets.regenerateImportedResource(
          {
            sessionId: input.sessionId,
            expectedRevision: input.expectedRevision,
            packageId: input.packageId,
            resourceId: input.resourceId,
            prompt: input.prompt,
            transparent: input.transparent,
            scale9: input.scale9,
            category: input.category,
            config: input.config,
            generator: options.generateImage,
          },
          runtime,
        )
        if (!result.ok) return result
        const summary = input.projectId ? await desktopProjects.getProjectSummary(input.projectId) : null
        return { ...result, summary }
      },
      decideSaveApproval: (approvalRequestId: string, decision: "approve" | "approve-session" | "reject" | "revoke") => saveGrants.decide(approvalRequestId, decision),
      setProjectAutoSave: async (projectPath: string, enabled: boolean) => {
        const canonical = await realpath(resolve(projectPath))
        return saveGrants.setPreauthorizedProject(canonical, enabled)
      },
      captureArtboards: (input: Parameters<BoardCaptureService["capture"]>[0]) => boardCapture.capture(input),
      inspectNode: (input: Parameters<DesktopProjectService["inspectNode"]>[0]) => desktopProjects.inspectNode(input),
      patchNode: (input: Parameters<DesktopProjectService["patchNode"]>[0]) => desktopProjects.patchNode(input),
      resolveResourceDiskPath: (input: Parameters<DesktopProjectService["resolveResourceDiskPath"]>[0]) =>
        desktopProjects.resolveResourceDiskPath(input),
      getSessionGuardSnapshot: (sessionId: string) => desktopProjects.getSessionGuardSnapshot(sessionId),
      getProjectSpec: (projectPath: string) => projectSpecs.getSpec(projectPath),
      saveProjectSpec: (input: Parameters<ProjectSpecService["saveSpec"]>[0]) => projectSpecs.saveSpec(input),
      generateProjectSpecDraft: (sessionId: string, projectPath: string) => projectSpecs.generateDraftFromSession(runtime, sessionId, projectPath),
      lintComponentCraft: (input: { sessionId: string; packageId?: string; componentId?: string; maxIssues?: number }) =>
        lintSessionCraft({ runtime, ...input }),
      listProjectLocales: async (input: { sessionId: string }) => {
        const session = runtime.getSession({ sessionId: input.sessionId })
        const state = runtime.readSessionState({ sessionId: input.sessionId })
        if (!session.ok || !state.ok) {
          return { ok: false as const, error: "无法读取当前工程会话。" }
        }
        const extracted = extractProjectStringsFromUam(state.data.project)
        const locales = await localization.listLocales(session.data.canonicalProjectPath, extracted.entries)
        return {
          ok: true as const,
          totalTranslatableEntries: extracted.entries.length,
          branches: extracted.branches,
          locales,
        }
      },
      extractProjectStrings: (input: { sessionId: string; packageId?: string; componentId?: string; locale?: string; includeNumeric?: boolean }) =>
        extractSessionStrings({ runtime, localization, ...input }),
      getLocaleStringsXml: async (input: { projectPath: string; locale: string }) => ({
        locale: input.locale,
        stringsXml: (await localization.getLocaleStringsXml(input.projectPath, input.locale)) ?? "",
      }),
      saveLocaleStrings: async (input: {
        sessionId: string
        projectId?: string
        locale: string
        label?: string
        rtl?: boolean
        entries?: Record<string, string>
        stringsXml?: string
        csvText?: string
        merge?: boolean
      }) => {
        const session = runtime.getSession({ sessionId: input.sessionId })
        const state = runtime.readSessionState({ sessionId: input.sessionId })
        if (!session.ok || !state.ok) {
          return { ok: false as const, error: "无法读取当前工程会话。" }
        }
        const extracted = extractProjectStringsFromUam(state.data.project)
        const csvEntries = input.csvText ? parseLocalizationCsv(input.csvText) : undefined
        const mergedEntries = csvEntries || input.entries ? { ...(csvEntries ?? {}), ...(input.entries ?? {}) } : undefined
        const saved = await localization.saveLocaleStrings({
          projectPath: session.data.canonicalProjectPath,
          locale: input.locale,
          label: input.label,
          rtl: input.rtl,
          entries: mergedEntries,
          stringsXml: input.stringsXml,
          merge: input.merge,
          projectEntries: extracted.entries,
        })
        if (input.projectId) invalidateBoardForProject?.(input.projectId)
        return { ok: true as const, ...saved }
      },
      deleteLocale: async (input: { projectPath: string; projectId?: string; locale: string }) => {
        const deleted = await localization.deleteLocale(input.projectPath, input.locale)
        if (input.projectId) invalidateBoardForProject?.(input.projectId)
        return { ok: true as const, deleted }
      },
      exportLocaleCsv: async (input: { sessionId: string; locale?: string }) => {
        const session = runtime.getSession({ sessionId: input.sessionId })
        const state = runtime.readSessionState({ sessionId: input.sessionId })
        if (!session.ok || !state.ok) return { ok: false as const, error: "无法读取当前工程会话。" }
        const extracted = extractProjectStringsFromUam(state.data.project)
        const translations = input.locale ? await localization.getLocaleMap(session.data.canonicalProjectPath, input.locale) : {}
        const csv = entriesToCsv(extracted.entries, translations, input.locale || "translation")
        return { ok: true as const, csv, stringsXml: extracted.stringsXml }
      },
      listCheckpoints: (projectPath: string, threadId?: string) => checkpoints.listCheckpoints(projectPath, threadId),
      rollbackTurn: async (input: { sessionId: string; projectPath: string; checkpointId: string }) => {
        const result = await desktopProjects.rollbackToCheckpoint(input)
        if (!result.ok) return result
        const thread = await desktopAgent.truncateThreadBeforeMessage(input.projectPath, result.threadId, result.turnMessageId)
        return { ...result, thread }
      },
      detectExternalClis: (customCommands?: Partial<Record<ExternalCliEngineId, string>>) => detectExternalCliEngines(customCommands),
      runExternalCliTurn: async (
        engineId: ExternalCliEngineId,
        input: Parameters<ExternalCliAgentEngine["runTurn"]>[0],
        sink: Parameters<ExternalCliAgentEngine["runTurn"]>[1],
      ) => {
        const uiSpecMarkdown = input.uiSpecMarkdown ?? await resolveUiSpecMarkdown(input.projectPath)
        return externalCliEngines[engineId].runTurn({ ...input, uiSpecMarkdown }, sink)
      },
      abortExternalCliTurn: (engineId: ExternalCliEngineId, threadId: string) => externalCliEngines[engineId].abortTurn(threadId),
      abortAllExternalCliTurns: (threadId: string) => {
        for (const engine of Object.values(externalCliEngines)) {
          engine.abortTurn(threadId)
        }
      },
      agent: desktopAgent,
    },
    async close() {
      if (closing) return
      closing = true
      clearInterval(uploadCleanup)
      // Its pages hold long-poll requests; close them before the HTTP server waits for connections.
      await headless?.close()
      designPluginHost.close()
      saveGrants.close()
      ownerSessions.clear()
      await Promise.all([artifactStore.close(), importDraftStore.close()])
      renderBroker.close()
      await Promise.allSettled([...mcpSessions.values()].map((record) => record.server.close()))
      if (ownedBackend && hostController) {
        await hostController.dispose().catch(() => undefined)
        backendSessions.clear()
      }
      const closePromise = new Promise<void>((resolve, reject) => httpServer.close((error) => error ? reject(error) : resolve()))
      if ("closeIdleConnections" in httpServer && typeof httpServer.closeIdleConnections === "function") {
        httpServer.closeIdleConnections()
      }
      const closeAllConnections = "closeAllConnections" in httpServer && typeof httpServer.closeAllConnections === "function"
        ? httpServer.closeAllConnections.bind(httpServer)
        : null
      const forceCloseTimer = closeAllConnections ? setTimeout(closeAllConnections, 250) : null
      forceCloseTimer?.unref?.()
      try {
        await closePromise
      } finally {
        if (forceCloseTimer) clearTimeout(forceCloseTimer)
      }
    },
  }
}
