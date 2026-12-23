import { randomUUID } from "node:crypto"
import { z } from "zod"

import type { ViewerFitMode, ViewerObjectSnapshot, ViewerObservation } from "../viewer-protocol"
import type { RegisteredProject } from "./host-types"
import type { RendererTarget, ViewerRenderBroker } from "./viewer"

export const artboardSpecSchema = z.object({
  id: z.string().min(1).max(128),
  label: z.string().min(1).max(200),
  packageId: z.string().min(1).max(128).optional(),
  componentId: z.string().min(1).max(128).optional(),
  width: z.number().int().min(64).max(4096),
  height: z.number().int().min(64).max(4096),
  zoom: z.number().min(0.1).max(4).optional(),
  background: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  fitMode: z.enum(["contain", "fullscreen"]).optional(),
  locale: z.string().max(64).optional(),
  stringsXml: z.string().max(512 * 1024).optional(),
  branch: z.string().max(128).optional(),
  controllerTargetId: z.string().min(1).max(256).optional(),
  controllerName: z.string().min(1).max(256).optional(),
  pageId: z.string().min(1).max(256).optional(),
}).strict()

export type ArtboardSpec = z.infer<typeof artboardSpecSchema>

export type ArtboardOverflowSummary = {
  targetId: string
  name: string
  text: string
  width: number
  height: number
  textWidth: number
  textHeight: number
  overflowX: number
  overflowY: number
}

export type CapturedArtboard = {
  id: string
  label: string
  packageId: string
  componentId: string
  width: number
  height: number
  fitMode?: ViewerFitMode
  locale?: string
  branch?: string
  controllerName?: string
  pageId?: string
  overflowCount?: number
  overflows?: ArtboardOverflowSummary[]
  dataUrl: string
}

function collectArtboardOverflows(node: ViewerObjectSnapshot | undefined, out: ArtboardOverflowSummary[] = []): ArtboardOverflowSummary[] {
  if (!node) return out
  if (node.visible && typeof node.text === "string" && node.text.trim() && node.id !== "root") {
    const boxW = Math.max(0, node.width)
    const boxH = Math.max(0, node.height)
    const measuredW = typeof node.textWidth === "number" ? node.textWidth : 0
    const measuredH = typeof node.textHeight === "number" ? node.textHeight : 0
    const overflowX = boxW > 0 && measuredW > boxW + 2 ? Math.round(measuredW - boxW) : 0
    const overflowY = boxH > 0 && measuredH > boxH + 2 ? Math.round(measuredH - boxH) : 0
    if (overflowX > 0 || overflowY > 0) {
      out.push({
        targetId: node.id,
        name: node.name || node.id,
        text: node.text,
        width: Math.round(boxW),
        height: Math.round(boxH),
        textWidth: Math.round(measuredW),
        textHeight: Math.round(measuredH),
        overflowX,
        overflowY,
      })
    }
  }
  if (node.children) {
    for (const child of node.children) collectArtboardOverflows(child, out)
  }
  return out
}

export type CaptureArtboardsInput = {
  projectId: string
  packageId: string
  componentId: string
  artboards: ArtboardSpec[]
}

export type CaptureArtboardsResult =
  | {
    ok: true
    projectId: string
    sourceRevision: string
    packageId: string
    componentId: string
    artboards: CapturedArtboard[]
  }
  | { ok: false; error: { code: string; message: string } }

const MAX_BOARD_ARTBOARDS = 16
const MAX_CACHED_BOARDS = 16

/**
 * Renders N artboard snapshots sequentially over ONE shared renderer session (using Electron's hidden BrowserWindow
 * when no active renderer is connected), avoiding WebGL context exhaustion on multi-artboard Board View.
 */
export class BoardCaptureService {
  private readonly cache = new Map<string, CapturedArtboard[]>()

  constructor(private readonly deps: {
    getProject(projectId: string): RegisteredProject | undefined
    renderBroker: ViewerRenderBroker
    ensureRenderer?: (target: RendererTarget) => Promise<boolean>
    resolveLocaleStrings?: (projectId: string, locale: string) => Promise<string | null>
  }) {}

  invalidateProject(projectId: string) {
    const prefix = `${projectId}:`
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) this.cache.delete(key)
    }
  }

  private rememberCache(key: string, items: CapturedArtboard[]) {
    if (this.cache.has(key)) this.cache.delete(key)
    this.cache.set(key, items)
    while (this.cache.size > MAX_CACHED_BOARDS) {
      const oldest = this.cache.keys().next().value
      if (!oldest) break
      this.cache.delete(oldest)
    }
  }

  async capture(input: CaptureArtboardsInput): Promise<CaptureArtboardsResult> {
    if (input.artboards.length === 0 || input.artboards.length > MAX_BOARD_ARTBOARDS) {
      return { ok: false, error: { code: "board_size_invalid", message: `多画板单次最多同时渲染 ${MAX_BOARD_ARTBOARDS} 个画板。` } }
    }
    const project = this.deps.getProject(input.projectId)
    if (!project) return { ok: false, error: { code: "board_project_not_found", message: "找不到对应的预览工程。" } }

    const cacheKey = `${project.projectId}:${project.sourceRevision}:${input.packageId}:${input.componentId}:${JSON.stringify(input.artboards)}`
    const cached = this.cache.get(cacheKey)
    if (cached) {
      return {
        ok: true,
        projectId: project.projectId,
        sourceRevision: project.sourceRevision,
        packageId: input.packageId,
        componentId: input.componentId,
        artboards: cached,
      }
    }

    let renderer = this.deps.renderBroker.getViewerRenderer(project.projectId)
    if (!renderer && this.deps.ensureRenderer) {
      await this.deps.ensureRenderer({ projectId: project.projectId })
      renderer = this.deps.renderBroker.getViewerRenderer(project.projectId)
    }
    if (!renderer) {
      return { ok: false, error: { code: "board_renderer_unavailable", message: "离屏渲染器未就绪，请稍后重试。" } }
    }

    const renderSessionId = renderer.session.renderSessionId
    const savedView = { ...renderer.session.view }
    const savedRendered = renderer.session.rendered
      ? { packageId: renderer.session.rendered.packageId, componentId: renderer.session.rendered.componentId }
      : null

    const runWithVersionRetry = async <T>(attempt: (latest: NonNullable<ReturnType<ViewerRenderBroker["getSession"]>>) => Promise<T> | null): Promise<T | null> => {
      for (let retry = 0; retry < 4; retry += 1) {
        const latest = this.deps.renderBroker.getSession(renderSessionId)
        if (!latest) return null
        try {
          const pending = attempt(latest)
          return pending ? await pending : null
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (retry < 3 && (message.includes("view_state_version_conflict") || message.includes("state_version_conflict"))) {
            await new Promise((resolve) => setTimeout(resolve, 60))
            continue
          }
          throw error
        }
      }
      return null
    }

    const captured: CapturedArtboard[] = []
    try {
      const current = this.deps.renderBroker.getSession(renderSessionId)
      if (!current) return { ok: false, error: { code: "board_session_lost", message: "渲染会话已断开。" } }

      // Track currently mounted component so multi-component free boards seamlessly switch targets on ONE renderer.
      let mountedPkgId = current.rendered?.packageId ?? ""
      let mountedCompId = current.rendered?.componentId ?? ""

      for (const spec of input.artboards) {
        const targetPkgId = spec.packageId ?? input.packageId
        const targetCompId = spec.componentId ?? input.componentId
        if (mountedPkgId !== targetPkgId || mountedCompId !== targetCompId) {
          const rendered = await runWithVersionRetry((latest) => this.deps.renderBroker.executeCommand(renderSessionId, {
            kind: "render",
            requestId: randomUUID(),
            expectedStateVersion: latest.semanticStateVersion,
            payload: { packageId: targetPkgId, componentId: targetCompId, capture: false },
          }))
          if (!rendered) return { ok: false, error: { code: "board_render_failed", message: `渲染画板 ${spec.label} 失败。` } }
          mountedPkgId = targetPkgId
          mountedCompId = targetCompId
        }

        let resolvedStringsXml = spec.stringsXml
        if (resolvedStringsXml === undefined && spec.locale !== undefined) {
          const trimmedLocale = spec.locale.trim()
          if (!trimmedLocale) {
            resolvedStringsXml = ""
          } else if (this.deps.resolveLocaleStrings) {
            resolvedStringsXml = (await this.deps.resolveLocaleStrings(project.projectId, trimmedLocale)) ?? ""
          } else {
            resolvedStringsXml = ""
          }
        }
        const viewResult = await runWithVersionRetry((latest) => this.deps.renderBroker.executeCommand(renderSessionId, {
          kind: "view",
          requestId: randomUUID(),
          expectedViewStateVersion: latest.viewStateVersion,
          payload: {
            width: spec.width,
            height: spec.height,
            zoom: spec.zoom ?? 1,
            background: spec.background ?? savedView.background,
            fitMode: spec.fitMode ?? "contain",
            locale: spec.locale ?? "",
            stringsXml: resolvedStringsXml ?? "",
            branch: spec.branch ?? "",
          },
        }))
        if (!viewResult) return { ok: false, error: { code: "board_view_failed", message: "切换画板视口失败。" } }

        let afterStateVersion = viewResult.semanticStateVersion
        const afterViewStateVersion = viewResult.viewStateVersion

        if (spec.controllerName && spec.pageId) {
          const updated = await runWithVersionRetry((latest) => {
            const rootId = spec.controllerTargetId ?? latest.rendered?.objectTree.id
            if (!rootId) return null
            return this.deps.renderBroker.executeCommand(renderSessionId, {
              kind: "update",
              requestId: randomUUID(),
              expectedStateVersion: latest.semanticStateVersion,
              payload: {
                operations: [{
                  op: "set-controller-page",
                  targetId: rootId,
                  controllerName: spec.controllerName!,
                  pageId: spec.pageId!,
                }],
              },
            })
          })
          if (updated) afterStateVersion = updated.semanticStateVersion
        }

        const shot = await this.deps.renderBroker.executeCommand(renderSessionId, {
          kind: "capture",
          requestId: randomUUID(),
          afterStateVersion,
          afterViewStateVersion,
        })
        if (!shot) return { ok: false, error: { code: "board_capture_failed", message: `画板 ${spec.label} 截图失败。` } }
        const base64 = String(shot.value.screenshotBase64 ?? "")
        if (!base64) return { ok: false, error: { code: "board_empty_capture", message: `画板 ${spec.label} 未返回有效截图。` } }
        const observation = shot.value.observation as ViewerObservation | undefined
        const overflows = collectArtboardOverflows(observation?.objectTree)
        captured.push({
          id: spec.id,
          label: spec.label,
          packageId: targetPkgId,
          componentId: targetCompId,
          width: spec.width,
          height: spec.height,
          fitMode: spec.fitMode ?? "contain",
          ...(spec.locale !== undefined ? { locale: spec.locale } : {}),
          ...(spec.branch !== undefined ? { branch: spec.branch } : {}),
          controllerName: spec.controllerName,
          pageId: spec.pageId,
          overflowCount: overflows.length,
          ...(overflows.length > 0 ? { overflows } : {}),
          dataUrl: `data:image/png;base64,${base64}`,
        })
      }

      this.rememberCache(cacheKey, captured)
      return {
        ok: true,
        projectId: project.projectId,
        sourceRevision: project.sourceRevision,
        packageId: input.packageId,
        componentId: input.componentId,
        artboards: captured,
      }
    } catch (error) {
      return { ok: false, error: { code: "board_capture_error", message: error instanceof Error ? error.message : String(error) } }
    } finally {
      // Restore shared renderer viewport/component cleanly so single-artboard mode stays consistent.
      await runWithVersionRetry((tail) => this.deps.renderBroker.executeCommand(renderSessionId, {
        kind: "view",
        requestId: randomUUID(),
        expectedViewStateVersion: tail.viewStateVersion,
        payload: {
          width: savedView.width,
          height: savedView.height,
          zoom: savedView.zoom,
          background: savedView.background,
          fitMode: savedView.fitMode ?? "contain",
          locale: savedView.locale ?? "",
          stringsXml: savedView.stringsXml ?? "",
          branch: savedView.branch ?? "",
        },
      })).catch(() => undefined)
      if (savedRendered) {
        const tailState = this.deps.renderBroker.getSession(renderSessionId)
        if (tailState?.rendered?.packageId !== savedRendered.packageId || tailState?.rendered?.componentId !== savedRendered.componentId) {
          await runWithVersionRetry((tail) => this.deps.renderBroker.executeCommand(renderSessionId, {
            kind: "render",
            requestId: randomUUID(),
            expectedStateVersion: tail.semanticStateVersion,
            payload: { ...savedRendered, capture: false },
          })).catch(() => undefined)
        }
      }
    }
  }
}
