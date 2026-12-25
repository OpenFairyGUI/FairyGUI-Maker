import { hc } from "hono/client"

import type { AppType } from "../../server/index"
import type { ArtifactManifest, ArtifactSummary } from "../../artifact-protocol"
import type { ProjectAssetAnalysis } from "../../asset-analysis"
import { VIEWER_PROTOCOL_VERSION, type ViewerBrokerCommand, type ViewerProjectCatalog, type ViewerViewState, type RenderSessionState, type RenderCommandResult } from "../../viewer-protocol"
import type { z } from "zod"
import type { renderSessionCommandSchema } from "../../server/viewer"
import type { VisualBaselineDetail, VisualBaselineListItem } from "../../server/visual-baselines"

const client = hc<AppType>("/")

export async function getStatus() {
  const response = await client.api.status.$get()
  if (!response.ok) throw new Error(`Host status request failed: ${response.status}`)
  return response.json()
}

export async function getSessions() {
  const response = await client.api.sessions.$get()
  if (!response.ok) throw new Error(`Session request failed: ${response.status}`)
  return response.json()
}

export async function openSessionPreview(sessionId: string, expectedRevision: number) {
  const response = await client.api["session-previews"].$post({ json: { sessionId, expectedRevision } })
  const result = await response.json()
  if ("error" in result) throw new Error(typeof result.error === "string" ? result.error : "会话预览参数无效。")
  return result.project
}

export type CreateProjectInput = {
  bindingId: string
  directoryName: string
  fairyguiProjectId: string
  fairyPath: string
  name: string
  sourceRevision: string
}

export async function getProjects() {
  const response = await client.api.projects.$get()
  if (!response.ok) throw new Error(`Project request failed: ${response.status}`)
  return response.json()
}

export async function createProject(input: CreateProjectInput) {
  const response = await client.api.projects.$post({ json: input })
  if (!response.ok) throw new Error(`Project creation failed: ${response.status}`)
  return response.json()
}

export async function getProject(projectId: string, signal?: AbortSignal) {
  const response = await client.api.projects[":projectId"].$get({ param: { projectId } }, { init: { signal } })
  if (!response.ok) throw new Error(`Project request failed: ${response.status}`)
  return response.json()
}

export type RegisteredProjectData = Awaited<ReturnType<typeof getProject>>["project"]

export async function refreshProject(projectId: string, input: { bindingId: string; fairyguiProjectId: string; expectedSourceRevision: string; nextSourceRevision: string }, signal?: AbortSignal) {
  const response = await client.api.projects[":projectId"].refresh.$post({ param: { projectId }, json: input }, { init: { signal } })
  if (!response.ok) throw new Error(`工程刷新失败 (${response.status})：绑定或 revision 已改变，请重新读取工程后重试。`)
  return response.json()
}

export async function deleteProject(project: Pick<RegisteredProjectData, "projectId" | "bindingId" | "revision">) {
  const response = await client.api.projects[":projectId"].$delete({ param: { projectId: project.projectId }, query: { bindingId: project.bindingId, expectedRevision: String(project.revision) } })
  if (!response.ok && response.status !== 404) throw new Error(`工程移除失败 (${response.status})，请刷新列表后重试。`)
}

export async function registerProjectAssetAnalysis(projectId: string, analysis: ProjectAssetAnalysis) {
  const response = await client.api.projects[":projectId"]["asset-analysis"].$put({ param: { projectId }, json: analysis })
  if (!response.ok) throw new Error(`Asset analysis registration failed: ${response.status}`)
  return response.json()
}

export async function getArtifacts() {
  const response = await fetch("/api/artifacts?limit=100")
  if (!response.ok) throw new Error(`Artifact request failed: ${response.status}`)
  return await response.json() as { artifacts: ArtifactSummary[] }
}

export async function getArtifact(artifactId: string) {
  const response = await fetch(`/api/artifacts/${encodeURIComponent(artifactId)}`)
  if (!response.ok) throw new Error(`Artifact request failed: ${response.status}`)
  return await response.json() as { artifact: ArtifactManifest }
}

export async function getVisualBaselines(suite?: string) {
  const query = suite ? `?${new URLSearchParams({ suite })}` : ""
  const response = await fetch(`/api/visual-baselines${query}`)
  if (!response.ok) throw new Error(`Visual baselines request failed: ${response.status}`)
  return await response.json() as { baselines: VisualBaselineListItem[] }
}

export async function getVisualBaselineDetail(suite: string, key: string) {
  const query = new URLSearchParams({ suite, key })
  const response = await fetch(`/api/visual-baselines/detail?${query}`)
  if (!response.ok) throw new Error(`Visual baseline detail request failed: ${response.status}`)
  return await response.json() as VisualBaselineDetail
}

export function visualBaselineImageUrl({ suite, key, kind, revision }: {
  suite: string
  key: string
  kind: "baseline" | "diff" | "history"
  revision?: number
}) {
  const params = new URLSearchParams({ suite, key, kind })
  if (kind === "history" && revision !== undefined) params.set("revision", String(revision))
  return `/api/visual-baselines/image?${params}`
}

export function isHostHeadlessBrowser(): boolean {
  if (Boolean((globalThis as { __FAIRYGUI_MAKER_HEADLESS__?: unknown }).__FAIRYGUI_MAKER_HEADLESS__)) return true
  return typeof navigator !== "undefined" && typeof navigator.userAgent === "string" && navigator.userAgent.includes("FairyGUIMakerHeadless/")
}

export async function registerViewerRenderer(input: {
  projectId: string
  sourceRevision: string
  protocolVersion: typeof VIEWER_PROTOCOL_VERSION
  catalog: ViewerProjectCatalog
  view?: Partial<ViewerViewState>
}, signal?: AbortSignal) {
  const effectiveSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000)
  const response = await fetch("/api/renderers", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Maker-Renderer-Kind": isHostHeadlessBrowser() ? "headless" : "interactive",
    },
    body: JSON.stringify(input),
    signal: effectiveSignal,
  })
  return await rendererJson(response, effectiveSignal) as {
    session: RenderSessionState
  }
}

export async function registerPlayerRenderer(input: { artifactId: string; sourceRevision: string; protocolVersion: typeof VIEWER_PROTOCOL_VERSION; view?: Partial<ViewerViewState> }, signal?: AbortSignal) {
  const effectiveSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000)
  const response = await fetch("/api/renderers", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Maker-Renderer-Kind": isHostHeadlessBrowser() ? "headless" : "interactive",
    },
    body: JSON.stringify({ mode: "player", ...input }),
    signal: effectiveSignal,
  })
  return await rendererJson(response, effectiveSignal) as {
    session: RenderSessionState
  }
}

export async function readViewerCommands(renderSessionId: string, after: number, signal: AbortSignal) {
  const effectiveSignal = AbortSignal.any([signal, AbortSignal.timeout(35_000)])
  const response = await fetch(`/api/render-sessions/${encodeURIComponent(renderSessionId)}/commands?after=${after}`, { signal: effectiveSignal })
  return await rendererJson(response, effectiveSignal) as { commands: ViewerBrokerCommand[]; session: RenderSessionState }
}

export async function submitViewerCommandResult(renderSessionId: string, body: string, signal: AbortSignal) {
  const effectiveSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  const response = await fetch(`/api/render-sessions/${encodeURIComponent(renderSessionId)}/results`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: effectiveSignal,
  })
  return await rendererJson(response, effectiveSignal) as { accepted: true; commandSeq: number; requestId: string; session: RenderSessionState }
}

export async function submitViewerInteraction(renderSessionId: string, body: string, signal: AbortSignal) {
  const effectiveSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  const response = await fetch(`/api/render-sessions/${encodeURIComponent(renderSessionId)}/interactions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: effectiveSignal,
  })
  return await rendererJson(response, effectiveSignal) as { accepted: true; runtimeEventSeq: number; session: RenderSessionState }
}

export async function getRenderSession(renderSessionId: string, signal: AbortSignal) {
  const effectiveSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  return await rendererJson(await fetch(`/api/render-sessions/${encodeURIComponent(renderSessionId)}`, { signal: effectiveSignal }), effectiveSignal) as { session: RenderSessionState }
}

export async function sendRenderCommand(renderSessionId: string, command: z.input<typeof renderSessionCommandSchema>, signal: AbortSignal) {
  const effectiveSignal = AbortSignal.any([signal, AbortSignal.timeout(35_000)])
  return await rendererJson(await fetch(`/api/render-sessions/${encodeURIComponent(renderSessionId)}/commands`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command),
    signal: effectiveSignal,
  }), effectiveSignal) as { result: RenderCommandResult; session: RenderSessionState }
}

export async function closeRendererSession(renderSessionId: string) {
  const response = await fetch(`/api/render-sessions/${encodeURIComponent(renderSessionId)}`, {
    method: "DELETE", keepalive: true, signal: AbortSignal.timeout(5_000),
  })
  if (!response.ok && response.status !== 404) throw new Error(`Renderer close failed: ${response.status}`)
}

export class RendererRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

async function rendererJson(response: Response, signal?: AbortSignal) {
  if (!response.ok) {
    let body: { error?: string } | null = null
    try {
      body = await response.json() as { error?: string } | null
    } catch {
      // Do not disguise an aborted body read as a generic `Renderer request failed: 404` error.
      signal?.throwIfAborted()
    }
    throw new RendererRequestError(body?.error ?? `Renderer request failed: ${response.status}`, response.status)
  }
  return response.json()
}
