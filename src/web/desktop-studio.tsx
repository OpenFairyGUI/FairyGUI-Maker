import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeft,
  BookOpen,
  Bot,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Crosshair,
  Eye,
  EyeOff,
  FolderOpen,
  FolderPlus,
  Image as ImageIcon,
  ImagePlus,
  Layers,
  LayoutGrid,
  MousePointer2,
  Package,
  Pin,
  Play,
  Plug,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ServerCog,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  TriangleAlert,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react"
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { PanelImperativeHandle } from "react-resizable-panels"

import { DesktopBoardView, DRAG_COMPONENT_MIME, type FreeBoardItem } from "@/components/desktop-board-view"
import { DesktopChatPanel } from "@/components/desktop-chat-panel"
import {
  GameExportDialog,
  McpConnectDialog,
  ProjectSpecDialog,
  SettingsDialog,
  SliceImportDialog,
} from "@/components/desktop-dialogs"
import { DesktopMicroInspector } from "@/components/desktop-micro-inspector"
import {
  CanvasPinsOverlay,
  SafeAreaOverlay,
  StressOverflowOverlay,
  type CanvasPinComment,
} from "@/components/desktop-stage-overlays"
import { RenderStateControls, brokerRendered } from "@/components/render-session"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable"
import { ViewerLoading } from "@/components/workbench"
import { getArtifact, getSessions } from "@/lib/api"
import { getDesktopApi } from "@/lib/desktop-bridge"
import { startPlayerRenderer } from "@/lib/player"
import { watchRenderViewport, type RenderSessionClient } from "@/lib/render-session"
import {
  SAFE_AREA_OPTIONS,
  STRESS_TEST_OPTIONS,
  buildOverflowFixPrompt,
  buildStressOperations,
  collectTextSnapshots,
  detectTextOverflows,
  type SafeAreaPresetId,
  type StressTestMode,
} from "@/lib/stress-test"
import { readViewerProject, startViewerRenderer } from "@/lib/viewer"
import type { ProjectAssetAnalysis } from "../asset-analysis"
import type { DesktopPublishResult, SliceTransferFile } from "../desktop/ipc-contract"
import type { AgentAttachment, AgentCanvasSyncEvent, AgentContextRef } from "../server/agent-runner"
import type { ArtboardSpec, CapturedArtboard } from "../server/board-capture"
import type {
  DesktopProjectSummary,
  InspectedDisplayNode,
  PatchDisplayNodeInput,
  RecentDesktopProject,
} from "../server/desktop-projects"
import type { ProjectUiSpec } from "../server/project-spec"
import type { SaveApproval } from "../server/save-grants"
import type { RenderSessionState, ViewerPickedElement, ViewerRendered } from "../viewer-protocol"

function hasUiSpecContent(spec: ProjectUiSpec | null | undefined): boolean {
  if (!spec || !spec.enabled) return false
  return spec.commonPackages.length > 0
    || Boolean(spec.componentTemplates.trim())
    || Boolean(spec.paletteAndTypography.trim())
    || Boolean(spec.layoutRules.trim())
    || Boolean(spec.forbiddenPatterns.trim())
    || Boolean(spec.extraNotes.trim())
}

const LazyVisualBaselinesPage = lazy(() => import("@/visual-baselines").then((module) => ({ default: module.VisualBaselinesPage })))

type LeftTab = "components" | "layers" | "assets"
type RightTab = "chat" | "activity"
type StageMode = "viewer" | "player" | "diff"
type BoardMode = "single" | "states" | "resolutions" | "free"
type CanvasTool = "interact" | "pick" | "pin"

const FREE_BOARD_STORAGE_PREFIX = "fairygui-maker.desktop.free-board.v1:"

function loadFreeBoardItems(projectPath: string): FreeBoardItem[] {
  try {
    const raw = JSON.parse(localStorage.getItem(`${FREE_BOARD_STORAGE_PREFIX}${projectPath}`) ?? "[]")
    if (Array.isArray(raw)) return raw as FreeBoardItem[]
  } catch {
    // Ignore malformed stored layouts.
  }
  return []
}

function saveFreeBoardItems(projectPath: string, items: FreeBoardItem[]) {
  try {
    localStorage.setItem(`${FREE_BOARD_STORAGE_PREFIX}${projectPath}`, JSON.stringify(items))
  } catch {
    // Ignore quota errors.
  }
}

const RESOLUTION_PRESETS = [
  { id: "auto", label: "自适应画布", width: 0, height: 0 },
  { id: "1920x1080", label: "1920×1080 (16:9)", width: 1920, height: 1080 },
  { id: "2340x1080", label: "2340×1080 (全面屏)", width: 2340, height: 1080 },
  { id: "1280x720", label: "1280×720 (HD)", width: 1280, height: 720 },
  { id: "750x1334", label: "750×1334 (竖屏)", width: 750, height: 1334 },
] as const

async function fetchSaveApprovals() {
  const response = await fetch("/api/save-approvals")
  if (!response.ok) throw new Error(`Save approvals request failed: ${response.status}`)
  return await response.json() as { enabled: boolean; approvals: SaveApproval[]; preauthorizedProjects: string[] }
}

function formatRelativeTime(iso: string) {
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000))
  if (diffSec < 60) return "刚刚"
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  return new Date(iso).toLocaleDateString()
}

export function DesktopStudio() {
  const desktop = getDesktopApi()
  const [summary, setSummary] = useState<DesktopProjectSummary | null>(null)
  const [recentProjects, setRecentProjects] = useState<RecentDesktopProject[]>([])
  const [openingPath, setOpeningPath] = useState("")
  const [openError, setOpenError] = useState("")
  const [mcpOpen, setMcpOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)

  const refreshRecent = async () => {
    if (!desktop) return
    setRecentProjects(await desktop.listRecentProjects())
  }

  useEffect(() => {
    void refreshRecent()
  }, [])

  const openProjectPath = async (targetPath: string) => {
    if (!desktop || !targetPath.trim()) return
    setOpeningPath(targetPath)
    setOpenError("")
    try {
      const opened = await desktop.openProject(targetPath)
      setSummary(opened)
      await refreshRecent()
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : String(error))
    } finally {
      setOpeningPath("")
    }
  }

  const pickAndOpen = async () => {
    if (!desktop) return
    const picked = await desktop.pickProjectDirectory()
    if (picked) await openProjectPath(picked)
  }

  if (!desktop) return null

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
      {summary ? (
        <DesktopStudioWorkspace
          summary={summary}
          onSummaryChange={setSummary}
          onCloseProject={() => {
            setSummary(null)
            void refreshRecent()
          }}
          onOpenMcp={() => setMcpOpen(true)}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      ) : (
        <DesktopLauncher
          recentProjects={recentProjects}
          openingPath={openingPath}
          openError={openError}
          onPickProject={() => void pickAndOpen()}
          onOpenPath={(target) => void openProjectPath(target)}
          onRemoveRecent={async (target) => {
            setRecentProjects(await desktop.removeRecentProject(target))
          }}
          onOpenMcp={() => setMcpOpen(true)}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      )}
      <McpConnectDialog open={mcpOpen} onClose={() => setMcpOpen(false)} />
      <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  )
}

function DesktopLauncher({
  recentProjects,
  openingPath,
  openError,
  onPickProject,
  onOpenPath,
  onRemoveRecent,
  onOpenMcp,
  onOpenSettings,
}: {
  recentProjects: RecentDesktopProject[]
  openingPath: string
  openError: string
  onPickProject: () => void
  onOpenPath: (path: string) => void
  onRemoveRecent: (path: string) => Promise<void>
  onOpenMcp: () => void
  onOpenSettings: () => void
}) {
  const desktop = getDesktopApi()
  const [dragging, setDragging] = useState(false)

  const handleDrop = (event: React.DragEvent) => {
    event.preventDefault()
    setDragging(false)
    const first = event.dataTransfer.files[0]
    if (!first || !desktop) return
    const filePath = desktop.getPathForFile(first)
    if (filePath) onOpenPath(filePath)
  }

  return (
    <div
      className="flex h-full flex-col bg-[radial-gradient(circle_at_top_center,oklch(0.27_0.06_255/0.28),transparent_42rem)]"
      onDragOver={(event) => { event.preventDefault(); setDragging(true) }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
    >
      <header className="flex h-14 shrink-0 items-center justify-between border-b px-6">
        <div className="flex items-center gap-2.5">
          <div className="grid size-8 place-items-center rounded-lg bg-primary text-primary-foreground">
            <Sparkles className="size-4" aria-hidden="true" />
          </div>
          <div>
            <div className="font-heading text-sm font-semibold leading-none">FairyGUI Maker</div>
            <div className="mt-0.5 text-[11px] text-muted-foreground">AI 游戏 UI 桌面工作台</div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onOpenMcp}><Plug className="size-3.5" />连接外部 MCP</Button>
          <Button type="button" variant="outline" size="sm" onClick={onOpenSettings}><Settings className="size-3.5" />模型设置</Button>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col justify-center gap-8 overflow-y-auto px-6 py-10">
        <section className={`rounded-2xl border-2 border-dashed p-10 text-center transition-colors ${dragging ? "border-blue-400 bg-blue-500/10" : "border-border/80 bg-card/70"}`}>
          <FolderPlus className="mx-auto mb-4 size-11 text-blue-400" aria-hidden="true" />
          <h1 className="font-heading text-2xl font-semibold tracking-tight">打开一个 FairyGUI 工程开始创作</h1>
          <p className="mx-auto mt-2 max-w-xl text-sm text-muted-foreground">
            选择包含 <code className="rounded bg-muted px-1.5 py-0.5 text-xs">.fairy</code> 的工程文件夹，或直接把文件夹 / <code className="rounded bg-muted px-1.5 py-0.5 text-xs">.fairy</code> 文件拖进窗口。打开后即可同时预览、体检、导入切图、导出 <code className="rounded bg-muted px-1.5 py-0.5 text-xs">.fui</code> 并连接 AI Agent。
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <Button type="button" size="lg" onClick={onPickProject} disabled={Boolean(openingPath)}>
              <FolderOpen className="size-4" />
              {openingPath ? "正在打开工程…" : "打开 FairyGUI 工程文件夹"}
            </Button>
          </div>
          {openError ? <p role="alert" className="mt-4 text-sm text-destructive">{openError}</p> : null}
        </section>

        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">最近打开的工程</h2>
            <span className="text-xs text-muted-foreground">{recentProjects.length} 个工程</span>
          </div>
          {recentProjects.length > 0 ? (
            <div className="grid gap-3 sm:grid-cols-2">
              {recentProjects.map((item) => (
                <div key={item.projectPath} className="group flex items-center gap-3 rounded-xl border bg-card/80 p-3.5 transition-colors hover:border-foreground/30">
                  <button
                    type="button"
                    onClick={() => onOpenPath(item.projectPath)}
                    disabled={Boolean(openingPath)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{item.name}</span>
                      <Badge variant="secondary" className="text-[10px]">{item.packageCount} 包</Badge>
                    </div>
                    <p className="mt-1 truncate text-xs text-muted-foreground" title={item.projectPath}>{item.projectPath}</p>
                    <p className="mt-1 text-[11px] text-muted-foreground/80">上次打开：{formatRelativeTime(item.lastOpenedAt)}</p>
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={`移除最近工程 ${item.name}`}
                    onClick={() => void onRemoveRecent(item.projectPath)}
                    className="opacity-60 hover:text-destructive hover:opacity-100"
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              ))}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">
              暂无最近工程记录。打开任意 FairyGUI 工程后将自动出现在这里。
            </div>
          )}
        </section>
      </main>
    </div>
  )
}

function DesktopStudioWorkspace({
  summary,
  onSummaryChange,
  onCloseProject,
  onOpenMcp,
  onOpenSettings,
}: {
  summary: DesktopProjectSummary
  onSummaryChange: (next: DesktopProjectSummary) => void
  onCloseProject: () => void
  onOpenMcp: () => void
  onOpenSettings: () => void
}) {
  const desktop = getDesktopApi()!
  const queryClient = useQueryClient()
  const leftPanelRef = useRef<PanelImperativeHandle>(null)
  const viewerFrameRef = useRef<HTMLIFrameElement>(null)
  const playerFrameRef = useRef<HTMLIFrameElement>(null)
  const sliceInputRef = useRef<HTMLInputElement>(null)
  const refOverlayInputRef = useRef<HTMLInputElement>(null)
  const viewerPickApiRef = useRef<{ setPickMode(enabled: boolean): Promise<unknown> } | null>(null)
  const playerPickApiRef = useRef<{ setPickMode(enabled: boolean): Promise<unknown> } | null>(null)
  const pendingRenderTargetRef = useRef<{ packageId: string; componentId: string; controllerName?: string; pageId?: string } | null>(null)

  const [leftTab, setLeftTab] = useState<LeftTab>("components")
  const [rightTab, setRightTab] = useState<RightTab>("chat")
  const [stageMode, setStageMode] = useState<StageMode>("viewer")
  const [boardMode, setBoardMode] = useState<BoardMode>("single")
  const [canvasTool, setCanvasTool] = useState<CanvasTool>("interact")
  const [resolutionId, setResolutionId] = useState<typeof RESOLUTION_PRESETS[number]["id"]>("auto")
  const [stressMode, setStressMode] = useState<StressTestMode>("none")
  const [safeAreaPreset, setSafeAreaPreset] = useState<SafeAreaPresetId>("none")
  const [filter, setFilter] = useState("")
  const [collapsedPackages, setCollapsedPackages] = useState(() => new Set<string>())
  const [selectedNode, setSelectedNode] = useState<{ id: string; name: string; type: string } | null>(null)
  const [inspectedNode, setInspectedNode] = useState<InspectedDisplayNode | null>(null)
  const [inspectLoading, setInspectLoading] = useState(false)
  const [inspectSaving, setInspectSaving] = useState(false)
  const [pinnedContext, setPinnedContext] = useState<AgentContextRef | null>(null)
  const [canvasPins, setCanvasPins] = useState<CanvasPinComment[]>([])
  const [draftPin, setDraftPin] = useState<Omit<CanvasPinComment, "id" | "index" | "note"> | null>(null)
  const [freeBoardItems, setFreeBoardItems] = useState<FreeBoardItem[]>(() => loadFreeBoardItems(summary.session.canonicalProjectPath))
  const [specDialogOpen, setSpecDialogOpen] = useState(false)
  const [hasUiSpec, setHasUiSpec] = useState(false)
  const [injectedPrompt, setInjectedPrompt] = useState<{ id: string; text: string; autoSend?: boolean } | null>(null)
  const stressOriginalTextsRef = useRef<Map<string, string>>(new Map())
  const canvasToolRef = useRef<CanvasTool>(canvasTool)
  canvasToolRef.current = canvasTool
  const pickMode = canvasTool !== "interact"
  const [viewerSession, setViewerSession] = useState<RenderSessionClient | null>(null)
  const [viewerBroker, setViewerBroker] = useState<RenderSessionState | null>(null)
  const [viewerError, setViewerError] = useState("")
  const [playerSession, setPlayerSession] = useState<RenderSessionClient | null>(null)
  const [playerBroker, setPlayerBroker] = useState<RenderSessionState | null>(null)
  const [playerError, setPlayerError] = useState("")
  const [latestArtifact, setLatestArtifact] = useState<DesktopPublishResult | null>(null)
  const [statusNotice, setStatusNotice] = useState("")
  const [busyAction, setBusyAction] = useState<string>("")
  const [exportOpen, setExportOpen] = useState(false)
  const [sliceFiles, setSliceFiles] = useState<SliceTransferFile[]>([])
  const [sliceDialogOpen, setSliceDialogOpen] = useState(false)
  const [sliceTargetPkgId, setSliceTargetPkgId] = useState<string | undefined>(undefined)
  const [draggingSlices, setDraggingSlices] = useState(false)
  const [assetAnalysis, setAssetAnalysis] = useState<ProjectAssetAnalysis | null>(null)
  const [assetScanning, setAssetScanning] = useState(false)
  const [assetError, setAssetError] = useState("")
  const [boardLoading, setBoardLoading] = useState(false)
  const [boardError, setBoardError] = useState("")
  const [boardArtboards, setBoardArtboards] = useState<CapturedArtboard[]>([])
  const [lastRenderedComponent, setLastRenderedComponent] = useState<{ packageId: string; packageName: string; componentId: string; componentName: string; width: number; height: number; controllers: ViewerRendered["controllers"] } | null>(null)
  const [refOverlay, setRefOverlay] = useState<{ name: string; mimeType: string; dataBase64: string; dataUrl: string; opacity: number; visible: boolean } | null>(null)
  const [injectedChatAttachment, setInjectedChatAttachment] = useState<AgentAttachment | null>(null)

  const activeSession = stageMode === "player" ? playerSession : viewerSession
  const activeBroker = stageMode === "player" ? playerBroker : viewerBroker
  const rendered = brokerRendered(activeBroker)
  const zoom = activeBroker?.view.zoom ?? 1
  const background = activeBroker?.view.background ?? "#202226"
  const resolution = RESOLUTION_PRESETS.find((item) => item.id === resolutionId) ?? RESOLUTION_PRESETS[0]

  const changedPkgSet = useMemo(() => new Set(summary.changedPackages), [summary.changedPackages])
  const changedCompSet = useMemo(() => new Set(summary.changedComponents), [summary.changedComponents])

  const sessionsQuery = useQuery({
    queryKey: ["desktop-sessions"],
    queryFn: getSessions,
    refetchInterval: 2_500,
  })
  const approvalsQuery = useQuery({
    queryKey: ["desktop-save-approvals"],
    queryFn: fetchSaveApprovals,
    refetchInterval: 2_500,
  })

  // Auto-sync summary whenever an external Agent modifies or saves the current Backend session.
  useEffect(() => {
    const tracked = sessionsQuery.data?.projects.find((item) => item.id === summary.session.sessionId)
    if (!tracked) return
    if (tracked.revision !== summary.session.revision || tracked.dirty !== summary.session.dirty || tracked.lastSavedRevision !== summary.session.lastSavedRevision) {
      void desktop.getProjectSummary(summary.project.projectId).then((fresh) => {
        if (fresh) onSummaryChange(fresh)
      })
    }
  }, [sessionsQuery.data, summary.session.sessionId, summary.session.revision, summary.session.dirty, summary.session.lastSavedRevision, summary.project.projectId])

  // Remember last rendered component metadata so Board View knows its Controllers & dimensions even when iframe unmounts.
  useEffect(() => {
    if (!rendered) return
    setLastRenderedComponent({
      packageId: rendered.packageId,
      packageName: rendered.packageName,
      componentId: rendered.componentId,
      componentName: rendered.componentName,
      width: rendered.width,
      height: rendered.height,
      controllers: rendered.controllers,
    })
  }, [rendered?.packageId, rendered?.componentId, rendered?.width, rendered?.height, rendered?.controllers])

  const renderedRef = useRef<ViewerRendered | null>(null)
  renderedRef.current = rendered

  // Load project UI spec status and saved free-board items whenever project switches.
  useEffect(() => {
    setFreeBoardItems(loadFreeBoardItems(summary.session.canonicalProjectPath))
    setCanvasPins([])
    setDraftPin(null)
    setInspectedNode(null)
    setStressMode("none")
    stressOriginalTextsRef.current.clear()
    void desktop.getProjectSpec(summary.session.canonicalProjectPath)
      .then((spec) => setHasUiSpec(hasUiSpecContent(spec)))
      .catch(() => setHasUiSpec(false))
  }, [desktop, summary.session.canonicalProjectPath])

  useEffect(() => {
    saveFreeBoardItems(summary.session.canonicalProjectPath, freeBoardItems)
  }, [summary.session.canonicalProjectPath, freeBoardItems])

  // Reset stress baseline when rendered component changes.
  useEffect(() => {
    stressOriginalTextsRef.current.clear()
    setStressMode("none")
  }, [rendered?.packageId, rendered?.componentId, summary.project.sourceRevision])

  const loadNodeInspector = useCallback(async (targetPath: string, pkgId: string, compId: string) => {
    if (stageMode !== "viewer") {
      setInspectedNode(null)
      return
    }
    setInspectLoading(true)
    try {
      const inspected = await desktop.inspectNode({
        sessionId: summary.session.sessionId,
        packageId: pkgId,
        componentId: compId,
        targetPath,
      })
      setInspectedNode(inspected)
    } catch {
      setInspectedNode(null)
    } finally {
      setInspectLoading(false)
    }
  }, [desktop, stageMode, summary.session.sessionId])

  // Keep micro-inspector synced whenever session revision updates while an element is selected.
  useEffect(() => {
    if (!selectedNode || !inspectedNode || stageMode !== "viewer") return
    const comp = rendered ?? lastRenderedComponent
    if (!comp) return
    void loadNodeInspector(selectedNode.id, comp.packageId, comp.componentId)
  }, [summary.session.revision])

  const handlePatchInspectedNode = useCallback(async (patch: PatchDisplayNodeInput["patch"]) => {
    if (!inspectedNode?.editable) return
    setInspectSaving(true)
    try {
      const result = await desktop.patchNode({
        sessionId: summary.session.sessionId,
        expectedRevision: summary.session.revision,
        packageId: inspectedNode.packageId,
        componentId: inspectedNode.componentId,
        displayNodeId: inspectedNode.displayNodeId,
        targetPath: inspectedNode.targetPath,
        patch,
      })
      if (!result.ok) {
        setStatusNotice(`微调失败：${result.error.message}`)
        return
      }
      if (result.node) setInspectedNode(result.node)
      if (result.summary) onSummaryChange(result.summary)
      setStatusNotice(`已微调 ${inspectedNode.name}（rev ${result.revision}）`)
    } catch (error) {
      setStatusNotice(`微调失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setInspectSaving(false)
    }
  }, [desktop, inspectedNode, summary.session.sessionId, summary.session.revision, onSummaryChange])

  const applyStressTest = useCallback(async (nextMode: StressTestMode) => {
    setStressMode(nextMode)
    const tree = activeBroker?.observation?.objectTree ?? rendered?.objectTree
    if (!activeSession || !tree) return
    if (stressOriginalTextsRef.current.size === 0) {
      for (const item of collectTextSnapshots(tree)) {
        stressOriginalTextsRef.current.set(item.id, item.text ?? "")
      }
    }
    const ops = buildStressOperations(stressOriginalTextsRef.current, nextMode)
    if (ops.length === 0) {
      setStatusNotice("当前组件没有可压力测试的文本节点。")
      return
    }
    try {
      await activeSession.applyOperations(ops)
      const label = STRESS_TEST_OPTIONS.find((item) => item.id === nextMode)?.label ?? nextMode
      setStatusNotice(nextMode === "none" ? "已还原组件原始文本。" : `已应用临时压测「${label}」（仅影响预览，不修改工程草稿）。`)
    } catch (error) {
      setStatusNotice(`应用压测失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }, [activeBroker?.observation?.objectTree, activeSession, rendered?.objectTree])

  const overflowFindings = useMemo(() => {
    if (stressMode === "none") return []
    const tree = activeBroker?.observation?.objectTree ?? rendered?.objectTree
    return tree ? detectTextOverflows(tree) : []
  }, [stressMode, activeBroker?.observation?.objectTree, rendered?.objectTree])

  const handleElementPicked = useCallback((picked: ViewerPickedElement) => {
    const current = renderedRef.current
    if (canvasToolRef.current === "pin" && current) {
      setDraftPin({
        packageId: current.packageId,
        packageName: current.packageName,
        componentId: current.componentId,
        componentName: current.componentName,
        targetId: picked.targetId,
        targetName: picked.name,
        targetType: picked.type,
        stageX: picked.stagePoint?.x ?? picked.bounds.x,
        stageY: picked.stagePoint?.y ?? picked.bounds.y,
        percentX: picked.viewportPercent?.x ?? 0.5,
        percentY: picked.viewportPercent?.y ?? 0.5,
      })
      return
    }
    setSelectedNode({ id: picked.targetId, name: picked.name, type: picked.type })
    if (current) {
      setPinnedContext({
        packageId: current.packageId,
        packageName: current.packageName,
        componentId: current.componentId,
        componentName: current.componentName,
        nodeId: picked.targetId,
        nodeName: picked.name,
        nodeType: picked.type,
      })
      void loadNodeInspector(picked.targetId, current.packageId, current.componentId)
    }
    setRightTab("chat")
    setStatusNotice(`已选中画布元素：${picked.name} (${picked.type}) · 可直接用方向键微调或向 AI 描述需求`)
  }, [loadNodeInspector])

  // Sync pick-mode toggle to active iframe runtime.
  useEffect(() => {
    const target = stageMode === "player" ? playerPickApiRef.current : viewerPickApiRef.current
    if (target) void target.setPickMode(pickMode && boardMode === "single").catch(() => undefined)
  }, [pickMode, stageMode, boardMode, viewerSession, playerSession])

  const buildArtboardSpecs = useCallback((mode: "states" | "resolutions" | "free"): ArtboardSpec[] => {
    if (mode === "free") {
      return freeBoardItems.slice(0, 16).map((item) => ({
        id: item.id,
        label: `${item.packageName}/${item.componentName}`,
        packageId: item.packageId,
        componentId: item.componentId,
        width: item.width,
        height: item.height,
        background,
      }))
    }
    const comp = rendered ?? lastRenderedComponent
    if (!comp) return []
    if (mode === "resolutions") {
      return [
        { id: "res-1920x1080", label: "1920×1080 (16:9)", width: 1920, height: 1080, background },
        { id: "res-2340x1080", label: "2340×1080 (全面屏)", width: 2340, height: 1080, background },
        { id: "res-1280x720", label: "1280×720 (HD)", width: 1280, height: 720, background },
        { id: "res-750x1334", label: "750×1334 (竖屏)", width: 750, height: 1334, background },
      ]
    }
    const controller = comp.controllers.find((item) => item.pages.length >= 2) ?? comp.controllers[0]
    if (!controller || controller.pages.length === 0) return []
    const width = Math.max(480, Math.min(1280, Math.round(comp.width + 64)))
    const height = Math.max(360, Math.min(720, Math.round(comp.height + 64)))
    return controller.pages.slice(0, 12).map((page) => ({
      id: `state-${controller.name}-${page.id}`,
      label: `${controller.name} · ${page.name || page.id}`,
      width,
      height,
      background,
      controllerTargetId: controller.targetId,
      controllerName: controller.name,
      pageId: page.id,
    }))
  }, [rendered, lastRenderedComponent, background, freeBoardItems])

  const refreshBoard = useCallback(async (mode: "states" | "resolutions" | "free") => {
    const comp = rendered ?? lastRenderedComponent
    const fallbackPkgId = comp?.packageId ?? freeBoardItems[0]?.packageId ?? ""
    const fallbackCompId = comp?.componentId ?? freeBoardItems[0]?.componentId ?? ""
    if (!fallbackPkgId || !fallbackCompId) {
      setBoardArtboards([])
      return
    }
    const specs = buildArtboardSpecs(mode)
    if (specs.length === 0) {
      setBoardArtboards([])
      setBoardError("")
      return
    }
    setBoardLoading(true)
    setBoardError("")
    try {
      const result = await desktop.captureArtboards({
        projectId: summary.project.projectId,
        packageId: fallbackPkgId,
        componentId: fallbackCompId,
        artboards: specs,
      })
      if (!result.ok) {
        setBoardError(result.error.message)
        setBoardArtboards([])
      } else {
        setBoardArtboards(result.artboards)
      }
    } catch (error) {
      setBoardError(error instanceof Error ? error.message : String(error))
      setBoardArtboards([])
    } finally {
      setBoardLoading(false)
    }
  }, [rendered, lastRenderedComponent, freeBoardItems, buildArtboardSpecs, desktop, summary.project.projectId])

  const freeBoardKeys = freeBoardItems.map((item) => `${item.id}:${item.packageId}:${item.componentId}`).join("|")

  useEffect(() => {
    if (stageMode !== "viewer" || boardMode === "single") return
    void refreshBoard(boardMode)
  }, [stageMode, boardMode, summary.project.sourceRevision, lastRenderedComponent?.packageId, lastRenderedComponent?.componentId, freeBoardKeys])

  const handleCanvasSync = useCallback((sync: AgentCanvasSyncEvent) => {
    if (sync.kind === "session-updated" || sync.kind === "session-saved") {
      void desktop.getProjectSummary(summary.project.projectId).then((fresh) => {
        if (fresh) onSummaryChange(fresh)
      })
      setStatusNotice(sync.kind === "session-saved" ? "AI 已完成保存并同步磁盘。" : "AI 已更新草稿，正在热刷新画布…")
    } else if (sync.kind === "preview-rendered" && sync.packageId && sync.componentId) {
      pendingRenderTargetRef.current = { packageId: sync.packageId, componentId: sync.componentId }
      if (stageMode === "viewer" && boardMode === "single" && viewerSession) {
        void viewerSession.render(sync.packageId, sync.componentId).catch(() => undefined)
      }
    } else if (sync.kind === "artifact-published" && sync.artifactId) {
      void getArtifact(sync.artifactId).then(({ artifact }) => {
        setLatestArtifact({ artifactId: artifact.artifactId, name: artifact.name, playerUrl: artifact.playerUrl, digest: artifact.digest })
        setStatusNotice(`AI 已发布原生验收产物 ${artifact.name}，可切换到「发布态」检查。`)
      }).catch(() => undefined)
    }
  }, [desktop, summary.project.projectId, onSummaryChange, stageMode, boardMode, viewerSession])

  const loadReferenceOverlayFile = async (file: File) => {
    if (!file.type.startsWith("image/")) return
    const buffer = await file.arrayBuffer()
    let binary = ""
    const bytes = new Uint8Array(buffer)
    for (let i = 0; i < bytes.byteLength; i += 1) binary += String.fromCharCode(bytes[i]!)
    const dataBase64 = btoa(binary)
    const mimeType = file.type || "image/png"
    setRefOverlay({
      name: file.name || "reference.png",
      mimeType,
      dataBase64,
      dataUrl: `data:${mimeType};base64,${dataBase64}`,
      opacity: 0.45,
      visible: true,
    })
    setStatusNotice(`已叠加半透明参考图：${file.name}`)
  }

  const viewerBundle = useQuery({
    queryKey: ["desktop-viewer", summary.project.projectId, summary.project.sourceRevision],
    queryFn: ({ signal }) => readViewerProject(summary.project, { signal }),
    retry: false,
    staleTime: Infinity,
  })

  const artifactManifestQuery = useQuery({
    queryKey: ["desktop-artifact", latestArtifact?.artifactId],
    queryFn: () => getArtifact(latestArtifact!.artifactId),
    enabled: Boolean(latestArtifact?.artifactId) && stageMode === "player",
    retry: false,
  })

  // Connect Viewer renderer whenever project bundle changes (single-artboard mode).
  useEffect(() => {
    if (stageMode !== "viewer" || boardMode !== "single") return
    const frame = viewerFrameRef.current
    if (!frame || !viewerBundle.data || viewerBundle.isFetching || viewerBundle.isError) return
    let disposed = false
    let stopRenderer: (() => void) | null = null
    const lifetime = new AbortController()
    const previousSelection = pendingRenderTargetRef.current
      ?? (rendered ? { packageId: rendered.packageId, componentId: rendered.componentId } : null)
      ?? (lastRenderedComponent ? { packageId: lastRenderedComponent.packageId, componentId: lastRenderedComponent.componentId } : null)

    const connect = async () => {
      try {
        setViewerError("")
        const renderer = await startViewerRenderer(summary.project.projectId, viewerBundle.data, frame, setViewerBroker, (error) => {
          if (disposed) return
          lifetime.abort()
          setViewerSession(null)
          viewerPickApiRef.current = null
          setViewerError(error.message)
        }, lifetime.signal)
        stopRenderer = renderer.stop
        if (disposed) { renderer.stop(); return }
        viewerPickApiRef.current = renderer
        renderer.setPickHandler(handleElementPicked)
        if (pickMode) void renderer.setPickMode(true).catch(() => undefined)
        setViewerSession(renderer.client)
        const targetWidth = resolution.width || Math.max(1, frame.clientWidth)
        const targetHeight = resolution.height || Math.max(1, frame.clientHeight)
        await renderer.client.setView({ width: targetWidth, height: targetHeight })
        if (!resolution.width) watchRenderViewport(frame, renderer.client, (err) => setStatusNotice(err.message), lifetime.signal)
        const matchingPrev = previousSelection
          ? viewerBundle.data.catalog.packages.find((pkg) => pkg.packageId === previousSelection.packageId && pkg.components.some((c) => c.id === previousSelection.componentId))
          : null
        if (matchingPrev && previousSelection) {
          await renderer.client.render(previousSelection.packageId, previousSelection.componentId).catch((err) => setStatusNotice(String(err)))
          const pending = pendingRenderTargetRef.current
          if (pending?.controllerName && pending.pageId) {
            const rootId = renderer.client.state.rendered?.objectTree.id
            if (rootId) {
              await renderer.client.applyOperations([{
                op: "set-controller-page",
                targetId: rootId,
                controllerName: pending.controllerName,
                pageId: pending.pageId,
              }]).catch(() => undefined)
            }
          }
          pendingRenderTargetRef.current = null
        } else {
          const firstPkg = viewerBundle.data.catalog.packages.find((pkg) => pkg.components.length > 0)
          if (firstPkg) await renderer.client.render(firstPkg.packageId, firstPkg.components[0]!.id).catch((err) => setStatusNotice(String(err)))
        }
      } catch (error) {
        if (!disposed) {
          lifetime.abort()
          setViewerSession(null)
          viewerPickApiRef.current = null
          setViewerError(error instanceof Error ? error.message : String(error))
        }
      }
    }
    void connect()
    return () => {
      disposed = true
      lifetime.abort()
      viewerPickApiRef.current = null
      stopRenderer?.()
      setViewerSession(null)
      setViewerBroker(null)
    }
  }, [stageMode, boardMode, viewerBundle.data, viewerBundle.dataUpdatedAt, viewerBundle.isFetching, viewerBundle.isError, summary.project.projectId])

  // Connect Player renderer when viewing published artifact.
  useEffect(() => {
    if (stageMode !== "player") return
    const frame = playerFrameRef.current
    const manifest = artifactManifestQuery.data?.artifact
    if (!frame || !manifest) return
    let disposed = false
    let stopRenderer: (() => void) | null = null
    const lifetime = new AbortController()

    const connect = async () => {
      try {
        setPlayerError("")
        const renderer = await startPlayerRenderer(manifest, frame, setPlayerBroker, (error) => {
          if (disposed) return
          lifetime.abort()
          setPlayerSession(null)
          playerPickApiRef.current = null
          setPlayerError(error.message)
        }, lifetime.signal)
        stopRenderer = renderer.stop
        if (disposed) { renderer.stop(); return }
        playerPickApiRef.current = renderer
        renderer.setPickHandler(handleElementPicked)
        if (pickMode) void renderer.setPickMode(true).catch(() => undefined)
        setPlayerSession(renderer.client)
        const targetWidth = resolution.width || Math.max(1, frame.clientWidth)
        const targetHeight = resolution.height || Math.max(1, frame.clientHeight)
        await renderer.client.setView({ width: targetWidth, height: targetHeight })
        if (!resolution.width) watchRenderViewport(frame, renderer.client, (err) => setStatusNotice(err.message), lifetime.signal)
        const firstPkg = manifest.packages.find((pkg) => pkg.components.length > 0)
        if (firstPkg) await renderer.client.render(firstPkg.packageId, firstPkg.components[0]!.id).catch((err) => setStatusNotice(String(err)))
      } catch (error) {
        if (!disposed) {
          lifetime.abort()
          setPlayerSession(null)
          playerPickApiRef.current = null
          setPlayerError(error instanceof Error ? error.message : String(error))
        }
      }
    }
    void connect()
    return () => {
      disposed = true
      lifetime.abort()
      playerPickApiRef.current = null
      stopRenderer?.()
      setPlayerSession(null)
      setPlayerBroker(null)
    }
  }, [stageMode, artifactManifestQuery.data?.artifact])

  // Update renderer viewport whenever resolution preset changes.
  useEffect(() => {
    const frame = stageMode === "player" ? playerFrameRef.current : viewerFrameRef.current
    if (!activeSession || !frame) return
    const width = resolution.width || Math.max(1, frame.clientWidth)
    const height = resolution.height || Math.max(1, frame.clientHeight)
    void activeSession.setView({ width, height }).catch(() => undefined)
  }, [resolutionId, stageMode, activeSession])

  const filteredPackages = useMemo(() => {
    const list = viewerBundle.data?.catalog.packages ?? []
    const q = filter.trim().toLowerCase()
    if (!q) return list
    return list.flatMap((pkg) => {
      const comps = pkg.components.filter((comp) => `${pkg.packageName}/${comp.name}`.toLowerCase().includes(q))
      return comps.length ? [{ ...pkg, components: comps }] : []
    })
  }, [viewerBundle.data, filter])

  const allCollapsed = filteredPackages.length > 0 && filteredPackages.every((pkg) => collapsedPackages.has(pkg.packageId))

  const handleSave = async (publish: boolean) => {
    setBusyAction(publish ? "save-publish" : "save")
    setStatusNotice("")
    try {
      const result = await desktop.saveProject({
        sessionId: summary.session.sessionId,
        expectedRevision: summary.session.revision,
        publish,
      })
      onSummaryChange(result.summary)
      if (result.artifact) {
        setLatestArtifact(result.artifact)
        if (publish) setStageMode("player")
      }
      const parts = ["已保存工程到磁盘"]
      if (result.artifact) parts.push(`并发布验收产物 ${result.artifact.name}`)
      if (result.gameExport?.ok) parts.push(`已自动导出 ${result.gameExport.files.length} 个文件到游戏目录`)
      setStatusNotice(`${parts.join("，")}。`)
    } catch (error) {
      setStatusNotice(`保存失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusyAction("")
    }
  }

  const handlePublishOnly = async () => {
    setBusyAction("publish")
    setStatusNotice("")
    try {
      const artifact = await desktop.publishProject(summary.session.sessionId, summary.session.revision)
      setLatestArtifact(artifact)
      setStageMode("player")
      setStatusNotice(`已发布验收产物 ${artifact.name}，已切换到发布态 Player。`)
    } catch (error) {
      setStatusNotice(`发布失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusyAction("")
    }
  }

  const handleDiscard = async () => {
    setBusyAction("discard")
    setStatusNotice("")
    try {
      const fresh = await desktop.discardDraft(summary.session.sessionId)
      onSummaryChange(fresh)
      setStatusNotice("已丢弃所有未保存草稿，并从磁盘重新载入工程。")
    } catch (error) {
      setStatusNotice(`丢弃草稿失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusyAction("")
    }
  }

  const handleFilesForSliceImport = async (fileList: FileList | File[], packageId?: string) => {
    const incoming: SliceTransferFile[] = []
    for (const file of Array.from(fileList)) {
      if (!/\.(png|jpe?g|webp)$/i.test(file.name)) continue
      const buffer = await file.arrayBuffer()
      incoming.push({ name: file.name, bytes: new Uint8Array(buffer) })
    }
    if (incoming.length === 0) {
      setStatusNotice("未检测到 PNG / JPG / WebP 切图文件。")
      return
    }
    setSliceTargetPkgId(packageId ?? rendered?.packageId ?? summary.packages[0]?.id)
    setSliceFiles(incoming)
    setSliceDialogOpen(true)
  }

  const runAssetScan = async () => {
    setAssetScanning(true)
    setAssetError("")
    try {
      const result = await desktop.analyzeProject(summary.project.projectId)
      setAssetAnalysis(result)
      setStatusNotice(`资源体检完成：共 ${result.resources.length} 个资源，发现 ${result.issues.length} 条诊断。`)
    } catch (error) {
      setAssetError(error instanceof Error ? error.message : String(error))
    } finally {
      setAssetScanning(false)
    }
  }

  const captureCanvas = async () => {
    if (!activeSession || !rendered) return
    setBusyAction("capture")
    try {
      const { blob, result } = await activeSession.capture()
      const comp = result.value.component as { packageName?: string; componentName?: string }
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement("a")
      anchor.href = url
      anchor.download = `${comp.packageName ?? rendered.packageName}-${comp.componentName ?? rendered.componentName}.png`
      anchor.click()
      URL.revokeObjectURL(url)
      setStatusNotice("已保存当前画布 PNG 截图。")
    } catch (error) {
      setStatusNotice(`截图失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBusyAction("")
    }
  }

  const handleApprovalDecision = async (approvalRequestId: string, decision: "approve" | "approve-session" | "reject" | "revoke") => {
    await desktop.decideSaveApproval(approvalRequestId, decision)
    await queryClient.invalidateQueries({ queryKey: ["desktop-save-approvals"] })
    setStatusNotice(decision === "reject" ? "已拒绝外部保存请求。" : decision === "revoke" ? "已撤销会话保存授权。" : "已批准外部 Agent 保存请求。")
  }

  const toggleAutoSave = async (enabled: boolean) => {
    await desktop.setProjectAutoSave(summary.session.canonicalProjectPath, enabled)
    const fresh = await desktop.getProjectSummary(summary.project.projectId)
    if (fresh) onSummaryChange(fresh)
    await queryClient.invalidateQueries({ queryKey: ["desktop-save-approvals"] })
    setStatusNotice(enabled ? "已开启本工程普通保存预授权（强制覆盖/另存仍需单次确认）。" : "已关闭本工程自动保存预授权。")
  }

  const pendingApprovals = approvalsQuery.data?.approvals.filter((item) => item.status === "pending") ?? []
  const recentActivity = sessionsQuery.data?.activity.slice(0, 12) ?? []

  return (
    <>
      {/* Top 48px Studio Header */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b bg-sidebar px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onCloseProject} title="返回启动页">
            <ArrowLeft className="size-4" />
            <span className="hidden sm:inline">工程</span>
          </Button>
          <span className="h-4 w-px bg-border" aria-hidden="true" />
          <button
            type="button"
            onClick={() => void desktop.openInFolder(summary.session.canonicalProjectPath)}
            title={`在资源管理器中打开：${summary.session.canonicalProjectPath}`}
            className="flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-sm font-medium hover:bg-accent"
          >
            <FolderOpen className="size-4 shrink-0 text-blue-400" aria-hidden="true" />
            <span className="truncate">{summary.project.name}</span>
          </button>
        </div>

        {/* Center Status & Persistence Capsule */}
        <div className="flex items-center gap-1.5 rounded-lg border bg-background/80 px-2 py-1">
          {summary.session.dirty ? (
            <>
              <span className="flex items-center gap-1.5 px-1.5 text-xs font-medium text-amber-400">
                <span className="size-2 rounded-full bg-amber-400" aria-hidden="true" />
                未保存草稿{summary.changedPackages.length > 0 ? ` (${summary.changedPackages.length} 包)` : ""}
              </span>
              <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => void handleDiscard()} disabled={Boolean(busyAction)}>
                <RotateCcw className="size-3.5" />丢弃草稿
              </Button>
              <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => void handleSave(false)} disabled={Boolean(busyAction)}>
                <Save className="size-3.5" />保存
              </Button>
              <Button type="button" size="sm" className="h-7 px-2.5 text-xs" onClick={() => void handleSave(true)} disabled={Boolean(busyAction)}>
                <Play className="size-3.5" />保存并发布验证
              </Button>
            </>
          ) : (
            <>
              <span className="flex items-center gap-1.5 px-1.5 text-xs text-muted-foreground">
                <CheckCircle2 className="size-3.5 text-emerald-500" aria-hidden="true" />
                已同步磁盘 · r{summary.session.revision}
              </span>
              <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void handlePublishOnly()} disabled={Boolean(busyAction)}>
                <Play className="size-3.5" />发布验收
              </Button>
            </>
          )}
          <span className="h-4 w-px bg-border" aria-hidden="true" />
          <Button type="button" size="sm" variant="secondary" className="h-7 px-2.5 text-xs" onClick={() => setExportOpen(true)}>
            <Upload className="size-3.5" />导出 .fui
          </Button>
        </div>

        {/* Right Global Controls */}
        <div className="flex shrink-0 items-center gap-1.5">
          <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => setSpecDialogOpen(true)} title="工程 UI 规范卡（每轮自动注入 AI）">
            <span className={`size-1.5 rounded-full ${hasUiSpec ? "bg-emerald-500" : "bg-muted-foreground/40"}`} aria-hidden="true" />
            <BookOpen className="size-3.5" />规范卡
          </Button>
          <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5 text-xs" onClick={onOpenMcp}>
            <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
            <Plug className="size-3.5" />外部 MCP
          </Button>
          <Button type="button" variant="ghost" size="icon" className="size-8" aria-label="模型与偏好设置" title="模型、引擎与版本设置" onClick={onOpenSettings}>
            <Settings className="size-4" />
          </Button>
        </div>
      </header>

      {/* Main 3-Pane Workspace */}
      <div className="min-h-0 flex-1">
        <ResizablePanelGroup orientation="horizontal" className="h-full">
          {/* LEFT PANE: Packages / Layers / Asset Health */}
          <ResizablePanel id="studio-left" panelRef={leftPanelRef} defaultSize={280} minSize={230} maxSize={420} className="min-w-0 bg-sidebar">
            <div
              className={`flex h-full min-h-0 flex-col border-r ${draggingSlices ? "ring-2 ring-inset ring-blue-400" : ""}`}
              onDragOver={(event) => { event.preventDefault(); setDraggingSlices(true) }}
              onDragLeave={() => setDraggingSlices(false)}
              onDrop={(event) => {
                event.preventDefault()
                setDraggingSlices(false)
                void handleFilesForSliceImport(event.dataTransfer.files)
              }}
            >
              <div
                role="tablist"
                aria-label="左侧工作区面板"
                {...({ focusgroup: "tablist nomemory" } as Record<string, string>)}
                className="flex shrink-0 border-b px-1"
              >
                {([
                  { id: "components", label: "组件", icon: Package },
                  { id: "layers", label: "图层", icon: Layers },
                  { id: "assets", label: "体检", icon: ShieldCheck },
                ] as const).map(({ id, label, icon: Icon }) => {
                  const active = leftTab === id
                  return (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      id={`studio-tab-${id}`}
                      aria-selected={active}
                      {...(active ? ({ focusgroupstart: "" } as Record<string, string>) : {})}
                      onClick={() => {
                        setLeftTab(id)
                        if (id === "assets" && !assetAnalysis && !assetScanning) void runAssetScan()
                      }}
                      className={`maker-tab flex flex-1 items-center justify-center gap-1.5 py-2.5 text-xs font-medium transition-colors ${active ? "text-foreground" : "text-muted-foreground hover:text-foreground"}`}
                    >
                      <Icon className="size-3.5" aria-hidden="true" />{label}
                    </button>
                  )
                })}
              </div>

              {/* Tab Panel: Components */}
              <div role="tabpanel" aria-labelledby="studio-tab-components" hidden={leftTab !== "components"} className="flex min-h-0 flex-1 flex-col">
                <div className="flex shrink-0 items-center gap-1.5 border-b p-2">
                  <label className="relative min-w-0 flex-1">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                    <input
                      value={filter}
                      onChange={(event) => setFilter(event.target.value)}
                      placeholder="搜索包或组件…"
                      aria-label="搜索包或组件"
                      className="h-8 w-full rounded-md border bg-background pl-8 pr-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                  </label>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-8 shrink-0"
                    title={allCollapsed ? "展开全部包" : "折叠全部包"}
                    aria-label={allCollapsed ? "展开全部包" : "折叠全部包"}
                    onClick={() => setCollapsedPackages(allCollapsed ? new Set() : new Set(filteredPackages.map((pkg) => pkg.packageId)))}
                  >
                    {allCollapsed ? <ChevronsUpDown className="size-3.5" /> : <ChevronsDownUp className="size-3.5" />}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="size-8 shrink-0"
                    title="批量导入切图（也可直接拖入切图）"
                    aria-label="批量导入切图"
                    onClick={() => sliceInputRef.current?.click()}
                  >
                    <ImagePlus className="size-3.5" />
                  </Button>
                  <input
                    ref={sliceInputRef}
                    type="file"
                    multiple
                    accept=".png,.jpg,.jpeg,.webp"
                    className="hidden"
                    onChange={(event) => {
                      if (event.target.files?.length) void handleFilesForSliceImport(event.target.files)
                      event.target.value = ""
                    }}
                  />
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  {viewerBundle.isFetching ? (
                    <ViewerLoading message="读取工程组件…" compact />
                  ) : filteredPackages.length > 0 ? (
                    filteredPackages.map((pkg) => {
                      const collapsed = collapsedPackages.has(pkg.packageId)
                      const pkgDirty = changedPkgSet.has(pkg.packageName)
                      return (
                        <div key={pkg.packageId}>
                          <button
                            type="button"
                            onClick={() => {
                              const next = new Set(collapsedPackages)
                              if (collapsed) next.delete(pkg.packageId)
                              else next.add(pkg.packageId)
                              setCollapsedPackages(next)
                            }}
                            className="flex w-full items-center gap-1.5 border-b bg-muted/35 px-2.5 py-1.5 text-left text-xs font-semibold text-muted-foreground hover:bg-muted/60"
                          >
                            {collapsed ? <ChevronRight className="size-3.5 shrink-0" /> : <ChevronDown className="size-3.5 shrink-0" />}
                            <span className="truncate">{pkg.packageName}</span>
                            {pkgDirty ? <span className="size-1.5 shrink-0 rounded-full bg-amber-400" title="此包存在未保存改动" /> : null}
                            <Badge variant="outline" className="ml-auto h-4 px-1 text-[10px]">{pkg.components.length}</Badge>
                          </button>
                          {!collapsed ? pkg.components.map((component) => {
                            const active = rendered?.packageId === pkg.packageId && rendered.componentId === component.id
                            const compDirty = changedCompSet.has(`${pkg.packageId}:${component.id}`)
                            return (
                              <button
                                key={`${pkg.packageId}:${component.id}`}
                                type="button"
                                draggable
                                onDragStart={(event) => {
                                  event.dataTransfer.setData(DRAG_COMPONENT_MIME, JSON.stringify({
                                    packageId: pkg.packageId,
                                    packageName: pkg.packageName,
                                    componentId: component.id,
                                    componentName: component.name,
                                  }))
                                  event.dataTransfer.effectAllowed = "copy"
                                }}
                                onClick={() => {
                                  if (stageMode === "diff") setStageMode("viewer")
                                  if (boardMode !== "single") {
                                    pendingRenderTargetRef.current = { packageId: pkg.packageId, componentId: component.id }
                                    setBoardMode("single")
                                    return
                                  }
                                  void activeSession?.render(pkg.packageId, component.id).catch((err) => setStatusNotice(String(err)))
                                }}
                                className={`flex w-full items-center gap-1.5 px-4 py-1.5 text-left text-xs transition-colors hover:bg-accent ${active ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground"}`}
                              >
                                <span className="truncate">{component.name}</span>
                                {compDirty ? <span className="size-1.5 shrink-0 rounded-full bg-amber-400" title="未保存改动" /> : null}
                                <code className="ml-auto pl-1 text-[10px] opacity-45">{component.id}</code>
                              </button>
                            )
                          }) : null}
                        </div>
                      )
                    })
                  ) : (
                    <div className="p-6 text-center text-xs text-muted-foreground">没有匹配的组件</div>
                  )}
                </div>
                <div className="shrink-0 border-t px-3 py-2 text-[11px] text-muted-foreground">
                  提示：将 PNG / JPG / WebP 切图拖到此区域可直接批量入库
                </div>
              </div>

              {/* Tab Panel: Layers */}
              <div role="tabpanel" aria-labelledby="studio-tab-layers" hidden={leftTab !== "layers"} className="min-h-0 flex-1 overflow-y-auto p-2">
                {rendered?.objectTree ? (
                  <LayerTreeNode
                    node={rendered.objectTree}
                    depth={0}
                    selectedId={selectedNode?.id ?? ""}
                    onSelect={(node) => {
                      setSelectedNode(node)
                      setPinnedContext({
                        packageId: rendered.packageId,
                        packageName: rendered.packageName,
                        componentId: rendered.componentId,
                        componentName: rendered.componentName,
                        nodeId: node.id,
                        nodeName: node.name,
                        nodeType: node.type,
                      })
                      void loadNodeInspector(node.id, rendered.packageId, rendered.componentId)
                      setRightTab("chat")
                      setStatusNotice(`已选中图层：${node.name || node.id} · 可微调属性或向 AI 提需求`)
                    }}
                  />
                ) : (
                  <div className="p-6 text-center text-xs text-muted-foreground">先在左侧选择一个组件即可查看对象树</div>
                )}
              </div>

              {/* Tab Panel: Asset Health */}
              <div role="tabpanel" aria-labelledby="studio-tab-assets" hidden={leftTab !== "assets"} className="flex min-h-0 flex-1 flex-col">
                <div className="flex shrink-0 items-center justify-between border-b px-3 py-2">
                  <span className="text-xs font-medium">工程资源体检</span>
                  <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => void runAssetScan()} disabled={assetScanning}>
                    <RefreshCw className={`size-3 ${assetScanning ? "animate-spin" : ""}`} />重扫
                  </Button>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto p-3">
                  {assetScanning ? (
                    <ViewerLoading message="正在扫描引用、断链与重复资源…" compact />
                  ) : assetError ? (
                    <p role="alert" className="text-xs text-destructive">{assetError}</p>
                  ) : assetAnalysis ? (
                    <div className="space-y-3 text-xs">
                      <div className="grid grid-cols-2 gap-2">
                        <div className="rounded-lg border bg-background/60 p-2.5">
                          <div className="text-[11px] text-muted-foreground">资源总数</div>
                          <div className="mt-0.5 text-base font-semibold">{assetAnalysis.resources.length}</div>
                        </div>
                        <div className="rounded-lg border bg-background/60 p-2.5">
                          <div className="text-[11px] text-muted-foreground">待关注问题</div>
                          <div className="mt-0.5 text-base font-semibold">{assetAnalysis.issues.length}</div>
                        </div>
                      </div>
                      {assetAnalysis.issues.length > 0 ? (
                        <div className="space-y-2">
                          {assetAnalysis.issues.slice(0, 60).map((issue, idx) => (
                            <div key={`${issue.kind}:${idx}`} className="rounded-lg border p-2.5">
                              <div className="flex items-center justify-between gap-2">
                                <Badge variant={issue.severity === "error" ? "destructive" : "secondary"} className="text-[10px]">{issue.kind}</Badge>
                                <span className="text-[10px] text-muted-foreground">{issue.resourceKeys.length} 项</span>
                              </div>
                              <p className="mt-1 font-medium">{issue.label}</p>
                              <p className="mt-0.5 text-[11px] text-muted-foreground">{issue.detail}</p>
                              <div className="mt-2 flex justify-end">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="h-6 px-2 text-[10px]"
                                  onClick={() => {
                                    setRightTab("chat")
                                    setInjectedPrompt({
                                      id: `asset_${Date.now()}`,
                                      text: `资源体检发现了问题「${issue.kind}：${issue.label}」(${issue.detail})，涉及资源：${issue.resourceKeys.slice(0, 8).join("、")}。请帮我排查原因并给出安全修复方案（先保持草稿）。`,
                                    })
                                    setStatusNotice("已将资源体检问题带入右侧 AI 对话框。")
                                  }}
                                >
                                  <Bot className="size-3" />交给 AI 排查
                                </Button>
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-emerald-300">未发现断链、冲突或重复资源问题。</div>
                      )}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          </ResizablePanel>

          <ResizableHandle withHandle />

          {/* CENTER STAGE: Unified Viewer / Player / Diff Canvas */}
          <ResizablePanel id="studio-stage" minSize={420} className="min-w-0">
            <div className="flex h-full min-h-0 flex-col bg-[#191b1f]">
              {/* Stage Toolbar */}
              <div
                role="toolbar"
                aria-label="画布工具栏"
                {...({ focusgroup: "toolbar wrap" } as Record<string, string>)}
                className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-card/90 px-3 py-2"
              >
                <div role="group" aria-label="画布视图模式" className="flex items-center rounded-md border bg-background p-0.5">
                  {([
                    { id: "viewer", label: "编辑预览" },
                    { id: "player", label: "发布态" },
                    { id: "diff", label: "前后对比" },
                  ] as const).map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      aria-pressed={stageMode === mode.id}
                      onClick={() => setStageMode(mode.id)}
                      className={`rounded px-2.5 py-1 text-xs font-medium transition-colors ${stageMode === mode.id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
                    >
                      {mode.label}
                    </button>
                  ))}
                </div>

                {stageMode !== "diff" ? (
                  <>
                    <span role="separator" aria-orientation="vertical" className="h-5 w-px bg-border" />
                    {/* Canvas Tool Mode Toggle: Interact / Pick / Pin */}
                    <div role="group" aria-label="鼠标操作模式" className="flex items-center rounded-md border bg-background p-0.5">
                      <button
                        type="button"
                        aria-pressed={canvasTool === "interact"}
                        onClick={() => { setCanvasTool("interact"); setDraftPin(null) }}
                        title="正常交互测试按钮、列表与滚动"
                        className={`flex items-center gap-1 rounded px-2 py-1 text-xs font-medium ${canvasTool === "interact" ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:text-foreground"}`}
                      >
                        <MousePointer2 className="size-3" aria-hidden="true" />交互
                      </button>
                      <button
                        type="button"
                        aria-pressed={canvasTool === "pick"}
                        onClick={() => { setBoardMode("single"); setCanvasTool("pick"); setDraftPin(null) }}
                        title="在画布上点选任意元素，弹出急救属性微调卡并带入 AI 上下文"
                        className={`flex items-center gap-1 rounded px-2 py-1 text-xs font-medium ${canvasTool === "pick" ? "bg-sky-500 text-white" : "text-muted-foreground hover:text-foreground"}`}
                      >
                        <Crosshair className="size-3" aria-hidden="true" />选元素
                      </button>
                      <button
                        type="button"
                        aria-pressed={canvasTool === "pin"}
                        onClick={() => { setBoardMode("single"); setCanvasTool("pin") }}
                        title="在画布任意位置打编号批注，批量发送给 AI 修改"
                        className={`flex items-center gap-1 rounded px-2 py-1 text-xs font-medium ${canvasTool === "pin" ? "bg-rose-500 text-white" : "text-muted-foreground hover:text-foreground"}`}
                      >
                        <Pin className="size-3" aria-hidden="true" />批注{canvasPins.length > 0 ? `(${canvasPins.length})` : ""}
                      </button>
                    </div>

                    {/* Multi-Artboard Mode Switcher (Viewer) */}
                    {stageMode === "viewer" ? (
                      <div role="group" aria-label="多画板视图" className="flex items-center rounded-md border bg-background p-0.5">
                        {([
                          { id: "single", label: "单画板" },
                          { id: "states", label: "状态矩阵" },
                          { id: "resolutions", label: "多分辨率" },
                          { id: "free", label: "自由拼板" },
                        ] as const).map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            aria-pressed={boardMode === item.id}
                            onClick={() => {
                              setBoardMode(item.id)
                              if (item.id !== "single") {
                                setCanvasTool("interact")
                                setDraftPin(null)
                              }
                            }}
                            className={`flex items-center gap-1 rounded px-2 py-1 text-xs font-medium ${boardMode === item.id ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:text-foreground"}`}
                          >
                            {item.id !== "single" ? <LayoutGrid className="size-3" aria-hidden="true" /> : null}
                            {item.label}
                          </button>
                        ))}
                      </div>
                    ) : null}

                    {boardMode === "single" ? (
                      <>
                        <span role="separator" aria-orientation="vertical" className="h-5 w-px bg-border" />
                        <RenderStateControls rendered={rendered} session={activeSession} onError={setStatusNotice} />
                        <div className="ml-auto flex flex-wrap items-center gap-1.5">
                          <select
                            aria-label="多语言与极端数值压力测试"
                            value={stressMode}
                            disabled={!activeSession || !rendered}
                            onChange={(event) => void applyStressTest(event.target.value as StressTestMode)}
                            title="临时压力测试（不污染工程草稿）"
                            className={`h-8 rounded-md border px-2 text-xs ${stressMode !== "none" ? "border-amber-500/70 bg-amber-500/15 text-amber-200" : "bg-background"}`}
                          >
                            {STRESS_TEST_OPTIONS.map((opt) => (
                              <option key={opt.id} value={opt.id}>{opt.label}</option>
                            ))}
                          </select>
                          <select
                            aria-label="安全区辅助框"
                            value={safeAreaPreset}
                            onChange={(event) => setSafeAreaPreset(event.target.value as SafeAreaPresetId)}
                            className={`h-8 rounded-md border px-2 text-xs ${safeAreaPreset !== "none" ? "border-sky-500/70 bg-sky-500/15 text-sky-200" : "bg-background"}`}
                          >
                            {SAFE_AREA_OPTIONS.map((opt) => (
                              <option key={opt.id} value={opt.id}>{opt.label}</option>
                            ))}
                          </select>
                          <select
                            aria-label="分辨率预设"
                            value={resolutionId}
                            onChange={(event) => setResolutionId(event.target.value as typeof resolutionId)}
                            className="h-8 rounded-md border bg-background px-2 text-xs"
                          >
                            {RESOLUTION_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
                          </select>
                          <Button
                            type="button"
                            variant={refOverlay?.visible ? "secondary" : "outline"}
                            size="sm"
                            className="h-8 px-2 text-xs"
                            title="叠加半透明效果图对比排版（Onion Skin）"
                            onClick={() => {
                              if (!refOverlay) refOverlayInputRef.current?.click()
                              else setRefOverlay((prev) => prev ? { ...prev, visible: !prev.visible } : null)
                            }}
                          >
                            <ImageIcon className="size-3.5" />参考图
                          </Button>
                          <input
                            ref={refOverlayInputRef}
                            type="file"
                            accept="image/*"
                            className="hidden"
                            onChange={(event) => {
                              const file = event.target.files?.[0]
                              if (file) void loadReferenceOverlayFile(file)
                              event.target.value = ""
                            }}
                          />
                          <Button type="button" variant="outline" size="icon" className="size-8" aria-label="缩小画布" title="缩小画布" disabled={!activeSession} onClick={() => void activeSession?.setView({ zoom: Math.max(0.25, zoom - 0.1) }).catch(() => undefined)}>
                            <ZoomOut className="size-3.5" />
                          </Button>
                          <span className="min-w-11 text-center text-xs text-muted-foreground">{Math.round(zoom * 100)}%</span>
                          <Button type="button" variant="outline" size="icon" className="size-8" aria-label="放大画布" title="放大画布" disabled={!activeSession} onClick={() => void activeSession?.setView({ zoom: Math.min(4, zoom + 0.1) }).catch(() => undefined)}>
                            <ZoomIn className="size-3.5" />
                          </Button>
                          <Button type="button" variant="outline" size="sm" className="h-8 px-2 text-xs" disabled={!activeSession} onClick={() => void activeSession?.setView({ background: background === "#202226" ? "#f4f4f5" : "#202226" }).catch(() => undefined)}>
                            底色
                          </Button>
                          <Button type="button" size="sm" className="h-8 px-2.5 text-xs" disabled={!activeSession || !rendered || Boolean(busyAction)} onClick={() => void captureCanvas()}>
                            <Camera className="size-3.5" />截图
                          </Button>
                        </div>
                      </>
                    ) : null}
                  </>
                ) : null}
              </div>

              {/* Stage Main Viewport */}
              <div className="relative min-h-0 flex-1 overflow-auto">
                {stageMode === "viewer" && boardMode !== "single" ? (
                  <DesktopBoardView
                    mode={boardMode}
                    loading={boardLoading}
                    error={boardError}
                    artboards={boardArtboards}
                    catalogPackages={viewerBundle.data?.catalog.packages ?? []}
                    freeItems={freeBoardItems}
                    onAddFreeItem={(target) => {
                      setFreeBoardItems((prev) => {
                        if (prev.length >= 16) return prev
                        const col = prev.length % 3
                        const row = Math.floor(prev.length / 3)
                        return [
                          ...prev,
                          {
                            id: `free_${Date.now()}_${prev.length}`,
                            packageId: target.packageId,
                            packageName: target.packageName,
                            componentId: target.componentId,
                            componentName: target.componentName,
                            x: 32 + col * 920,
                            y: 32 + row * 620,
                            width: 860,
                            height: 540,
                          },
                        ]
                      })
                    }}
                    onMoveFreeItem={(id, x, y) => {
                      setFreeBoardItems((prev) => prev.map((item) => (item.id === id ? { ...item, x, y } : item)))
                    }}
                    onRemoveFreeItem={(id) => {
                      setFreeBoardItems((prev) => prev.filter((item) => item.id !== id))
                    }}
                    onAutoLayoutFreeItems={() => {
                      setFreeBoardItems((prev) => prev.map((item, idx) => ({
                        ...item,
                        x: 32 + (idx % 3) * 920,
                        y: 32 + Math.floor(idx / 3) * 620,
                      })))
                    }}
                    onClearFreeItems={() => setFreeBoardItems([])}
                    onRefresh={() => void refreshBoard(boardMode)}
                    onActivateArtboard={(board) => {
                      const comp = rendered ?? lastRenderedComponent
                      const targetPkgId = board.packageId || comp?.packageId
                      const targetCompId = board.componentId || comp?.componentId
                      if (targetPkgId && targetCompId) {
                        pendingRenderTargetRef.current = {
                          packageId: targetPkgId,
                          componentId: targetCompId,
                          controllerName: board.controllerName,
                          pageId: board.pageId,
                        }
                      }
                      const preset = RESOLUTION_PRESETS.find((item) => item.width === board.width && item.height === board.height)
                      if (preset) setResolutionId(preset.id)
                      setBoardMode("single")
                    }}
                  />
                ) : stageMode === "viewer" ? (
                  <div className={`relative flex size-full items-center justify-center ${resolution.width ? "p-6" : ""}`}>
                    <div
                      className={`relative overflow-hidden bg-[#202226] ${resolution.width ? "rounded-lg border border-white/15 shadow-2xl" : "size-full"}`}
                      style={resolution.width ? { width: Math.min(resolution.width, 1280), height: Math.min(resolution.height, 760) } : undefined}
                    >
                      <iframe
                        key={`${viewerBundle.dataUpdatedAt}:${viewerBundle.isFetching}`}
                        ref={viewerFrameRef}
                        data-runtime="/viewer-runtime.html"
                        title="FairyGUI Viewer Runtime"
                        sandbox="allow-scripts"
                        className="absolute inset-0 size-full border-0"
                      />
                      {/* Semi-transparent Reference Image Overlay (Onion Skin) */}
                      {refOverlay?.visible ? (
                        <img
                          src={refOverlay.dataUrl}
                          alt={refOverlay.name}
                          style={{ opacity: refOverlay.opacity }}
                          className="pointer-events-none absolute inset-0 size-full select-none object-contain"
                        />
                      ) : null}
                      {/* Safe Area Guide Overlay */}
                      <SafeAreaOverlay preset={safeAreaPreset} />
                      {/* Stress Test Overflow Highlight & Summary */}
                      <StressOverflowOverlay
                        mode={stressMode}
                        findings={overflowFindings}
                        stageWidth={activeBroker?.view.width ?? rendered?.width ?? 0}
                        stageHeight={activeBroker?.view.height ?? rendered?.height ?? 0}
                        onReset={() => void applyStressTest("none")}
                        onSendToAi={() => {
                          if (!rendered) return
                          setRightTab("chat")
                          setInjectedPrompt({
                            id: `stress_${Date.now()}`,
                            text: buildOverflowFixPrompt(`${rendered.packageName}/${rendered.componentName}`, stressMode, overflowFindings),
                          })
                          setStatusNotice("已将压测溢出诊断清单带入右侧 AI 对话框。")
                        }}
                      />
                      {/* Multi-Pin Canvas Comment Overlay */}
                      <CanvasPinsOverlay
                        pins={canvasPins}
                        draftPin={draftPin}
                        onSaveDraft={(note) => {
                          if (!draftPin) return
                          setCanvasPins((prev) => [
                            ...prev,
                            {
                              ...draftPin,
                              id: `pin_${Date.now()}_${prev.length}`,
                              index: prev.length + 1,
                              note,
                            },
                          ])
                          setDraftPin(null)
                        }}
                        onCancelDraft={() => setDraftPin(null)}
                        onRemovePin={(id) => {
                          setCanvasPins((prev) => prev.filter((item) => item.id !== id).map((item, idx) => ({ ...item, index: idx + 1 })))
                        }}
                        onClearPins={() => { setCanvasPins([]); setDraftPin(null) }}
                        onSubmitPinsToAi={() => {
                          if (canvasPins.length === 0) return
                          const lines = canvasPins.map((pin) =>
                            `#${pin.index} [${pin.packageName}/${pin.componentName} -> ${pin.targetName}(id=${pin.targetId}, ${pin.targetType}) @ (${pin.stageX}, ${pin.stageY})]: ${pin.note}`,
                          )
                          setRightTab("chat")
                          setInjectedPrompt({
                            id: `pins_${Date.now()}`,
                            text: `请根据我在画布上标注的以下 ${canvasPins.length} 条批注依次修改组件草稿，并在完成后刷新画布预览：\n${lines.join("\n")}`,
                          })
                          setCanvasPins([])
                          setDraftPin(null)
                          setCanvasTool("interact")
                          setStatusNotice("已将全部画布批注打包填入右侧 AI 对话框。")
                        }}
                      />
                      {/* Floating Quick Property Micro-Inspector */}
                      <DesktopMicroInspector
                        node={inspectedNode}
                        loading={inspectLoading}
                        saving={inspectSaving}
                        onPatch={handlePatchInspectedNode}
                        onAskAi={() => setRightTab("chat")}
                        onClose={() => setInspectedNode(null)}
                      />
                      {refOverlay ? (
                        <div className="absolute right-3 top-3 z-20 flex items-center gap-2 rounded-lg border bg-card/95 px-2.5 py-1.5 text-[11px] shadow-lg backdrop-blur">
                          <span className="max-w-28 truncate font-medium">{refOverlay.name}</span>
                          <input
                            type="range"
                            aria-label="参考图透明度"
                            min={0}
                            max={100}
                            value={Math.round(refOverlay.opacity * 100)}
                            onChange={(event) => setRefOverlay((prev) => prev ? { ...prev, opacity: Number(event.target.value) / 100 } : null)}
                            className="w-20"
                          />
                          <span className="w-8 text-right text-muted-foreground">{Math.round(refOverlay.opacity * 100)}%</span>
                          <Button type="button" variant="ghost" size="icon" className="size-6" title={refOverlay.visible ? "隐藏参考图" : "显示参考图"} aria-label="切换参考图显示" onClick={() => setRefOverlay((prev) => prev ? { ...prev, visible: !prev.visible } : null)}>
                            {refOverlay.visible ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-6 px-2 text-[10px]"
                            onClick={() => {
                              setInjectedChatAttachment({ name: refOverlay.name, mimeType: refOverlay.mimeType, dataBase64: refOverlay.dataBase64 })
                              setRightTab("chat")
                              setStatusNotice("已将参考图添加到右侧 AI 对话框。")
                            }}
                          >
                            发给 AI
                          </Button>
                          <Button type="button" variant="ghost" size="icon" className="size-6" aria-label="移除参考图" onClick={() => setRefOverlay(null)}>
                            <X className="size-3.5" />
                          </Button>
                        </div>
                      ) : null}
                      {(viewerBundle.isFetching || (viewerBundle.data && !viewerSession && !viewerError)) ? (
                        <div className="absolute inset-0 grid place-items-center bg-background/80 backdrop-blur-xs">
                          <ViewerLoading message={viewerBundle.isFetching ? "读取工程会话模型…" : "启动 LayaAir 3.3.10 画布…"} />
                        </div>
                      ) : null}
                      {viewerError ? (
                        <div role="alert" className="absolute inset-0 grid place-items-center bg-background/90 p-6 text-center">
                          <div className="max-w-md space-y-3">
                            <ServerCog className="mx-auto size-8 text-destructive" aria-hidden="true" />
                            <p className="text-sm font-medium">编辑预览已停止</p>
                            <p className="text-xs text-muted-foreground">{viewerError}</p>
                            <Button type="button" size="sm" variant="outline" onClick={() => void viewerBundle.refetch()}>重新连接</Button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : stageMode === "player" ? (
                  <div className="flex size-full flex-col">
                    {summary.session.dirty && latestArtifact ? (
                      <div className="flex items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-200">
                        <span className="flex items-center gap-1.5">
                          <TriangleAlert className="size-3.5 text-amber-400" aria-hidden="true" />
                          当前显示的是上次发布结果（{latestArtifact.name}），不包含最新未保存草稿。
                        </span>
                        <Button type="button" size="sm" className="h-6 px-2 text-[11px]" onClick={() => void handleSave(true)} disabled={Boolean(busyAction)}>
                          保存并重新发布
                        </Button>
                      </div>
                    ) : null}
                    {latestArtifact ? (
                      <div className="relative min-h-0 flex-1 bg-[#202226]">
                        <iframe
                          key={latestArtifact.artifactId}
                          ref={playerFrameRef}
                          data-runtime="/player-runtime.html"
                          title="FairyGUI Published Player Runtime"
                          sandbox="allow-scripts"
                          className="absolute inset-0 size-full border-0"
                        />
                        {!playerSession && !playerError ? (
                          <div className="absolute inset-0 grid place-items-center bg-background/80 backdrop-blur-xs">
                            <ViewerLoading message="正在加载原生 .fui 发布产物…" />
                          </div>
                        ) : null}
                        {playerError ? (
                          <div role="alert" className="absolute inset-0 grid place-items-center bg-background/90 p-6 text-center text-xs text-destructive">{playerError}</div>
                        ) : null}
                      </div>
                    ) : (
                      <div className="grid flex-1 place-items-center p-8 text-center">
                        <div className="max-w-md space-y-3">
                          <Play className="mx-auto size-10 text-blue-400" aria-hidden="true" />
                          <h2 className="text-base font-semibold">尚未发布本次会话的原生运行时产物</h2>
                          <p className="text-xs text-muted-foreground">发布态 Player 加载真实 `.fui` 二进制包验证原生 Controller、Gear 与 Transition 表现，不会改写你的工程文件。</p>
                          <Button type="button" onClick={() => void (summary.session.dirty ? handleSave(true) : handlePublishOnly())} disabled={Boolean(busyAction)}>
                            {summary.session.dirty ? "保存并发布到原生 Player" : "立即发布到原生 Player"}
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="h-full overflow-y-auto bg-background p-5">
                    <Suspense fallback={<ViewerLoading message="加载视觉基线对比视图…" />}>
                      <LazyVisualBaselinesPage />
                    </Suspense>
                  </div>
                )}
              </div>

              {/* Bottom Status Strip */}
              <footer className="flex h-8 shrink-0 items-center justify-between gap-4 border-t bg-card/80 px-3 text-[11px] text-muted-foreground">
                <div className="flex items-center gap-3 truncate">
                  <span>{stageMode === "player" ? "来源：原生发布态 Player" : stageMode === "diff" ? "来源：视觉基线对比" : "来源：工程编辑预览 Viewer"}</span>
                  {rendered ? <span>{rendered.packageName}/{rendered.componentName} · {rendered.width}×{rendered.height}</span> : null}
                  {activeBroker ? <span>Semantic {activeBroker.semanticStateVersion} · View {activeBroker.viewStateVersion}</span> : null}
                </div>
                <p role="status" className="truncate text-foreground/80">{statusNotice}</p>
              </footer>
            </div>
          </ResizablePanel>

          <ResizableHandle withHandle />

          {/* RIGHT PANE: Built-in AI Collaboration Chat + External Approvals & Activity */}
          <ResizablePanel id="studio-right" defaultSize={380} minSize={300} maxSize={520} className="min-w-0 bg-sidebar">
            <div className="flex h-full min-h-0 flex-col border-l">
              <div
                role="tablist"
                aria-label="右侧协作面板"
                {...({ focusgroup: "tablist nomemory" } as Record<string, string>)}
                className="flex shrink-0 border-b px-1"
              >
                <button
                  type="button"
                  role="tab"
                  id="studio-right-tab-chat"
                  aria-selected={rightTab === "chat"}
                  {...(rightTab === "chat" ? ({ focusgroupstart: "" } as Record<string, string>) : {})}
                  onClick={() => setRightTab("chat")}
                  className={`maker-tab flex flex-1 items-center justify-center gap-1.5 py-2.5 text-xs font-medium transition-colors ${rightTab === "chat" ? "text-foreground" : "text-muted-foreground hover:text-foreground"}`}
                >
                  <Bot className="size-3.5 text-blue-400" aria-hidden="true" />AI 对话
                </button>
                <button
                  type="button"
                  role="tab"
                  id="studio-right-tab-activity"
                  aria-selected={rightTab === "activity"}
                  {...(rightTab === "activity" ? ({ focusgroupstart: "" } as Record<string, string>) : {})}
                  onClick={() => setRightTab("activity")}
                  className={`maker-tab flex flex-1 items-center justify-center gap-1.5 py-2.5 text-xs font-medium transition-colors ${rightTab === "activity" ? "text-foreground" : "text-muted-foreground hover:text-foreground"}`}
                >
                  <ShieldCheck className="size-3.5" aria-hidden="true" />
                  审批与活动
                  {pendingApprovals.length > 0 ? <Badge variant="destructive" className="h-4 px-1 text-[10px]">{pendingApprovals.length}</Badge> : null}
                </button>
              </div>

              <div role="tabpanel" aria-labelledby="studio-right-tab-chat" hidden={rightTab !== "chat"} className="min-h-0 flex-1">
                <DesktopChatPanel
                  summary={summary}
                  contextRef={pinnedContext ?? (rendered ? {
                    packageId: rendered.packageId,
                    packageName: rendered.packageName,
                    componentId: rendered.componentId,
                    componentName: rendered.componentName,
                  } : null)}
                  onClearContext={() => { setPinnedContext(null); setSelectedNode(null) }}
                  externalBusy={(sessionsQuery.data?.mcp.some((item) => !item.internalCli && item.activeRequests > 0) ?? false)}
                  externalPendingApprovals={pendingApprovals}
                  onDecideExternalApproval={handleApprovalDecision}
                  injectedAttachment={injectedChatAttachment}
                  onConsumeInjectedAttachment={() => setInjectedChatAttachment(null)}
                  injectedPrompt={injectedPrompt}
                  onConsumeInjectedPrompt={() => setInjectedPrompt(null)}
                  hasUiSpec={hasUiSpec}
                  onOpenProjectSpec={() => setSpecDialogOpen(true)}
                  onOpenSettings={onOpenSettings}
                  onSummaryChange={onSummaryChange}
                  onCanvasSync={handleCanvasSync}
                  onJumpToComponent={(target) => {
                    if (target.mode === "player" && target.artifactId) {
                      void getArtifact(target.artifactId).then(({ artifact }) => {
                        setLatestArtifact({ artifactId: artifact.artifactId, name: artifact.name, playerUrl: artifact.playerUrl, digest: artifact.digest })
                        setStageMode("player")
                      }).catch(() => undefined)
                      return
                    }
                    setStageMode("viewer")
                    if (boardMode !== "single") {
                      pendingRenderTargetRef.current = { packageId: target.packageId, componentId: target.componentId }
                      setBoardMode("single")
                      return
                    }
                    void viewerSession?.render(target.packageId, target.componentId).catch(() => undefined)
                  }}
                />
              </div>

              <div role="tabpanel" aria-labelledby="studio-right-tab-activity" hidden={rightTab !== "activity"} className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
                {/* Owner Save Approvals (Native IPC, zero approval token copy) */}
                <section className="rounded-lg border bg-card p-3">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-xs font-semibold">外部 Agent 保存审批与权限</h2>
                    {pendingApprovals.length > 0 ? <Badge variant="destructive" className="text-[10px]">{pendingApprovals.length} 待批准</Badge> : null}
                  </div>
                  <label className="mt-2.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>允许外部 Agent 直接普通保存本工程</span>
                    <input
                      type="checkbox"
                      checked={summary.autoSaveEnabled}
                      onChange={(event) => void toggleAutoSave(event.target.checked)}
                    />
                  </label>
                  {pendingApprovals.length > 0 ? (
                    <div className="mt-3 space-y-2">
                      {pendingApprovals.map((req) => (
                        <div key={req.approvalRequestId} className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs">
                          <p className="font-medium text-amber-200">{req.operation} · rev {req.revision}</p>
                          <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{req.canonicalProjectPath}</p>
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            <Button type="button" size="sm" className="h-7 px-2 text-[11px]" onClick={() => void handleApprovalDecision(req.approvalRequestId, "approve")}>批准一次</Button>
                            {req.sessionEligible ? (
                              <Button type="button" size="sm" variant="secondary" className="h-7 px-2 text-[11px]" onClick={() => void handleApprovalDecision(req.approvalRequestId, "approve-session")}>本会话连续保存</Button>
                            ) : null}
                            <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-[11px]" onClick={() => void handleApprovalDecision(req.approvalRequestId, "reject")}>拒绝</Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="mt-2 text-[11px] text-muted-foreground">暂无待审批保存请求。外部 MCP Agent 调用保存时将在此直接弹出确认按钮。</p>
                  )}
                </section>

                {/* External Agent Live Activity Feed */}
                <section className="rounded-lg border bg-card p-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-semibold">实时工程活动与已连 Agent</h2>
                    <span className="text-[11px] text-muted-foreground">{sessionsQuery.data?.mcp.length ?? 0} 个 MCP 连接</span>
                  </div>
                  {sessionsQuery.data?.mcp.length ? (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {sessionsQuery.data.mcp.map((session, idx) => {
                        const label = session.clientName
                          ? `${session.clientName}${session.clientVersion ? ` ${session.clientVersion}` : ""}`
                          : (session.internalCli ?? "MCP Agent")
                        return (
                          <Badge
                            key={session.id ?? idx}
                            variant={session.activeRequests > 0 ? "default" : "secondary"}
                            className="h-5 gap-1 px-2 text-[10px]"
                          >
                            <span className={`size-1.5 rounded-full ${session.activeRequests > 0 ? "bg-emerald-300 animate-pulse" : "bg-emerald-500"}`} aria-hidden="true" />
                            <span>{label}</span>
                            {session.internalCli ? <span className="opacity-70">(内置 CLI)</span> : null}
                          </Badge>
                        )
                      })}
                    </div>
                  ) : null}
                  {recentActivity.length > 0 ? (
                    <ul className="mt-2 space-y-1.5 text-[11px]">
                      {recentActivity.map((item, idx) => (
                        <li key={`${item.at}:${idx}`} className="flex items-center justify-between gap-2 rounded bg-muted/40 px-2 py-1">
                          <span className="truncate font-mono">{item.method}</span>
                          {item.errorCode ? (
                            <Badge variant="destructive" className="h-4 px-1 text-[10px]">{item.errorCode}</Badge>
                          ) : (
                            <span className="shrink-0 text-[10px] text-muted-foreground">{new Date(item.at).toLocaleTimeString()}</span>
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-2 text-[11px] text-muted-foreground">外部 Agent 或桌面端执行修改时，这里会实时显示步骤并自动刷新中间画布。</p>
                  )}
                </section>
              </div>
            </div>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>

      {/* Desktop Modals */}
      <ProjectSpecDialog
        open={specDialogOpen}
        onClose={() => setSpecDialogOpen(false)}
        summary={summary}
        onSaved={(spec) => {
          setHasUiSpec(hasUiSpecContent(spec))
          setStatusNotice("工程 UI 规范卡已更新，后续 AI 对话将自动遵循。")
        }}
      />
      <GameExportDialog
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        summary={summary}
        onExported={(exported) => {
          setStatusNotice(`已导出 ${exported.exportedPackages.length} 个包（${exported.files.length} 个文件）到 ${exported.outputDir}`)
          void desktop.getProjectSummary(summary.project.projectId).then((fresh) => {
            if (fresh) onSummaryChange(fresh)
          })
        }}
      />
      <SliceImportDialog
        open={sliceDialogOpen}
        onClose={() => setSliceDialogOpen(false)}
        summary={summary}
        initialPackageId={sliceTargetPkgId}
        files={sliceFiles}
        onApplied={(applied) => {
          if (applied.summary) onSummaryChange(applied.summary)
          if (applied.ok) {
            setStatusNotice(`切图已导入草稿：新增 ${applied.added.length} 张，替换 ${applied.replaced.length} 张，跳过 ${applied.skipped.length} 张。`)
          }
        }}
      />
    </>
  )
}

function LayerTreeNode({
  node,
  depth,
  selectedId,
  onSelect,
}: {
  node: ViewerRendered["objectTree"]
  depth: number
  selectedId: string
  onSelect: (node: { id: string; name: string; type: string }) => void
}) {
  const [expanded, setExpanded] = useState(depth < 2)
  const hasChildren = Boolean(node.children && node.children.length > 0)
  const active = selectedId === node.id
  return (
    <div>
      <button
        type="button"
        onClick={() => onSelect({ id: node.id, name: node.name, type: node.type })}
        style={{ paddingLeft: `${depth * 14 + 8}px` }}
        className={`flex w-full items-center gap-1 rounded px-2 py-1 text-left text-xs hover:bg-accent ${active ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground"}`}
      >
        {hasChildren ? (
          <span
            onClick={(event) => {
              event.stopPropagation()
              setExpanded((prev) => !prev)
            }}
            className="grid size-4 shrink-0 place-items-center"
          >
            {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
          </span>
        ) : (
          <span className="size-4 shrink-0" />
        )}
        <span className="truncate">{node.name || node.id}</span>
        <span className="ml-auto shrink-0 text-[10px] opacity-55">{node.type}</span>
      </button>
      {hasChildren && expanded ? node.children!.map((child) => (
        <LayerTreeNode key={child.id} node={child} depth={depth + 1} selectedId={selectedId} onSelect={onSelect} />
      )) : null}
    </div>
  )
}
