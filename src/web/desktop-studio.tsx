import type { UamComponentResource, UamDisplayNode, UamProject } from "@openfairygui/core"
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query"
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
  Copy,
  Crosshair,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Globe,
  Grid2x2,
  Image as ImageIcon,
  ImagePlus,
  Images,
  Keyboard,
  Layers,
  LayoutGrid,
  Maximize2,
  Monitor,
  Moon,
  MousePointer2,
  Package,
  PanelLeft,
  PanelRight,
  Pin,
  Play,
  Plug,
  Redo2,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ServerCog,
  Settings,
  ShieldCheck,
  Sparkles,
  Sun,
  Trash2,
  TriangleAlert,
  Undo2,
  Upload,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react"
import { Suspense, lazy, useCallback, useEffect, useId, useMemo, useRef, useState } from "react"
import type { Layout, PanelImperativeHandle } from "react-resizable-panels"

import { BrandLogo } from "@/components/brand-logo"
import { DesktopBoardView, DRAG_COMPONENT_MIME, type FreeBoardItem } from "@/components/desktop-board-view"
import { CraftLintDialog, LocalizationManagerDialog } from "@/components/desktop-craft-i18n-dialogs"
import { DesktopChatPanel } from "@/components/desktop-chat-panel"
import { DesignHandoffDrawer, type DesignHandoffExtractedPayload } from "@/components/design-handoff-drawer"
import {
  CreateProjectDialog,
  GameExportDialog,
  IMAGE_GEN_PREFS_EVENT,
  McpConnectDialog,
  ProjectSpecDialog,
  SettingsDialog,
  SliceImportDialog,
  loadByokPreferences,
  loadImageGenPreferences,
  toDesktopImageGenClientConfig,
  type SettingsTabId,
} from "@/components/desktop-dialogs"
import { DesktopTitleBar, useDesktopWindowState } from "@/components/desktop-titlebar"
import { DesktopMicroInspector } from "@/components/desktop-micro-inspector"
import { QuickJumpDialog, ShortcutsHelpDialog, type QuickJumpAction } from "@/components/desktop-quick-jump"
import { DesktopResourcesPanel } from "@/components/desktop-resources-panel"
import {
  CanvasPinsOverlay,
  SafeAreaOverlay,
  StressOverflowOverlay,
  type CanvasPinComment,
} from "@/components/desktop-stage-overlays"
import { RenderStateControls, brokerRendered } from "@/components/render-session"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable"
import { ToastViewport, type ToastItem, type ToastTone } from "@/components/ui/toast"
import { ViewerLoading } from "@/components/workbench"
import { getArtifact, getSessions } from "@/lib/api"
import type { DesktopWindowState } from "../desktop/ipc-contract"
import { getDesktopApi } from "@/lib/desktop-bridge"
import { ManualEditHistory, type ManualEditHistorySnapshot } from "@/lib/edit-history"
import {
  THEME_PREFS_EVENT,
  cycleThemePreference,
  loadThemePreference,
  saveThemePreference,
  themePreferenceLabel,
  type ThemePreference,
} from "@/lib/theme"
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
import { classifyViewerDeliveryError, readViewerProject, startViewerRenderer, type ViewerProjectBundle, type ViewerRendererHandle } from "@/lib/viewer"
import type { VisualBaselinesDesktopContext } from "@/visual-baselines"
import type { ArtifactManifest } from "../artifact-protocol"
import type { ProjectAssetAnalysis } from "../asset-analysis"
import type { DesktopPublishResult, SliceTransferFile } from "../desktop/ipc-contract"
import type { DesktopUpdateStateSnapshot } from "../desktop/updater"
import type { DesignPluginSource } from "../design-plugins/protocol"
import type { AgentAttachment, AgentCanvasSyncEvent, AgentContextRef, AgentHandoffRef } from "../server/agent-runner"
import type { ArtboardSpec, CapturedArtboard } from "../server/board-capture"
import type {
  DesktopProjectSummary,
  DesktopSampleProjectInfo,
  InspectedDisplayNode,
  PatchDisplayNodeInput,
  RecentDesktopProject,
} from "../server/desktop-projects"
import type { GeneratedAssetMeta } from "../server/generated-assets"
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

function pickDefaultCatalogComponent<
  T extends { packageId: string; packageName: string; components: ReadonlyArray<{ id: string; name: string }> },
>(packages: readonly T[]): { packageId: string; componentId: string } | null {
  const nonEmpty = packages.filter((pkg) => pkg.components.length > 0)
  if (nonEmpty.length === 0) return null
  const preferredRules: Array<{ pkg: RegExp; comp?: RegExp }> = [
    { pkg: /^app$/i, comp: /^(GameShell|AppShell|MainShell)$/i },
    { pkg: /^app$/i },
    { pkg: /^main$/i, comp: /^(MainPanel|HomePanel|GameShell|AppShell)$/i },
    { pkg: /^main$/i },
  ]
  for (const rule of preferredRules) {
    const pkg = nonEmpty.find((item) => rule.pkg.test(item.packageName))
    if (!pkg) continue
    const comp = rule.comp ? pkg.components.find((c) => rule.comp!.test(c.name)) : pkg.components[0]
    if (comp) return { packageId: pkg.packageId, componentId: comp.id }
  }
  const nonCommon = nonEmpty.find((item) => !/^(common|shared|ui_?common)$/i.test(item.packageName))
  const fallbackPkg = nonCommon ?? nonEmpty[0]!
  return { packageId: fallbackPkg.packageId, componentId: fallbackPkg.components[0]!.id }
}

const LazyVisualBaselinesPage = lazy(() => import("@/visual-baselines").then((module) => ({ default: module.VisualBaselinesPage })))

type LeftTab = "components" | "resources" | "layers" | "assets"
type RightTab = "chat" | "activity"
type StageMode = "viewer" | "player" | "diff"
import type { LocaleSummary } from "../server/localization"
import type { ViewerFitMode } from "../viewer-protocol"

type BoardMode = "single" | "states" | "resolutions" | "locales" | "free"
type CanvasTool = "interact" | "pick" | "pin"

type LayerNodeResolvedInfo = {
  ownerPackageId: string
  ownerComponentId: string
  displayNodeId: string
  visible: boolean
  linkedResource: {
    kind: "component" | "asset"
    packageId: string
    resourceId: string
    label: string
  } | null
}

function resolveLayerNodeInfo(
  project: UamProject | null | undefined,
  rootPackageId: string,
  rootComponentId: string,
  targetPath: string,
): LayerNodeResolvedInfo | null {
  if (!project) return null
  const packages = project.packages
  const findComponent = (pkgId: string, compId: string) => {
    const pkg = packages.find((item) => item.id === pkgId)
    const resource = pkg?.resources.find((item): item is UamComponentResource => item.id === compId && item.kind === "component")
    return pkg && resource ? { pkg, resource } : null
  }
  const segments = targetPath.split("/").filter(Boolean)
  const nodeSegments = segments[0] === "root" ? segments.slice(1) : segments
  if (nodeSegments.length === 0) {
    const rootEntry = findComponent(rootPackageId, rootComponentId)
    if (!rootEntry) return null
    return {
      ownerPackageId: rootPackageId,
      ownerComponentId: rootComponentId,
      displayNodeId: "",
      visible: true,
      linkedResource: {
        kind: "component",
        packageId: rootPackageId,
        resourceId: rootComponentId,
        label: rootEntry.resource.name,
      },
    }
  }

  let currentPkgId = rootPackageId
  let currentCompId = rootComponentId
  let resolvedNode: UamDisplayNode | null = null

  for (let i = 0; i < nodeSegments.length; i += 1) {
    const seg = nodeSegments[i]!
    if (seg.startsWith("item:")) return null
    const entry = findComponent(currentPkgId, currentCompId)
    if (!entry) return null
    const found = entry.resource.component.displayList.find((candidate) => candidate.id === seg)
    if (!found) return null
    if (i === nodeSegments.length - 1) {
      resolvedNode = found
      break
    }
    if (found.kind === "component") {
      currentPkgId = found.resource.packageId || currentPkgId
      currentCompId = found.resource.resourceId
    } else if (["button", "label", "comboBox", "progressBar", "slider", "scrollBar"].includes(found.kind)) {
      const derived = found as UamDisplayNode & { src?: string; packageId?: string }
      if (!derived.src) return null
      currentPkgId = derived.packageId || currentPkgId
      currentCompId = derived.src
    } else {
      return null
    }
  }

  if (!resolvedNode) return null
  let linkedResource: LayerNodeResolvedInfo["linkedResource"] = null
  if (resolvedNode.kind === "image") {
    const targetPkgId = resolvedNode.resource.packageId || currentPkgId
    const targetPkg = packages.find((item) => item.id === targetPkgId)
    const targetRes = targetPkg?.resources.find((item) => item.id === resolvedNode.resource.resourceId)
    linkedResource = {
      kind: "asset",
      packageId: targetPkgId,
      resourceId: resolvedNode.resource.resourceId,
      label: targetRes?.name ?? resolvedNode.name ?? resolvedNode.id,
    }
  } else if (resolvedNode.kind === "component") {
    const targetPkgId = resolvedNode.resource.packageId || currentPkgId
    const targetPkg = packages.find((item) => item.id === targetPkgId)
    const targetRes = targetPkg?.resources.find((item) => item.id === resolvedNode.resource.resourceId)
    linkedResource = {
      kind: "component",
      packageId: targetPkgId,
      resourceId: resolvedNode.resource.resourceId,
      label: targetRes?.name ?? resolvedNode.name ?? resolvedNode.id,
    }
  } else if (resolvedNode.kind === "movieClip") {
    const targetPkgId = resolvedNode.resource.packageId || currentPkgId
    const targetPkg = packages.find((item) => item.id === targetPkgId)
    const targetRes = targetPkg?.resources.find((item) => item.id === resolvedNode.resource.resourceId)
    linkedResource = {
      kind: "asset",
      packageId: targetPkgId,
      resourceId: resolvedNode.resource.resourceId,
      label: targetRes?.name ?? resolvedNode.name ?? resolvedNode.id,
    }
  } else if (resolvedNode.kind === "loader" && typeof resolvedNode.url === "string" && resolvedNode.url.startsWith("ui://")) {
    const rest = resolvedNode.url.slice(5)
    if (rest.length > 8) {
      const targetPkgId = rest.slice(0, 8)
      const targetResId = rest.slice(8)
      const targetPkg = packages.find((item) => item.id === targetPkgId)
      const targetRes = targetPkg?.resources.find((item) => item.id === targetResId)
      if (targetRes) {
        linkedResource = {
          kind: targetRes.kind === "component" ? "component" : "asset",
          packageId: targetPkgId,
          resourceId: targetResId,
          label: targetRes.name,
        }
      }
    }
  } else if (["button", "label", "comboBox", "progressBar", "slider", "scrollBar"].includes(resolvedNode.kind)) {
    const derived = resolvedNode as UamDisplayNode & { src?: string; packageId?: string }
    if (derived.src) {
      const targetPkgId = derived.packageId || currentPkgId
      const targetPkg = packages.find((item) => item.id === targetPkgId)
      const targetRes = targetPkg?.resources.find((item) => item.id === derived.src)
      linkedResource = {
        kind: "component",
        packageId: targetPkgId,
        resourceId: derived.src,
        label: targetRes?.name ?? resolvedNode.name ?? resolvedNode.id,
      }
    }
  }

  return {
    ownerPackageId: currentPkgId,
    ownerComponentId: currentCompId,
    displayNodeId: resolvedNode.id,
    visible: resolvedNode.visible,
    linkedResource,
  }
}

function applyOptimisticPatchToInspectedNode(
  node: InspectedDisplayNode,
  patch: PatchDisplayNodeInput["patch"],
): InspectedDisplayNode {
  const nextScale9 = patch.scale9 && node.scale9
    ? {
      ...node.scale9,
      scaleOption: (patch.scale9.enabled ? 1 : 0) as 0 | 1 | 2,
      scale9Grid: patch.scale9.enabled ? (patch.scale9.grid ?? node.scale9.scale9Grid) : null,
    }
    : node.scale9
  return {
    ...node,
    ...(patch.x !== undefined ? { x: Math.round(patch.x) } : {}),
    ...(patch.y !== undefined ? { y: Math.round(patch.y) } : {}),
    ...(patch.width !== undefined ? { width: Math.max(0, Math.round(patch.width)) } : {}),
    ...(patch.height !== undefined ? { height: Math.max(0, Math.round(patch.height)) } : {}),
    ...(patch.visible !== undefined ? { visible: patch.visible } : {}),
    ...(patch.alpha !== undefined ? { alpha: Math.max(0, Math.min(1, Number(patch.alpha.toFixed(2)))) } : {}),
    ...(patch.text !== undefined ? { text: patch.text } : {}),
    ...(patch.color !== undefined ? { color: patch.color === null ? "#ffffff" : patch.color } : {}),
    scale9: nextScale9,
  }
}

const FREE_BOARD_STORAGE_PREFIX = "fairygui-maker.desktop.free-board.v1:"
const STUDIO_LAYOUT_STORAGE_KEY = "fairygui-maker.desktop.studio-layout.v2"

type StageBgMode = "dark" | "light" | "checker"

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B"
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function loadStudioPanelLayout(): Layout | undefined {
  try {
    const raw = JSON.parse(localStorage.getItem(STUDIO_LAYOUT_STORAGE_KEY) ?? "null")
    if (!raw || typeof raw !== "object") return undefined
    const left = Number(raw["studio-left"])
    const stage = Number(raw["studio-stage"])
    const right = Number(raw["studio-right"])
    if (![left, stage, right].every((v) => Number.isFinite(v) && v >= 0 && v <= 100)) return undefined
    if (stage < 20) return undefined
    const total = left + stage + right
    if (Math.abs(total - 100) > 2) return undefined
    return { "studio-left": left, "studio-stage": stage, "studio-right": right }
  } catch {
    return undefined
  }
}

function saveStudioPanelLayout(layout: Layout) {
  try {
    localStorage.setItem(STUDIO_LAYOUT_STORAGE_KEY, JSON.stringify(layout))
  } catch {
    // Ignore storage quota errors.
  }
}

function isKeyboardTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable
}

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
  { id: "1024x768", label: "1024×768 (4:3)", width: 1024, height: 768 },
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
  const { windowState } = useDesktopWindowState()
  const [appVersion, setAppVersion] = useState("")
  const [updateState, setUpdateState] = useState<DesktopUpdateStateSnapshot | null>(null)
  const [summary, setSummary] = useState<DesktopProjectSummary | null>(null)
  const [recentProjects, setRecentProjects] = useState<RecentDesktopProject[]>([])
  const [sampleProjects, setSampleProjects] = useState<DesktopSampleProjectInfo[]>([])
  const [openingPath, setOpeningPath] = useState("")
  const [openingSampleId, setOpeningSampleId] = useState("")
  const [openError, setOpenError] = useState("")
  const [createOpen, setCreateOpen] = useState(false)
  const [mcpOpen, setMcpOpen] = useState(false)
  const [settingsState, setSettingsState] = useState<{ open: boolean; tab: SettingsTabId | null }>({ open: false, tab: null })
  const [aiStreaming, setAiStreaming] = useState(false)

  const openSettings = useCallback((tab?: SettingsTabId) => {
    setSettingsState({ open: true, tab: tab ?? null })
  }, [])

  const refreshRecent = async () => {
    if (!desktop) return
    setRecentProjects(await desktop.listRecentProjects())
  }

  const refreshSamples = async () => {
    if (!desktop) return
    try {
      setSampleProjects(await desktop.listSampleProjects())
    } catch {
      setSampleProjects([])
    }
  }

  useEffect(() => {
    void refreshRecent()
    void refreshSamples()
    if (!desktop) return
    void desktop.getAppVersion().then(setAppVersion).catch(() => setAppVersion(""))
    void desktop.getUpdateState().then(setUpdateState).catch(() => undefined)
    void desktop.syncImageGenConfig(
      toDesktopImageGenClientConfig(loadImageGenPreferences(), loadByokPreferences()),
    )
    return desktop.onUpdateStateChange(setUpdateState)
  }, [])

  // Sync dynamic window title with active project & unsaved draft status.
  useEffect(() => {
    if (!summary) {
      document.title = "FairyGUI Maker"
      return
    }
    document.title = `${summary.session.dirty ? "● " : ""}${summary.project.name} — FairyGUI Maker`
  }, [summary?.project.name, summary?.session.dirty])

  // Sync Electron Main Process close-guard state with live active session & AI stream status.
  useEffect(() => {
    if (!desktop) return
    void desktop.setWindowGuardState({
      sessionId: summary?.session.sessionId ?? null,
      projectName: summary?.project.name ?? null,
      isAiStreaming: Boolean(summary) && aiStreaming,
    })
  }, [desktop, summary?.session.sessionId, summary?.project.name, summary?.session.dirty, aiStreaming])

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

  const openSampleProject = async (sampleId?: string, reset = false) => {
    if (!desktop) return
    const targetId = sampleId || "jelly-match-demo"
    setOpeningSampleId(targetId)
    setOpenError("")
    try {
      const opened = await desktop.openSampleProject({ sampleId: targetId, reset })
      setSummary(opened)
      await Promise.all([refreshRecent(), refreshSamples()])
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : String(error))
    } finally {
      setOpeningSampleId("")
    }
  }

  const pickAndOpen = async () => {
    if (!desktop) return
    const picked = await desktop.pickProjectDirectory()
    if (picked) await openProjectPath(picked)
  }

  if (!desktop) return null

  const windowFrameClass = !windowState.isMaximized && !windowState.isFullScreen
    ? "border border-border/80"
    : ""

  return (
    <div className={`flex h-screen flex-col overflow-hidden bg-background text-foreground ${windowFrameClass}`}>
      {summary ? (
        <DesktopStudioWorkspace
          summary={summary}
          windowState={windowState}
          updateState={updateState}
          aiStreaming={aiStreaming}
          onAiStreamingChange={setAiStreaming}
          onSummaryChange={setSummary}
          onCloseProject={() => {
            setAiStreaming(false)
            setSummary(null)
            void refreshRecent()
            void refreshSamples()
          }}
          onCreateProject={() => setCreateOpen(true)}
          onOpenMcp={() => setMcpOpen(true)}
          onOpenSettings={openSettings}
        />
      ) : (
        <DesktopLauncher
          appVersion={appVersion}
          windowState={windowState}
          updateState={updateState}
          recentProjects={recentProjects}
          sampleProjects={sampleProjects}
          openingPath={openingPath}
          openingSampleId={openingSampleId}
          openError={openError}
          onCreateProject={() => setCreateOpen(true)}
          onPickProject={() => void pickAndOpen()}
          onOpenSample={(sampleId, reset) => void openSampleProject(sampleId, reset)}
          onOpenPath={(target) => void openProjectPath(target)}
          onRemoveRecent={async (target) => {
            setRecentProjects(await desktop.removeRecentProject(target))
          }}
          onOpenMcp={() => setMcpOpen(true)}
          onOpenSettings={openSettings}
        />
      )}
      <CreateProjectDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(created) => {
          setAiStreaming(false)
          setSummary(created)
          void refreshRecent()
        }}
      />
      <McpConnectDialog open={mcpOpen} onClose={() => setMcpOpen(false)} />
      <SettingsDialog
        open={settingsState.open}
        initialTab={settingsState.tab}
        onClose={() => setSettingsState({ open: false, tab: null })}
      />
    </div>
  )
}

function DesktopLauncher({
  appVersion,
  windowState,
  updateState,
  recentProjects,
  sampleProjects,
  openingPath,
  openingSampleId,
  openError,
  onCreateProject,
  onPickProject,
  onOpenSample,
  onOpenPath,
  onRemoveRecent,
  onOpenMcp,
  onOpenSettings,
}: {
  appVersion: string
  windowState: DesktopWindowState
  updateState: DesktopUpdateStateSnapshot | null
  recentProjects: RecentDesktopProject[]
  sampleProjects: DesktopSampleProjectInfo[]
  openingPath: string
  openingSampleId: string
  openError: string
  onCreateProject: () => void
  onPickProject: () => void
  onOpenSample: (sampleId?: string, reset?: boolean) => void
  onOpenPath: (path: string) => void
  onRemoveRecent: (path: string) => Promise<void>
  onOpenMcp: () => void
  onOpenSettings: (tab?: SettingsTabId) => void
}) {
  const desktop = getDesktopApi()
  const [dragging, setDragging] = useState(false)
  const [missingPaths, setMissingPaths] = useState<Set<string>>(() => new Set())
  const [launcherNotice, setLauncherNotice] = useState("")
  const [resetSampleConfirm, setResetSampleConfirm] = useState<DesktopSampleProjectInfo | null>(null)
  const [themePref, setThemePref] = useState<ThemePreference>(loadThemePreference)
  const revealLabel = desktop?.platform === "darwin" ? "在 Finder 中显示" : "在资源管理器中显示"
  const pathSep = desktop?.platform === "win32" ? "\\" : "/"
  const availableSamples = sampleProjects.filter((item) => item.available)
  const primarySample = availableSamples[0] ?? null
  const isOpeningAny = Boolean(openingPath || openingSampleId)

  useEffect(() => {
    const syncTheme = () => setThemePref(loadThemePreference())
    window.addEventListener(THEME_PREFS_EVENT, syncTheme)
    return () => window.removeEventListener(THEME_PREFS_EVENT, syncTheme)
  }, [])

  useEffect(() => {
    if (!desktop || recentProjects.length === 0) {
      setMissingPaths(new Set())
      return
    }
    let cancelled = false
    void Promise.all(
      recentProjects.map(async (item) => ({
        projectPath: item.projectPath,
        exists: await desktop.pathExists(item.projectPath).catch(() => true),
      })),
    ).then((results) => {
      if (cancelled) return
      setMissingPaths(new Set(results.filter((entry) => !entry.exists).map((entry) => entry.projectPath)))
    })
    return () => { cancelled = true }
  }, [desktop, recentProjects])

  const copyLauncherPath = (targetPath: string) => {
    void navigator.clipboard?.writeText(targetPath).then(() => {
      setLauncherNotice(`已复制工程路径：${targetPath}`)
    }).catch(() => undefined)
  }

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
      className="maker-launcher-bg flex h-full flex-col"
      onDragOver={(event) => { event.preventDefault(); setDragging(true) }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false)
      }}
      onDrop={handleDrop}
    >
      <DesktopTitleBar
        windowState={windowState}
        left={(
          <div className="flex min-w-0 items-center gap-2">
            <BrandLogo className="size-6 shrink-0" />
            <span className="font-heading text-[13px] font-semibold leading-none tracking-tight">FairyGUI Maker</span>
            {appVersion ? (
              <span className="rounded border border-border/80 bg-background/70 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
                v{appVersion}
              </span>
            ) : null}
            <span className="hidden truncate text-[11px] text-muted-foreground sm:inline">· AI 游戏 UI 桌面工作台</span>
          </div>
        )}
        right={(
          <>
            {updateState?.lastCheck?.status === "update-available" && !updateState.lastCheck.skipped ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1.5 border-emerald-500/40 bg-emerald-500/10 px-2.5 text-xs text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                title={updateState.download.status === "ready" ? "新版本安装包已校验就绪，点击查看安装" : `发现新版本 v${updateState.lastCheck.latestVersion}，点击查看更新`}
                onClick={() => onOpenSettings("about")}
              >
                <Download className="size-3.5" />
                {updateState.download.status === "downloading"
                  ? `更新中 ${updateState.download.percent}%`
                  : updateState.download.status === "ready"
                    ? `v${updateState.lastCheck.latestVersion} 可安装`
                    : `新版本 v${updateState.lastCheck.latestVersion}`}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label={`切换界面主题（当前：${themePreferenceLabel(themePref)}）`}
              title={`外观主题：${themePreferenceLabel(themePref)}（点击切换深色 / 浅色 / 跟随系统）`}
              onClick={() => {
                const next = cycleThemePreference(themePref)
                setThemePref(next)
                saveThemePreference(next)
              }}
            >
              {themePref === "light" ? <Sun className="size-3.5" /> : themePref === "system" ? <Monitor className="size-3.5" /> : <Moon className="size-3.5" />}
            </Button>
            <Button type="button" variant="outline" size="sm" className="h-7 px-2.5 text-xs" onClick={onOpenMcp}>
              <Plug className="size-3.5" />连接外部 MCP
            </Button>
            <Button type="button" variant="outline" size="sm" className="h-7 px-2.5 text-xs" onClick={() => onOpenSettings()}>
              <Settings className="size-3.5" />模型设置
            </Button>
          </>
        )}
      />

      <main className="maker-launcher-scroll min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-6xl flex-col justify-center gap-5 px-6 py-6">
          <section className={`rounded-2xl border-2 border-dashed px-6 py-7 text-center transition-colors ${dragging ? "border-blue-400 bg-blue-500/10" : "border-border/80 bg-card/70"}`}>
            <FolderPlus className="mx-auto mb-3 size-9 text-blue-400" aria-hidden="true" />
            <h1 className="font-heading text-xl font-semibold tracking-tight">新建或打开 FairyGUI 工程开始创作</h1>
            <p className="mx-auto mt-1.5 max-w-2xl text-sm text-muted-foreground">
              从零新建一个空白 <code className="rounded bg-muted px-1.5 py-0.5 text-xs">.fairy</code> 工程直接用 AI 搭界面，或选择/拖入已有工程文件夹与 <code className="rounded bg-muted px-1.5 py-0.5 text-xs">.fairy</code> 文件，即可预览、体检、生图与导出 <code className="rounded bg-muted px-1.5 py-0.5 text-xs">.fui</code>。
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2.5">
              <Button type="button" size="default" onClick={onCreateProject} disabled={isOpeningAny}>
                <FolderPlus className="size-4" />
                新建空白工程
              </Button>
              <Button type="button" size="default" variant="outline" onClick={onPickProject} disabled={isOpeningAny}>
                <FolderOpen className="size-4" />
                {openingPath ? "正在打开工程…" : "打开 FairyGUI 工程文件夹"}
              </Button>
              {primarySample ? (
                <Button
                  type="button"
                  size="default"
                  variant="secondary"
                  onClick={() => onOpenSample(primarySample.id, false)}
                  disabled={isOpeningAny}
                >
                  <Sparkles className="size-4 text-cyan-400" />
                  {openingSampleId === primarySample.id ? "正在准备示例工程…" : "体验官方示例工程"}
                </Button>
              ) : null}
            </div>
            {openError ? <p role="alert" className="mt-3 text-sm text-destructive">{openError}</p> : null}
          </section>

          {availableSamples.length > 0 ? (
            <section aria-labelledby="launcher-sample-heading" className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <h2 id="launcher-sample-heading" className="text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                  官方开源示例工程（{availableSamples.length} 套 · 横版 + 竖版）
                </h2>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
                  onClick={() => void desktop?.openExternalUrl("https://maker.fairygui.dev/showcase/")}
                >
                  查看官网双示例全貌与在线体验
                  <ExternalLink className="size-3" />
                </button>
              </div>
              <div className={`grid gap-3 ${availableSamples.length > 1 ? "md:grid-cols-2" : ""}`}>
                {availableSamples.map((sample) => {
                  const isPortrait = sample.id === "slacker-squad-demo"
                  return (
                    <article
                      key={sample.id}
                      className={`flex flex-col rounded-xl border bg-card/85 p-3.5 transition-colors ${
                        isPortrait
                          ? "border-amber-500/35 hover:border-amber-400/55"
                          : "border-cyan-500/30 hover:border-cyan-400/50"
                      }`}
                    >
                      <header className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Sparkles
                              className={`size-4 shrink-0 ${isPortrait ? "text-amber-400" : "text-cyan-400"}`}
                              aria-hidden="true"
                            />
                            <h3 className="text-sm font-semibold">{sample.name}</h3>
                            <Badge variant="secondary" className="text-[10px]">{sample.designSize}</Badge>
                            {sample.alreadyInitialized ? (
                              <Badge variant="outline" className="border-emerald-500/40 text-[10px] text-emerald-400">
                                已创建本地副本
                              </Badge>
                            ) : null}
                          </div>
                          <p className="text-xs font-medium text-foreground/85">{sample.tagline}</p>
                        </div>
                      </header>
                      <p
                        className="mt-2 line-clamp-3 flex-1 text-xs leading-relaxed text-muted-foreground"
                        title={sample.description}
                      >
                        {sample.description}
                      </p>
                      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                        {sample.highlights.map((tag) => (
                          <Badge key={tag} variant="outline" className="text-[10px] font-normal">
                            {tag}
                          </Badge>
                        ))}
                      </div>
                      <footer className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            size="sm"
                            disabled={isOpeningAny}
                            onClick={() => onOpenSample(sample.id, false)}
                          >
                            <Play className="size-3.5" />
                            {openingSampleId === sample.id
                              ? "正在打开…"
                              : sample.alreadyInitialized
                                ? "继续打开示例"
                                : "一键打开示例"}
                          </Button>
                          {sample.alreadyInitialized ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={isOpeningAny}
                              title="使用内置模板重新初始化一份干净的示例副本"
                              onClick={() => setResetSampleConfirm(sample)}
                            >
                              <RotateCcw className="size-3.5" />
                              重置副本
                            </Button>
                          ) : null}
                        </div>
                        {sample.alreadyInitialized && sample.installedPath && sample.psdRelativePath ? (
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                            onClick={() => {
                              const psdFullPath = `${sample.installedPath!.replace(/[\\/]+$/, "")}${pathSep}${sample.psdRelativePath!.replace(/\//g, pathSep)}`
                              void desktop?.revealInFolder(psdFullPath).then((res) => {
                                if (!res.ok) setLauncherNotice(res.error ?? "无法定位配套 PSD 设计稿")
                              })
                            }}
                          >
                            <Layers className="size-3" />
                            定位配套 PSD 设计稿
                          </button>
                        ) : null}
                      </footer>
                    </article>
                  )
                })}
              </div>
            </section>
          ) : null}

          <section className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">最近打开的工程</h2>
              <div className="flex items-center gap-3">
                {launcherNotice ? <span role="status" className="max-w-md truncate text-xs text-emerald-400">{launcherNotice}</span> : null}
                <span className="text-xs text-muted-foreground">{recentProjects.length} 个工程</span>
              </div>
            </div>
            {recentProjects.length > 0 ? (
              <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                {recentProjects.map((item) => {
                  const missing = missingPaths.has(item.projectPath)
                  const fairyFullPath = `${item.projectPath.replace(/[\\/]+$/, "")}${pathSep}${item.fairyFile}`
                  return (
                    <ContextMenu key={item.projectPath}>
                      <ContextMenuTrigger asChild>
                        <div className={`group flex items-center gap-3 rounded-xl border bg-card/80 p-3 transition-colors hover:border-foreground/30 ${missing ? "opacity-75" : ""}`}>
                        <button
                          type="button"
                          onClick={() => onOpenPath(item.projectPath)}
                          disabled={Boolean(openingPath)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium">{item.name}</span>
                            <Badge variant="secondary" className="text-[10px]">{item.packageCount} 包</Badge>
                            {missing ? <Badge variant="destructive" className="text-[10px]">路径不存在</Badge> : null}
                          </div>
                          <p className="mt-1 truncate text-xs text-muted-foreground" title={item.projectPath}>{item.projectPath}</p>
                          <p className="mt-1 text-[11px] text-muted-foreground/80">上次打开：{formatRelativeTime(item.lastOpenedAt)}</p>
                        </button>
                        <div className="flex shrink-0 items-center gap-0.5">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            disabled={missing}
                            title={`${revealLabel}：${item.projectPath}`}
                            aria-label={`在文件夹中打开 ${item.name}`}
                            onClick={() => void desktop?.openInFolder(item.projectPath)}
                            className="size-8 opacity-60 hover:opacity-100"
                          >
                            <FolderOpen className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            aria-label={`移除最近工程 ${item.name}`}
                            onClick={() => void onRemoveRecent(item.projectPath)}
                            className="size-8 opacity-60 hover:text-destructive hover:opacity-100"
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        </div>
                      </div>
                    </ContextMenuTrigger>
                    <ContextMenuContent>
                      <ContextMenuLabel>{item.name}</ContextMenuLabel>
                      <ContextMenuItem disabled={Boolean(openingPath) || missing} onSelect={() => onOpenPath(item.projectPath)}>
                        <FolderOpen />打开工程
                      </ContextMenuItem>
                      <ContextMenuItem disabled={missing} onSelect={() => void desktop?.openInFolder(item.projectPath)}>
                        <FolderOpen />{revealLabel}（工程目录）
                      </ContextMenuItem>
                      <ContextMenuItem
                        disabled={missing}
                        onSelect={() => void desktop?.revealInFolder(fairyFullPath).then((res) => {
                          if (!res.ok) setLauncherNotice(res.error ?? "无法定位 .fairy 文件")
                        })}
                      >
                        <FileCode2 />定位 {item.fairyFile}
                      </ContextMenuItem>
                      <ContextMenuSeparator />
                      <ContextMenuItem onSelect={() => copyLauncherPath(item.projectPath)}>
                        <Copy />复制工程路径
                      </ContextMenuItem>
                      <ContextMenuSeparator />
                      <ContextMenuItem variant="destructive" onSelect={() => void onRemoveRecent(item.projectPath)}>
                        <Trash2 />从最近列表移除
                      </ContextMenuItem>
                    </ContextMenuContent>
                  </ContextMenu>
                )
              })}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">
              暂无最近工程记录。打开任意 FairyGUI 工程后将自动出现在这里。
            </div>
          )}
          </section>
        </div>
      </main>
      <ConfirmDialog
        open={Boolean(resetSampleConfirm)}
        title="重置官方示例工程副本"
        description={
          resetSampleConfirm
            ? `将以内置干净模板覆盖 ${resetSampleConfirm.installedPath ?? resetSampleConfirm.folderName}，你此前在该示例副本中保存的改动将被重置。是否继续？`
            : ""
        }
        confirmLabel="重置并打开"
        confirmVariant="destructive"
        cancelLabel="取消"
        onConfirm={() => {
          const target = resetSampleConfirm
          setResetSampleConfirm(null)
          if (target) onOpenSample(target.id, true)
        }}
        onCancel={() => setResetSampleConfirm(null)}
      />
    </div>
  )
}

function DesktopStudioWorkspace({
  summary,
  windowState,
  updateState,
  aiStreaming,
  onAiStreamingChange,
  onSummaryChange,
  onCloseProject,
  onCreateProject,
  onOpenMcp,
  onOpenSettings,
}: {
  summary: DesktopProjectSummary
  windowState: DesktopWindowState
  updateState: DesktopUpdateStateSnapshot | null
  aiStreaming: boolean
  onAiStreamingChange: (streaming: boolean) => void
  onSummaryChange: (next: DesktopProjectSummary) => void
  onCloseProject: () => void
  onCreateProject: () => void
  onOpenMcp: () => void
  onOpenSettings: (tab?: SettingsTabId) => void
}) {
  const desktop = getDesktopApi()!
  const isMac = desktop.platform === "darwin"
  const modKey = isMac ? "⌘" : "Ctrl"
  const revealLabel = isMac ? "在 Finder 中显示" : "在资源管理器中显示"
  const queryClient = useQueryClient()
  const leftPanelRef = useRef<PanelImperativeHandle>(null)
  const rightPanelRef = useRef<PanelImperativeHandle>(null)
  const userTriggeredPanelToggleRef = useRef(false)
  const componentSearchInputRef = useRef<HTMLInputElement>(null)
  const stageViewportRef = useRef<HTMLDivElement>(null)
  const viewerFrameRef = useRef<HTMLIFrameElement>(null)
  const playerFrameRef = useRef<HTMLIFrameElement>(null)
  const sliceInputRef = useRef<HTMLInputElement>(null)
  const refOverlayInputRef = useRef<HTMLInputElement>(null)
  const viewerRendererRef = useRef<ViewerRendererHandle | null>(null)
  const viewerSessionRef = useRef<RenderSessionClient | null>(null)
  const playerSessionRef = useRef<RenderSessionClient | null>(null)
  const artifactManifestRef = useRef<ArtifactManifest | undefined>(undefined)
  const viewerBrokerRef = useRef<RenderSessionState | null>(null)
  const connectedRevisionRef = useRef<string>("")
  const hotSwapQueueRef = useRef<Promise<void>>(Promise.resolve())
  const viewerPickApiRef = useRef<{
    setPickMode(enabled: boolean): Promise<unknown>
    setSelectedTarget(targetId: string | null): Promise<unknown>
    setStageDisplay(display: { panX?: number; panY?: number; checkerboard?: boolean; muted?: boolean }): Promise<unknown>
  } | null>(null)
  const playerPickApiRef = useRef<{
    setPickMode(enabled: boolean): Promise<unknown>
    setSelectedTarget(targetId: string | null): Promise<unknown>
    setStageDisplay(display: { panX?: number; panY?: number; checkerboard?: boolean; muted?: boolean }): Promise<unknown>
  } | null>(null)
  const pendingRenderTargetRef = useRef<{ packageId: string; componentId: string; controllerName?: string; pageId?: string } | null>(null)
  const latestRevisionRef = useRef<number>(summary.session.revision)
  const patchQueueRef = useRef<{
    inFlight: boolean
    pending: {
      packageId: string
      componentId: string
      displayNodeId: string
      targetPath: string
      nodeName: string
      patch: PatchDisplayNodeInput["patch"]
    } | null
  }>({ inFlight: false, pending: null })
  const wheelZoomQueueRef = useRef<{ inFlight: boolean; pendingZoom: number | null }>({ inFlight: false, pendingZoom: null })
  const editHistoryRef = useRef<ManualEditHistory>(new ManualEditHistory())
  const historyApplyingRef = useRef(false)
  const toastTimersRef = useRef<Map<string, number>>(new Map())
  const [editHistoryState, setEditHistoryState] = useState<ManualEditHistorySnapshot>(() => editHistoryRef.current.getSnapshot())
  const [themePref, setThemePref] = useState<ThemePreference>(loadThemePreference)
  const [initialPanelLayout] = useState<Layout | undefined>(() => loadStudioPanelLayout())
  const [leftCollapsed, setLeftCollapsed] = useState(() => (initialPanelLayout ? initialPanelLayout["studio-left"] === 0 : false))
  const [rightCollapsed, setRightCollapsed] = useState(() => (initialPanelLayout ? initialPanelLayout["studio-right"] === 0 : false))
  const [stageBgMode, setStageBgMode] = useState<StageBgMode>("dark")
  const stageBgModeRef = useRef<StageBgMode>(stageBgMode)
  stageBgModeRef.current = stageBgMode
  const [stageMuted, setStageMuted] = useState(false)
  const stageMutedRef = useRef(stageMuted)
  stageMutedRef.current = stageMuted
  const [assetGovBusy, setAssetGovBusy] = useState<"dedupe" | "prune" | null>(null)
  const [assetGovConfirm, setAssetGovConfirm] = useState<
    | null
    | { kind: "dedupe"; mergedCount: number; retargetedReferenceCount: number; skippedCount: number; savedBytes: number; baseRevision: number }
    | { kind: "prune"; removedCount: number; savedBytes: number; baseRevision: number }
  >(null)
  const [stagePan, setStagePan] = useState<{ panX: number; panY: number }>({ panX: 0, panY: 0 })
  const [stageViewportSize, setStageViewportSize] = useState<{ width: number; height: number }>({ width: 1280, height: 760 })
  const [quickJumpOpen, setQuickJumpOpen] = useState(false)
  const [shortcutsHelpOpen, setShortcutsHelpOpen] = useState(false)
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const [viewerReconnectSeq, setViewerReconnectSeq] = useState(0)
  const [viewerHotSwapping, setViewerHotSwapping] = useState(false)
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false)
  const [pendingLeaveAction, setPendingLeaveAction] = useState<null | "close" | "create">(null)

  const [leftTab, setLeftTab] = useState<LeftTab>("components")
  const [rightTab, setRightTab] = useState<RightTab>("chat")
  const [stageMode, setStageMode] = useState<StageMode>("viewer")
  const [boardMode, setBoardMode] = useState<BoardMode>("single")
  const [canvasTool, setCanvasTool] = useState<CanvasTool>("interact")
  const [resolutionId, setResolutionId] = useState<typeof RESOLUTION_PRESETS[number]["id"]>("auto")
  const [fitMode, setFitMode] = useState<ViewerFitMode>("contain")
  const [resBoardFitMode, setResBoardFitMode] = useState<ViewerFitMode>("fullscreen")
  const [activeLocale, setActiveLocale] = useState<string>("")
  const [activeStringsXml, setActiveStringsXml] = useState<string>("")
  const [activeBranch, setActiveBranch] = useState<string>("")
  const [projectLocales, setProjectLocales] = useState<LocaleSummary[]>([])
  const [projectBranches, setProjectBranches] = useState<string[]>([])
  const [craftLintOpen, setCraftLintOpen] = useState(false)
  const [craftLintCounts, setCraftLintCounts] = useState<{ errors: number; warnings: number } | null>(null)
  const [i18nDialogOpen, setI18nDialogOpen] = useState(false)
  const [stressMode, setStressMode] = useState<StressTestMode>("none")
  const [safeAreaPreset, setSafeAreaPreset] = useState<SafeAreaPresetId>("none")
  const [filter, setFilter] = useState("")
  const [layerFilter, setLayerFilter] = useState("")
  const [layerExpandSignal, setLayerExpandSignal] = useState<{ mode: "default" | "expand-all" | "collapse-all"; seq: number }>({
    mode: "default",
    seq: 0,
  })
  const [stateBoardControllerName, setStateBoardControllerName] = useState("")
  const [collapsedPackages, setCollapsedPackages] = useState(() => new Set<string>())
  const [selectedNode, setSelectedNode] = useState<{ id: string; name: string; type: string } | null>(null)
  const [inspectedNode, setInspectedNode] = useState<InspectedDisplayNode | null>(null)
  const [inspectLoading, setInspectLoading] = useState(false)
  const [inspectSaving, setInspectSaving] = useState(false)
  const [inspectedGeneratedAsset, setInspectedGeneratedAsset] = useState<GeneratedAssetMeta | null>(null)
  const [regeneratingImage, setRegeneratingImage] = useState(false)
  const [imageGenEnabled, setImageGenEnabled] = useState<boolean>(() => loadImageGenPreferences().enabled)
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
  const [handoffSource, setHandoffSource] = useState<DesignPluginSource | null>(null)
  const [activeHandoffRef, setActiveHandoffRef] = useState<AgentHandoffRef | null>(null)

  const activeSession = stageMode === "player" ? playerSession : viewerSession
  const activeSessionRef = useRef<RenderSessionClient | null>(activeSession)
  activeSessionRef.current = activeSession
  const activeBroker = stageMode === "player" ? playerBroker : viewerBroker
  const rendered = brokerRendered(activeBroker)
  viewerBrokerRef.current = viewerBroker
  latestRevisionRef.current = summary.session.revision
  const zoom = activeBroker?.view.zoom ?? 1
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const background = activeBroker?.view.background ?? "#202226"
  const resolution = RESOLUTION_PRESETS.find((item) => item.id === resolutionId) ?? RESOLUTION_PRESETS[0]
  const resolutionRef = useRef(resolution)
  resolutionRef.current = resolution

  const dismissToast = useCallback((id: string) => {
    const timer = toastTimersRef.current.get(id)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      toastTimersRef.current.delete(id)
    }
    setToasts((prev) => prev.filter((item) => item.id !== id))
  }, [])

  const pushToast = useCallback((
    input: {
      tone: ToastTone
      message: string
      detail?: string
      actionLabel?: string
      onAction?: () => void
      copyText?: string
    },
    durationMs?: number,
  ) => {
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    setStatusNotice(input.detail ? `${input.message} ${input.detail}` : input.message)
    setToasts((prev) => [...prev.slice(-3), { id, ...input }])
    const ttl = durationMs ?? (input.tone === "error" ? 7500 : input.tone === "warning" ? 5000 : 3600)
    const timer = window.setTimeout(() => {
      toastTimersRef.current.delete(id)
      setToasts((prev) => prev.filter((item) => item.id !== id))
    }, ttl)
    toastTimersRef.current.set(id, timer)
  }, [])

  useEffect(() => {
    return () => {
      for (const timer of toastTimersRef.current.values()) window.clearTimeout(timer)
      toastTimersRef.current.clear()
    }
  }, [])

  // Measure central stage viewport so fixed-resolution presets scale proportionally without distorting aspect ratio.
  useEffect(() => {
    const el = stageViewportRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const updateSize = () => {
      setStageViewportSize({
        width: Math.max(240, Math.round(el.clientWidth)),
        height: Math.max(200, Math.round(el.clientHeight)),
      })
    }
    updateSize()
    const observer = new ResizeObserver(updateSize)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const fixedStageFrame = useMemo(() => {
    if (!resolution.width || !resolution.height) return null
    const availW = Math.max(240, stageViewportSize.width - 48)
    const availH = Math.max(200, stageViewportSize.height - 48)
    const fitScale = Math.min(1, availW / resolution.width, availH / resolution.height)
    return {
      width: Math.max(160, Math.round(resolution.width * fitScale)),
      height: Math.max(120, Math.round(resolution.height * fitScale)),
      fitScale,
    }
  }, [resolution.width, resolution.height, stageViewportSize.width, stageViewportSize.height])

  const commitZoomTarget = useCallback((nextZoom: number) => {
    const clamped = Math.max(0.25, Math.min(4, Number(nextZoom.toFixed(2))))
    wheelZoomQueueRef.current.pendingZoom = clamped
    if (wheelZoomQueueRef.current.inFlight) return
    const drain = async () => {
      while (wheelZoomQueueRef.current.pendingZoom !== null) {
        const targetZoom = wheelZoomQueueRef.current.pendingZoom
        wheelZoomQueueRef.current.pendingZoom = null
        const session = activeSessionRef.current
        if (!session) break
        wheelZoomQueueRef.current.inFlight = true
        try {
          await session.setView({ zoom: targetZoom })
        } catch {
          // Ignore transient view conflicts during rapid wheel zoom.
        } finally {
          wheelZoomQueueRef.current.inFlight = false
        }
      }
    }
    void drain()
  }, [])

  const handleWheelZoom = useCallback((deltaZoom: number) => {
    const base = wheelZoomQueueRef.current.pendingZoom ?? zoomRef.current
    commitZoomTarget(base + deltaZoom)
  }, [commitZoomTarget])

  const resetCanvasView = useCallback(() => {
    const targetApi = stageMode === "player" ? playerPickApiRef.current : viewerPickApiRef.current
    commitZoomTarget(1)
    setStagePan({ panX: 0, panY: 0 })
    if (targetApi) void targetApi.setStageDisplay({ panX: 0, panY: 0 }).catch(() => undefined)
  }, [commitZoomTarget, stageMode])

  const cycleStageBackground = useCallback(() => {
    const nextMode: StageBgMode = stageBgMode === "dark" ? "light" : stageBgMode === "light" ? "checker" : "dark"
    setStageBgMode(nextMode)
    const targetApi = stageMode === "player" ? playerPickApiRef.current : viewerPickApiRef.current
    const bgHex = nextMode === "light" ? "#f4f4f5" : "#202226"
    void activeSessionRef.current?.setView({ background: bgHex }).catch(() => undefined)
    if (targetApi) void targetApi.setStageDisplay({ checkerboard: nextMode === "checker" }).catch(() => undefined)
  }, [stageBgMode, stageMode])

  const toggleStageMuted = useCallback(() => {
    const nextMuted = !stageMutedRef.current
    setStageMuted(nextMuted)
    void viewerPickApiRef.current?.setStageDisplay({ muted: nextMuted }).catch(() => undefined)
    void playerPickApiRef.current?.setStageDisplay({ muted: nextMuted }).catch(() => undefined)
    setStatusNotice(nextMuted ? "画布预览音效已静音。" : "画布预览音效已开启（点击含 sound 按钮即可试听）。")
  }, [])

  const toggleLeftPanel = useCallback(() => {
    const panel = leftPanelRef.current
    if (!panel) return
    userTriggeredPanelToggleRef.current = true
    if (panel.isCollapsed()) panel.expand()
    else panel.collapse()
  }, [])

  const toggleRightPanel = useCallback(() => {
    const panel = rightPanelRef.current
    if (!panel) return
    userTriggeredPanelToggleRef.current = true
    if (panel.isCollapsed()) panel.expand()
    else panel.collapse()
  }, [])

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
    if (patchQueueRef.current.inFlight || patchQueueRef.current.pending) return
    const comp = rendered ?? lastRenderedComponent
    if (!comp) return
    void loadNodeInspector(selectedNode.id, comp.packageId, comp.componentId)
  }, [summary.session.revision])

  useEffect(() => {
    const syncImgPrefs = () => setImageGenEnabled(loadImageGenPreferences().enabled)
    window.addEventListener("focus", syncImgPrefs)
    window.addEventListener("storage", syncImgPrefs)
    window.addEventListener(IMAGE_GEN_PREFS_EVENT, syncImgPrefs)
    return () => {
      window.removeEventListener("focus", syncImgPrefs)
      window.removeEventListener("storage", syncImgPrefs)
      window.removeEventListener(IMAGE_GEN_PREFS_EVENT, syncImgPrefs)
    }
  }, [])

  useEffect(() => {
    const scale9 = inspectedNode?.scale9
    if (!scale9) {
      setInspectedGeneratedAsset(null)
      return
    }
    let cancelled = false
    void desktop.findGeneratedAssetByResource(scale9.packageId, scale9.resourceId)
      .then((meta) => {
        if (!cancelled) setInspectedGeneratedAsset(meta)
      })
      .catch(() => {
        if (!cancelled) setInspectedGeneratedAsset(null)
      })
    return () => {
      cancelled = true
    }
  }, [desktop, inspectedNode?.scale9?.packageId, inspectedNode?.scale9?.resourceId, summary.session.revision])

  const handleRegenerateInspectedImage = useCallback(async (opts: { prompt: string; transparent: boolean }) => {
    const scale9 = inspectedNode?.scale9
    if (!scale9 || regeneratingImage) return
    const imgPrefs = loadImageGenPreferences()
    const clientCfg = toDesktopImageGenClientConfig(imgPrefs, loadByokPreferences())
    if (!clientCfg) {
      pushToast({
        tone: "warning",
        message: "请先在「设置 → 图像生成」中启用并配置 AI 生图模型。",
        actionLabel: "打开图像生成设置",
        onAction: () => onOpenSettings("image-gen"),
      })
      onOpenSettings("image-gen")
      return
    }
    setRegeneratingImage(true)
    setStatusNotice(`正在重生成 ${inspectedNode.name} 并原地替换像素…`)
    try {
      const result = await desktop.regenerateGeneratedResource({
        projectId: summary.project.projectId,
        sessionId: summary.session.sessionId,
        expectedRevision: summary.session.revision,
        packageId: scale9.packageId,
        resourceId: scale9.resourceId,
        prompt: opts.prompt,
        transparent: opts.transparent,
        imageGen: clientCfg,
      })
      if (!result.ok) {
        setStatusNotice(`原地重生成失败：${result.error.message}`)
        return
      }
      setInspectedGeneratedAsset(result.asset)
      if (result.summary) onSummaryChange(result.summary)
      setStatusNotice(`已原地替换 ${result.asset.name}（保留 resourceId=${result.resourceId}，rev ${result.revision}）`)
    } catch (error) {
      setStatusNotice(`原地重生成失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setRegeneratingImage(false)
    }
  }, [
    desktop,
    inspectedNode,
    onOpenSettings,
    onSummaryChange,
    regeneratingImage,
    summary.project.projectId,
    summary.session.revision,
    summary.session.sessionId,
  ])

  const drainPatchQueue = useCallback(async () => {
    if (patchQueueRef.current.inFlight) return
    while (patchQueueRef.current.pending) {
      const job = patchQueueRef.current.pending
      patchQueueRef.current.pending = null
      patchQueueRef.current.inFlight = true
      setInspectSaving(true)
      try {
        const result = await desktop.patchNode({
          sessionId: summary.session.sessionId,
          expectedRevision: latestRevisionRef.current,
          packageId: job.packageId,
          componentId: job.componentId,
          displayNodeId: job.displayNodeId,
          targetPath: job.targetPath,
          patch: job.patch,
        })
        if (!result.ok) {
          setStatusNotice(`微调失败：${result.error.message}`)
          const fresh = await desktop.getProjectSummary(summary.project.projectId).catch(() => null)
          if (fresh) {
            latestRevisionRef.current = fresh.session.revision
            onSummaryChange(fresh)
          }
          void loadNodeInspector(job.targetPath, job.packageId, job.componentId)
        } else {
          latestRevisionRef.current = result.revision
          if (result.appliedPatch && result.inversePatch) {
            const snap = editHistoryRef.current.push({
              packageId: job.packageId,
              componentId: job.componentId,
              displayNodeId: job.displayNodeId,
              targetPath: job.targetPath,
              nodeName: job.nodeName,
              beforePatch: result.inversePatch,
              afterPatch: result.appliedPatch,
            })
            setEditHistoryState(snap)
          }
          if (result.summary) onSummaryChange(result.summary)
          if (!patchQueueRef.current.pending && result.node) {
            setInspectedNode(result.node)
          }
          setStatusNotice(`已微调 ${job.nodeName}（rev ${result.revision}）`)
        }
      } catch (error) {
        setStatusNotice(`微调失败：${error instanceof Error ? error.message : String(error)}`)
      } finally {
        patchQueueRef.current.inFlight = false
      }
    }
    setInspectSaving(false)
  }, [desktop, loadNodeInspector, onSummaryChange, summary.project.projectId, summary.session.sessionId])

  const handlePatchInspectedNode = useCallback(async (patch: PatchDisplayNodeInput["patch"]) => {
    if (!inspectedNode?.editable) return
    setInspectedNode((prev) => (
      prev && prev.targetPath === inspectedNode.targetPath
        ? applyOptimisticPatchToInspectedNode(prev, patch)
        : prev
    ))
    const existing = patchQueueRef.current.pending
    if (
      existing
      && existing.packageId === inspectedNode.packageId
      && existing.componentId === inspectedNode.componentId
      && existing.displayNodeId === inspectedNode.displayNodeId
    ) {
      patchQueueRef.current.pending = {
        ...existing,
        patch: { ...existing.patch, ...patch },
      }
    } else {
      patchQueueRef.current.pending = {
        packageId: inspectedNode.packageId,
        componentId: inspectedNode.componentId,
        displayNodeId: inspectedNode.displayNodeId,
        targetPath: inspectedNode.targetPath,
        nodeName: inspectedNode.name,
        patch: { ...patch },
      }
    }
    await drainPatchQueue()
  }, [drainPatchQueue, inspectedNode])

  // Clear manual edit undo/redo stack whenever the underlying session is replaced (project switch, discard, or AI rollback).
  useEffect(() => {
    setEditHistoryState(editHistoryRef.current.clear())
  }, [summary.session.sessionId])

  useEffect(() => {
    const syncTheme = () => setThemePref(loadThemePreference())
    window.addEventListener(THEME_PREFS_EVENT, syncTheme)
    return () => window.removeEventListener(THEME_PREFS_EVENT, syncTheme)
  }, [])

  const performHistoryStep = useCallback(async (direction: "undo" | "redo") => {
    if (historyApplyingRef.current || patchQueueRef.current.inFlight || patchQueueRef.current.pending) return
    const entry = direction === "undo" ? editHistoryRef.current.peekUndo() : editHistoryRef.current.peekRedo()
    if (!entry) {
      setStatusNotice(direction === "undo" ? "暂无可撤销的手动微调操作。" : "暂无可重做的手动微调操作。")
      return
    }
    historyApplyingRef.current = true
    setInspectSaving(true)
    try {
      const targetPatch = direction === "undo" ? entry.beforePatch : entry.afterPatch
      const result = await desktop.patchNode({
        sessionId: summary.session.sessionId,
        expectedRevision: latestRevisionRef.current,
        packageId: entry.packageId,
        componentId: entry.componentId,
        displayNodeId: entry.displayNodeId,
        targetPath: entry.targetPath,
        patch: targetPatch,
      })
      if (!result.ok) {
        pushToast({
          tone: "warning",
          message: direction === "undo" ? `撤销失败：${entry.label}` : `重做失败：${entry.label}`,
          detail: result.error.message,
        })
        const fresh = await desktop.getProjectSummary(summary.project.projectId).catch(() => null)
        if (fresh) {
          latestRevisionRef.current = fresh.session.revision
          onSummaryChange(fresh)
        }
        return
      }
      const nextSnap = direction === "undo"
        ? editHistoryRef.current.commitUndo()
        : editHistoryRef.current.commitRedo()
      setEditHistoryState(nextSnap)
      latestRevisionRef.current = result.revision
      if (result.summary) onSummaryChange(result.summary)
      if (result.node) {
        setInspectedNode((prev) => (
          prev && prev.packageId === entry.packageId && prev.componentId === entry.componentId && prev.displayNodeId === entry.displayNodeId
            ? result.node!
            : prev
        ))
      }
      setStatusNotice(`${direction === "undo" ? "已撤销" : "已重做"}：${entry.label}（rev ${result.revision}）`)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      pushToast({
        tone: "error",
        message: direction === "undo" ? "撤销微调失败" : "重做微调失败",
        detail: msg,
        copyText: msg,
      })
    } finally {
      historyApplyingRef.current = false
      setInspectSaving(false)
    }
  }, [desktop, onSummaryChange, pushToast, summary.project.projectId, summary.session.sessionId])

  useEffect(() => {
    const unsubscribe = desktop.onMenuAction((action) => {
      if (document.querySelector("dialog[open]")) return
      void performHistoryStep(action)
    })
    return unsubscribe
  }, [desktop, performHistoryStep])

  const copyToClipboard = useCallback((value: string, label: string) => {
    void navigator.clipboard?.writeText(value).then(() => {
      setStatusNotice(`已复制${label}：${value}`)
    }).catch(() => {
      setStatusNotice(`复制${label}失败，请检查系统剪贴板权限。`)
    })
  }, [])

  const handleRevealResource = useCallback(async (
    packageId: string,
    resourceId?: string,
    label?: string,
    options?: { preferPackageXml?: boolean },
  ) => {
    const resolved = await desktop.resolveResourceDiskPath({
      sessionId: summary.session.sessionId,
      packageId,
      resourceId,
    })
    if (!resolved) {
      setStatusNotice("未能解析该资源的本地磁盘路径。")
      return
    }
    if (options?.preferPackageXml) {
      const res = await desktop.revealInFolder(resolved.packageXmlPath)
      if (res.ok) {
        setStatusNotice(`已定位本地文件：${resolved.packageXmlPath}`)
        return
      }
      if (resolved.fallbackDirExists) {
        await desktop.revealInFolder(resolved.fallbackDir)
        setStatusNotice(`package.xml 尚未写入磁盘，已定位目录：${resolved.fallbackDir}`)
        return
      }
      setStatusNotice(res.error ?? "package.xml 尚未写入磁盘，请先保存工程。")
      return
    }
    if (resolved.existsOnDisk) {
      const res = await desktop.revealInFolder(resolved.filePath)
      setStatusNotice(res.ok ? `已定位本地路径：${resolved.filePath}` : (res.error ?? "定位本地路径失败。"))
      return
    }
    if (resolved.fallbackDirExists) {
      await desktop.revealInFolder(resolved.fallbackDir)
      setStatusNotice(`「${label ?? resolved.resourceName ?? resolved.packageName}」尚未保存到磁盘，已定位所在目录：${resolved.fallbackDir}`)
      return
    }
    setStatusNotice(`「${label ?? resolved.resourceName ?? resolved.packageName}」尚未保存到磁盘，请先点击顶栏「保存」。`)
  }, [desktop, summary.session.sessionId])

  const handleOpenLocalResource = useCallback(async (packageId: string, resourceId: string, label?: string) => {
    const resolved = await desktop.resolveResourceDiskPath({
      sessionId: summary.session.sessionId,
      packageId,
      resourceId,
    })
    if (!resolved) {
      setStatusNotice("未能解析该资源的本地文件路径。")
      return
    }
    if (!resolved.existsOnDisk) {
      setStatusNotice(`「${label ?? resolved.resourceName}」尚未写入磁盘，请先保存工程后再用外部程序打开。`)
      return
    }
    const res = await desktop.openLocalFile(resolved.filePath)
    setStatusNotice(res.ok ? `已用默认程序打开：${resolved.filePath}` : `打开文件失败：${res.error ?? "未知错误"}`)
  }, [desktop, summary.session.sessionId])

  const handleCopyResourceDiskPath = useCallback(async (packageId: string, resourceId?: string) => {
    const resolved = await desktop.resolveResourceDiskPath({
      sessionId: summary.session.sessionId,
      packageId,
      resourceId,
    })
    if (!resolved) {
      setStatusNotice("未能解析本地路径。")
      return
    }
    copyToClipboard(resolved.filePath, "本地路径")
  }, [copyToClipboard, desktop, summary.session.sessionId])

  const addComponentToFreeBoard = useCallback((
    target: {
      packageId: string
      packageName: string
      componentId: string
      componentName: string
    },
    position?: { x: number; y: number },
  ) => {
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
          x: position ? position.x : 32 + col * 920,
          y: position ? position.y : 32 + row * 620,
          width: 860,
          height: 540,
        },
      ]
    })
    setStatusNotice(`已将 ${target.packageName}/${target.componentName} 加入自由拼板。`)
  }, [])

  const jumpToComponentPreview = useCallback((
    packageId: string,
    componentId: string,
    options?: { forceViewer?: boolean },
  ) => {
    if (stageMode === "player" && !options?.forceViewer && latestArtifact) {
      const manifest = artifactManifestRef.current
      if (manifest && !manifest.packages.some((pkg) => pkg.packageId === packageId && pkg.components.some((c) => c.id === componentId))) {
        setStatusNotice("上次发布产物中不包含该组件，请先重新发布，或切换到「编辑预览」查看。")
        return
      }
      const pSession = playerSessionRef.current
      if (!pSession) {
        pendingRenderTargetRef.current = { packageId, componentId }
        return
      }
      pendingRenderTargetRef.current = null
      void pSession.render(packageId, componentId).catch((err) => {
        if (err instanceof Error && err.name === "AbortError") {
          if (!pendingRenderTargetRef.current) pendingRenderTargetRef.current = { packageId, componentId }
          return
        }
        setStatusNotice(err instanceof Error ? err.message : String(err))
      })
      return
    }
    if (stageMode === "diff" || stageMode === "player") {
      pendingRenderTargetRef.current = { packageId, componentId }
      setStageMode("viewer")
      if (boardMode !== "single") setBoardMode("single")
      return
    }
    if (boardMode !== "single") {
      pendingRenderTargetRef.current = { packageId, componentId }
      setBoardMode("single")
      return
    }
    const session = viewerSessionRef.current
    if (!session) {
      pendingRenderTargetRef.current = { packageId, componentId }
      return
    }
    pendingRenderTargetRef.current = null
    void session.render(packageId, componentId).catch((err) => {
      if (
        (err instanceof Error && err.name === "AbortError")
        || classifyViewerDeliveryError(err) === "source_revision_changed"
      ) {
        if (!pendingRenderTargetRef.current) pendingRenderTargetRef.current = { packageId, componentId }
        return
      }
      setStatusNotice(err instanceof Error ? err.message : String(err))
    })
  }, [boardMode, latestArtifact, stageMode])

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

  // Ensure non-viewer stages (Read-Only Player / Diff) never retain edit-mode pick/pin state.
  useEffect(() => {
    if (stageMode !== "viewer") {
      setCanvasTool("interact")
      setDraftPin(null)
      setSelectedNode(null)
      setInspectedNode(null)
    }
  }, [stageMode])

  // Sync pick-mode toggle to active iframe runtime (Player is strictly read-only interact mode).
  useEffect(() => {
    if (stageMode === "player") {
      if (playerPickApiRef.current) void playerPickApiRef.current.setPickMode(false).catch(() => undefined)
      return
    }
    const target = viewerPickApiRef.current
    if (target) void target.setPickMode(stageMode === "viewer" && pickMode && boardMode === "single").catch(() => undefined)
  }, [pickMode, stageMode, boardMode, viewerSession, playerSession])

  // Keep persistent selected-element highlight box synced with active iframe runtime.
  useEffect(() => {
    if (stageMode === "player") {
      if (playerPickApiRef.current) void playerPickApiRef.current.setSelectedTarget(null).catch(() => undefined)
      return
    }
    const target = viewerPickApiRef.current
    if (!target) return
    const activeTargetId = stageMode === "viewer" && boardMode === "single" && canvasTool === "pick" ? (selectedNode?.id ?? null) : null
    void target.setSelectedTarget(activeTargetId).catch(() => undefined)
  }, [selectedNode?.id, canvasTool, stageMode, boardMode, viewerSession, playerSession, rendered?.packageId, rendered?.componentId])

  // Clear pan indicator when switching component.
  useEffect(() => {
    setStagePan({ panX: 0, panY: 0 })
  }, [rendered?.packageId, rendered?.componentId])

  const stateBoardControllers = useMemo(() => {
    const comp = rendered ?? lastRenderedComponent
    if (!comp) return []
    const multiPage = comp.controllers.filter((item) => item.pages.length >= 2)
    return multiPage.length > 0 ? multiPage : comp.controllers
  }, [rendered, lastRenderedComponent])

  const effectiveStateController = useMemo(() => {
    if (stateBoardControllers.length === 0) return null
    return stateBoardControllers.find((item) => item.name === stateBoardControllerName) ?? stateBoardControllers[0]!
  }, [stateBoardControllers, stateBoardControllerName])

  useEffect(() => {
    if (!effectiveStateController) {
      if (stateBoardControllerName) setStateBoardControllerName("")
      return
    }
    if (stateBoardControllerName !== effectiveStateController.name) {
      setStateBoardControllerName(effectiveStateController.name)
    }
  }, [effectiveStateController, stateBoardControllerName])

  const refreshProjectLocales = useCallback(async () => {
    try {
      const res = await desktop.listProjectLocales({ sessionId: summary.session.sessionId })
      if (res.ok) {
        setProjectLocales(res.locales)
        setProjectBranches(res.branches)
      }
    } catch {
      // Non-blocking background sync.
    }
  }, [desktop, summary.session.sessionId])

  useEffect(() => {
    void refreshProjectLocales()
  }, [refreshProjectLocales, summary.session.revision])

  const applyLocalePreview = useCallback(async (localeCode: string) => {
    setActiveLocale(localeCode)
    if (!localeCode) {
      setActiveStringsXml("")
      return
    }
    try {
      const res = await desktop.getLocaleStringsXml({ projectPath: summary.session.canonicalProjectPath, locale: localeCode })
      setActiveStringsXml(res.stringsXml)
    } catch {
      setActiveStringsXml("")
    }
  }, [desktop, summary.session.canonicalProjectPath])

  const buildArtboardSpecs = useCallback((mode: "states" | "resolutions" | "locales" | "free"): ArtboardSpec[] => {
    if (mode === "free") {
      return freeBoardItems.slice(0, 16).map((item) => ({
        id: item.id,
        label: `${item.packageName}/${item.componentName}`,
        packageId: item.packageId,
        componentId: item.componentId,
        width: item.width,
        height: item.height,
        background,
        ...(activeLocale ? { locale: activeLocale } : {}),
        ...(activeBranch ? { branch: activeBranch } : {}),
      }))
    }
    const comp = rendered ?? lastRenderedComponent
    if (!comp) return []
    if (mode === "resolutions") {
      return [
        { id: "res-1920x1080", label: "1920×1080 (16:9)", width: 1920, height: 1080, fitMode: resBoardFitMode, background, ...(activeLocale ? { locale: activeLocale } : {}), ...(activeBranch ? { branch: activeBranch } : {}) },
        { id: "res-2340x1080", label: "2340×1080 (全面屏)", width: 2340, height: 1080, fitMode: resBoardFitMode, background, ...(activeLocale ? { locale: activeLocale } : {}), ...(activeBranch ? { branch: activeBranch } : {}) },
        { id: "res-1280x720", label: "1280×720 (HD)", width: 1280, height: 720, fitMode: resBoardFitMode, background, ...(activeLocale ? { locale: activeLocale } : {}), ...(activeBranch ? { branch: activeBranch } : {}) },
        { id: "res-1024x768", label: "1024×768 (4:3)", width: 1024, height: 768, fitMode: resBoardFitMode, background, ...(activeLocale ? { locale: activeLocale } : {}), ...(activeBranch ? { branch: activeBranch } : {}) },
        { id: "res-750x1334", label: "750×1334 (竖屏)", width: 750, height: 1334, fitMode: resBoardFitMode, background, ...(activeLocale ? { locale: activeLocale } : {}), ...(activeBranch ? { branch: activeBranch } : {}) },
      ]
    }
    if (mode === "locales") {
      if (projectLocales.length === 0) return []
      const width = Math.max(480, Math.min(1280, Math.round(comp.width + 64)))
      const height = Math.max(360, Math.min(720, Math.round(comp.height + 64)))
      return [
        { id: "locale-source", label: "原文（工程默认）", width, height, background, locale: "", ...(activeBranch ? { branch: activeBranch } : {}) },
        ...projectLocales.slice(0, 11).map((loc) => ({
          id: `locale-${loc.locale}`,
          label: `${loc.label} (${loc.coveragePercent}%)`,
          width,
          height,
          background,
          locale: loc.locale,
          ...(activeBranch ? { branch: activeBranch } : {}),
        })),
      ]
    }
    const controller = effectiveStateController
    if (!controller || controller.pages.length === 0) return []
    const width = Math.max(480, Math.min(1280, Math.round(comp.width + 64)))
    const height = Math.max(360, Math.min(720, Math.round(comp.height + 64)))
    return controller.pages.slice(0, 12).map((page) => ({
      id: `state-${controller.name}-${page.id}`,
      label: `${controller.name} · ${page.name || page.id}`,
      width,
      height,
      background,
      ...(activeLocale ? { locale: activeLocale } : {}),
      ...(activeBranch ? { branch: activeBranch } : {}),
      controllerTargetId: controller.targetId,
      controllerName: controller.name,
      pageId: page.id,
    }))
  }, [rendered, lastRenderedComponent, background, freeBoardItems, effectiveStateController, resBoardFitMode, projectLocales, activeLocale, activeBranch])

  const refreshBoard = useCallback(async (mode: "states" | "resolutions" | "locales" | "free") => {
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

  const localeKeys = projectLocales.map((l) => `${l.locale}:${l.updatedAt}`).join("|")

  useEffect(() => {
    if (stageMode !== "viewer" || boardMode === "single") return
    void refreshBoard(boardMode)
  }, [stageMode, boardMode, summary.project.sourceRevision, lastRenderedComponent?.packageId, lastRenderedComponent?.componentId, effectiveStateController?.name, freeBoardKeys, resBoardFitMode, localeKeys, activeLocale, activeBranch])

  const summaryRef = useRef(summary)
  summaryRef.current = summary

  const handleCanvasSync = useCallback((sync: AgentCanvasSyncEvent) => {
    if (sync.kind === "session-updated" || sync.kind === "session-saved") {
      void desktop.getProjectSummary(summary.project.projectId).then((fresh) => {
        if (fresh) onSummaryChange(fresh)
      })
      setStatusNotice(sync.kind === "session-saved" ? "AI 已完成保存并同步磁盘。" : "AI 已更新草稿，正在热刷新画布…")
    } else if (sync.kind === "preview-rendered" && sync.packageId && sync.componentId) {
      pendingRenderTargetRef.current = { packageId: sync.packageId, componentId: sync.componentId }
      const liveRendered = viewerSessionRef.current?.state.rendered ?? renderedRef.current
      const alreadyRendered = liveRendered?.packageId === sync.packageId
        && liveRendered?.componentId === sync.componentId
        && connectedRevisionRef.current === summaryRef.current.project.sourceRevision
      if (stageMode === "viewer" && boardMode === "single" && viewerSessionRef.current && !alreadyRendered) {
        void viewerSessionRef.current.render(sync.packageId, sync.componentId).catch(() => undefined)
      }
    } else if (sync.kind === "artifact-published" && sync.artifactId) {
      void getArtifact(sync.artifactId).then(({ artifact }) => {
        setLatestArtifact({ artifactId: artifact.artifactId, name: artifact.name, playerUrl: artifact.playerUrl, digest: artifact.digest })
        setStatusNotice(`AI 已发布原生验收产物 ${artifact.name}，可切换到「发布态」检查。`)
      }).catch(() => undefined)
    }
  }, [desktop, summary.project.projectId, onSummaryChange, stageMode, boardMode])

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

  const fitModeRef = useRef(fitMode)
  fitModeRef.current = fitMode
  const activeLocaleRef = useRef(activeLocale)
  activeLocaleRef.current = activeLocale
  const activeStringsXmlRef = useRef(activeStringsXml)
  activeStringsXmlRef.current = activeStringsXml
  const activeBranchRef = useRef(activeBranch)
  activeBranchRef.current = activeBranch
  const lastRenderedComponentRef = useRef(lastRenderedComponent)
  lastRenderedComponentRef.current = lastRenderedComponent
  const viewerLifetimeRef = useRef<AbortController | null>(null)
  const viewerRecoveryStateRef = useRef<{
    inFlight: boolean
    expiredRecoveries: number
    lastRecoveredSourceRevision: string
    sameRevisionFailures: number
    lastColdBootSourceRevision: string
    sameRevisionColdBootFailures: number
  }>({
    inFlight: false,
    expiredRecoveries: 0,
    lastRecoveredSourceRevision: "",
    sameRevisionFailures: 0,
    lastColdBootSourceRevision: "",
    sameRevisionColdBootFailures: 0,
  })

  const viewerBundle = useQuery({
    queryKey: ["desktop-viewer", summary.project.projectId, summary.project.sourceRevision],
    queryFn: ({ signal }) => readViewerProject(summary.project, { signal }),
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: Infinity,
  })
  const viewerBundleRef = useRef<ViewerProjectBundle | undefined>(viewerBundle.data)
  viewerBundleRef.current = viewerBundle.data
  const viewerBundleIsFetchingRef = useRef(viewerBundle.isFetching)
  viewerBundleIsFetchingRef.current = viewerBundle.isFetching
  const viewerBundleRefetchRef = useRef(viewerBundle.refetch)
  viewerBundleRefetchRef.current = viewerBundle.refetch
  // Only allow cold-boot once a non-placeholder bundle has loaded for the current (projectId, reconnectSeq) mount;
  // stays true across in-place hot-swap fetches so the live LayaAir iframe is never torn down on edits.
  const coldBootKey = stageMode === "viewer" && boardMode === "single"
    ? `${summary.project.projectId}:${viewerReconnectSeq}`
    : ""
  const readyColdBootKeyRef = useRef("")
  if (!coldBootKey) {
    readyColdBootKeyRef.current = ""
  } else if (
    viewerBundle.data
    && !viewerBundle.isPlaceholderData
    && !viewerBundle.isFetching
    && viewerBundle.data.project.projectId === summary.project.fairyguiProjectId
  ) {
    readyColdBootKeyRef.current = coldBootKey
  }
  const canColdBootViewer = Boolean(coldBootKey) && readyColdBootKeyRef.current === coldBootKey

  const componentMetaMap = useMemo(() => {
    const map = new Map<string, { exported: boolean; path: string; branch: string }>()
    for (const pkg of viewerBundle.data?.project.packages ?? []) {
      for (const res of pkg.resources) {
        if (res.kind === "component") {
          map.set(`${pkg.id}:${res.id}`, { exported: res.exported, path: res.path, branch: res.branch })
        }
      }
    }
    return map
  }, [viewerBundle.data?.project])

  const assetResourceByKey = useMemo(
    () => new Map((assetAnalysis?.resources ?? []).map((item) => [item.key, item])),
    [assetAnalysis],
  )

  const artifactFilesPopoverId = useId()
  const artifactManifestQuery = useQuery({
    queryKey: ["desktop-artifact", latestArtifact?.artifactId],
    queryFn: () => getArtifact(latestArtifact!.artifactId),
    enabled: Boolean(latestArtifact?.artifactId) && stageMode === "player",
    retry: false,
  })
  artifactManifestRef.current = artifactManifestQuery.data?.artifact

  const publishedAcceptanceMeta = useMemo(() => {
    if (!latestArtifact) return null
    const manifest = artifactManifestQuery.data?.artifact
    const publishedRevision = manifest?.source.kind === "host-publish" ? manifest.source.revision : null
    const isStale = summary.session.dirty || (publishedRevision !== null && summary.session.revision !== publishedRevision)
    const files = manifest?.files ?? []
    const atlasFiles = files.filter((file) => /\.(png|webp|jpg|jpeg)$/i.test(file.path))
    const binaryFiles = files.filter((file) => /(?:\.fui|_fui\.bytes)$/i.test(file.path))
    const totalBytes = files.reduce((acc, file) => acc + file.size, 0)
    const packageCount = manifest?.packages.length ?? 0
    const componentCount = manifest?.packages.reduce((acc, pkg) => acc + pkg.components.length, 0) ?? 0
    return {
      manifest,
      publishedRevision,
      isStale,
      files,
      atlasFiles,
      binaryFiles,
      totalBytes,
      packageCount,
      componentCount,
    }
  }, [latestArtifact, artifactManifestQuery.data?.artifact, summary.session.dirty, summary.session.revision])

  const failViewerFatal = useCallback((renderer: ViewerRendererHandle | null, message: string) => {
    if (renderer && viewerRendererRef.current !== renderer) return
    viewerLifetimeRef.current?.abort()
    viewerLifetimeRef.current = null
    viewerRendererRef.current = null
    viewerSessionRef.current = null
    connectedRevisionRef.current = ""
    viewerPickApiRef.current = null
    setViewerSession(null)
    setViewerHotSwapping(false)
    setViewerError(message)
  }, [])

  const recoverViewerDeliveryRef = useRef<(renderer: ViewerRendererHandle, error: Error, kind: "source_revision_changed" | "session_expired") => Promise<void>>(
    async () => undefined,
  )

  const enqueueHotSwap = useCallback((renderer: ViewerRendererHandle, fallbackBundle: ViewerProjectBundle) => {
    hotSwapQueueRef.current = hotSwapQueueRef.current.then(async () => {
      if (viewerRendererRef.current !== renderer) return
      const latestBundle = viewerBundleRef.current ?? fallbackBundle
      if (latestBundle.sourceRevision === connectedRevisionRef.current) {
        setViewerHotSwapping(false)
        return
      }

      const prevRendered = renderedRef.current
      const prevView = viewerBrokerRef.current?.view
      const frame = viewerFrameRef.current
      const currentRes = resolutionRef.current
      const prevRootId = prevRendered?.objectTree.id
      const prevControllerPages = prevRendered && prevRootId
        ? prevRendered.controllers
          .filter((ctrl) => ctrl.targetId === prevRootId)
          .map((ctrl) => ({ controllerName: ctrl.name, pageId: ctrl.pageId }))
        : []

      let keepHotSwappingIndicator = false
      setViewerHotSwapping(true)
      try {
        const nextClient = await renderer.hotSwap(latestBundle)
        if (viewerRendererRef.current !== renderer) return

        const targetWidth = currentRes.width || prevView?.width || Math.max(1, frame?.clientWidth ?? 1280)
        const targetHeight = currentRes.height || prevView?.height || Math.max(1, frame?.clientHeight ?? 720)
        await nextClient.setView({
          width: targetWidth,
          height: targetHeight,
          zoom: prevView?.zoom ?? 1,
          background: prevView?.background ?? (stageBgModeRef.current === "light" ? "#f4f4f5" : "#202226"),
          fitMode: fitModeRef.current,
          locale: activeLocaleRef.current,
          stringsXml: activeStringsXmlRef.current,
          branch: activeBranchRef.current,
        })
        if (viewerRendererRef.current !== renderer) return

        viewerSessionRef.current = nextClient
        connectedRevisionRef.current = latestBundle.sourceRevision
        viewerRecoveryStateRef.current.expiredRecoveries = 0
        viewerRecoveryStateRef.current.lastRecoveredSourceRevision = latestBundle.sourceRevision
        viewerRecoveryStateRef.current.sameRevisionFailures = 0
        setViewerError("")
        setViewerSession(nextClient)

        const desired = pendingRenderTargetRef.current
          ?? (prevRendered ? { packageId: prevRendered.packageId, componentId: prevRendered.componentId } : null)
          ?? (lastRenderedComponentRef.current ? { packageId: lastRenderedComponentRef.current.packageId, componentId: lastRenderedComponentRef.current.componentId } : null)

        const hasDesired = desired
          ? latestBundle.catalog.packages.some((pkg) => pkg.packageId === desired.packageId && pkg.components.some((c) => c.id === desired.componentId))
          : false

        if (hasDesired && desired) {
          await nextClient.render(desired.packageId, desired.componentId)
          if (viewerRendererRef.current !== renderer) return
          const pending = pendingRenderTargetRef.current
          const currentRendered = nextClient.state.rendered
          const stillOnDesired = currentRendered?.packageId === desired.packageId && currentRendered?.componentId === desired.componentId
          const nextRootId = stillOnDesired ? currentRendered?.objectTree.id : undefined
          if (pending?.controllerName && pending.pageId && nextRootId) {
            await nextClient.applyOperations([{
              op: "set-controller-page",
              targetId: nextRootId,
              controllerName: pending.controllerName,
              pageId: pending.pageId,
            }]).catch(() => undefined)
          } else if (nextRootId && prevControllerPages.length > 0 && prevRendered?.packageId === desired.packageId && prevRendered?.componentId === desired.componentId) {
            const nextControllers = currentRendered?.controllers ?? []
            const restoreOps = prevControllerPages
              .filter((saved) => nextControllers.some((ctrl) => ctrl.targetId === nextRootId && ctrl.name === saved.controllerName && ctrl.pages.some((p) => p.id === saved.pageId) && ctrl.pageId !== saved.pageId))
              .map((saved) => ({
                op: "set-controller-page" as const,
                targetId: nextRootId,
                controllerName: saved.controllerName,
                pageId: saved.pageId,
              }))
            if (restoreOps.length > 0) {
              await nextClient.applyOperations(restoreOps).catch(() => undefined)
            }
          }
          pendingRenderTargetRef.current = null
        } else {
          const initialTarget = pickDefaultCatalogComponent(latestBundle.catalog.packages)
          if (initialTarget) await nextClient.render(initialTarget.packageId, initialTarget.componentId)
        }
      } catch (error) {
        if (viewerRendererRef.current !== renderer) return
        const err = error instanceof Error ? error : new Error(String(error))
        const isPerDeliveryAbort = err.name === "AbortError" && !viewerLifetimeRef.current?.signal.aborted
        const kind = isPerDeliveryAbort ? "source_revision_changed" : classifyViewerDeliveryError(err)
        if (kind === "source_revision_changed" || kind === "session_expired") {
          connectedRevisionRef.current = ""
          viewerSessionRef.current = null
          keepHotSwappingIndicator = true
          void recoverViewerDeliveryRef.current(renderer, err, kind)
          return
        }
        failViewerFatal(renderer, err.message)
      } finally {
        if (viewerRendererRef.current === renderer && !keepHotSwappingIndicator) {
          setViewerHotSwapping(false)
        }
      }
    })
  }, [failViewerFatal])

  const recoverViewerDelivery = useCallback(async (
    renderer: ViewerRendererHandle,
    error: Error,
    kind: "source_revision_changed" | "session_expired",
  ) => {
    if (viewerRendererRef.current !== renderer) return
    const state = viewerRecoveryStateRef.current
    if (state.inFlight) return
    if (kind === "session_expired") {
      if (state.expiredRecoveries >= 2) {
        failViewerFatal(renderer, error.message)
        return
      }
      state.expiredRecoveries += 1
    }
    state.inFlight = true
    connectedRevisionRef.current = ""
    viewerSessionRef.current = null
    setViewerHotSwapping(true)
    try {
      const currentSummary = summaryRef.current
      const fresh = await desktop.getProjectSummary(currentSummary.project.projectId)
      if (viewerRendererRef.current !== renderer) return
      if (!fresh) {
        failViewerFatal(renderer, error.message)
        return
      }
      if (connectedRevisionRef.current === fresh.project.sourceRevision && viewerSessionRef.current) {
        setViewerHotSwapping(false)
        return
      }
      if (kind === "source_revision_changed") {
        // Only count consecutive failures when the server revision did NOT advance;
        // forward progress across rapid multi-step AI bursts (e.g. 30+ edits) must never hit a retry cap.
        if (fresh.project.sourceRevision !== state.lastRecoveredSourceRevision) {
          state.lastRecoveredSourceRevision = fresh.project.sourceRevision
          state.sameRevisionFailures = 0
        } else {
          state.sameRevisionFailures += 1
          if (state.sameRevisionFailures >= 4) {
            failViewerFatal(renderer, error.message)
            return
          }
        }
      }
      const latestSummary = summaryRef.current
      if (
        fresh.project.sourceRevision !== latestSummary.project.sourceRevision
        || fresh.session.revision !== latestSummary.session.revision
        || fresh.session.dirty !== latestSummary.session.dirty
        || fresh.session.lastSavedRevision !== latestSummary.session.lastSavedRevision
      ) {
        onSummaryChange(fresh)
        return
      }
      if (viewerBundleRef.current?.sourceRevision === fresh.project.sourceRevision) {
        enqueueHotSwap(renderer, viewerBundleRef.current)
        return
      }
      if (!viewerBundleIsFetchingRef.current) {
        const refetched = await viewerBundleRefetchRef.current()
        if (viewerRendererRef.current !== renderer) return
        if (refetched.data && refetched.data.sourceRevision !== connectedRevisionRef.current) {
          enqueueHotSwap(renderer, refetched.data)
        } else if (refetched.error) {
          failViewerFatal(renderer, refetched.error instanceof Error ? refetched.error.message : String(refetched.error))
        } else {
          setViewerHotSwapping(false)
        }
      }
    } catch {
      if (viewerRendererRef.current === renderer) {
        failViewerFatal(renderer, error.message)
      }
    } finally {
      state.inFlight = false
    }
  }, [desktop, enqueueHotSwap, failViewerFatal, onSummaryChange])
  recoverViewerDeliveryRef.current = recoverViewerDelivery

  // Cold-boot Viewer renderer ONCE per (projectId, single-board viewer mount); revision updates hot-swap below.
  useEffect(() => {
    if (stageMode !== "viewer" || boardMode !== "single" || !canColdBootViewer) return
    const frame = viewerFrameRef.current
    const initialBundle = viewerBundleRef.current
    if (!frame || !initialBundle) return
    let disposed = false
    let stopRenderer: (() => void) | null = null
    let mountedRenderer: ViewerRendererHandle | null = null
    const lifetime = new AbortController()
    viewerLifetimeRef.current = lifetime
    viewerRecoveryStateRef.current.inFlight = false
    viewerRecoveryStateRef.current.expiredRecoveries = 0
    viewerRecoveryStateRef.current.lastRecoveredSourceRevision = initialBundle.sourceRevision
    viewerRecoveryStateRef.current.sameRevisionFailures = 0
    const previousSelection = pendingRenderTargetRef.current
      ?? (renderedRef.current ? { packageId: renderedRef.current.packageId, componentId: renderedRef.current.componentId } : null)
      ?? (lastRenderedComponentRef.current ? { packageId: lastRenderedComponentRef.current.packageId, componentId: lastRenderedComponentRef.current.componentId } : null)

    const connect = async () => {
      try {
        setViewerError("")
        const renderer = await startViewerRenderer(summary.project.projectId, initialBundle, frame, setViewerBroker, (error) => {
          if (disposed || lifetime.signal.aborted) return
          const activeRenderer = mountedRenderer ?? viewerRendererRef.current
          const kind = classifyViewerDeliveryError(error)
          if (activeRenderer && (kind === "source_revision_changed" || kind === "session_expired")) {
            void recoverViewerDeliveryRef.current(activeRenderer, error, kind)
            return
          }
          failViewerFatal(activeRenderer, error.message)
        }, lifetime.signal)
        stopRenderer = renderer.stop
        if (disposed) { renderer.stop(); return }
        mountedRenderer = renderer
        viewerRendererRef.current = renderer
        viewerPickApiRef.current = renderer
        renderer.setPickHandler(handleElementPicked)
        renderer.setWheelZoomHandler(handleWheelZoom)
        renderer.setPanChangedHandler(setStagePan)
        if (canvasToolRef.current !== "interact") void renderer.setPickMode(true).catch(() => undefined)
        if (stageBgModeRef.current === "checker" || stageMutedRef.current) {
          void renderer.setStageDisplay({
            ...(stageBgModeRef.current === "checker" ? { checkerboard: true } : {}),
            ...(stageMutedRef.current ? { muted: true } : {}),
          }).catch(() => undefined)
        }
        const currentRes = resolutionRef.current
        const targetWidth = currentRes.width || Math.max(1, frame.clientWidth)
        const targetHeight = currentRes.height || Math.max(1, frame.clientHeight)
        await renderer.client.setView({
          width: targetWidth,
          height: targetHeight,
          background: stageBgModeRef.current === "light" ? "#f4f4f5" : "#202226",
          fitMode: fitModeRef.current,
          locale: activeLocaleRef.current,
          stringsXml: activeStringsXmlRef.current,
          branch: activeBranchRef.current,
        })
        if (disposed || viewerRendererRef.current !== renderer) return
        viewerSessionRef.current = renderer.client
        connectedRevisionRef.current = initialBundle.sourceRevision
        viewerRecoveryStateRef.current.lastColdBootSourceRevision = initialBundle.sourceRevision
        viewerRecoveryStateRef.current.sameRevisionColdBootFailures = 0
        setViewerSession(renderer.client)
        if (!currentRes.width) {
          watchRenderViewport(frame, () => viewerSessionRef.current, (err) => {
            if (classifyViewerDeliveryError(err) !== "source_revision_changed") setStatusNotice(err.message)
          }, lifetime.signal)
        }
        const matchingPrev = previousSelection
          ? initialBundle.catalog.packages.find((pkg) => pkg.packageId === previousSelection.packageId && pkg.components.some((c) => c.id === previousSelection.componentId))
          : null
        if (matchingPrev && previousSelection) {
          await renderer.client.renderInitial(previousSelection.packageId, previousSelection.componentId).catch((err) => {
            if (classifyViewerDeliveryError(err) === "source_revision_changed") throw err
            setStatusNotice(err instanceof Error ? err.message : String(err))
          })
          if (disposed || viewerRendererRef.current !== renderer) return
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
          const initialTarget = pickDefaultCatalogComponent(initialBundle.catalog.packages)
          if (initialTarget) {
            await renderer.client.renderInitial(initialTarget.packageId, initialTarget.componentId).catch((err) => {
              if (classifyViewerDeliveryError(err) === "source_revision_changed") throw err
              setStatusNotice(err instanceof Error ? err.message : String(err))
            })
          }
        }
      } catch (error) {
        if (disposed || lifetime.signal.aborted) return
        const err = error instanceof Error ? error : new Error(String(error))
        const isPerDeliveryAbort = err.name === "AbortError" && !lifetime.signal.aborted
        const kind = isPerDeliveryAbort ? "source_revision_changed" : classifyViewerDeliveryError(err)
        if (mountedRenderer && viewerRendererRef.current === mountedRenderer && (kind === "source_revision_changed" || kind === "session_expired")) {
          void recoverViewerDeliveryRef.current(mountedRenderer, err, kind)
          return
        }
        if (!mountedRenderer && kind === "source_revision_changed") {
          const currentSummary = summaryRef.current
          const fresh = await desktop.getProjectSummary(currentSummary.project.projectId).catch(() => null)
          if (disposed) return
          if (fresh) {
            const state = viewerRecoveryStateRef.current
            if (fresh.project.sourceRevision !== state.lastColdBootSourceRevision) {
              state.lastColdBootSourceRevision = fresh.project.sourceRevision
              state.sameRevisionColdBootFailures = 0
            } else {
              state.sameRevisionColdBootFailures += 1
            }
            if (state.sameRevisionColdBootFailures < 4) {
              if (fresh.project.sourceRevision !== currentSummary.project.sourceRevision) {
                onSummaryChange(fresh)
              } else {
                await viewerBundleRefetchRef.current().catch(() => undefined)
              }
              if (!disposed) setViewerReconnectSeq((seq) => seq + 1)
              return
            }
          }
        }
        failViewerFatal(mountedRenderer, err.message)
      }
    }
    void connect()
    return () => {
      disposed = true
      lifetime.abort()
      if (viewerLifetimeRef.current === lifetime) viewerLifetimeRef.current = null
      viewerRendererRef.current = null
      viewerSessionRef.current = null
      connectedRevisionRef.current = ""
      viewerPickApiRef.current = null
      stopRenderer?.()
      setViewerSession(null)
      setViewerBroker(null)
      setViewerHotSwapping(false)
    }
  }, [stageMode, boardMode, summary.project.projectId, canColdBootViewer, viewerReconnectSeq])

  // Hot-swap Viewer bundle in-place whenever sourceRevision changes — keeps live LayaAir iframe & WebGL context intact!
  useEffect(() => {
    if (stageMode !== "viewer" || boardMode !== "single" || viewerBundle.isPlaceholderData) return
    const nextBundle = viewerBundle.data
    const renderer = viewerRendererRef.current
    if (!nextBundle || !renderer) return
    if (nextBundle.sourceRevision === connectedRevisionRef.current) {
      setViewerHotSwapping(false)
      return
    }
    enqueueHotSwap(renderer, nextBundle)
  }, [stageMode, boardMode, viewerBundle.data, viewerBundle.isPlaceholderData, summary.project.projectId, enqueueHotSwap])

  // If a session-state fetch fails during hot-swap or cold-boot, recover or surface cleanly instead of spinning forever.
  useEffect(() => {
    if (stageMode !== "viewer" || boardMode !== "single" || !viewerBundle.error) return
    const renderer = viewerRendererRef.current
    const err = viewerBundle.error instanceof Error ? viewerBundle.error : new Error(String(viewerBundle.error))
    if (!renderer) {
      setViewerError(err.message)
      return
    }
    const kind = classifyViewerDeliveryError(err)
    if (kind === "source_revision_changed") {
      void recoverViewerDeliveryRef.current(renderer, err, kind)
    } else if (viewerHotSwapping) {
      failViewerFatal(renderer, err.message)
    }
  }, [stageMode, boardMode, viewerBundle.error, viewerHotSwapping, failViewerFatal])

  // Connect Player renderer when viewing published artifact.
  useEffect(() => {
    if (stageMode !== "player") return
    const frame = playerFrameRef.current
    const manifest = artifactManifestQuery.data?.artifact
    if (!frame || !manifest) return
    let disposed = false
    let stopRenderer: (() => void) | null = null
    const lifetime = new AbortController()
    const initialSelection = pendingRenderTargetRef.current
      ?? (renderedRef.current ? { packageId: renderedRef.current.packageId, componentId: renderedRef.current.componentId } : null)
      ?? (lastRenderedComponentRef.current ? { packageId: lastRenderedComponentRef.current.packageId, componentId: lastRenderedComponentRef.current.componentId } : null)

    const connect = async () => {
      try {
        setPlayerError("")
        const renderer = await startPlayerRenderer(manifest, frame, setPlayerBroker, (error) => {
          if (disposed) return
          lifetime.abort()
          playerSessionRef.current = null
          setPlayerSession(null)
          playerPickApiRef.current = null
          setPlayerError(error.message)
        }, lifetime.signal)
        stopRenderer = renderer.stop
        if (disposed) { renderer.stop(); return }
        playerPickApiRef.current = renderer
        renderer.setPickHandler(handleElementPicked)
        renderer.setWheelZoomHandler(handleWheelZoom)
        renderer.setPanChangedHandler(setStagePan)
        if (canvasToolRef.current !== "interact") void renderer.setPickMode(true).catch(() => undefined)
        if (stageBgModeRef.current === "checker" || stageMutedRef.current) {
          void renderer.setStageDisplay({
            ...(stageBgModeRef.current === "checker" ? { checkerboard: true } : {}),
            ...(stageMutedRef.current ? { muted: true } : {}),
          }).catch(() => undefined)
        }
        const currentRes = resolutionRef.current
        const targetWidth = currentRes.width || Math.max(1, frame.clientWidth)
        const targetHeight = currentRes.height || Math.max(1, frame.clientHeight)
        await renderer.client.setView({
          width: targetWidth,
          height: targetHeight,
          background: stageBgModeRef.current === "light" ? "#f4f4f5" : "#202226",
          fitMode: fitModeRef.current,
          locale: activeLocaleRef.current,
          stringsXml: activeStringsXmlRef.current,
          branch: activeBranchRef.current,
        })
        if (disposed) return
        playerSessionRef.current = renderer.client
        setPlayerSession(renderer.client)
        if (!currentRes.width) watchRenderViewport(frame, () => playerSessionRef.current, (err) => setStatusNotice(err.message), lifetime.signal)
        const desiredSelection = pendingRenderTargetRef.current ?? initialSelection
        const matchingPrev = desiredSelection
          ? manifest.packages.find((pkg) => pkg.packageId === desiredSelection.packageId && pkg.components.some((c) => c.id === desiredSelection.componentId))
          : null
        if (matchingPrev && desiredSelection) {
          await renderer.client.renderInitial(desiredSelection.packageId, desiredSelection.componentId).catch((err) => setStatusNotice(err instanceof Error ? err.message : String(err)))
          if (disposed) return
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
          const initialTarget = pickDefaultCatalogComponent(manifest.packages)
          if (initialTarget) {
            await renderer.client.renderInitial(initialTarget.packageId, initialTarget.componentId).catch((err) => setStatusNotice(err instanceof Error ? err.message : String(err)))
            if (!disposed && desiredSelection) {
              setStatusNotice("上次发布产物中不包含当前组件（可能尚未重新发布），已切换到发布产物中的默认主组件。")
            }
          }
          pendingRenderTargetRef.current = null
        }
      } catch (error) {
        if (!disposed) {
          lifetime.abort()
          playerSessionRef.current = null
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
      playerSessionRef.current = null
      playerPickApiRef.current = null
      stopRenderer?.()
      setPlayerSession(null)
      setPlayerBroker(null)
    }
  }, [stageMode, artifactManifestQuery.data?.artifact])

  // Update renderer viewport, responsive fitMode, locale strings, and UI branch whenever settings change.
  useEffect(() => {
    const frame = stageMode === "player" ? playerFrameRef.current : viewerFrameRef.current
    if (!activeSession || !frame) return
    const width = resolution.width || Math.max(1, frame.clientWidth)
    const height = resolution.height || Math.max(1, frame.clientHeight)
    const currentView = activeSession.state.view
    if (
      currentView.width === width
      && currentView.height === height
      && (currentView.fitMode ?? "contain") === fitMode
      && (currentView.locale ?? "") === activeLocale
      && (currentView.stringsXml ?? "") === activeStringsXml
      && (currentView.branch ?? "") === activeBranch
    ) {
      return
    }
    void activeSession.setView({
      width,
      height,
      fitMode,
      locale: activeLocale,
      stringsXml: activeStringsXml,
      branch: activeBranch,
    }).catch(() => undefined)
  }, [resolutionId, fitMode, activeLocale, activeStringsXml, activeBranch, stageMode, activeSession])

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

  const performSaveProject = async (publish: boolean): Promise<DesktopProjectSummary | null> => {
    setBusyAction(publish ? "save-publish" : "save")
    setStatusNotice("")
    try {
      const result = await desktop.saveProject({
        sessionId: summary.session.sessionId,
        expectedRevision: latestRevisionRef.current,
        publish,
      })
      latestRevisionRef.current = result.summary.session.revision
      onSummaryChange(result.summary)
      if (result.artifact) {
        setLatestArtifact(result.artifact)
        if (publish) setStageMode("player")
      }
      const parts = ["已保存工程到磁盘"]
      if (result.artifact) parts.push(`并发布验收产物 ${result.artifact.name}`)
      if (result.gameExport?.ok) parts.push(`已自动导出 ${result.gameExport.files.length} 个文件到游戏目录`)
      pushToast({
        tone: "success",
        message: `${parts.join("，")}。`,
        ...(result.gameExport?.ok
          ? {
            actionLabel: "打开导出目录",
            onAction: () => void desktop.openInFolder(result.gameExport!.ok ? result.gameExport!.outputDir : ""),
          }
          : {}),
      })
      return result.summary
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      pushToast({ tone: "error", message: "保存工程失败", detail: msg, copyText: msg })
      return null
    } finally {
      setBusyAction("")
    }
  }

  const handleSave = async (publish: boolean): Promise<boolean> => Boolean(await performSaveProject(publish))

  const visualBaselinesDesktopContext = useMemo<VisualBaselinesDesktopContext>(() => {
    const activeComp = rendered ?? lastRenderedComponent
    return {
      projectId: summary.project.projectId,
      projectName: summary.project.name,
      canonicalProjectPath: summary.session.canonicalProjectPath,
      sourceRevision: summary.project.sourceRevision,
      currentComponent: activeComp
        ? {
          packageId: activeComp.packageId,
          packageName: activeComp.packageName,
          componentId: activeComp.componentId,
          componentName: activeComp.componentName,
          width: Math.max(64, Math.round(activeComp.width)),
          height: Math.max(64, Math.round(activeComp.height)),
        }
        : null,
      captureComponentPng: async (target) => {
        const pkgId = target?.packageId ?? activeComp?.packageId
        const compId = target?.componentId ?? activeComp?.componentId
        if (!pkgId || !compId) {
          return { ok: false, message: "未选中有效组件。" }
        }
        const width = Math.max(64, Math.min(4096, Math.round(target?.width ?? activeComp?.width ?? 1280)))
        const height = Math.max(64, Math.min(4096, Math.round(target?.height ?? activeComp?.height ?? 720)))
        const captureBg = target?.background && /^#[0-9a-fA-F]{6}$/.test(target.background) ? target.background : background
        const result = await desktop.captureArtboards({
          projectId: summary.project.projectId,
          packageId: pkgId,
          componentId: compId,
          artboards: [{
            id: `baseline-${pkgId}-${compId}`,
            label: `${pkgId}/${compId}`,
            packageId: pkgId,
            componentId: compId,
            width,
            height,
            background: captureBg,
          }],
        })
        if (!result.ok || result.artboards.length === 0) {
          return { ok: false, message: result.ok ? "离屏截图结果为空。" : result.error.message }
        }
        const dataUrl = result.artboards[0]!.dataUrl
        const commaIndex = dataUrl.indexOf(",")
        const base64 = commaIndex >= 0 ? dataUrl.slice(commaIndex + 1) : dataUrl
        const binary = atob(base64)
        const pngBytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) pngBytes[i] = binary.charCodeAt(i)
        return {
          ok: true,
          pngBytes,
          mode: "viewer",
          view: { zoom: 1, background: captureBg, width, height },
          source: {
            projectId: summary.project.projectId,
            canonicalProjectPath: summary.session.canonicalProjectPath,
            sourceRevision: result.sourceRevision,
            packageId: pkgId,
            componentId: compId,
          },
        }
      },
      onSaveBaseline: (input) => desktop.saveVisualBaseline(input),
      onCompareBaseline: (input) => desktop.compareVisualBaseline(input),
      onJumpToComponent: (pkgId, compId) => jumpToComponentPreview(pkgId, compId),
      onNotify: (tone, message, detail) => pushToast({ tone, message, detail }),
    }
  }, [
    rendered,
    lastRenderedComponent,
    summary.project.projectId,
    summary.project.name,
    summary.project.sourceRevision,
    summary.session.canonicalProjectPath,
    background,
    desktop,
    jumpToComponentPreview,
    pushToast,
  ])

  const filteredLayerTree = useMemo(
    () => (rendered?.objectTree ? filterLayerTree(rendered.objectTree, layerFilter) : null),
    [rendered?.objectTree, layerFilter],
  )

  const requestLeaveOrCreate = (action: "close" | "create") => {
    if (summary.session.dirty || aiStreaming) {
      setPendingLeaveAction(action)
      return
    }
    if (action === "close") onCloseProject()
    else onCreateProject()
  }

  const executePendingLeaveAction = (action: "close" | "create") => {
    setPendingLeaveAction(null)
    if (action === "close") onCloseProject()
    else onCreateProject()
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

  const openDesignSourcePicker = async () => {
    const picked = await desktop.pickDesignSourceFile()
    if (picked) {
      setHandoffSource({ kind: "file", path: picked })
    }
  }

  const handleDesignHandoffExtracted = (payload: DesignHandoffExtractedPayload) => {
    setActiveHandoffRef({
      handoffId: payload.handoff.handoffId,
      name: payload.handoff.name,
      sourceKind: payload.handoff.sourceKind,
      boardId: payload.boardId,
      boardName: payload.boardName,
      width: payload.width,
      height: payload.height,
      assetCount: payload.handoff.assetCount,
      textCount: payload.handoff.textCount,
      warningCount: payload.handoff.warningCount,
    })
    if (payload.mountReferenceOverlay && payload.referenceImage) {
      setRefOverlay({
        ...payload.referenceImage,
        opacity: 0.45,
        visible: true,
      })
    }
    setRightTab("chat")
    setInjectedPrompt({
      id: `handoff_${payload.handoff.handoffId}`,
      text: `请基于附带的设计稿「${payload.boardName}」在当前工程中增量拼装页面：优先复用 Common 等通用包现有组件，仅按需导入本页专属切图并补齐布局与状态。`,
      autoSend: false,
    })
    setStatusNotice(`已提取设计稿「${payload.boardName}」（${payload.handoff.assetCount} 张候选切图，${payload.handoff.textCount} 段文本），已送入右侧 AI 对话框。`)
  }

  const handleFilesForSliceImport = async (fileList: FileList | File[], packageId?: string) => {
    const allFiles = Array.from(fileList)
    const designFile = allFiles.find((file) => /\.(psd|fig)$/i.test(file.name))
    if (designFile) {
      const nativePath = desktop.getPathForFile(designFile)
      if (nativePath) {
        setHandoffSource({ kind: "file", path: nativePath })
        return
      }
      setStatusNotice("无法读取拖拽的设计稿本地路径，请点击「设计稿」按钮选择文件。")
      return
    }
    const incoming: SliceTransferFile[] = []
    for (const file of allFiles) {
      if (!/\.(png|jpe?g|webp)$/i.test(file.name)) continue
      const buffer = await file.arrayBuffer()
      incoming.push({ name: file.name, bytes: new Uint8Array(buffer) })
    }
    if (incoming.length === 0) {
      setStatusNotice("未检测到 PNG / JPG / WebP 切图或 PSD / FIG 设计稿文件。")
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

  const requestAssetGovernance = async (kind: "dedupe" | "prune") => {
    setAssetGovBusy(kind)
    try {
      if (kind === "dedupe") {
        const preview = await desktop.dedupeDuplicateAssets({
          sessionId: summary.session.sessionId,
          expectedRevision: latestRevisionRef.current,
          dryRun: true,
        })
        if (!preview.ok) {
          pushToast({ tone: "error", message: "重复资源预演失败", detail: preview.message })
          return
        }
        if (preview.mergedCount === 0) {
          pushToast({ tone: "info", message: preview.hint })
          return
        }
        setAssetGovConfirm({
          kind: "dedupe",
          mergedCount: preview.mergedCount,
          retargetedReferenceCount: preview.retargetedReferenceCount,
          skippedCount: preview.skippedCount,
          savedBytes: preview.savedBytes,
          baseRevision: preview.baseRevision,
        })
      } else {
        const preview = await desktop.pruneUnusedAssets({
          sessionId: summary.session.sessionId,
          expectedRevision: latestRevisionRef.current,
          dryRun: true,
        })
        if (!preview.ok) {
          pushToast({ tone: "error", message: "闲置资源预演失败", detail: preview.message })
          return
        }
        if (preview.removedCount === 0) {
          pushToast({ tone: "info", message: preview.hint })
          return
        }
        setAssetGovConfirm({
          kind: "prune",
          removedCount: preview.removedCount,
          savedBytes: preview.savedBytes,
          baseRevision: preview.baseRevision,
        })
      }
    } catch (error) {
      pushToast({ tone: "error", message: "资源治理预演失败", detail: error instanceof Error ? error.message : String(error) })
    } finally {
      setAssetGovBusy(null)
    }
  }

  const executeAssetGovernance = async () => {
    const plan = assetGovConfirm
    if (!plan) return
    setAssetGovBusy(plan.kind)
    try {
      if (plan.kind === "dedupe") {
        const applied = await desktop.dedupeDuplicateAssets({
          sessionId: summary.session.sessionId,
          expectedRevision: plan.baseRevision,
          dryRun: false,
        })
        if (!applied.ok) {
          pushToast({ tone: "error", message: "合并重复资源失败", detail: applied.message })
          return
        }
        if (applied.summary) onSummaryChange(applied.summary)
        pushToast({
          tone: "success",
          message: `已合并 ${applied.mergedCount} 个重复资源副本（重定向 ${applied.retargetedReferenceCount} 条引用）`,
          detail: `预计节省 ${(applied.savedBytes / 1024).toFixed(1)} KB；修改保留在未保存草稿中，可随时撤销或保存。`,
        })
      } else {
        const applied = await desktop.pruneUnusedAssets({
          sessionId: summary.session.sessionId,
          expectedRevision: plan.baseRevision,
          dryRun: false,
        })
        if (!applied.ok) {
          pushToast({ tone: "error", message: "清理未用资源失败", detail: applied.message })
          return
        }
        if (applied.summary) onSummaryChange(applied.summary)
        pushToast({
          tone: "success",
          message: `已安全清理 ${applied.removedCount} 个未导出零引用资源`,
          detail: `释放 ${(applied.savedBytes / 1024).toFixed(1)} KB；修改保留在未保存草稿中，可随时撤销或保存。`,
        })
      }
      setAssetGovConfirm(null)
      await runAssetScan()
    } catch (error) {
      pushToast({ tone: "error", message: "执行资源治理失败", detail: error instanceof Error ? error.message : String(error) })
    } finally {
      setAssetGovBusy(null)
    }
  }

  const captureCanvas = async (mode: "clipboard" | "save") => {
    if (!activeSession || !rendered) return
    setBusyAction("capture")
    try {
      const { blob, result } = await activeSession.capture()
      const bytes = new Uint8Array(await blob.arrayBuffer())
      const comp = result.value.component as { packageName?: string; componentName?: string }
      const defaultFileName = `${comp.packageName ?? rendered.packageName}-${comp.componentName ?? rendered.componentName}.png`
      if (mode === "clipboard") {
        const copied = await desktop.copyImageToClipboard(bytes)
        if (!copied.ok) {
          pushToast({ tone: "error", message: "复制截图到剪贴板失败", detail: copied.error, copyText: copied.error })
          return
        }
        pushToast({ tone: "success", message: `已复制 ${defaultFileName} 到系统剪贴板，可直接粘贴发送。` })
        return
      }
      const saved = await desktop.savePngDialog({ defaultFileName, pngBytes: bytes })
      if (!saved.ok) {
        if (!saved.canceled && saved.error) {
          pushToast({ tone: "error", message: "保存画布截图失败", detail: saved.error, copyText: saved.error })
        }
        return
      }
      pushToast({
        tone: "success",
        message: "已保存画布 PNG 截图",
        detail: saved.filePath,
        actionLabel: revealLabel,
        onAction: () => void desktop.revealInFolder(saved.filePath),
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      pushToast({ tone: "error", message: "画布截图失败", detail: msg, copyText: msg })
    } finally {
      setBusyAction("")
    }
  }

  const focusComponentSearch = useCallback(() => {
    setLeftTab("components")
    if (leftPanelRef.current?.isCollapsed()) leftPanelRef.current.expand()
    window.setTimeout(() => {
      componentSearchInputRef.current?.focus()
      componentSearchInputRef.current?.select()
    }, 30)
  }, [])

  const quickJumpActions = useMemo<QuickJumpAction[]>(() => [
    ...(editHistoryState.canUndo
      ? [{
        id: "undo",
        label: `撤销：${editHistoryState.undoLabel}`,
        shortcut: `${modKey}+Z`,
        keywords: "undo 撤销 回退 微调",
        run: () => void performHistoryStep("undo"),
      }]
      : []),
    ...(editHistoryState.canRedo
      ? [{
        id: "redo",
        label: `重做：${editHistoryState.redoLabel}`,
        shortcut: `${modKey}+Shift+Z`,
        keywords: "redo 重做 恢复 微调",
        run: () => void performHistoryStep("redo"),
      }]
      : []),
    {
      id: "save",
      label: "保存当前草稿到磁盘",
      shortcut: `${modKey}+S`,
      keywords: "save 磁盘",
      run: () => {
        if (summary.session.dirty) void handleSave(false)
        else pushToast({ tone: "info", message: `当前工程已与磁盘同步（r${summary.session.revision}）。` })
      },
    },
    {
      id: "save-publish",
      label: "保存并发布原生验收产物",
      shortcut: `${modKey}+Shift+S`,
      keywords: "publish player 验证",
      run: () => void (summary.session.dirty ? handleSave(true) : handlePublishOnly()),
    },
    {
      id: "export",
      label: "导出 .fui 到游戏项目目录",
      shortcut: `${modKey}+E`,
      keywords: "export fui unity layabox cocos",
      run: () => setExportOpen(true),
    },
    {
      id: "copy-capture",
      label: "复制当前画布截图到剪贴板",
      keywords: "screenshot capture 截图",
      run: () => void captureCanvas("clipboard"),
    },
    {
      id: "reset-view",
      label: "重置画布缩放 100% 并居中",
      shortcut: `${modKey}+0`,
      keywords: "zoom pan reset 复位",
      run: () => resetCanvasView(),
    },
    {
      id: "toggle-left",
      label: leftCollapsed ? "展开左侧资源/组件栏" : "折叠左侧资源/组件栏",
      shortcut: `${modKey}+B`,
      keywords: "sidebar left panel 侧栏",
      run: () => toggleLeftPanel(),
    },
    {
      id: "toggle-right",
      label: rightCollapsed ? "展开右侧 AI 协作栏" : "折叠右侧 AI 协作栏",
      shortcut: `${modKey}+\\`,
      keywords: "sidebar right ai chat 侧栏",
      run: () => toggleRightPanel(),
    },
    {
      id: "theme-light",
      label: "切换为浅色主题",
      keywords: "theme light appearance 浅色 外观 主题",
      run: () => {
        setThemePref("light")
        saveThemePreference("light")
        pushToast({ tone: "info", message: "已切换为浅色主题。" })
      },
    },
    {
      id: "theme-dark",
      label: "切换为深色主题",
      keywords: "theme dark appearance 深色 外观 主题",
      run: () => {
        setThemePref("dark")
        saveThemePreference("dark")
        pushToast({ tone: "info", message: "已切换为深色主题。" })
      },
    },
    {
      id: "theme-system",
      label: "外观主题跟随系统",
      keywords: "theme system appearance 跟随系统 外观 主题",
      run: () => {
        setThemePref("system")
        saveThemePreference("system")
        pushToast({ tone: "info", message: "界面外观已设为跟随系统。" })
      },
    },
    {
      id: "check-updates",
      label: "检查桌面端版本更新",
      keywords: "update version release 更新 版本 检查更新",
      run: () => {
        onOpenSettings("about")
        void desktop.checkForUpdates({ ignoreSkip: true }).catch(() => undefined)
      },
    },
    {
      id: "settings",
      label: "打开模型、外观与插件设置",
      shortcut: `${modKey}+,`,
      keywords: "settings config byok model theme 外观",
      run: () => onOpenSettings(),
    },
    {
      id: "shortcuts",
      label: "查看全部快捷键说明",
      shortcut: "?",
      keywords: "keyboard hotkey help",
      run: () => setShortcutsHelpOpen(true),
    },
  ], [editHistoryState.canRedo, editHistoryState.canUndo, editHistoryState.redoLabel, editHistoryState.undoLabel, leftCollapsed, modKey, onOpenSettings, performHistoryStep, pushToast, resetCanvasView, rightCollapsed, summary.session.dirty, summary.session.revision, toggleLeftPanel, toggleRightPanel])

  // Global desktop workbench keyboard shortcuts.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = isMac ? event.metaKey : event.ctrlKey
      const keyLower = event.key.toLowerCase()
      const hasOpenModal = Boolean(document.querySelector("dialog[open]"))

      if (mod && !event.altKey) {
        if (keyLower === "k" || keyLower === "p") {
          event.preventDefault()
          setQuickJumpOpen((prev) => !prev)
          return
        }
        if (hasOpenModal) return
        if (!isKeyboardTypingTarget(event.target)) {
          if (keyLower === "z") {
            event.preventDefault()
            void performHistoryStep(event.shiftKey ? "redo" : "undo")
            return
          }
          if (!isMac && keyLower === "y") {
            event.preventDefault()
            void performHistoryStep("redo")
            return
          }
        }
        if (keyLower === "s") {
          event.preventDefault()
          if (event.shiftKey) {
            void (summary.session.dirty ? handleSave(true) : handlePublishOnly())
          } else if (summary.session.dirty) {
            void handleSave(false)
          } else {
            pushToast({ tone: "info", message: `当前工程已与磁盘同步（r${summary.session.revision}）。` })
          }
          return
        }
        if (keyLower === "e") {
          event.preventDefault()
          setExportOpen(true)
          return
        }
        if (event.key === ",") {
          event.preventDefault()
          onOpenSettings()
          return
        }
        if (keyLower === "f") {
          event.preventDefault()
          focusComponentSearch()
          return
        }
        if (keyLower === "b") {
          event.preventDefault()
          if (event.shiftKey) toggleRightPanel()
          else toggleLeftPanel()
          return
        }
        if (event.key === "\\") {
          event.preventDefault()
          toggleRightPanel()
          return
        }
        if (event.key === "0") {
          event.preventDefault()
          resetCanvasView()
          return
        }
        if (event.key === "=" || event.key === "+") {
          event.preventDefault()
          commitZoomTarget(zoomRef.current + 0.15)
          return
        }
        if (event.key === "-") {
          event.preventDefault()
          commitZoomTarget(zoomRef.current - 0.15)
          return
        }
      }

      if (hasOpenModal || isKeyboardTypingTarget(event.target)) return
      if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        if (event.key === "1" && stageMode === "viewer") {
          event.preventDefault()
          setCanvasTool("interact")
          setDraftPin(null)
          setSelectedNode(null)
          setInspectedNode(null)
          return
        }
        if (event.key === "2" && stageMode === "viewer") {
          event.preventDefault()
          setBoardMode("single")
          setCanvasTool("pick")
          setDraftPin(null)
          return
        }
        if (event.key === "3" && stageMode === "viewer") {
          event.preventDefault()
          setBoardMode("single")
          setCanvasTool("pin")
          return
        }
        if (event.key === "?") {
          event.preventDefault()
          setShortcutsHelpOpen((prev) => !prev)
          return
        }
        if (event.key === "Escape") {
          if (draftPin) {
            setDraftPin(null)
          } else if (canvasTool !== "interact") {
            setCanvasTool("interact")
            setSelectedNode(null)
            setInspectedNode(null)
          } else if (inspectedNode || selectedNode) {
            setInspectedNode(null)
            setSelectedNode(null)
          }
        }
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [
    canvasTool,
    commitZoomTarget,
    draftPin,
    focusComponentSearch,
    inspectedNode,
    isMac,
    onOpenSettings,
    performHistoryStep,
    pushToast,
    resetCanvasView,
    selectedNode,
    stageMode,
    summary.session.dirty,
    summary.session.revision,
    toggleLeftPanel,
    toggleRightPanel,
  ])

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
      {/* Unified Cross-Platform Custom Window Titlebar (40px) */}
      <DesktopTitleBar
        windowState={windowState}
        left={(
          <>
            <BrandLogo className="size-6 shrink-0" />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => requestLeaveOrCreate("close")}
              title="返回启动页"
            >
              <ArrowLeft className="size-3.5" />
              <span className="hidden sm:inline">工程</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => requestLeaveOrCreate("create")}
              title="新建空白 FairyGUI 工程"
            >
              <FolderPlus className="size-3.5" />
              <span className="hidden md:inline">新建</span>
            </Button>
            <span className="h-3.5 w-px shrink-0 bg-border" aria-hidden="true" />
            <button
              type="button"
              onClick={() => void desktop.openInFolder(summary.session.canonicalProjectPath)}
              title={`${revealLabel}：${summary.session.canonicalProjectPath}`}
              className="flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium hover:bg-accent"
            >
              <FolderOpen className="size-3.5 shrink-0 text-blue-400" aria-hidden="true" />
              <span className="max-w-44 truncate">{summary.project.name}</span>
              {summary.session.dirty ? (
                <span className="size-1.5 shrink-0 rounded-full bg-amber-400" title="存在未保存草稿" aria-label="存在未保存草稿" />
              ) : null}
            </button>
          </>
        )}
        center={(
          <button
            type="button"
            onClick={() => setQuickJumpOpen(true)}
            title={`快速跳转组件或执行工作台命令 (${modKey}+K)`}
            className="maker-no-drag flex h-7 w-full max-w-72 items-center justify-between gap-2 rounded-md border border-border/80 bg-background/75 px-2.5 text-[11px] text-muted-foreground transition-colors hover:border-foreground/30 hover:bg-background hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
          >
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              <Search className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">快速跳转组件或命令…</span>
            </span>
            <kbd className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] leading-none">{modKey}+K</kbd>
          </button>
        )}
        right={(
          <>
            <Button
              type="button"
              variant={leftCollapsed ? "secondary" : "ghost"}
              size="icon"
              className="size-7 shrink-0"
              aria-pressed={!leftCollapsed}
              onClick={toggleLeftPanel}
              aria-label={leftCollapsed ? "展开左侧栏" : "折叠左侧栏"}
              title={`${leftCollapsed ? "展开" : "折叠"}左侧栏 (${modKey}+B)`}
            >
              <PanelLeft className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant={rightCollapsed ? "secondary" : "ghost"}
              size="icon"
              className="size-7 shrink-0"
              aria-pressed={!rightCollapsed}
              onClick={toggleRightPanel}
              aria-label={rightCollapsed ? "展开右侧 AI 栏" : "折叠右侧 AI 栏"}
              title={`${rightCollapsed ? "展开" : "折叠"}右侧 AI 栏 (${modKey}+\\)`}
            >
              <PanelRight className="size-3.5" />
            </Button>
            <span className="mx-0.5 h-3.5 w-px shrink-0 bg-border/80" aria-hidden="true" />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label={`切换界面主题（当前：${themePreferenceLabel(themePref)}）`}
              title={`外观主题：${themePreferenceLabel(themePref)}（点击切换深色 / 浅色 / 跟随系统）`}
              onClick={() => {
                const next = cycleThemePreference(themePref)
                setThemePref(next)
                saveThemePreference(next)
              }}
            >
              {themePref === "light" ? <Sun className="size-3.5" /> : themePref === "system" ? <Monitor className="size-3.5" /> : <Moon className="size-3.5" />}
            </Button>
            {updateState?.lastCheck?.status === "update-available" && !updateState.lastCheck.skipped ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1 border-emerald-500/40 bg-emerald-500/10 px-2 text-[11px] text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                title={updateState.download.status === "ready" ? "新版本安装包已校验就绪，点击查看安装" : `发现新版本 v${updateState.lastCheck.latestVersion}，点击查看更新`}
                onClick={() => onOpenSettings("about")}
              >
                <Download className="size-3" />
                {updateState.download.status === "downloading"
                  ? `${updateState.download.percent}%`
                  : updateState.download.status === "ready"
                    ? `安装 v${updateState.lastCheck.latestVersion}`
                    : `v${updateState.lastCheck.latestVersion}`}
              </Button>
            ) : null}
            <Button type="button" variant="ghost" size="icon" className="size-7" aria-label="快捷键说明" title="桌面快捷键速查 (?)" onClick={() => setShortcutsHelpOpen(true)}>
              <Keyboard className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="relative size-7"
              aria-label="模型与偏好设置"
              title={`模型、引擎与版本设置 (${modKey}+,)`}
              onClick={() => onOpenSettings()}
            >
              <Settings className="size-3.5" />
              {updateState?.lastCheck?.status === "update-available" && !updateState.lastCheck.skipped ? (
                <span className="absolute top-1 right-1 size-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
              ) : null}
            </Button>
          </>
        )}
      />

      {/* Studio Persistence & Project Action Bar (40px) */}
      <div
        role="toolbar"
        aria-label="工程编辑与发布操作"
        className="flex h-10 shrink-0 items-center justify-between gap-3 border-b bg-card/70 px-3"
      >
        <div role="group" aria-label="撤销重做与保存发布" className="flex min-w-0 items-center gap-1.5">
          <div className="flex items-center gap-0.5">
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-7"
              disabled={!editHistoryState.canUndo || inspectSaving || Boolean(busyAction)}
              aria-label={editHistoryState.canUndo ? `撤销：${editHistoryState.undoLabel}` : "暂无可撤销微调"}
              title={editHistoryState.canUndo ? `撤销：${editHistoryState.undoLabel} (${modKey}+Z)` : `暂无可撤销微调 (${modKey}+Z)`}
              onClick={() => void performHistoryStep("undo")}
            >
              <Undo2 className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-7"
              disabled={!editHistoryState.canRedo || inspectSaving || Boolean(busyAction)}
              aria-label={editHistoryState.canRedo ? `重做：${editHistoryState.redoLabel}` : "暂无可重做微调"}
              title={editHistoryState.canRedo ? `重做：${editHistoryState.redoLabel} (${modKey}+Shift+Z)` : `暂无可重做微调 (${modKey}+Shift+Z)`}
              onClick={() => void performHistoryStep("redo")}
            >
              <Redo2 className="size-3.5" />
            </Button>
          </div>
          <span role="separator" aria-orientation="vertical" className="h-4 w-px shrink-0 bg-border" />
          {summary.session.dirty ? (
            <>
              <span className="flex items-center gap-1.5 px-1.5 text-xs font-medium text-amber-500 dark:text-amber-400">
                <span className="size-2 rounded-full bg-amber-400" aria-hidden="true" />
                未保存草稿{summary.changedPackages.length > 0 ? ` (${summary.changedPackages.length} 包)` : ""}
              </span>
              <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setConfirmDiscardOpen(true)} disabled={Boolean(busyAction)}>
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
          <span role="separator" aria-orientation="vertical" className="h-4 w-px shrink-0 bg-border" />
          <Button type="button" size="sm" variant="secondary" className="h-7 px-2.5 text-xs" onClick={() => setExportOpen(true)}>
            <Upload className="size-3.5" />导出 .fui
          </Button>
        </div>

        <div role="group" aria-label="工程规范与 MCP 集成" className="flex shrink-0 items-center gap-1.5">
          <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 px-2.5 text-xs" onClick={() => setSpecDialogOpen(true)} title="工程 UI 规范卡（每轮自动注入 AI）">
            <span className={`size-1.5 rounded-full ${hasUiSpec ? "bg-emerald-500" : "bg-muted-foreground/40"}`} aria-hidden="true" />
            <BookOpen className="size-3.5" />规范卡
          </Button>
          <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 px-2.5 text-xs" onClick={onOpenMcp}>
            <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
            <Plug className="size-3.5" />外部 MCP
          </Button>
        </div>
      </div>

      {/* Main 3-Pane Workspace */}
      <div className="min-h-0 flex-1">
        <ResizablePanelGroup
          orientation="horizontal"
          defaultLayout={initialPanelLayout}
          onLayoutChanged={(layout, meta) => {
            const explicitToggle = userTriggeredPanelToggleRef.current
            userTriggeredPanelToggleRef.current = false
            if (meta.isUserInteraction || explicitToggle) {
              saveStudioPanelLayout(layout)
            }
          }}
          className="h-full"
        >
          {/* LEFT PANE: Packages / Resources / Layers / Asset Health */}
          <ResizablePanel
            id="studio-left"
            panelRef={leftPanelRef}
            defaultSize={250}
            minSize={220}
            maxSize={360}
            collapsible
            collapsedSize={0}
            onResize={(panelSize) => setLeftCollapsed(panelSize.asPercentage === 0)}
            className="min-w-0 bg-sidebar"
          >
            <div
              className={`flex h-full min-h-0 flex-col border-r ${draggingSlices ? "ring-2 ring-inset ring-blue-400" : ""}`}
              onDragOver={(event) => { event.preventDefault(); setDraggingSlices(true) }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDraggingSlices(false)
              }}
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
                  { id: "resources", label: "资源", icon: Images },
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
                      className={`maker-tab flex flex-1 items-center justify-center gap-1 px-1 py-2.5 text-[11px] font-medium transition-colors ${active ? "text-foreground" : "text-muted-foreground hover:text-foreground"}`}
                    >
                      <Icon className="size-3.5 shrink-0" aria-hidden="true" />{label}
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
                      ref={componentSearchInputRef}
                      value={filter}
                      onChange={(event) => setFilter(event.target.value)}
                      placeholder="搜索包或组件…"
                      aria-label="搜索包或组件"
                      className="h-8 w-full rounded-md border bg-background pl-8 pr-6 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                    {filter ? (
                      <button
                        type="button"
                        aria-label="清空组件搜索"
                        onClick={() => setFilter("")}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                      >
                        <X className="size-3" />
                      </button>
                    ) : null}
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
                    onClick={() => {
                      setSliceTargetPkgId(rendered?.packageId ?? summary.packages[0]?.id)
                      sliceInputRef.current?.click()
                    }}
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
                      if (event.target.files?.length) void handleFilesForSliceImport(event.target.files, sliceTargetPkgId)
                      event.target.value = ""
                    }}
                  />
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  {viewerBundle.isFetching && !viewerBundle.data ? (
                    <ViewerLoading message="读取工程组件…" compact />
                  ) : viewerBundle.error && !viewerBundle.data ? (
                    <div className="space-y-2 p-4 text-center text-xs text-destructive">
                      <p className="break-words">组件列表加载失败：{viewerBundle.error instanceof Error ? viewerBundle.error.message : String(viewerBundle.error)}</p>
                      <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => void viewerBundle.refetch()}>
                        重试加载
                      </Button>
                    </div>
                  ) : filteredPackages.length > 0 ? (
                    filteredPackages.map((pkg) => {
                      const collapsed = !filter.trim() && collapsedPackages.has(pkg.packageId)
                      const pkgDirty = changedPkgSet.has(pkg.packageName)
                      return (
                        <div key={pkg.packageId}>
                          <ContextMenu>
                            <ContextMenuTrigger asChild>
                              <button
                                type="button"
                                onClick={() => {
                                  const next = new Set(collapsedPackages)
                                  if (collapsedPackages.has(pkg.packageId)) next.delete(pkg.packageId)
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
                            </ContextMenuTrigger>
                            <ContextMenuContent>
                              <ContextMenuLabel>{pkg.packageName} ({pkg.packageId})</ContextMenuLabel>
                              <ContextMenuItem onSelect={() => void handleRevealResource(pkg.packageId, undefined, pkg.packageName)}>
                                <FolderOpen />{revealLabel}（包目录）
                              </ContextMenuItem>
                              <ContextMenuItem onSelect={() => void handleRevealResource(pkg.packageId, undefined, pkg.packageName, { preferPackageXml: true })}>
                                <FileCode2 />定位 package.xml
                              </ContextMenuItem>
                              <ContextMenuItem
                                onSelect={() => {
                                  setSliceTargetPkgId(pkg.packageId)
                                  sliceInputRef.current?.click()
                                }}
                              >
                                <ImagePlus />批量导入切图到此包
                              </ContextMenuItem>
                              <ContextMenuSeparator />
                              <ContextMenuItem onSelect={() => copyToClipboard(pkg.packageName, "包名")}>
                                <Copy />复制包名
                              </ContextMenuItem>
                              <ContextMenuItem onSelect={() => copyToClipboard(pkg.packageId, "包 ID")}>
                                <Copy />复制包 ID
                              </ContextMenuItem>
                              <ContextMenuItem onSelect={() => void handleCopyResourceDiskPath(pkg.packageId)}>
                                <Copy />复制包本地路径
                              </ContextMenuItem>
                              <ContextMenuSeparator />
                              <ContextMenuItem
                                onSelect={() => setCollapsedPackages(allCollapsed ? new Set() : new Set(filteredPackages.map((item) => item.packageId)))}
                              >
                                {allCollapsed ? <ChevronsUpDown /> : <ChevronsDownUp />}
                                {allCollapsed ? "展开全部包" : "折叠全部包"}
                              </ContextMenuItem>
                            </ContextMenuContent>
                          </ContextMenu>
                          {!collapsed ? pkg.components.map((component) => {
                            const selectedComponent = rendered ?? lastRenderedComponent
                            const active = selectedComponent?.packageId === pkg.packageId && selectedComponent.componentId === component.id
                            const compDirty = changedCompSet.has(`${pkg.packageId}:${component.id}`)
                            const meta = componentMetaMap.get(`${pkg.packageId}:${component.id}`)
                            const fairyUrl = `ui://${pkg.packageId}${component.id}`
                            const pathHint = meta?.path && meta.path !== "/" ? `${meta.path.replace(/^\/+|\/+$/g, "")}/${component.name}` : component.name
                            return (
                              <ContextMenu key={`${pkg.packageId}:${component.id}`}>
                                <ContextMenuTrigger asChild>
                                  <button
                                    type="button"
                                    draggable
                                    title={`${pkg.packageName}/${pathHint} (${fairyUrl})`}
                                    onDragStart={(event) => {
                                      event.dataTransfer.setData(DRAG_COMPONENT_MIME, JSON.stringify({
                                        packageId: pkg.packageId,
                                        packageName: pkg.packageName,
                                        componentId: component.id,
                                        componentName: component.name,
                                      }))
                                      event.dataTransfer.effectAllowed = "copy"
                                    }}
                                    onClick={() => jumpToComponentPreview(pkg.packageId, component.id)}
                                    className={`flex w-full items-center gap-1.5 px-4 py-1.5 text-left text-xs transition-colors hover:bg-accent ${active ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground"}`}
                                  >
                                    <span className="min-w-0 flex-1 truncate">
                                      <span className="block truncate">{component.name}</span>
                                      {meta?.path && meta.path !== "/" ? (
                                        <span className="block truncate text-[10px] font-normal opacity-55">
                                          {meta.path.replace(/^\/+|\/+$/g, "")}
                                        </span>
                                      ) : null}
                                    </span>
                                    {meta?.exported ? (
                                      <span className="shrink-0 rounded bg-emerald-500/15 px-1 text-[9px] text-emerald-700 dark:text-emerald-300" title="已导出组件">导</span>
                                    ) : null}
                                    {compDirty ? <span className="size-1.5 shrink-0 rounded-full bg-amber-400" title="未保存改动" /> : null}
                                    <code className="shrink-0 pl-1 text-[10px] opacity-45">{component.id}</code>
                                  </button>
                                </ContextMenuTrigger>
                                <ContextMenuContent>
                                  <ContextMenuLabel>{pkg.packageName}/{pathHint}</ContextMenuLabel>
                                  <ContextMenuItem onSelect={() => void handleRevealResource(pkg.packageId, component.id, component.name)}>
                                    <FolderOpen />{revealLabel}（.xml）
                                  </ContextMenuItem>
                                  <ContextMenuItem onSelect={() => void handleOpenLocalResource(pkg.packageId, component.id, component.name)}>
                                    <ExternalLink />用默认编辑器打开 .xml
                                  </ContextMenuItem>
                                  <ContextMenuSeparator />
                                  <ContextMenuItem onSelect={() => copyToClipboard(fairyUrl, "FairyGUI URL")}>
                                    <Copy />复制 FairyGUI URL
                                  </ContextMenuItem>
                                  <ContextMenuItem onSelect={() => copyToClipboard(`${pkg.packageName}/${component.name}`, "组件名")}>
                                    <Copy />复制包/组件名
                                  </ContextMenuItem>
                                  <ContextMenuItem onSelect={() => void handleCopyResourceDiskPath(pkg.packageId, component.id)}>
                                    <Copy />复制本地文件路径
                                  </ContextMenuItem>
                                  <ContextMenuSeparator />
                                  <ContextMenuItem
                                    onSelect={() => addComponentToFreeBoard({
                                      packageId: pkg.packageId,
                                      packageName: pkg.packageName,
                                      componentId: component.id,
                                      componentName: component.name,
                                    })}
                                  >
                                    <LayoutGrid />加入自由拼板对比
                                  </ContextMenuItem>
                                  <ContextMenuItem
                                    onSelect={() => {
                                      setPinnedContext({
                                        packageId: pkg.packageId,
                                        packageName: pkg.packageName,
                                        componentId: component.id,
                                        componentName: component.name,
                                      })
                                      setRightTab("chat")
                                      setStatusNotice(`已将 ${pkg.packageName}/${component.name} 设为右侧 AI 对话上下文。`)
                                    }}
                                  >
                                    <Bot />@此组件发给 AI
                                  </ContextMenuItem>
                                </ContextMenuContent>
                              </ContextMenu>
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
                  提示：右击包或组件可定位本地文件；拖入切图可直接批量入库
                </div>
              </div>

              {/* Tab Panel: Resources (Images / Fonts / Sounds / Motion / Misc) */}
              <div role="tabpanel" aria-labelledby="studio-tab-resources" hidden={leftTab !== "resources"} className="flex min-h-0 flex-1 flex-col">
                <DesktopResourcesPanel
                  project={viewerBundle.data?.project ?? null}
                  sourceRevision={viewerBundle.data?.sourceRevision ?? summary.project.sourceRevision}
                  loading={viewerBundle.isFetching && !viewerBundle.data}
                  revealLabel={revealLabel}
                  changedPackages={changedPkgSet}
                  readAssetBytes={viewerBundle.data?.readAssetBytes}
                  onImportSlices={(pkgId) => {
                    setSliceTargetPkgId(pkgId ?? rendered?.packageId ?? summary.packages[0]?.id)
                    sliceInputRef.current?.click()
                  }}
                  onImportMedia={(pkgId) => {
                    const targetPackageId = pkgId ?? rendered?.packageId ?? summary.packages[0]?.id
                    if (!targetPackageId) return
                    void (async () => {
                      const picked = await desktop.pickMediaFiles()
                      if (!picked || picked.length === 0) return
                      setBusyAction("importing-media")
                      try {
                        const result = await desktop.importMediaFiles({
                          sessionId: summary.session.sessionId,
                          expectedRevision: summary.session.revision,
                          packageId: targetPackageId,
                          filePaths: picked,
                        })
                        if (result.summary) onSummaryChange(result.summary)
                        if (result.imported.length > 0 && result.errors.length === 0) {
                          const detail = result.imported.slice(0, 3).map((item) => `${item.name} (${item.detail})`).join("、")
                          setStatusNotice(`已导入 ${result.imported.length} 项媒体资源到草稿：${detail}${result.imported.length > 3 ? "…" : ""}`)
                        } else if (result.imported.length > 0) {
                          setStatusNotice(`已导入 ${result.imported.length} 项媒体，另有 ${result.errors.length} 项失败：${result.errors[0]?.message ?? ""}`)
                        } else {
                          setStatusNotice(`媒体导入失败：${result.errors[0]?.message ?? "未识别到可导入的媒体文件。"}`)
                        }
                      } catch (error) {
                        setStatusNotice(`媒体导入异常：${error instanceof Error ? error.message : String(error)}`)
                      } finally {
                        setBusyAction("")
                      }
                    })()
                  }}
                  onRevealPackage={(pkgId) => void handleRevealResource(pkgId)}
                  onRevealPackageXml={(pkgId) => void handleRevealResource(pkgId, undefined, undefined, { preferPackageXml: true })}
                  onRevealResource={(pkgId, resId, resName) => void handleRevealResource(pkgId, resId, resName)}
                  onOpenResourceFile={(pkgId, resId, resName) => void handleOpenLocalResource(pkgId, resId, resName)}
                  onCopyText={copyToClipboard}
                  onCopyResourceDiskPath={(pkgId, resId) => void handleCopyResourceDiskPath(pkgId, resId)}
                  onAskAiAboutResource={(info) => {
                    setRightTab("chat")
                    setInjectedPrompt({
                      id: `res_${Date.now()}`,
                      text: `关于本地资源 ${info.packageName}/${info.displayPath}（${info.resourceKind}，${info.fairyUrl}）：`,
                    })
                    setStatusNotice(`已将资源 ${info.resourceName} 信息带入右侧 AI 对话框。`)
                  }}
                />
              </div>

              {/* Tab Panel: Layers */}
              <div role="tabpanel" aria-labelledby="studio-tab-layers" hidden={leftTab !== "layers"} className="flex min-h-0 flex-1 flex-col">
                <div className="flex shrink-0 items-center gap-1.5 border-b p-2">
                  <label className="relative min-w-0 flex-1">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                    <input
                      value={layerFilter}
                      onChange={(event) => setLayerFilter(event.target.value)}
                      placeholder="搜索图层名、ID 或类型…"
                      aria-label="搜索图层节点"
                      className="h-8 w-full rounded-md border bg-background pl-8 pr-6 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                    {layerFilter ? (
                      <button
                        type="button"
                        aria-label="清空图层搜索"
                        onClick={() => setLayerFilter("")}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                      >
                        <X className="size-3" />
                      </button>
                    ) : null}
                  </label>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-8 shrink-0"
                    title="展开全部图层"
                    aria-label="展开全部图层"
                    disabled={!rendered?.objectTree}
                    onClick={() => setLayerExpandSignal((prev) => ({ mode: "expand-all", seq: prev.seq + 1 }))}
                  >
                    <ChevronsUpDown className="size-3.5" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-8 shrink-0"
                    title="折叠全部图层"
                    aria-label="折叠全部图层"
                    disabled={!rendered?.objectTree}
                    onClick={() => setLayerExpandSignal((prev) => ({ mode: "collapse-all", seq: prev.seq + 1 }))}
                  >
                    <ChevronsDownUp className="size-3.5" />
                  </Button>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto p-2">
                {rendered?.objectTree ? (
                  filteredLayerTree ? (
                  <LayerTreeNode
                    node={filteredLayerTree}
                    depth={0}
                    selectedId={selectedNode?.id ?? ""}
                    revealLabel={revealLabel}
                    forceExpand={Boolean(layerFilter.trim())}
                    expandSignal={layerExpandSignal}
                    resolveNodeInfo={(targetPath) =>
                      resolveLayerNodeInfo(viewerBundle.data?.project, rendered.packageId, rendered.componentId, targetPath)
                    }
                    onSelect={(node) => {
                      if (stageMode !== "viewer") {
                        setStatusNotice(`图层「${node.name || node.id}」仅支持在「编辑预览」中选中微调，当前为只读发布验收态。`)
                        return
                      }
                      setBoardMode("single")
                      setCanvasTool("pick")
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
                    onRevealLinked={(pkgId, resId, label) => void handleRevealResource(pkgId, resId, label)}
                    onOpenLinked={(pkgId, resId, label) => void handleOpenLocalResource(pkgId, resId, label)}
                    onJumpToSourceComponent={(pkgId, compId) => jumpToComponentPreview(pkgId, compId)}
                    onToggleVisibility={async (info, targetPath, nodeName) => {
                      if (!info.displayNodeId) return
                      const res = await desktop.patchNode({
                        sessionId: summary.session.sessionId,
                        expectedRevision: latestRevisionRef.current,
                        packageId: info.ownerPackageId,
                        componentId: info.ownerComponentId,
                        displayNodeId: info.displayNodeId,
                        targetPath,
                        patch: { visible: !info.visible },
                      })
                      if (!res.ok) {
                        setStatusNotice(`切换可见性失败：${res.error.message}`)
                        return
                      }
                      latestRevisionRef.current = res.revision
                      if (res.appliedPatch && res.inversePatch) {
                        setEditHistoryState(editHistoryRef.current.push({
                          packageId: info.ownerPackageId,
                          componentId: info.ownerComponentId,
                          displayNodeId: info.displayNodeId,
                          targetPath,
                          nodeName,
                          beforePatch: res.inversePatch,
                          afterPatch: res.appliedPatch,
                        }))
                      }
                      if (res.summary) onSummaryChange(res.summary)
                      if (selectedNode?.id === targetPath && res.node) setInspectedNode(res.node)
                      setStatusNotice(`已${!info.visible ? "显示" : "隐藏"}图层 ${nodeName}`)
                    }}
                    onCopyText={copyToClipboard}
                    onAskAi={(node) => {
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
                      setRightTab("chat")
                      setStatusNotice(`已将图层 ${node.name || node.id} 设为右侧 AI 对话上下文。`)
                    }}
                  />
                  ) : (
                    <div className="p-6 text-center text-xs text-muted-foreground">没有匹配的图层节点</div>
                  )
                ) : (
                  <div className="p-6 text-center text-xs text-muted-foreground">先在左侧选择一个组件即可查看对象树</div>
                )}
                </div>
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
                      {(() => {
                        const duplicateGroups = assetAnalysis.issues.filter((i) => i.kind === "duplicate").length
                        const unusedItems = assetAnalysis.issues.filter((i) => i.kind === "unused").reduce((acc, i) => acc + i.resourceKeys.length, 0)
                        if (duplicateGroups === 0 && unusedItems === 0) return null
                        return (
                          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border bg-muted/20 p-2">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 flex-1 gap-1 px-2 text-[11px]"
                              disabled={Boolean(assetGovBusy) || duplicateGroups === 0}
                              title="先预演统计完全一致的重复资源，确认后在单次草稿事务中重定向引用并合并"
                              onClick={() => void requestAssetGovernance("dedupe")}
                            >
                              <Sparkles className="size-3 text-amber-500" />
                              {assetGovBusy === "dedupe" ? "分析中…" : `合并重复 (${duplicateGroups})`}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 flex-1 gap-1 px-2 text-[11px]"
                              disabled={Boolean(assetGovBusy) || unusedItems === 0}
                              title="先预演核对未导出且零引用的闲置二进制资源（绝不删组件/导出项），确认后在草稿事务中清理"
                              onClick={() => void requestAssetGovernance("prune")}
                            >
                              <Trash2 className="size-3 text-muted-foreground" />
                              {assetGovBusy === "prune" ? "分析中…" : `清理未用 (${unusedItems})`}
                            </Button>
                          </div>
                        )
                      })()}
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
                              {issue.resourceKeys.length > 0 ? (
                                <div className="mt-2 flex flex-wrap gap-1">
                                  {issue.resourceKeys.slice(0, 6).map((resKey) => {
                                    const res = assetResourceByKey.get(resKey)
                                    const chipLabel = res ? `${res.packageName}/${res.name}` : resKey
                                    const fairyUrl = res ? `ui://${res.packageId}${res.resourceId}` : resKey
                                    return (
                                      <ContextMenu key={resKey}>
                                        <ContextMenuTrigger asChild>
                                          <button
                                            type="button"
                                            title={res ? `${chipLabel}（左键${res.kind === "component" ? "预览" : "定位本地文件"}，右击更多）` : resKey}
                                            onClick={() => {
                                              if (!res) return
                                              if (res.kind === "component") jumpToComponentPreview(res.packageId, res.resourceId)
                                              else void handleRevealResource(res.packageId, res.resourceId, res.name)
                                            }}
                                            className="max-w-full truncate rounded border bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-foreground/85 hover:border-foreground/40 hover:bg-accent"
                                          >
                                            {chipLabel}
                                          </button>
                                        </ContextMenuTrigger>
                                        <ContextMenuContent>
                                          <ContextMenuLabel>{chipLabel}</ContextMenuLabel>
                                          {res?.kind === "component" ? (
                                            <ContextMenuItem onSelect={() => jumpToComponentPreview(res.packageId, res.resourceId)}>
                                              <Eye />在画布中预览组件
                                            </ContextMenuItem>
                                          ) : null}
                                          {res ? (
                                            <>
                                              <ContextMenuItem onSelect={() => void handleRevealResource(res.packageId, res.resourceId, res.name)}>
                                                <FolderOpen />{revealLabel}
                                              </ContextMenuItem>
                                              <ContextMenuItem onSelect={() => void handleOpenLocalResource(res.packageId, res.resourceId, res.name)}>
                                                <ExternalLink />用默认应用打开
                                              </ContextMenuItem>
                                              <ContextMenuSeparator />
                                            </>
                                          ) : null}
                                          <ContextMenuItem onSelect={() => copyToClipboard(fairyUrl, "资源 URL")}>
                                            <Copy />复制资源 URL / Key
                                          </ContextMenuItem>
                                        </ContextMenuContent>
                                      </ContextMenu>
                                    )
                                  })}
                                  {issue.resourceKeys.length > 6 ? (
                                    <span className="self-center text-[10px] text-muted-foreground">+{issue.resourceKeys.length - 6}</span>
                                  ) : null}
                                </div>
                              ) : null}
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
                        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-emerald-700 dark:text-emerald-300">未发现断链、冲突或重复资源问题。</div>
                      )}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          </ResizablePanel>

          <ResizableHandle withHandle />

          {/* CENTER STAGE: Unified Viewer / Player / Diff Canvas */}
          <ResizablePanel id="studio-stage" minSize={360} className="min-w-0">
            <div className="flex h-full min-h-0 flex-col bg-stage-backdrop">
              {/* Stage Toolbar */}
              <div
                role="toolbar"
                aria-label="画布工具栏"
                {...({ focusgroup: "toolbar wrap" } as Record<string, string>)}
                className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-card/90 px-3 py-2"
              >
                <div role="group" aria-label="画布视图模式" className="flex items-center rounded-md border bg-background p-0.5">
                  {([
                    { id: "viewer", label: "编辑预览", title: "实时预览未保存草稿，支持选元素微调、批注与多画板" },
                    { id: "player", label: "发布态", title: "发包前只读真包验收台：检验正式 .fui 二进制包、图集与原生运行时表现" },
                    { id: "diff", label: "前后对比", title: "保存与对比视觉基线截图" },
                  ] as const).map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      aria-pressed={stageMode === mode.id}
                      title={mode.title}
                      onClick={() => {
                        setStageMode(mode.id)
                        setSelectedNode(null)
                        setInspectedNode(null)
                      }}
                      className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${stageMode === mode.id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
                    >
                      {mode.label}
                      {mode.id === "player" && latestArtifact ? (
                        <span
                          className={`size-1.5 rounded-full ${publishedAcceptanceMeta?.isStale ? "bg-amber-400" : "bg-emerald-400"}`}
                          aria-hidden="true"
                        />
                      ) : null}
                    </button>
                  ))}
                </div>

                {stageMode !== "diff" ? (
                  <>
                    <span role="separator" aria-orientation="vertical" className="h-5 w-px bg-border" />
                    {stageMode === "viewer" ? (
                      <>
                        {/* Canvas Tool Mode Toggle: Interact / Pick / Pin (Viewer authoring only) */}
                        <div role="group" aria-label="鼠标操作模式" className="flex items-center rounded-md border bg-background p-0.5">
                          <button
                            type="button"
                            aria-pressed={canvasTool === "interact"}
                            onClick={() => {
                              setCanvasTool("interact")
                              setDraftPin(null)
                              setSelectedNode(null)
                              setInspectedNode(null)
                            }}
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
                        <div role="group" aria-label="多画板视图" className="flex items-center rounded-md border bg-background p-0.5">
                          {([
                            { id: "single", label: "单画板" },
                            { id: "states", label: "状态矩阵" },
                            { id: "resolutions", label: "多分辨率" },
                            { id: "locales", label: "多语言" },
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
                                  setSelectedNode(null)
                                  setInspectedNode(null)
                                }
                              }}
                              className={`flex items-center gap-1 rounded px-2 py-1 text-xs font-medium ${boardMode === item.id ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:text-foreground"}`}
                            >
                              {item.id !== "single" ? <LayoutGrid className="size-3" aria-hidden="true" /> : null}
                              {item.label}
                            </button>
                          ))}
                        </div>
                      </>
                    ) : (
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium ${
                          publishedAcceptanceMeta?.isStale
                            ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                            : "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                        }`}
                        title="发布态为只读真包验收台：直接点击画布检验真实 .fui 交互、动效、多语言与自适应；如需修改请切回「编辑预览」"
                      >
                        <ShieldCheck className="size-3.5" aria-hidden="true" />
                        只读验收 · 真包交互
                      </span>
                    )}

                    {boardMode === "single" || stageMode === "player" ? (
                      <>
                        <span role="separator" aria-orientation="vertical" className="h-5 w-px bg-border" />
                        <RenderStateControls rendered={rendered} session={activeSession} onError={(msg) => pushToast({ tone: "error", message: msg, copyText: msg })} compact />
                        <div className="ml-auto flex flex-wrap items-center gap-1.5">
                          {stageMode === "viewer" ? (
                            <Button
                              type="button"
                              variant={craftLintCounts && craftLintCounts.errors > 0 ? "destructive" : "outline"}
                              size="sm"
                              className="h-8 gap-1 px-2 text-xs"
                              title="运行 FairyGUI UI 工艺自动体检（中心轴心、关联布局、九宫格、热区与文本溢出）"
                              onClick={() => setCraftLintOpen(true)}
                            >
                              <ShieldCheck className="size-3.5 text-emerald-500" />
                              <span>工艺体检</span>
                              {craftLintCounts && (craftLintCounts.errors + craftLintCounts.warnings) > 0 ? (
                                <Badge variant="secondary" className="h-4 px-1 text-[10px]">
                                  {craftLintCounts.errors + craftLintCounts.warnings}
                                </Badge>
                              ) : null}
                            </Button>
                          ) : null}
                          <select
                            aria-label="多语言实时预览"
                            value={activeLocale}
                            onChange={(event) => {
                              const val = event.target.value
                              if (val === "__manage__") {
                                setI18nDialogOpen(true)
                                return
                              }
                              void applyLocalePreview(val)
                            }}
                            title="切换真实多语言 strings.xml 预览，或管理/AI 翻译语言包"
                            className={`h-8 max-w-36 rounded-md border px-2 text-xs ${activeLocale ? "border-sky-500/70 bg-sky-500/15 text-sky-800 dark:text-sky-200" : "bg-background"}`}
                          >
                            <option value="">语言：原文</option>
                            {projectLocales.map((loc) => (
                              <option key={loc.locale} value={loc.locale}>
                                {loc.locale} ({loc.coveragePercent}%)
                              </option>
                            ))}
                            <option value="__manage__">⚙ 管理多语言 / 翻译…</option>
                          </select>
                          {projectBranches.length > 0 ? (
                            <select
                              aria-label="FairyGUI UI 分支切换"
                              value={activeBranch}
                              onChange={(event) => setActiveBranch(event.target.value)}
                              title="切换 FairyGUI UI 分支（UIPackage.branch）预览差异资源"
                              className={`h-8 max-w-32 rounded-md border px-2 text-xs ${activeBranch ? "border-violet-500/70 bg-violet-500/15 text-violet-800 dark:text-violet-200" : "bg-background"}`}
                            >
                              <option value="">分支：主干</option>
                              {projectBranches.map((br) => (
                                <option key={br} value={br}>分支：{br}</option>
                              ))}
                            </select>
                          ) : null}
                          <select
                            aria-label="多语言与极端数值压力测试"
                            value={stressMode}
                            disabled={!activeSession || !rendered}
                            onChange={(event) => void applyStressTest(event.target.value as StressTestMode)}
                            title="临时压力测试（不污染工程草稿）"
                            className={`h-8 rounded-md border px-2 text-xs ${stressMode !== "none" ? "border-amber-500/70 bg-amber-500/15 text-amber-800 dark:text-amber-200" : "bg-background"}`}
                          >
                            {STRESS_TEST_OPTIONS.map((opt) => (
                              <option key={opt.id} value={opt.id}>{opt.label}</option>
                            ))}
                          </select>
                          <select
                            aria-label="安全区辅助框"
                            value={safeAreaPreset}
                            onChange={(event) => setSafeAreaPreset(event.target.value as SafeAreaPresetId)}
                            className={`h-8 rounded-md border px-2 text-xs ${safeAreaPreset !== "none" ? "border-sky-500/70 bg-sky-500/15 text-sky-800 dark:text-sky-200" : "bg-background"}`}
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
                            variant={fitMode === "fullscreen" ? "secondary" : "outline"}
                            size="sm"
                            className={`h-8 gap-1 px-2 text-xs ${fitMode === "fullscreen" ? "border-sky-500/70 bg-sky-500/15 text-sky-800 dark:text-sky-200" : ""}`}
                            title={fitMode === "fullscreen" ? "当前为真拉伸模式：根组件随视口尺寸触发 Relations 自适应重排（点击切回等比缩放）" : "当前为等比缩放：点击切至真拉伸模式以测试当前分辨率下的 Relations 自适应"}
                            onClick={() => setFitMode((prev) => (prev === "fullscreen" ? "contain" : "fullscreen"))}
                          >
                            <Maximize2 className="size-3" />
                            {fitMode === "fullscreen" ? "真拉伸" : "等比"}
                          </Button>
                          <Button
                            type="button"
                            variant={stageMuted ? "secondary" : "outline"}
                            size="icon"
                            className={`size-8 ${stageMuted ? "border-amber-500/70 bg-amber-500/15 text-amber-800 dark:text-amber-200" : ""}`}
                            aria-label={stageMuted ? "取消静音画布音效" : "静音画布音效"}
                            title={stageMuted ? "画布交互音效已静音（点击开启按钮音效试听）" : "画布交互音效已开启（点击静音）"}
                            onClick={toggleStageMuted}
                          >
                            {stageMuted ? <VolumeX className="size-3.5" /> : <Volume2 className="size-3.5" />}
                          </Button>
                          {stageMode === "viewer" ? (
                            <>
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
                            </>
                          ) : null}
                          <div className="flex shrink-0 items-center gap-1">
                            <Button type="button" variant="outline" size="icon" className="size-8" aria-label="缩小画布" title={`缩小画布 (${modKey}+-)`} disabled={!activeSession} onClick={() => commitZoomTarget(zoom - 0.15)}>
                              <ZoomOut className="size-3.5" />
                            </Button>
                            <button
                              type="button"
                              disabled={!activeSession}
                              onClick={resetCanvasView}
                              title={`点击重置 100% 缩放并居中画布 (${modKey}+0) · 支持 ${modKey}+滚轮缩放、Space+拖动平移`}
                              className={`h-8 min-w-12 rounded-md border px-1.5 text-center font-mono text-xs transition-colors hover:bg-accent disabled:opacity-50 ${
                                stagePan.panX !== 0 || stagePan.panY !== 0 || Math.abs(zoom - 1) > 0.01
                                  ? "border-sky-500/60 bg-sky-500/15 text-sky-800 dark:text-sky-200"
                                  : "border-transparent text-muted-foreground"
                              }`}
                            >
                              {Math.round(zoom * 100)}%
                            </button>
                            <Button type="button" variant="outline" size="icon" className="size-8" aria-label="放大画布" title={`放大画布 (${modKey}++)`} disabled={!activeSession} onClick={() => commitZoomTarget(zoom + 0.15)}>
                              <ZoomIn className="size-3.5" />
                            </Button>
                          </div>
                          <Button
                            type="button"
                            variant={stageBgMode === "checker" ? "secondary" : "outline"}
                            size="sm"
                            className="h-8 px-2 text-xs"
                            disabled={!activeSession}
                            title="切换画布底色：深灰 → 浅灰 → 透明棋盘格"
                            onClick={cycleStageBackground}
                          >
                            <Grid2x2 className="size-3.5" aria-hidden="true" />
                            {stageBgMode === "dark" ? "深灰" : stageBgMode === "light" ? "浅灰" : "棋盘格"}
                          </Button>
                          <div className="flex items-center">
                            <Button
                              type="button"
                              size="sm"
                              className="h-8 rounded-r-none px-2.5 text-xs"
                              title="截取当前画布并复制到系统剪贴板"
                              disabled={!activeSession || !rendered || Boolean(busyAction)}
                              onClick={() => void captureCanvas("clipboard")}
                            >
                              <Camera className="size-3.5" />复制截图
                            </Button>
                            <Button
                              type="button"
                              size="icon"
                              variant="secondary"
                              className="size-8 rounded-l-none border-l border-border/60"
                              aria-label="另存为 PNG 截图"
                              title="另存为本地 PNG 文件"
                              disabled={!activeSession || !rendered || Boolean(busyAction)}
                              onClick={() => void captureCanvas("save")}
                            >
                              <Download className="size-3.5" />
                            </Button>
                          </div>
                        </div>
                      </>
                    ) : null}
                  </>
                ) : null}
              </div>

              {/* Stage Main Viewport */}
              <div ref={stageViewportRef} className="relative min-h-0 flex-1 overflow-auto">
                {stageMode === "viewer" && boardMode !== "single" ? (
                  <DesktopBoardView
                    mode={boardMode}
                    loading={boardLoading}
                    error={boardError}
                    artboards={boardArtboards}
                    catalogPackages={viewerBundle.data?.catalog.packages ?? []}
                    stateControllers={stateBoardControllers.map((ctrl) => ({ name: ctrl.name, pageCount: ctrl.pages.length }))}
                    selectedStateControllerName={effectiveStateController?.name ?? ""}
                    onSelectStateController={(name) => setStateBoardControllerName(name)}
                    resolutionFitMode={resBoardFitMode}
                    onChangeResolutionFitMode={(nextFit) => setResBoardFitMode(nextFit)}
                    onOpenLocalizationManager={() => setI18nDialogOpen(true)}
                    onFixBoardOverflows={(boardsWithOverflow) => {
                      const comp = rendered ?? lastRenderedComponent
                      const label = comp ? `${comp.packageName}/${comp.componentName}` : "当前组件"
                      const lines = boardsWithOverflow.map((b) => {
                        const details = (b.overflows ?? [])
                          .slice(0, 6)
                          .map((o) => `「${o.name}」("${o.text.slice(0, 16)}" 盒 ${o.width}×${o.height}, 实测 ${o.textWidth}×${o.textHeight})`)
                          .join("；")
                        return `- 画板【${b.label}】(${b.width}×${b.height}): ${details}`
                      })
                      setRightTab("chat")
                      setInjectedPrompt({
                        id: `board_overflow_${Date.now()}`,
                        text: `在多画板对比「${label}」时发现以下文本溢出问题，请综合调整文本框宽度、autoSize=Shrink 或 Relations 布局（保持原有视觉风格和稳定 ID），修复后刷新预览验证：\n${lines.join("\n")}`,
                      })
                      setStatusNotice("已将多画板溢出诊断清单带入右侧 AI 对话框。")
                    }}
                    freeItems={freeBoardItems}
                    onAddFreeItem={(target, position) => addComponentToFreeBoard(target, position)}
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
                      if (board.fitMode) setFitMode(board.fitMode)
                      if (board.locale !== undefined) void applyLocalePreview(board.locale)
                      setBoardMode("single")
                    }}
                  />
                ) : stageMode === "viewer" ? (
                  <div className={`relative flex size-full items-center justify-center ${fixedStageFrame ? "p-6" : ""}`}>
                    <div
                      className={`relative overflow-hidden bg-stage-frame ${fixedStageFrame ? "rounded-lg border border-border shadow-2xl" : "size-full"}`}
                      style={fixedStageFrame ? { width: fixedStageFrame.width, height: fixedStageFrame.height } : undefined}
                    >
                      <iframe
                        key={`${summary.project.projectId}:${viewerReconnectSeq}`}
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
                        generatedAsset={inspectedGeneratedAsset}
                        imageGenEnabled={imageGenEnabled}
                        regeneratingImage={regeneratingImage}
                        onPatch={handlePatchInspectedNode}
                        onRegenerateImage={handleRegenerateInspectedImage}
                        onOpenImageGenSettings={() => onOpenSettings("image-gen")}
                        onAskAi={() => setRightTab("chat")}
                        onClose={() => {
                          setInspectedNode(null)
                          setSelectedNode(null)
                        }}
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
                      {(!viewerSession && !viewerError && (viewerBundle.isFetching || viewerBundle.data)) ? (
                        <div className="absolute inset-0 grid place-items-center bg-background/80 backdrop-blur-xs">
                          <ViewerLoading message={!viewerBundle.data || viewerBundle.isPlaceholderData ? "读取工程会话模型…" : "启动 LayaAir 3.4.4 画布…"} />
                        </div>
                      ) : null}
                      {(viewerSession && !viewerError && (viewerHotSwapping || viewerBundle.isFetching)) ? (
                        <div className="pointer-events-none absolute left-3 top-3 z-20 flex items-center gap-1.5 rounded-md border border-border bg-card/85 px-2 py-1 text-[10px] text-muted-foreground shadow backdrop-blur">
                          <RefreshCw className="size-3 animate-spin text-sky-400" aria-hidden="true" />
                          <span>同步画布…</span>
                        </div>
                      ) : null}
                      {viewerError ? (
                        <div role="alert" className="absolute inset-0 grid place-items-center bg-background/90 p-6 text-center">
                          <div className="max-w-md space-y-3">
                            <ServerCog className="mx-auto size-8 text-destructive" aria-hidden="true" />
                            <p className="text-sm font-medium">编辑预览已停止</p>
                            <p className="text-xs text-muted-foreground">{viewerError}</p>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                setViewerError("")
                                viewerRecoveryStateRef.current.sameRevisionColdBootFailures = 0
                                viewerRecoveryStateRef.current.sameRevisionFailures = 0
                                void (async () => {
                                  const currentSummary = summaryRef.current
                                  const fresh = await desktop.getProjectSummary(currentSummary.project.projectId).catch(() => null)
                                  if (fresh) {
                                    if (fresh.project.sourceRevision !== currentSummary.project.sourceRevision) {
                                      onSummaryChange(fresh)
                                    } else {
                                      await viewerBundle.refetch().catch(() => undefined)
                                    }
                                    setViewerReconnectSeq((seq) => seq + 1)
                                    return
                                  }
                                  const reopened = await desktop.openProject(currentSummary.session.canonicalProjectPath).catch(() => null)
                                  if (reopened) {
                                    onSummaryChange(reopened)
                                    setViewerReconnectSeq((seq) => seq + 1)
                                    return
                                  }
                                  setViewerError("工程会话已关闭，无法重新连接，请返回首页重新打开工程。")
                                })()
                              }}
                            >
                              重新连接
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : stageMode === "player" ? (
                  <div className="flex size-full flex-col">
                    {latestArtifact && publishedAcceptanceMeta ? (
                      <div
                        className={`flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-xs ${
                          publishedAcceptanceMeta.isStale
                            ? "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200"
                            : "border-emerald-500/25 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200"
                        }`}
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          {publishedAcceptanceMeta.isStale ? (
                            <>
                              <TriangleAlert className="size-3.5 shrink-0 text-amber-500" aria-hidden="true" />
                              <span className="font-medium">
                                旧版发布快照（{latestArtifact.name}
                                {publishedAcceptanceMeta.publishedRevision !== null ? ` · r${publishedAcceptanceMeta.publishedRevision}` : ""}）
                              </span>
                              <span className="text-[11px] opacity-85">
                                {summary.session.dirty
                                  ? "当前存在未保存草稿，未同步至本验收包"
                                  : `磁盘已更新至 r${summary.session.revision}，建议重新发布验收`}
                              </span>
                            </>
                          ) : (
                            <>
                              <CheckCircle2 className="size-3.5 shrink-0 text-emerald-500" aria-hidden="true" />
                              <span className="font-medium">
                                真包只读验收 · {latestArtifact.name}
                                {publishedAcceptanceMeta.publishedRevision !== null ? ` (r${publishedAcceptanceMeta.publishedRevision})` : ""}
                              </span>
                              {publishedAcceptanceMeta.manifest ? (
                                <span className="rounded bg-background/70 px-1.5 py-0.5 font-mono text-[11px] text-foreground/85">
                                  {publishedAcceptanceMeta.packageCount} 包 · {publishedAcceptanceMeta.componentCount} 组件 · {publishedAcceptanceMeta.atlasFiles.length} 张图集 · {formatByteSize(publishedAcceptanceMeta.totalBytes)}
                                </span>
                              ) : null}
                            </>
                          )}
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          {publishedAcceptanceMeta.manifest ? (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-6 px-2 text-[11px]"
                                popoverTarget={artifactFilesPopoverId}
                              >
                                <Package className="size-3" />产物明细 ({publishedAcceptanceMeta.files.length})
                              </Button>
                              <div
                                id={artifactFilesPopoverId}
                                popover="auto"
                                className="maker-anchored-popover w-80 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border bg-popover p-0 text-popover-foreground shadow-2xl"
                              >
                                <div className="flex items-center justify-between border-b bg-muted/40 px-3 py-2 text-xs font-medium">
                                  <span>发布包文件清单（只读）</span>
                                  <span className="font-mono text-[11px] text-muted-foreground">
                                    {formatByteSize(publishedAcceptanceMeta.totalBytes)}
                                  </span>
                                </div>
                                <div className="max-h-72 overflow-y-auto p-2 text-[11px]">
                                  <ul className="space-y-1">
                                    {publishedAcceptanceMeta.files.map((file) => (
                                      <li key={file.path} className="flex items-center justify-between gap-2 rounded px-1.5 py-1 hover:bg-accent/60">
                                        <span className="truncate font-mono text-foreground" title={file.path}>{file.path}</span>
                                        <span className="shrink-0 font-mono text-muted-foreground">{formatByteSize(file.size)}</span>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              </div>
                            </>
                          ) : null}
                          {publishedAcceptanceMeta.isStale ? (
                            <Button
                              type="button"
                              size="sm"
                              className="h-6 px-2 text-[11px]"
                              onClick={() => void (summary.session.dirty ? handleSave(true) : handlePublishOnly())}
                              disabled={Boolean(busyAction)}
                            >
                              <RefreshCw className="size-3" />
                              {summary.session.dirty ? "保存并重新发布" : "重新发布验收"}
                            </Button>
                          ) : (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-6 px-2 text-[11px]"
                                onClick={() => setStageMode("diff")}
                              >
                                前后对比
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                className="h-6 px-2 text-[11px]"
                                onClick={() => setExportOpen(true)}
                              >
                                <Upload className="size-3" />导出 .fui
                              </Button>
                            </>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-6 px-2 text-[11px]"
                            onClick={() => setStageMode("viewer")}
                          >
                            <ArrowLeft className="size-3" />返回编辑
                          </Button>
                        </div>
                      </div>
                    ) : null}
                    {latestArtifact ? (
                      <div className={`relative flex min-h-0 flex-1 items-center justify-center ${fixedStageFrame ? "p-6" : ""}`}>
                        <div
                          className={`relative overflow-hidden bg-stage-frame ${fixedStageFrame ? "rounded-lg border border-border shadow-2xl" : "size-full"}`}
                          style={fixedStageFrame ? { width: fixedStageFrame.width, height: fixedStageFrame.height } : undefined}
                        >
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
                      <LazyVisualBaselinesPage desktopContext={visualBaselinesDesktopContext} />
                    </Suspense>
                  </div>
                )}
              </div>

              {/* Bottom Status Strip */}
              <footer className="flex h-8 shrink-0 items-center justify-between gap-4 border-t bg-card/80 px-3 text-[11px] text-muted-foreground">
                <div className="flex items-center gap-3 truncate">
                  <span>{stageMode === "player" ? "来源：原生发布态 Player" : stageMode === "diff" ? "来源：视觉基线对比" : "来源：工程编辑预览 Viewer"}</span>
                  {rendered ? <span>{rendered.packageName}/{rendered.componentName} · {rendered.width}×{rendered.height}</span> : null}
                  {fixedStageFrame ? (
                    <span className="font-mono text-sky-700 dark:text-sky-300/90">
                      画幅 {resolution.width}×{resolution.height} ({Math.round(fixedStageFrame.fitScale * 100)}%)
                    </span>
                  ) : null}
                  {activeBroker ? <span>Semantic {activeBroker.semanticStateVersion} · View {activeBroker.viewStateVersion}</span> : null}
                </div>
                <p role="status" className="truncate text-foreground/80">{statusNotice}</p>
              </footer>
            </div>
          </ResizablePanel>

          <ResizableHandle withHandle />

          {/* RIGHT PANE: Built-in AI Collaboration Chat + External Approvals & Activity */}
          <ResizablePanel
            id="studio-right"
            panelRef={rightPanelRef}
            defaultSize={380}
            minSize={350}
            maxSize={460}
            groupResizeBehavior="preserve-pixel-size"
            collapsible
            collapsedSize={0}
            onResize={(panelSize) => setRightCollapsed(panelSize.asPercentage === 0)}
            className="min-w-0 bg-sidebar"
          >
            <div
              className="flex h-full min-h-0 flex-col border-l"
              onDragOver={(event) => {
                if (Array.from(event.dataTransfer.items).some((item) => item.kind === "file")) {
                  event.preventDefault()
                }
              }}
              onDrop={(event) => {
                const dropped = Array.from(event.dataTransfer.files)
                if (dropped.some((file) => /\.(psd|fig)$/i.test(file.name))) {
                  event.preventDefault()
                  void handleFilesForSliceImport(dropped)
                }
              }}
            >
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
                  handoffRef={activeHandoffRef}
                  onClearHandoff={() => setActiveHandoffRef(null)}
                  onPickDesignSource={() => void openDesignSourcePicker()}
                  onSubmitFigmaUrl={(url) => setHandoffSource({ kind: "url", url })}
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
                  onStreamingChange={onAiStreamingChange}
                  onJumpToComponent={(target) => {
                    if (target.mode === "player" && target.artifactId) {
                      if (stageMode === "player" && latestArtifact?.artifactId === target.artifactId && playerSessionRef.current) {
                        void playerSessionRef.current.render(target.packageId, target.componentId).catch(() => undefined)
                        return
                      }
                      pendingRenderTargetRef.current = { packageId: target.packageId, componentId: target.componentId }
                      void getArtifact(target.artifactId).then(({ artifact }) => {
                        setLatestArtifact({ artifactId: artifact.artifactId, name: artifact.name, playerUrl: artifact.playerUrl, digest: artifact.digest })
                        setStageMode("player")
                      }).catch(() => undefined)
                      return
                    }
                    jumpToComponentPreview(target.packageId, target.componentId, { forceViewer: true })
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
                          <p className="font-medium text-amber-800 dark:text-amber-200">{req.operation} · rev {req.revision}</p>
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
      <CraftLintDialog
        open={craftLintOpen}
        onClose={() => setCraftLintOpen(false)}
        summary={summary}
        currentComponent={rendered ? {
          packageId: rendered.packageId,
          packageName: rendered.packageName,
          componentId: rendered.componentId,
          componentName: rendered.componentName,
        } : lastRenderedComponent ? {
          packageId: lastRenderedComponent.packageId,
          packageName: lastRenderedComponent.packageName,
          componentId: lastRenderedComponent.componentId,
          componentName: lastRenderedComponent.componentName,
        } : null}
        onLocateIssue={(issue) => {
          pendingRenderTargetRef.current = { packageId: issue.packageId, componentId: issue.componentId }
          setBoardMode("single")
          setStageMode("viewer")
          if (issue.nodeId) {
            setCanvasTool("pick")
            setSelectedNode({ id: `/${issue.packageId}/${issue.componentId}/${issue.nodeId}`, name: issue.nodeName || issue.nodeId, type: "GObject" })
          }
        }}
        onSendFixPrompt={(prompt) => {
          setRightTab("chat")
          setInjectedPrompt({ id: `craft_lint_${Date.now()}`, text: prompt })
          setStatusNotice("已将 UI 工艺体检修复清单带入右侧 AI 对话框。")
        }}
        onReportUpdated={(report) => {
          setCraftLintCounts({ errors: report.summary.errorCount, warnings: report.summary.warningCount })
        }}
      />
      <LocalizationManagerDialog
        open={i18nDialogOpen}
        onClose={() => setI18nDialogOpen(false)}
        summary={summary}
        activeLocale={activeLocale}
        onPreviewLocale={(localeCode) => void applyLocalePreview(localeCode)}
        onOpenLocaleMatrix={() => {
          setStageMode("viewer")
          setBoardMode("locales")
        }}
        onSendTranslatePrompt={(prompt) => {
          setRightTab("chat")
          setInjectedPrompt({ id: `i18n_${Date.now()}`, text: prompt })
          setStatusNotice("已将多语言翻译任务带入右侧 AI 对话框。")
        }}
        onLocalesChanged={() => void refreshProjectLocales()}
      />
      <GameExportDialog
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        summary={summary}
        onSaveBeforeExport={() => performSaveProject(false)}
        onExported={(exported) => {
          pushToast({
            tone: "success",
            message: `已导出 ${exported.exportedPackages.length} 个包（${exported.files.length} 个资源文件${exported.codeFiles ? ` + ${exported.codeFiles.length} 个绑定代码` : ""}）`,
            detail: exported.codeOutputDir ? `${exported.outputDir} · 代码：${exported.codeOutputDir}` : exported.outputDir,
            actionLabel: "打开导出目录",
            onAction: () => void desktop.openInFolder(exported.outputDir),
          })
          void desktop.getProjectSummary(summary.project.projectId).then((fresh) => {
            if (fresh) onSummaryChange(fresh)
          })
        }}
      />
      <DesignHandoffDrawer
        open={Boolean(handoffSource)}
        source={handoffSource}
        onClose={() => setHandoffSource(null)}
        onExtracted={handleDesignHandoffExtracted}
        onOpenSettings={onOpenSettings}
        onSwitchToFile={() => void openDesignSourcePicker()}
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
      <ConfirmDialog
        open={Boolean(assetGovConfirm)}
        title={assetGovConfirm?.kind === "dedupe" ? "确认在草稿事务中合并重复资源？" : "确认在草稿事务中清理未使用资源？"}
        description={
          assetGovConfirm?.kind === "dedupe"
            ? `将把 ${assetGovConfirm.mergedCount} 个字节完全一致的重复副本合并到主资源，安全重定向 ${assetGovConfirm.retargetedReferenceCount} 条引用，预计节省 ${(assetGovConfirm.savedBytes / 1024).toFixed(1)} KB。${assetGovConfirm.skippedCount > 0 ? `（另有 ${assetGovConfirm.skippedCount} 个导出项或九宫格不一致项已自动跳过保留）` : ""}`
            : assetGovConfirm?.kind === "prune"
              ? `将移除 ${assetGovConfirm.removedCount} 个未导出且经双重引用核验为零引用的闲置二进制资源，预计释放 ${(assetGovConfirm.savedBytes / 1024).toFixed(1)} KB。`
              : ""
        }
        detail="所有改动仅作为单次原子事务写入当前未保存草稿，不会直接修改磁盘文件；确认无误后再保存，也可随时回退草稿。"
        confirmLabel={assetGovConfirm?.kind === "dedupe" ? "确认合并到草稿" : "确认清理到草稿"}
        confirmVariant="default"
        busy={Boolean(assetGovBusy)}
        onCancel={() => setAssetGovConfirm(null)}
        onConfirm={executeAssetGovernance}
      />
      <ConfirmDialog
        open={confirmDiscardOpen}
        title="确认丢弃全部未保存草稿？"
        description={`将彻底清除当前未保存改动${summary.changedPackages.length > 0 ? `（涉及 ${summary.changedPackages.join("、")} 等 ${summary.changedPackages.length} 个包）` : ""}，并从磁盘重新载入工程。`}
        detail="此操作无法撤销，未保存的微调、切图入库和 AI 草稿修改都会被还原。"
        confirmLabel="确认丢弃草稿"
        confirmVariant="destructive"
        busy={busyAction === "discard"}
        onCancel={() => setConfirmDiscardOpen(false)}
        onConfirm={async () => {
          await handleDiscard()
          setConfirmDiscardOpen(false)
        }}
      />
      <ConfirmDialog
        open={Boolean(pendingLeaveAction)}
        title={pendingLeaveAction === "create" ? "新建工程前存在未保存状态" : "返回启动页前存在未保存状态"}
        description={
          summary.session.dirty
            ? `工程「${summary.project.name}」还有未保存到磁盘的草稿改动${aiStreaming ? "，且 AI 任务仍在运行" : ""}。`
            : "内置 AI 助手仍在执行当前修改任务，现在离开会中断界面预览联动。"
        }
        detail="你可以先将当前草稿写入磁盘后再继续，或暂不保存直接切换（草稿在应用关闭前仍暂存于当前后端会话）。"
        confirmLabel={summary.session.dirty ? "保存并继续" : "继续"}
        confirmVariant="default"
        secondaryLabel={summary.session.dirty ? "暂不保存继续" : undefined}
        secondaryVariant="outline"
        busy={busyAction === "save"}
        onCancel={() => setPendingLeaveAction(null)}
        onSecondary={pendingLeaveAction ? () => executePendingLeaveAction(pendingLeaveAction) : undefined}
        onConfirm={async () => {
          if (!pendingLeaveAction) return
          const action = pendingLeaveAction
          if (summary.session.dirty) {
            const saved = await handleSave(false)
            if (!saved) return
          }
          executePendingLeaveAction(action)
        }}
      />
      <QuickJumpDialog
        open={quickJumpOpen}
        onClose={() => setQuickJumpOpen(false)}
        packages={viewerBundle.data?.catalog.packages ?? []}
        componentMetaMap={componentMetaMap}
        activeComponentKey={rendered ? `${rendered.packageId}:${rendered.componentId}` : ""}
        actions={quickJumpActions}
        onSelectComponent={(pkgId, compId) => jumpToComponentPreview(pkgId, compId)}
        onAddComponentToFreeBoard={addComponentToFreeBoard}
      />
      <ShortcutsHelpDialog
        open={shortcutsHelpOpen}
        onClose={() => setShortcutsHelpOpen(false)}
        isMac={isMac}
      />
      <ToastViewport toasts={toasts} onDismiss={dismissToast} />
    </>
  )
}

function filterLayerTree(
  node: ViewerRendered["objectTree"],
  rawQuery: string,
): ViewerRendered["objectTree"] | null {
  const query = rawQuery.trim().toLowerCase()
  if (!query) return node
  const haystack = `${node.name || ""} ${node.id} ${node.type}`.toLowerCase()
  const filteredChildren = (node.children ?? [])
    .map((child) => filterLayerTree(child, query))
    .filter((child): child is ViewerRendered["objectTree"] => child !== null)
  if (haystack.includes(query) || filteredChildren.length > 0) {
    return { ...node, children: filteredChildren }
  }
  return null
}

function LayerTreeNode({
  node,
  depth,
  selectedId,
  revealLabel,
  forceExpand,
  expandSignal,
  resolveNodeInfo,
  onSelect,
  onRevealLinked,
  onOpenLinked,
  onJumpToSourceComponent,
  onToggleVisibility,
  onCopyText,
  onAskAi,
}: {
  node: ViewerRendered["objectTree"]
  depth: number
  selectedId: string
  revealLabel: string
  forceExpand: boolean
  expandSignal: { mode: "default" | "expand-all" | "collapse-all"; seq: number }
  resolveNodeInfo: (targetPath: string) => LayerNodeResolvedInfo | null
  onSelect: (node: { id: string; name: string; type: string }) => void
  onRevealLinked: (packageId: string, resourceId: string, label: string) => void
  onOpenLinked: (packageId: string, resourceId: string, label: string) => void
  onJumpToSourceComponent: (packageId: string, componentId: string) => void
  onToggleVisibility: (info: LayerNodeResolvedInfo, targetPath: string, nodeName: string) => Promise<void>
  onCopyText: (value: string, label: string) => void
  onAskAi: (node: { id: string; name: string; type: string }) => void
}) {
  const [expanded, setExpanded] = useState(depth < 2)
  useEffect(() => {
    if (expandSignal.seq === 0) return
    if (expandSignal.mode === "expand-all") setExpanded(true)
    else if (expandSignal.mode === "collapse-all") setExpanded(depth === 0)
  }, [expandSignal.seq, expandSignal.mode, depth])

  const isExpanded = forceExpand || expanded
  const hasChildren = Boolean(node.children && node.children.length > 0)
  const active = selectedId === node.id
  const info = resolveNodeInfo(node.id)
  const linked = info?.linkedResource ?? null
  const isHidden = node.visible === false

  return (
    <div>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            role="button"
            tabIndex={0}
            onClick={() => onSelect({ id: node.id, name: node.name, type: node.type })}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault()
                onSelect({ id: node.id, name: node.name, type: node.type })
              }
            }}
            style={{ paddingLeft: `${depth * 14 + 8}px` }}
            className={`group/layer flex w-full cursor-pointer items-center gap-1 rounded px-2 py-1 text-left text-xs outline-none hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring ${active ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground"} ${isHidden ? "opacity-55" : ""}`}
          >
            {hasChildren ? (
              <span
                onClick={(event) => {
                  event.stopPropagation()
                  setExpanded((prev) => !prev)
                }}
                className="grid size-4 shrink-0 place-items-center"
              >
                {isExpanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
              </span>
            ) : (
              <span className="size-4 shrink-0" />
            )}
            <span className={`truncate ${isHidden ? "line-through decoration-muted-foreground/60" : ""}`}>{node.name || node.id}</span>
            <span className="ml-auto shrink-0 text-[10px] opacity-55">{node.type}</span>
            {info?.displayNodeId ? (
              <button
                type="button"
                aria-label={info.visible ? `隐藏图层 ${node.name || node.id}` : `显示图层 ${node.name || node.id}`}
                title={info.visible ? "隐藏此图层" : "显示此图层"}
                onClick={(event) => {
                  event.stopPropagation()
                  void onToggleVisibility(info, node.id, node.name || node.id)
                }}
                className={`grid size-5 shrink-0 place-items-center rounded transition-opacity hover:bg-background/70 ${isHidden ? "text-amber-400 opacity-100" : "text-muted-foreground opacity-0 group-hover/layer:opacity-100 focus-visible:opacity-100"}`}
              >
                {isHidden ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
              </button>
            ) : isHidden ? (
              <EyeOff className="size-3 shrink-0 text-amber-400/80" aria-hidden="true" />
            ) : null}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuLabel>{node.name || node.id} ({node.type})</ContextMenuLabel>
          {linked?.kind === "component" && info?.displayNodeId ? (
            <ContextMenuItem onSelect={() => onJumpToSourceComponent(linked.packageId, linked.resourceId)}>
              <Eye />预览源组件「{linked.label}」
            </ContextMenuItem>
          ) : null}
          {linked ? (
            <>
              <ContextMenuItem onSelect={() => onRevealLinked(linked.packageId, linked.resourceId, linked.label)}>
                <FolderOpen />{revealLabel}（{linked.kind === "component" ? "源组件" : "关联切图"}）
              </ContextMenuItem>
              <ContextMenuItem onSelect={() => onOpenLinked(linked.packageId, linked.resourceId, linked.label)}>
                <ExternalLink />用默认程序打开关联资源
              </ContextMenuItem>
              <ContextMenuSeparator />
            </>
          ) : null}
          {info?.displayNodeId ? (
            <ContextMenuItem onSelect={() => void onToggleVisibility(info, node.id, node.name || node.id)}>
              {info.visible ? <EyeOff /> : <Eye />}
              {info.visible ? "隐藏此图层" : "显示此图层"}
            </ContextMenuItem>
          ) : null}
          <ContextMenuItem onSelect={() => onCopyText(node.name || node.id, "图层名称")}>
            <Copy />复制图层名称
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => onCopyText(node.id, "节点路径")}>
            <Copy />复制节点路径
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => onAskAi({ id: node.id, name: node.name, type: node.type })}>
            <Bot />@此图层发给 AI
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      {hasChildren && isExpanded ? node.children!.map((child) => (
        <LayerTreeNode
          key={child.id}
          node={child}
          depth={depth + 1}
          selectedId={selectedId}
          revealLabel={revealLabel}
          forceExpand={forceExpand}
          expandSignal={expandSignal}
          resolveNodeInfo={resolveNodeInfo}
          onSelect={onSelect}
          onRevealLinked={onRevealLinked}
          onOpenLinked={onOpenLinked}
          onJumpToSourceComponent={onJumpToSourceComponent}
          onToggleVisibility={onToggleVisibility}
          onCopyText={onCopyText}
          onAskAi={onAskAi}
        />
      )) : null}
    </div>
  )
}
