import { randomUUID } from "node:crypto"
import { access, cp, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import {
  createNodeBackendHostController,
  type BackendRuntime,
  type NodeBackendHostController,
} from "@openfairygui/backend/node"
import {
  Document,
  generateId,
  liftDocumentToUamProject,
  ProjectType,
  type UamDisplayNode,
  type UamDisplayNodePropsUpdate,
  type UamTransactionOperation,
} from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import { ProjectReader } from "@openfairygui/core/project-io"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import { z } from "zod"

import { analyzeProjectAssets, type ProjectAssetAnalysis } from "../asset-analysis"
import { snapshotFileSystem } from "../project-snapshot"
import {
  dedupeDuplicateAssets,
  pruneUnusedAssets,
  type DedupeDuplicateAssetsResult,
  type DedupeSupportedKind,
  type PruneSupportedKind,
  type PruneUnusedAssetsResult,
} from "./asset-governance"
import { assertNotPrivateMakerPath, canonicalPathKey } from "./backend-files"
import {
  getMakerConfigFilePaths,
  readConfigTextWithLegacyFallback,
  writeConfigFileAtomic,
} from "./maker-paths"
import type { DesktopCheckpointService, RollbackRestoredMode } from "./desktop-checkpoints"
import type { GameExportProfile, GameExportResult, GameExportService, GameExportTarget } from "./export-game"
import type { RegisteredProject } from "./host-types"
import { createHostProjectSnapshot } from "./project-snapshot"
import type { ProjectSpecService } from "./project-spec"
import type { createSessionPublisher } from "./publish"
import type { HostSaveGrants } from "./save-grants"
import { applySliceImport, previewSliceImport, type SliceInputFile } from "./slice-import"
import { importBitmapFont } from "./bitmap-font-assets"
import { importMovieClipAsset } from "./movieclip-assets"
import { importSoundAssets } from "./sound-assets"
import { importSpineBundle } from "./spine-assets"

const MAX_RECENT_PROJECTS = 20

const recentProjectSchema = z.object({
  projectPath: z.string().min(1).max(4_096),
  fairyFile: z.string().min(1).max(255),
  name: z.string().min(1).max(200),
  packageCount: z.number().int().nonnegative(),
  lastOpenedAt: z.string(),
})

export type RecentDesktopProject = z.infer<typeof recentProjectSchema>

export type DesktopProjectSummary = {
  project: RegisteredProject
  session: {
    sessionId: string
    canonicalProjectPath: string
    revision: number
    lastSavedRevision: number
    dirty: boolean
    lockHeld: boolean
  }
  packages: Array<{ id: string; name: string; componentCount: number; resourceCount: number }>
  changedPackages: string[]
  changedComponents: string[]
  exportProfile: GameExportProfile | null
  autoSaveEnabled: boolean
}

export type InspectedDisplayNode = {
  editable: boolean
  reason?: string
  targetPath: string
  packageId: string
  componentId: string
  displayNodeId: string
  name: string
  kind: string
  x: number
  y: number
  width: number
  height: number
  visible: boolean
  alpha: number
  text?: string
  textEditable: boolean
  color?: string
  colorEditable: boolean
  scale9?: {
    packageId: string
    resourceId: string
    scaleOption: 0 | 1 | 2
    scale9Grid: [number, number, number, number] | null
  } | null
}

export type PatchDisplayNodeInput = {
  sessionId: string
  expectedRevision: number
  packageId: string
  componentId: string
  displayNodeId: string
  targetPath: string
  patch: {
    x?: number
    y?: number
    width?: number
    height?: number
    visible?: boolean
    alpha?: number
    text?: string
    color?: string | null
    scale9?: {
      enabled: boolean
      grid?: [number, number, number, number] | null
    }
  }
}

export type PatchDisplayNodeResult =
  | {
    ok: true
    summary: DesktopProjectSummary | null
    node: InspectedDisplayNode | null
    revision: number
    appliedPatch?: PatchDisplayNodeInput["patch"]
    inversePatch?: PatchDisplayNodeInput["patch"]
  }
  | { ok: false; error: { code: string; message: string } }

export type ResolvedResourceDiskPath = {
  projectDir: string
  packageId: string
  packageName: string
  packageDir: string
  packageXmlPath: string
  resourceId?: string
  resourceName?: string
  resourceKind?: string
  filePath: string
  existsOnDisk: boolean
  fallbackDir: string
  fallbackDirExists: boolean
}

export type SessionGuardSnapshot = {
  sessionId: string
  canonicalProjectPath: string
  projectName: string
  revision: number
  dirty: boolean
}

export const createProjectEngineTargetSchema = z.enum(["unity", "layabox", "cocos", "unreal", "egret", "pixi"])
export type CreateProjectEngineTarget = z.infer<typeof createProjectEngineTargetSchema>

const SAFE_SEGMENT_PATTERN = /^[^<>:"/\\|?*\x00-\x1f]+$/
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

function validateSafeProjectSegment(raw: string, label: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 64) {
    throw new Error(`${label}长度须为 1–64 个字符。`)
  }
  if (trimmed === "." || trimmed === ".." || trimmed.endsWith(".") || trimmed.endsWith(" ")) {
    throw new Error(`${label}不能为 "." / ".."，也不能以点号结尾。`)
  }
  if (!SAFE_SEGMENT_PATTERN.test(trimmed) || WINDOWS_RESERVED_NAME.test(trimmed)) {
    throw new Error(`${label}包含非法字符或系统保留名称：${trimmed}`)
  }
  return trimmed
}

export const createDesktopProjectInputSchema = z.object({
  parentDir: z.string().trim().min(1).max(4_096),
  name: z.string().trim().min(1).max(64),
  projectType: createProjectEngineTargetSchema.default("unity"),
  initialPackageName: z.string().trim().min(1).max(64).default("Main"),
  initialComponentName: z.string().trim().min(1).max(64).default("MainPanel"),
  includeCommonPackage: z.boolean().default(true),
  designWidth: z.number().int().min(128).max(4096).default(1920),
  designHeight: z.number().int().min(128).max(4096).default(1080),
  seedUiSpec: z.boolean().default(true),
})

export type CreateDesktopProjectInput = z.input<typeof createDesktopProjectInputSchema>

export type DesktopSampleProjectInfo = {
  id: string
  name: string
  folderName: string
  fairyFile: string
  tagline: string
  description: string
  designSize: string
  packageCount: number
  componentCount: number
  highlights: string[]
  psdRelativePath: string | null
  available: boolean
  installedPath: string | null
  alreadyInitialized: boolean
}

export type OpenDesktopSampleProjectInput = {
  sampleId?: string
  targetParentDir?: string
  reset?: boolean
}

type BuiltinSampleProjectCatalogItem = {
  id: string
  name: string
  folderName: string
  fairyFile: string
  tagline: string
  description: string
  designSize: string
  packageCount: number
  componentCount: number
  highlights: string[]
  psdRelativePath: string | null
  uiSpec: {
    commonPackages: string[]
    componentTemplates: string
    paletteAndTypography: string
    layoutRules: string
    forbiddenPatterns: string
    extraNotes: string
  }
}

const BUILTIN_SAMPLE_PROJECTS: readonly BuiltinSampleProjectCatalogItem[] = [
  {
    id: "jelly-match-demo",
    name: "果冻消消乐（官方示例）",
    folderName: "JellyMatchDemo",
    fairyFile: "JellyMatchDemo.fairy",
    tagline: "7 屏完整休闲游戏 UI · 全链路自举标杆工程",
    description:
      "由 FairyGUI Maker 自身完成全链路搭建与原生 Player 验收：覆盖大厅、七日签到、任务成就、商店礼包、排行榜、系统设置与局内战斗 HUD，内置中/英/日三语、en UI Branch、Spine 骨骼、位图字体、音效序列帧与同画风 PSD 设计稿。",
    designSize: "1920×1080",
    packageCount: 7,
    componentCount: 56,
    highlights: [
      "7 包 · 56 组件",
      "中/英/日 + en 分支",
      "Spine / 位图字体 / 音效",
      "附带签到 PSD 设计稿",
    ],
    psdRelativePath: "design_sources/DailySignInPopup.psd",
    uiSpec: {
      commonPackages: ["Common"],
      componentTemplates:
        "按钮（BtnPrimary/BtnSecondary/BtnAmber/BtnClose/BtnFeature/BtnUtility）、弹窗框架、ItemSlot 稀有度格子、VolumeSlider、ToggleSwitch 与 ProgressBar 统一沉淀在 Common 包复用。",
      paletteAndTypography:
        "柔和糖果休闲风：主文字深可可 #3a2515、暖奶油底板 #fff4d9、青绿主行动 #36d921、海蓝次操作 #1eb8f0、芒果金 #ffaa1c、珊瑚红警告 #ff5e3a；数字统计复用 Common/jelly_num 位图字体。",
      layoutRules:
        "设计基准 1920×1080；全屏界面与弹窗均已配置 Relations 居中与四边锚点，请保持居中弹窗 pivot 与安全区留白。",
      forbiddenPatterns:
        "禁止直接覆写正式资产；新生成切图统一归入 /ai_generated/，禁止硬编码跨包重复图标。",
      extraNotes:
        "官方示例工程《果冻消消乐》；支持 i18n/ 目录下的 zh-CN / en-US / ja-JP 多语言预览与 en UI Branch 切换，design_sources/DailySignInPopup.psd 可直接用于体验 Design Hand-off。",
    },
  },
  {
    id: "slacker-squad-demo",
    name: "摸鱼大魔王（竖版放置 RPG）",
    folderName: "SlackerSquadDemo",
    fairyFile: "SlackerSquadDemo.fairy",
    tagline: "9 屏旗舰竖版幽默放置 RPG · 8 包 59 组件 · 五页签可交互总装壳",
    description:
      "由 FairyGUI Maker 100% 自举打造的 750×1334 竖版商业级挂机 RPG 工程：采用「Common → 6 大解耦业务包 → App/GameShell 交互总装壳」三层架构，打开 App/GameShell 即可直接点击底部 5 页签切换天台挂机、武将营、疯狂开宝箱、五人布阵与福利签到，并完整覆盖神器工坊、KPI 摩天楼爬塔、战力榜与茶水间团本、以及含原生 GSlider/Toggle/GComboBox 的系统设置，内置中/英/日三语、Spine 4.1 骨骼、3 套序列帧与 5 种 WAV 音效。",
    designSize: "750×1334",
    packageCount: 8,
    componentCount: 59,
    highlights: [
      "8 包 · 59 组件 · 5 页签可点切屏",
      "中/英/日三语 · 314 条词条",
      "Spine 4.1 / 3 序列帧 / 5 音效",
      "业务分包解耦 · 0 Craft 告警",
    ],
    psdRelativePath: null,
    uiSpec: {
      commonPackages: ["Common"],
      componentTemplates:
        "按钮（BtnPrimary/BtnGreen/BtnBlue/BtnRed/BtnClose/BtnTab/BtnNavTab/BtnSideEvent）、三色进度条（ProgressBarHp/Gold/Blue）、原生滑块与开关（SliderVolume/ToggleSwitch/ComboBoxComic）、Spine 吉祥物（SlackerMascot）、卡片与列表模板（HeroCardSlot/EquipSlot/DialogFrame/SquadSlot/ChestRewardItem/SignInDayCard/PassRowItem/RankRowItem）均统一沉淀在 Common 包复用。",
      paletteAndTypography:
        "粗黑墨线漫画风（#241811 粗描边）：暖羊皮纸底板 #fff6df、卡片暖白 #fffbf0、顶栏深板岩 #192033、摩天楼夜空 #131b2e、主行动明黄 #ffbc1f、升级翠绿 #38c936、蓝按钮 #29a8ff、血条与魔王红 #e62535；暴击伤害、战力与积分统一使用 Common/comic_num 位图字体。",
      layoutRules:
        "设计基准 750×1334（9:16 竖屏）；主战场与摩天楼爬塔已验证 750×1624 全面屏零碰撞自适应，顶部右上角预留微信小程序胶囊安全区（x:555..738, y:0..148），底部主导航预留 Home Indicator 安全区。",
      forbiddenPatterns:
        "禁止在业务包直接跨包引用 Common 图片或 MovieClip，应通过 Common 导出封装组件引用；新切图统一归入 /ai_generated/，禁止重复导图。",
      extraNotes:
        "官方竖版旗舰示例工程《摸鱼大魔王》；采用 Common → 6 大独立业务包 → App/GameShell 总装壳三层架构，打开 App/GameShell 即可点击底部 5 个页签实时切屏并在状态矩阵中一次横铺 5 屏，支持 i18n/ 下的 zh-CN / en-US / ja-JP 三语实时切换。",
    },
  },
] as const

function mapCreateTargetToProjectType(target: CreateProjectEngineTarget): ProjectType {
  switch (target) {
    case "unity": return ProjectType.Unity
    case "layabox": return ProjectType.LayaBox
    case "cocos": return ProjectType.CocosCreator
    case "unreal": return ProjectType.Unreal
    case "egret": return ProjectType.Egret
    case "pixi": return ProjectType.Pixi
  }
}

const samePath = (left: string, right: string) => canonicalPathKey(left) === canonicalPathKey(right)

function isPathInsideDir(rootDir: string, candidatePath: string): boolean {
  const root = path.resolve(rootDir)
  const target = path.resolve(candidatePath)
  const rel = path.relative(
    process.platform === "win32" ? root.toLowerCase() : root,
    process.platform === "win32" ? target.toLowerCase() : target,
  )
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

function resolveSafeProjectPath(canonicalDir: string, ...segments: string[]): string | null {
  const cleaned = segments
    .flatMap((seg) => seg.split(/[\\/]+/))
    .filter((seg) => seg.length > 0 && seg !== ".")
  if (cleaned.some((seg) => seg === "..")) return null
  const candidate = path.resolve(canonicalDir, ...cleaned)
  return isPathInsideDir(canonicalDir, candidate) ? candidate : null
}

async function pathExistsOnDisk(targetPath: string): Promise<boolean> {
  return access(targetPath).then(() => true, () => false)
}

async function resolveProjectDirectoryAndFairy(inputPath: string) {
  const resolved = path.resolve(inputPath)
  const info = await stat(resolved)
  if (info.isFile()) {
    if (!resolved.toLowerCase().endsWith(".fairy")) throw new Error("请选择 .fairy 文件或包含单个 .fairy 工程的文件夹。")
    const dir = await realpath(path.dirname(resolved))
    return { canonicalDir: dir, fairyFile: path.basename(resolved) }
  }
  if (!info.isDirectory()) throw new Error("所选路径既不是文件夹也不是 .fairy 文件。")
  const dir = await realpath(resolved)
  const fairyFiles = (await readdir(dir)).filter((name) => name.toLowerCase().endsWith(".fairy"))
  if (fairyFiles.length === 0) throw new Error("所选文件夹中未找到 .fairy 工程文件。")
  if (fairyFiles.length > 1) throw new Error(`所选文件夹包含多个 .fairy 文件（${fairyFiles.length} 个），请直接选中目标 .fairy 文件或单独子目录。`)
  return { canonicalDir: dir, fairyFile: fairyFiles[0]! }
}

type OutlineSignature = Map<string, string>

function buildOutlineSignature(runtime: OpenFairyGuiBackendRuntime, sessionId: string): {
  packages: Array<{ id: string; name: string; componentCount: number; resourceCount: number }>
  packageSignatures: OutlineSignature
  componentSignatures: OutlineSignature
} | null {
  const state = runtime.readSessionState({ sessionId })
  if (!state.ok) return null
  const packageSignatures: OutlineSignature = new Map()
  const componentSignatures: OutlineSignature = new Map()
  const packages = state.data.project.packages.map((pkg) => {
    let componentCount = 0
    for (const resource of pkg.resources) {
      if (resource.kind === "component") {
        componentCount += 1
        componentSignatures.set(`${pkg.id}:${resource.id}`, JSON.stringify(resource))
      }
    }
    packageSignatures.set(pkg.name, JSON.stringify(pkg))
    return { id: pkg.id, name: pkg.name, componentCount, resourceCount: pkg.resources.length }
  })
  return { packages, packageSignatures, componentSignatures }
}

/**
 * Host-internal desktop project coordinator. Invoked only by Electron Main Process via startMakerHost().desktop;
 * never registered as an MCP tool or unauthenticated HTTP route.
 */
export class DesktopProjectService {
  private readonly recentFile: string
  private readonly legacyRecentFile: string
  private readonly hostController?: NodeBackendHostController
  private recent: RecentDesktopProject[] = []
  private readonly sessionPaths = new Map<string, { canonicalDir: string; fairyFile: string }>()
  private readonly cleanBaselines = new Map<string, { packageSignatures: OutlineSignature; componentSignatures: OutlineSignature }>()

  constructor(private readonly deps: {
    dataDir: string
    runtime: OpenFairyGuiBackendRuntime
    backendRuntime?: BackendRuntime
    projects: Map<string, RegisteredProject>
    assetAnalyses: Map<string, ProjectAssetAnalysis>
    saveGrants: HostSaveGrants
    publisher: ReturnType<typeof createSessionPublisher>
    gameExport: GameExportService
    checkpoints?: DesktopCheckpointService
    projectSpecs?: ProjectSpecService
    sampleProjectsDir?: string
    sampleWorkspaceDir?: string
    authorizeProjectRoot(canonicalDir: string): void
    ensureSessionPreview(sessionId: string, expectedRevision: number, meta?: { name?: string; directoryName?: string; fairyPath?: string }): { ok: true; project: RegisteredProject } | { ok: false; error: { code: string; message: string } }
  }) {
    const paths = getMakerConfigFilePaths(deps.dataDir, "recentProjects")
    this.recentFile = paths.path
    this.legacyRecentFile = paths.legacyPath
    this.hostController = deps.backendRuntime ? createNodeBackendHostController(deps.backendRuntime) : undefined
  }

  async init() {
    try {
      const text = await readConfigTextWithLegacyFallback(this.recentFile, this.legacyRecentFile)
      if (!text) {
        this.recent = []
        return
      }
      const raw = JSON.parse(text)
      const parsed = z.array(recentProjectSchema).safeParse(raw)
      this.recent = parsed.success ? parsed.data.slice(0, MAX_RECENT_PROJECTS) : []
    } catch {
      this.recent = []
    }
  }

  listRecent(): RecentDesktopProject[] {
    return this.recent.map((item) => ({ ...item }))
  }

  private async resolveSampleTemplateDir(sample: BuiltinSampleProjectCatalogItem): Promise<string | null> {
    const candidates = [
      this.deps.sampleProjectsDir ? path.join(this.deps.sampleProjectsDir, sample.id) : null,
      path.resolve(process.cwd(), "examples", sample.id),
    ].filter((item): item is string => Boolean(item))

    for (const candidate of candidates) {
      if (await pathExistsOnDisk(path.join(candidate, sample.fairyFile))) {
        return await realpath(candidate)
      }
    }
    return null
  }

  private resolveDefaultSampleWorkspaceDir(overrideParentDir?: string): string | null {
    const raw = overrideParentDir?.trim() || this.deps.sampleWorkspaceDir?.trim()
    return raw ? path.resolve(raw) : null
  }

  async listSampleProjects(targetParentDir?: string): Promise<DesktopSampleProjectInfo[]> {
    const workspaceDir = this.resolveDefaultSampleWorkspaceDir(targetParentDir)
    const results: DesktopSampleProjectInfo[] = []
    for (const sample of BUILTIN_SAMPLE_PROJECTS) {
      const templateDir = await this.resolveSampleTemplateDir(sample)
      const installedPath = workspaceDir ? path.join(workspaceDir, sample.folderName) : null
      const alreadyInitialized = installedPath
        ? await pathExistsOnDisk(path.join(installedPath, sample.fairyFile))
        : false
      results.push({
        id: sample.id,
        name: sample.name,
        folderName: sample.folderName,
        fairyFile: sample.fairyFile,
        tagline: sample.tagline,
        description: sample.description,
        designSize: sample.designSize,
        packageCount: sample.packageCount,
        componentCount: sample.componentCount,
        highlights: [...sample.highlights],
        psdRelativePath: sample.psdRelativePath,
        available: templateDir !== null,
        installedPath,
        alreadyInitialized,
      })
    }
    return results
  }

  async openSampleProject(input: OpenDesktopSampleProjectInput = {}): Promise<DesktopProjectSummary> {
    const sampleId = (input.sampleId ?? "jelly-match-demo").trim()
    const sample = BUILTIN_SAMPLE_PROJECTS.find((item) => item.id === sampleId)
    if (!sample) {
      throw new Error(`未找到内置示例工程：${sampleId}`)
    }
    const templateDir = await this.resolveSampleTemplateDir(sample)
    if (!templateDir) {
      throw new Error(`当前安装包未附带示例工程模板（${sample.id}），请从 GitHub 仓库 examples/${sample.id} 获取或重新安装完整版。`)
    }
    const parentDir = this.resolveDefaultSampleWorkspaceDir(input.targetParentDir)
    if (!parentDir) {
      throw new Error("未配置示例工程的可写工作目录，请传入 targetParentDir。")
    }
    await mkdir(parentDir, { recursive: true })
    const canonicalParent = await realpath(parentDir)
    const targetDir = path.join(canonicalParent, sample.folderName)
    await assertNotPrivateMakerPath(targetDir, this.deps.dataDir)

    const targetFairyPath = path.join(targetDir, sample.fairyFile)
    const alreadyExists = await pathExistsOnDisk(targetFairyPath)
    if (!alreadyExists || input.reset) {
      if (input.reset && await pathExistsOnDisk(targetDir)) {
        // Close any active backend session targeting this sample directory before resetting its files.
        for (const [existingSessionId, meta] of [...this.sessionPaths.entries()]) {
          if (!samePath(meta.canonicalDir, targetDir)) continue
          this.deps.runtime.closeSession({ sessionId: existingSessionId })
          this.sessionPaths.delete(existingSessionId)
          this.cleanBaselines.delete(existingSessionId)
        }
        await rm(targetDir, { recursive: true, force: true })
      }
      await cp(templateDir, targetDir, { recursive: true, force: true })
    }

    const canonicalTarget = await realpath(targetDir)
    if (this.deps.projectSpecs) {
      const existingSpec = await this.deps.projectSpecs.getSpec(canonicalTarget).catch(() => null)
      const hasCustomSpec = Boolean(existingSpec && (existingSpec.componentTemplates || existingSpec.layoutRules))
      if (!hasCustomSpec || input.reset) {
        await this.deps.projectSpecs.saveSpec({
          projectPath: canonicalTarget,
          enabled: true,
          ...sample.uiSpec,
        })
      }
    }

    return await this.openProject(canonicalTarget)
  }

  async removeRecent(projectPath: string): Promise<RecentDesktopProject[]> {
    this.recent = this.recent.filter((item) => !samePath(item.projectPath, projectPath))
    await this.persistRecent()
    return this.listRecent()
  }

  private async recordRecent(entry: RecentDesktopProject) {
    this.recent = [entry, ...this.recent.filter((item) => !samePath(item.projectPath, entry.projectPath))].slice(0, MAX_RECENT_PROJECTS)
    await this.persistRecent()
  }

  private async persistRecent() {
    await writeConfigFileAtomic(this.recentFile, JSON.stringify(this.recent, null, 2), {
      legacyPath: this.legacyRecentFile,
    })
  }

  getCanonicalPathForSession(sessionId: string): string | null {
    const remembered = this.sessionPaths.get(sessionId)?.canonicalDir
    if (remembered) return remembered
    const snapshot = this.deps.runtime.getSession({ sessionId })
    return snapshot.ok ? snapshot.data.canonicalProjectPath : null
  }

  private computeSummary(project: RegisteredProject, sessionId: string): DesktopProjectSummary {
    const session = this.deps.runtime.getSession({ sessionId })
    if (!session.ok) throw new Error(session.error.message)
    let packages: DesktopProjectSummary["packages"] = []
    const changedPackages: string[] = []
    const changedComponents: string[] = []
    if (this.hostController) {
      const outline = this.deps.runtime.getProjectOutline({ sessionId })
      if (outline.ok) {
        packages = outline.data.packages.map((pkg) => ({
          id: pkg.id,
          name: pkg.name,
          componentCount: pkg.resources.filter((res) => res.kind === "component").length,
          resourceCount: pkg.resources.length,
        }))
      }
      if (session.data.dirty) {
        const dirtySummary = this.hostController.getSessionDirtySummary({ sessionId })
        if (dirtySummary.ok) {
          for (const pkg of dirtySummary.data.changedPackages) {
            if (pkg.change !== "removed") changedPackages.push(pkg.packageName)
          }
          for (const res of dirtySummary.data.changedResources) {
            if (res.kind === "component" && res.change !== "removed") {
              changedComponents.push(`${res.packageId}:${res.resourceId}`)
            }
          }
        }
      }
    } else {
      const current = buildOutlineSignature(this.deps.runtime, sessionId)
      const baseline = this.cleanBaselines.get(sessionId)
      packages = current?.packages ?? []
      if (current && baseline && session.data.dirty) {
        for (const [pkgName, sig] of current.packageSignatures) {
          if (baseline.packageSignatures.get(pkgName) !== sig) changedPackages.push(pkgName)
        }
        for (const [compKey, sig] of current.componentSignatures) {
          if (baseline.componentSignatures.get(compKey) !== sig) changedComponents.push(compKey)
        }
      }
    }
    const canonicalProjectPath = session.data.canonicalProjectPath
    const autoSaveEnabled = this.deps.saveGrants.preauthorized().some((root) => samePath(root, canonicalProjectPath))
    return {
      project,
      session: {
        sessionId: session.data.sessionId,
        canonicalProjectPath,
        revision: session.data.revision,
        lastSavedRevision: session.data.lastSavedRevision,
        dirty: session.data.dirty,
        lockHeld: session.data.lockHeld,
      },
      packages,
      changedPackages,
      changedComponents,
      exportProfile: this.deps.gameExport.getProfile(canonicalProjectPath),
      autoSaveEnabled,
    }
  }

  getProjectSummary(projectId: string): DesktopProjectSummary | null {
    const project = this.deps.projects.get(projectId)
    if (!project?.backendSession) return null
    try {
      return this.computeSummary(project, project.backendSession.sessionId)
    } catch {
      return null
    }
  }

  async createProject(rawInput: CreateDesktopProjectInput): Promise<DesktopProjectSummary> {
    const input = createDesktopProjectInputSchema.parse(rawInput)
    const projectName = validateSafeProjectSegment(input.name, "工程名称")
    const mainPackageName = validateSafeProjectSegment(input.initialPackageName, "初始主包名")
    const strippedInitialComponent = input.initialComponentName.trim().replace(/(?:\.xml)+$/i, "")
    const mainComponentName = validateSafeProjectSegment(
      strippedInitialComponent || input.initialComponentName,
      "初始组件名",
    )

    const parentResolved = path.resolve(input.parentDir)
    let parentInfo
    try {
      parentInfo = await stat(parentResolved)
    } catch {
      throw new Error(`所选存放目录不存在：${parentResolved}`)
    }
    if (!parentInfo.isDirectory()) {
      throw new Error("所选存放路径不是有效的文件夹。")
    }
    const canonicalParent = await realpath(parentResolved)
    const targetDir = path.join(canonicalParent, projectName)
    await assertNotPrivateMakerPath(targetDir, this.deps.dataDir)

    let createdNewDir = false
    try {
      const existingInfo = await stat(targetDir)
      if (!existingInfo.isDirectory()) {
        throw new Error(`目标路径 "${targetDir}" 已存在同名文件，请更换工程名称。`)
      }
      const existingEntries = await readdir(targetDir)
      if (existingEntries.length > 0) {
        throw new Error(`目标文件夹 "${targetDir}" 已存在且不为空，为避免覆盖已有内容请更换工程名称或选择其他目录。`)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
      await mkdir(targetDir, { recursive: false })
      createdNewDir = true
    }

    try {
      const document = new Document()
      document.getRoot().setProjectId(generateId())
      document.getRoot().setProjectType(mapCreateTargetToProjectType(input.projectType))

      const shouldCreateCommon = input.includeCommonPackage && mainPackageName.toLowerCase() !== "common"
      if (shouldCreateCommon) {
        document.createPackage("Common").setId(generateId())
      }

      const mainPkg = document.createPackage(mainPackageName).setId(generateId())
      const mainComp = document
        .createComponent(mainComponentName)
        .setId(generateId())
        .setExported(true)
        .setSize(input.designWidth, input.designHeight)
      mainPkg.addResource(mainComp)

      const fairyPath = path.join(targetDir, `${projectName}.fairy`)
      await new NodeIO().writeProject(document, fairyPath)

      if (input.seedUiSpec && this.deps.projectSpecs) {
        const canonicalTarget = await realpath(targetDir)
        await this.deps.projectSpecs.saveSpec({
          projectPath: canonicalTarget,
          enabled: true,
          commonPackages: shouldCreateCommon ? ["Common"] : [],
          componentTemplates: shouldCreateCommon
            ? "新建的通用按钮、弹窗底框、关闭按钮等高频基础组件建议沉淀至 Common 包并设为导出，便于跨页面复用。"
            : "",
          paletteAndTypography: "",
          layoutRules: `目标设计分辨率：${input.designWidth}×${input.designHeight}；主页面与弹窗请合理配置 Relations 自适应锚点与安全区留白。`,
          forbiddenPatterns: "禁止直接覆盖已有正式美术切图；新建 AI / SVG 占位切图默认归入 /ai_generated/ 目录，便于后续美术同名无损替换。",
          extraNotes: `通过 FairyGUI Maker 桌面端新建（目标引擎：${input.projectType}，初始画布：${mainPackageName}/${mainComponentName}）。`,
        })
      }
    } catch (error) {
      if (createdNewDir) {
        await rm(targetDir, { recursive: true, force: true }).catch(() => undefined)
      }
      throw error
    }

    return await this.openProject(targetDir)
  }

  async openProject(inputPath: string): Promise<DesktopProjectSummary> {
    const { canonicalDir, fairyFile } = await resolveProjectDirectoryAndFairy(inputPath)
    await assertNotPrivateMakerPath(canonicalDir, this.deps.dataDir)
    this.deps.authorizeProjectRoot(canonicalDir)

    // Reuse an already-open session for this exact canonical directory when present.
    let sessionId: string | null = null
    let revision = 0
    for (const [existingId, meta] of this.sessionPaths.entries()) {
      if (!samePath(meta.canonicalDir, canonicalDir)) continue
      const existing = this.deps.runtime.getSession({ sessionId: existingId })
      if (existing.ok && samePath(existing.data.canonicalProjectPath, canonicalDir)) {
        sessionId = existing.data.sessionId
        revision = existing.data.revision
        break
      }
      this.sessionPaths.delete(existingId)
      this.cleanBaselines.delete(existingId)
    }

    if (!sessionId) {
      const opened = await this.deps.runtime.openSession({ projectPath: canonicalDir })
      if (!opened.ok) throw new Error(opened.error.message)
      sessionId = opened.data.sessionId
      revision = opened.data.revision
      this.sessionPaths.set(sessionId, { canonicalDir, fairyFile })
      if (!this.hostController) {
        const baseline = buildOutlineSignature(this.deps.runtime, sessionId)
        if (baseline) this.cleanBaselines.set(sessionId, { packageSignatures: baseline.packageSignatures, componentSignatures: baseline.componentSignatures })
      }
    }

    const projectName = fairyFile.replace(/\.fairy$/i, "")
    const preview = this.deps.ensureSessionPreview(sessionId, revision, {
      name: projectName,
      directoryName: path.basename(canonicalDir),
      fairyPath: fairyFile,
    })
    if (!preview.ok) throw new Error(preview.error.message)

    const summary = this.computeSummary(preview.project, sessionId)
    await this.recordRecent({
      projectPath: canonicalDir,
      fairyFile,
      name: projectName,
      packageCount: summary.packages.length,
      lastOpenedAt: new Date().toISOString(),
    })
    return summary
  }

  async saveProject(input: {
    sessionId: string
    expectedRevision: number
    publish?: boolean
    exportToGame?: boolean
  }) {
    const before = this.deps.runtime.getSession({ sessionId: input.sessionId })
    if (!before.ok) throw new Error(before.error.message)
    const beforeSummary = this.findSummaryBySession(input.sessionId)
    const changedPackagesBeforeSave = beforeSummary?.changedPackages ?? []

    // Desktop owner action: calls runtime.saveSession directly after explicit user click.
    const saved = await this.deps.runtime.saveSession({
      sessionId: input.sessionId,
      expectedRevision: input.expectedRevision,
    })
    if (!saved.ok) throw new Error(saved.error.message)

    if (!this.hostController) {
      const baseline = buildOutlineSignature(this.deps.runtime, input.sessionId)
      if (baseline) {
        this.cleanBaselines.set(input.sessionId, {
          packageSignatures: baseline.packageSignatures,
          componentSignatures: baseline.componentSignatures,
        })
      }
    }

    const preview = this.deps.ensureSessionPreview(input.sessionId, saved.data.revision)
    if (!preview.ok) throw new Error(preview.error.message)

    let artifact: { artifactId: string; name: string; playerUrl: string; digest: string } | null = null
    if (input.publish) {
      const published = await this.deps.publisher.publish({
        sessionId: input.sessionId,
        expectedRevision: saved.data.revision,
      })
      if (!published.ok) throw new Error(published.error.message)
      artifact = {
        artifactId: published.artifact.artifactId,
        name: published.artifact.name,
        playerUrl: published.artifact.playerUrl,
        digest: published.artifact.digest,
      }
    }

    let gameExport: GameExportResult | null = null
    const profile = this.deps.gameExport.getProfile(saved.data.canonicalProjectPath)
    if ((input.exportToGame || profile?.exportOnSave) && profile) {
      gameExport = await this.deps.gameExport.exportSession({
        sessionId: input.sessionId,
        expectedRevision: saved.data.revision,
        outputDir: profile.outputDir,
        targetType: profile.targetType,
        packageNames: changedPackagesBeforeSave.length > 0 ? changedPackagesBeforeSave : undefined,
        ...(profile.generateCode && profile.codeOutputDir ? {
          generateCode: true,
          codeOutputDir: profile.codeOutputDir,
          codeNamespace: profile.codeNamespace,
          codeIgnoreNoname: profile.codeIgnoreNoname,
          codeGetMemberByName: profile.codeGetMemberByName,
        } : {}),
      })
    }

    return {
      summary: this.computeSummary(preview.project, input.sessionId),
      artifact,
      gameExport,
    }
  }

  async discardDraft(sessionId: string): Promise<DesktopProjectSummary> {
    const canonicalDir = this.getCanonicalPathForSession(sessionId)
    if (!canonicalDir) throw new Error("工程会话已失效，无法回退草稿。")

    // Prefer in-place revert via HostController to preserve sessionId and held advisory lock with zero unlock/relock race.
    if (this.hostController) {
      const current = this.deps.runtime.getSession({ sessionId })
      if (!current.ok) throw new Error(current.error.message)
      const reverted = await this.hostController.revertSession({
        sessionId,
        expectedRevision: current.data.revision,
      })
      if (!reverted.ok) throw new Error(reverted.error.message)
      this.deps.checkpoints?.markSessionSaved(sessionId)
      const meta = this.sessionPaths.get(sessionId)
      const projectName = meta?.fairyFile.replace(/\.fairy$/i, "") ?? path.basename(canonicalDir)
      const preview = this.deps.ensureSessionPreview(sessionId, reverted.data.revision, {
        name: projectName,
        directoryName: path.basename(canonicalDir),
        fairyPath: meta?.fairyFile ?? "",
      })
      if (!preview.ok) throw new Error(preview.error.message)
      return this.computeSummary(preview.project, sessionId)
    }

    const closed = await this.deps.runtime.closeSession({ sessionId })
    if (!closed.ok) throw new Error(closed.error.message)
    this.sessionPaths.delete(sessionId)
    this.cleanBaselines.delete(sessionId)
    return await this.openProject(canonicalDir)
  }

  async publishProject(sessionId: string, expectedRevision: number) {
    const published = await this.deps.publisher.publish({ sessionId, expectedRevision })
    if (!published.ok) throw new Error(published.error.message)
    return {
      artifactId: published.artifact.artifactId,
      name: published.artifact.name,
      playerUrl: published.artifact.playerUrl,
      digest: published.artifact.digest,
    }
  }

  async exportToGame(input: {
    sessionId: string
    expectedRevision: number
    outputDir: string
    targetType: GameExportTarget
    onlyChangedPackages?: boolean
    saveProfile?: boolean
    exportOnSave?: boolean
    generateCode?: boolean
    codeOutputDir?: string
    codeNamespace?: string
    codeIgnoreNoname?: boolean
    codeGetMemberByName?: boolean
  }) {
    const canonicalPath = this.getCanonicalPathForSession(input.sessionId)
    if (!canonicalPath) return { ok: false as const, error: { code: "export_session_unavailable", message: "工程会话不可用。" } }
    if (input.saveProfile) {
      await this.deps.gameExport.saveProfile({
        projectPath: canonicalPath,
        outputDir: input.outputDir,
        targetType: input.targetType,
        exportOnSave: input.exportOnSave ?? false,
        generateCode: input.generateCode,
        codeOutputDir: input.codeOutputDir,
        codeNamespace: input.codeNamespace,
        codeIgnoreNoname: input.codeIgnoreNoname,
        codeGetMemberByName: input.codeGetMemberByName,
      })
    }
    const summary = this.findSummaryBySession(input.sessionId)
    const packageNames = input.onlyChangedPackages && summary && summary.changedPackages.length > 0
      ? summary.changedPackages
      : undefined
    return await this.deps.gameExport.exportSession({
      sessionId: input.sessionId,
      expectedRevision: input.expectedRevision,
      outputDir: input.outputDir,
      targetType: input.targetType,
      packageNames,
      generateCode: input.generateCode,
      codeOutputDir: input.codeOutputDir,
      codeNamespace: input.codeNamespace,
      codeIgnoreNoname: input.codeIgnoreNoname,
      codeGetMemberByName: input.codeGetMemberByName,
    })
  }

  async analyzeProject(projectId: string): Promise<ProjectAssetAnalysis> {
    const project = this.deps.projects.get(projectId)
    if (!project?.backendSession) throw new Error("工程会话未打开，无法执行资源体检。")

    // Prefer in-memory session materialization via HostController so unsaved edits and newly imported assets are included.
    if (this.hostController) {
      const materialized = await this.hostController.materializeSessionDocument({
        sessionId: project.backendSession.sessionId,
        expectedRevision: project.backendSession.revision,
        allowDirty: true,
      })
      if (materialized.ok) {
        const uam = liftDocumentToUamProject(materialized.data.document)
        const analysis = await analyzeProjectAssets(uam, {
          projectId: project.projectId,
          sourceRevision: project.sourceRevision,
        })
        this.deps.assetAnalyses.set(project.projectId, analysis)
        return analysis
      }
    }

    const canonicalDir = this.getCanonicalPathForSession(project.backendSession.sessionId)
    if (!canonicalDir) throw new Error("无法解析工程磁盘路径。")
    const snapshot = await createHostProjectSnapshot(canonicalDir)
    const fs = snapshotFileSystem(snapshot.listFiles().map((entry) => entry.path), async (relativePath) => {
      const data = snapshot.readFile(relativePath)
      if (!data) throw new Error(`project_dependency_missing:${relativePath}`)
      return data
    })
    const doc = await new ProjectReader(fs).read(snapshot.fairyPath, { hydrateResourceBytes: true })
    const uam = liftDocumentToUamProject(doc)
    const analysis = await analyzeProjectAssets(uam, {
      projectId: project.projectId,
      sourceRevision: project.sourceRevision,
    })
    this.deps.assetAnalyses.set(project.projectId, analysis)
    return analysis
  }

  async dedupeDuplicateAssets(input: {
    sessionId: string
    expectedRevision?: number
    dryRun?: boolean
    packageIds?: string[]
    preferPackages?: string[]
    kinds?: DedupeSupportedKind[]
    allowExportedDuplicates?: boolean
  }): Promise<DedupeDuplicateAssetsResult & { summary?: DesktopProjectSummary | null }> {
    const result = await dedupeDuplicateAssets({
      runtime: this.deps.runtime,
      backendRuntime: this.deps.backendRuntime,
      ...input,
    })
    if (!result.ok || result.dryRun || result.mergedCount === 0) return result
    const preview = this.deps.ensureSessionPreview(input.sessionId, result.revision)
    return {
      ...result,
      summary: preview.ok ? this.computeSummary(preview.project, input.sessionId) : null,
    }
  }

  async pruneUnusedAssets(input: {
    sessionId: string
    expectedRevision?: number
    dryRun?: boolean
    packageIds?: string[]
    kinds?: PruneSupportedKind[]
  }): Promise<PruneUnusedAssetsResult & { summary?: DesktopProjectSummary | null }> {
    const result = await pruneUnusedAssets({
      runtime: this.deps.runtime,
      backendRuntime: this.deps.backendRuntime,
      ...input,
    })
    if (!result.ok || result.dryRun || result.removedCount === 0) return result
    const preview = this.deps.ensureSessionPreview(input.sessionId, result.revision)
    return {
      ...result,
      summary: preview.ok ? this.computeSummary(preview.project, input.sessionId) : null,
    }
  }

  previewSlices(input: {
    sessionId: string
    expectedRevision: number
    packageId: string
    folderPath?: string
    files: SliceInputFile[]
  }) {
    return previewSliceImport({
      runtime: this.deps.runtime,
      backendRuntime: this.deps.backendRuntime,
      ...input,
    })
  }

  async applySlices(input: {
    sessionId: string
    expectedRevision: number
    packageId: string
    folderPath?: string
    files: SliceInputFile[]
    skipDuplicates?: boolean
    replaceExisting?: boolean
  }) {
    const result = await applySliceImport({
      runtime: this.deps.runtime,
      backendRuntime: this.deps.backendRuntime,
      ...input,
    })
    if (!result.ok) return result
    const preview = this.deps.ensureSessionPreview(input.sessionId, result.revision)
    return {
      ...result,
      summary: preview.ok ? this.computeSummary(preview.project, input.sessionId) : null,
    }
  }

  async importMediaFiles(input: {
    sessionId: string
    expectedRevision: number
    packageId: string
    folderPath?: string
    filePaths: string[]
  }): Promise<{
    ok: boolean
    revision: number
    imported: Array<{ kind: "sound" | "font" | "movieClip" | "spine"; name: string; uiUrl: string; detail: string }>
    errors: Array<{ file: string; message: string }>
    summary: DesktopProjectSummary | null
  }> {
    let currentRevision = input.expectedRevision
    const imported: Array<{ kind: "sound" | "font" | "movieClip" | "spine"; name: string; uiUrl: string; detail: string }> = []
    const errors: Array<{ file: string; message: string }> = []

    const soundPaths: string[] = []
    const fontPaths: string[] = []
    const jtaPaths: string[] = []
    const spinePaths: string[] = []
    const imageSeqPaths: string[] = []

    for (const rawPath of input.filePaths) {
      const lower = rawPath.toLowerCase()
      if (lower.endsWith(".wav") || lower.endsWith(".mp3") || lower.endsWith(".ogg")) {
        soundPaths.push(rawPath)
      } else if (lower.endsWith(".fnt")) {
        fontPaths.push(rawPath)
      } else if (lower.endsWith(".jta")) {
        jtaPaths.push(rawPath)
      } else if (lower.endsWith(".json") || lower.endsWith(".skel") || lower.endsWith(".skel.bytes")) {
        spinePaths.push(rawPath)
      } else if (lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg") || lower.endsWith(".webp")) {
        imageSeqPaths.push(rawPath)
      } else if (!lower.endsWith(".atlas") && !lower.endsWith(".atlas.txt")) {
        errors.push({ file: path.basename(rawPath), message: "不支持的外部媒体文件类型。" })
      }
    }

    if (soundPaths.length > 0) {
      const res = await importSoundAssets({
        runtime: this.deps.runtime,
        sessionId: input.sessionId,
        expectedRevision: currentRevision,
        packageId: input.packageId,
        folderPath: input.folderPath,
        dataDir: this.deps.dataDir,
        items: soundPaths.map((filePath) => ({ filePath })),
      })
      if (res.ok) {
        currentRevision = res.revision
        for (const item of res.results) {
          imported.push({
            kind: "sound",
            name: item.name,
            uiUrl: item.uiUrl,
            detail: item.durationMs ? `${item.format.toUpperCase()} · ${item.durationMs}ms` : item.format.toUpperCase(),
          })
        }
      } else {
        errors.push({ file: soundPaths.map((p) => path.basename(p)).join(", "), message: res.error.message })
      }
    }

    for (const fntPath of fontPaths) {
      const res = await importBitmapFont({
        runtime: this.deps.runtime,
        sessionId: input.sessionId,
        expectedRevision: currentRevision,
        packageId: input.packageId,
        folderPath: input.folderPath,
        fntPath,
        dataDir: this.deps.dataDir,
      })
      if (res.ok) {
        currentRevision = res.revision
        imported.push({
          kind: "font",
          name: res.name,
          uiUrl: res.uiUrl,
          detail: `${res.glyphCount} 字形 · ${res.fontSize}px`,
        })
      } else {
        errors.push({ file: path.basename(fntPath), message: res.error.message })
      }
    }

    for (const jtaPath of jtaPaths) {
      const res = await importMovieClipAsset({
        runtime: this.deps.runtime,
        sessionId: input.sessionId,
        expectedRevision: currentRevision,
        packageId: input.packageId,
        folderPath: input.folderPath,
        jtaPath,
        dataDir: this.deps.dataDir,
      })
      if (res.ok) {
        currentRevision = res.revision
        imported.push({
          kind: "movieClip",
          name: res.name,
          uiUrl: res.uiUrl,
          detail: `${res.frameCount} 帧 · ${res.fps}fps`,
        })
      } else {
        errors.push({ file: path.basename(jtaPath), message: res.error.message })
      }
    }

    for (const skeletonPath of spinePaths) {
      const res = await importSpineBundle({
        runtime: this.deps.runtime,
        sessionId: input.sessionId,
        expectedRevision: currentRevision,
        packageId: input.packageId,
        folderPath: input.folderPath,
        skeletonPath,
        dataDir: this.deps.dataDir,
      })
      if (res.ok) {
        currentRevision = res.revision
        const animInfo = res.animations.length > 0 ? `动画: ${res.animations.slice(0, 3).join("/")}` : `${res.width}×${res.height}`
        imported.push({
          kind: "spine",
          name: res.name,
          uiUrl: res.uiUrl,
          detail: `${res.spineVersion ? `Spine ${res.spineVersion} · ` : ""}${animInfo}`,
        })
      } else {
        errors.push({ file: path.basename(skeletonPath), message: res.error.message })
      }
    }

    // If the user explicitly selected loose frame images (without a `.fnt` / Spine skeleton companion), pack as MovieClip.
    if (imageSeqPaths.length >= 2 && fontPaths.length === 0 && spinePaths.length === 0) {
      const res = await importMovieClipAsset({
        runtime: this.deps.runtime,
        sessionId: input.sessionId,
        expectedRevision: currentRevision,
        packageId: input.packageId,
        folderPath: input.folderPath,
        framePaths: imageSeqPaths,
        dataDir: this.deps.dataDir,
      })
      if (res.ok) {
        currentRevision = res.revision
        imported.push({
          kind: "movieClip",
          name: res.name,
          uiUrl: res.uiUrl,
          detail: `${res.frameCount} 帧序列 · ${res.fps}fps`,
        })
      } else {
        errors.push({ file: `${imageSeqPaths.length} 张序列图`, message: res.error.message })
      }
    }

    const preview = imported.length > 0
      ? this.deps.ensureSessionPreview(input.sessionId, currentRevision)
      : null
    return {
      ok: imported.length > 0 && errors.length === 0,
      revision: currentRevision,
      imported,
      errors,
      summary: preview?.ok ? this.computeSummary(preview.project, input.sessionId) : null,
    }
  }

  inspectNode(input: {
    sessionId: string
    packageId: string
    componentId: string
    targetPath: string
  }): InspectedDisplayNode | null {
    const state = this.deps.runtime.readSessionState({ sessionId: input.sessionId })
    if (!state.ok) return null
    const packages = state.data.project.packages
    const findComponent = (pkgId: string, compId: string) => {
      const pkg = packages.find((item) => item.id === pkgId)
      const resource = pkg?.resources.find((item) => item.id === compId && item.kind === "component")
      return pkg && resource && resource.kind === "component" ? { pkg, resource } : null
    }

    const segments = input.targetPath.split("/").filter(Boolean)
    const nodeSegments = segments[0] === "root" ? segments.slice(1) : segments
    if (nodeSegments.length === 0) {
      const rootEntry = findComponent(input.packageId, input.componentId)
      if (!rootEntry) return null
      return {
        editable: false,
        reason: "根节点为组件容器本身，请点选组件内的子元素进行属性微调。",
        targetPath: input.targetPath,
        packageId: input.packageId,
        componentId: input.componentId,
        displayNodeId: "",
        name: rootEntry.resource.name,
        kind: "component-root",
        x: 0,
        y: 0,
        width: rootEntry.resource.component.size.width,
        height: rootEntry.resource.component.size.height,
        visible: true,
        alpha: 1,
        textEditable: false,
        colorEditable: false,
        scale9: null,
      }
    }

    let currentPkgId = input.packageId
    let currentCompId = input.componentId
    let resolvedNode: UamDisplayNode | null = null

    for (let i = 0; i < nodeSegments.length; i += 1) {
      const seg = nodeSegments[i]!
      if (seg.startsWith("item:")) {
        return {
          editable: false,
          reason: "列表动态子项由列表数据驱动，请通过 AI 对话或编辑源项组件调整。",
          targetPath: input.targetPath,
          packageId: currentPkgId,
          componentId: currentCompId,
          displayNodeId: "",
          name: seg,
          kind: "list-item",
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          visible: true,
          alpha: 1,
          textEditable: false,
          colorEditable: false,
          scale9: null,
        }
      }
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
    let textValue: string | undefined
    let textEditable = false
    if (resolvedNode.kind === "text" || resolvedNode.kind === "richText" || resolvedNode.kind === "textInput") {
      textValue = resolvedNode.text
      textEditable = true
    } else if (resolvedNode.kind === "component" && resolvedNode.instanceProperties && "title" in resolvedNode.instanceProperties) {
      textValue = resolvedNode.instanceProperties.title
      textEditable = true
    }

    let color: string | undefined
    let colorEditable = false
    if (
      resolvedNode.kind === "text"
      || resolvedNode.kind === "richText"
      || resolvedNode.kind === "textInput"
      || resolvedNode.kind === "image"
      || resolvedNode.kind === "loader"
      || resolvedNode.kind === "movieClip"
    ) {
      color = (resolvedNode as { color?: string }).color || "#ffffff"
      colorEditable = true
    } else if (resolvedNode.kind === "graph") {
      color = resolvedNode.fillColor || "#ffffff"
      colorEditable = true
    }

    let scale9: InspectedDisplayNode["scale9"] = null
    if (resolvedNode.kind === "image") {
      const imgPkgId = resolvedNode.resource.packageId || currentPkgId
      const imgPkg = packages.find((item) => item.id === imgPkgId)
      const imgRes = imgPkg?.resources.find((item) => item.id === resolvedNode.resource.resourceId && item.kind === "image")
      if (imgRes && imgRes.kind === "image") {
        scale9 = {
          packageId: imgPkgId,
          resourceId: imgRes.id,
          scaleOption: imgRes.image.scaleOption,
          scale9Grid: imgRes.image.scale9Grid ? [...imgRes.image.scale9Grid] as [number, number, number, number] : null,
        }
      }
    }

    return {
      editable: true,
      targetPath: input.targetPath,
      packageId: currentPkgId,
      componentId: currentCompId,
      displayNodeId: resolvedNode.id,
      name: resolvedNode.name || resolvedNode.id,
      kind: resolvedNode.kind,
      x: Math.round(resolvedNode.position.x),
      y: Math.round(resolvedNode.position.y),
      width: Math.round(resolvedNode.size.width),
      height: Math.round(resolvedNode.size.height),
      visible: resolvedNode.visible,
      alpha: Number(resolvedNode.alpha ?? 1),
      text: textValue,
      textEditable,
      color,
      colorEditable,
      scale9,
    }
  }

  async patchNode(input: PatchDisplayNodeInput): Promise<PatchDisplayNodeResult> {
    const state = this.deps.runtime.readSessionState({ sessionId: input.sessionId })
    if (!state.ok) return { ok: false, error: { code: state.error.code, message: state.error.message } }
    const pkg = state.data.project.packages.find((item) => item.id === input.packageId)
    const compRes = pkg?.resources.find((item) => item.id === input.componentId && item.kind === "component")
    if (!pkg || !compRes || compRes.kind !== "component") {
      return { ok: false, error: { code: "component_not_found", message: "未找到目标组件。" } }
    }
    const node = compRes.component.displayList.find((item) => item.id === input.displayNodeId)
    if (!node) {
      return { ok: false, error: { code: "node_not_found", message: "未找到目标显示节点。" } }
    }

    const operations: UamTransactionOperation[] = []
    const props: UamDisplayNodePropsUpdate = {}
    const appliedPatch: PatchDisplayNodeInput["patch"] = {}
    const inversePatch: PatchDisplayNodeInput["patch"] = {}
    const { patch } = input

    if (patch.x !== undefined || patch.y !== undefined) {
      const nextX = patch.x !== undefined && Number.isFinite(patch.x) ? Math.round(patch.x) : node.position.x
      const nextY = patch.y !== undefined && Number.isFinite(patch.y) ? Math.round(patch.y) : node.position.y
      if (nextX !== node.position.x || nextY !== node.position.y) {
        props.position = { x: nextX, y: nextY }
        appliedPatch.x = nextX
        appliedPatch.y = nextY
        inversePatch.x = Math.round(node.position.x)
        inversePatch.y = Math.round(node.position.y)
      }
    }
    if (patch.width !== undefined || patch.height !== undefined) {
      const nextW = patch.width !== undefined && Number.isFinite(patch.width) ? Math.max(0, Math.round(patch.width)) : node.size.width
      const nextH = patch.height !== undefined && Number.isFinite(patch.height) ? Math.max(0, Math.round(patch.height)) : node.size.height
      if (nextW !== node.size.width || nextH !== node.size.height) {
        props.size = { width: nextW, height: nextH }
        appliedPatch.width = nextW
        appliedPatch.height = nextH
        inversePatch.width = Math.round(node.size.width)
        inversePatch.height = Math.round(node.size.height)
      }
    }
    if (patch.visible !== undefined && patch.visible !== node.visible) {
      props.visible = patch.visible
      appliedPatch.visible = patch.visible
      inversePatch.visible = node.visible
    }
    if (patch.alpha !== undefined && Number.isFinite(patch.alpha)) {
      const clamped = Math.max(0, Math.min(1, Number(patch.alpha.toFixed(2))))
      if (Math.abs(clamped - node.alpha) > 0.001) {
        props.alpha = clamped
        appliedPatch.alpha = clamped
        inversePatch.alpha = Number(Number(node.alpha ?? 1).toFixed(2))
      }
    }
    if (patch.text !== undefined) {
      if (node.kind === "text" || node.kind === "richText" || node.kind === "textInput") {
        if (patch.text !== node.text) {
          props.text = patch.text
          appliedPatch.text = patch.text
          inversePatch.text = node.text
        }
      } else if (node.kind === "component" && node.instanceProperties && "title" in node.instanceProperties) {
        if (patch.text !== node.instanceProperties.title) {
          props.componentInstanceProperties = {
            extensionType: node.instanceProperties.extensionType,
            title: patch.text,
          }
          appliedPatch.text = patch.text
          inversePatch.text = node.instanceProperties.title
        }
      }
    }
    if (patch.color !== undefined && (patch.color === null || /^#[0-9a-fA-F]{6}$/.test(patch.color))) {
      const validHex = (val: unknown): string | null =>
        typeof val === "string" && /^#[0-9a-fA-F]{6}$/.test(val) ? val : null
      if (node.kind === "text" || node.kind === "richText" || node.kind === "textInput") {
        if (typeof patch.color === "string" && patch.color.toLowerCase() !== String(node.color ?? "").toLowerCase()) {
          props.color = patch.color
          appliedPatch.color = patch.color
          inversePatch.color = validHex(node.color) ?? "#000000"
        }
      } else if (node.kind === "image") {
        const prevColor = validHex(node.color)
        const nextColor = patch.color
        if ((nextColor ?? "").toLowerCase() !== (prevColor ?? "").toLowerCase()) {
          props.imageProperties = { color: nextColor ?? "" }
          appliedPatch.color = nextColor
          inversePatch.color = prevColor
        }
      } else if (node.kind === "graph") {
        if (typeof patch.color === "string" && patch.color.toLowerCase() !== String(node.fillColor ?? "").toLowerCase()) {
          props.graphProperties = { fillColor: patch.color }
          appliedPatch.color = patch.color
          inversePatch.color = validHex(node.fillColor) ?? "#ffffff"
        }
      } else if (node.kind === "movieClip") {
        const prevColor = validHex(node.color)
        const nextColor = patch.color
        if ((nextColor ?? "").toLowerCase() !== (prevColor ?? "").toLowerCase()) {
          props.movieClipProperties = { color: nextColor ?? "" }
          appliedPatch.color = nextColor
          inversePatch.color = prevColor
        }
      } else if (node.kind === "loader") {
        const prevColor = validHex(node.color)
        const nextColor = patch.color
        if ((nextColor ?? "").toLowerCase() !== (prevColor ?? "").toLowerCase()) {
          props.loaderProperties = { color: nextColor ?? "" }
          appliedPatch.color = nextColor
          inversePatch.color = prevColor
        }
      }
    }

    if (Object.keys(props).length > 0) {
      operations.push({
        kind: "setDisplayNodeProps",
        selector: {
          packageId: input.packageId,
          componentResourceId: input.componentId,
          displayNodeId: input.displayNodeId,
        },
        props,
      })
    }

    if (patch.scale9 && node.kind === "image") {
      const imgPkgId = node.resource.packageId || input.packageId
      const imgPkg = state.data.project.packages.find((item) => item.id === imgPkgId)
      const imgRes = imgPkg?.resources.find((item) => item.id === node.resource.resourceId && item.kind === "image")
      if (imgRes && imgRes.kind === "image") {
        const nextScaleOption: 0 | 1 | 2 = patch.scale9.enabled ? 1 : 0
        const defaultW = Math.max(4, Math.floor((imgRes.dimensions?.width ?? node.size.width ?? 24) / 3))
        const defaultH = Math.max(4, Math.floor((imgRes.dimensions?.height ?? node.size.height ?? 24) / 3))
        const nextGrid: [number, number, number, number] | null = patch.scale9.enabled
          ? (patch.scale9.grid ?? imgRes.image.scale9Grid ?? [defaultW, defaultH, defaultW, defaultH])
          : null
        const prevGrid = imgRes.image.scale9Grid ? [...imgRes.image.scale9Grid] as [number, number, number, number] : null
        const scaleChanged = nextScaleOption !== imgRes.image.scaleOption
          || JSON.stringify(nextGrid) !== JSON.stringify(prevGrid)
        if (scaleChanged) {
          operations.push({
            kind: "setImageResourceProps",
            selector: { packageId: imgPkgId, resourceId: imgRes.id },
            props: {
              scaleOption: nextScaleOption,
              scale9Grid: nextGrid,
            },
          })
          appliedPatch.scale9 = {
            enabled: nextScaleOption === 1,
            grid: nextGrid ? [...nextGrid] as [number, number, number, number] : null,
          }
          inversePatch.scale9 = {
            enabled: imgRes.image.scaleOption === 1,
            grid: prevGrid,
          }
        }
      }
    }

    if (operations.length === 0) {
      return {
        ok: true,
        summary: this.findSummaryBySession(input.sessionId),
        node: this.inspectNode({
          sessionId: input.sessionId,
          packageId: input.packageId,
          componentId: input.componentId,
          targetPath: input.targetPath,
        }),
        revision: state.data.revision,
      }
    }

    const applied = await this.deps.runtime.applyTransaction({
      sessionId: input.sessionId,
      expectedRevision: input.expectedRevision,
      operations,
    })
    if (!applied.ok) {
      return { ok: false, error: { code: applied.error.code, message: applied.error.message } }
    }
    const preview = this.deps.ensureSessionPreview(input.sessionId, applied.data.revision)
    const summary = preview.ok ? this.computeSummary(preview.project, input.sessionId) : this.findSummaryBySession(input.sessionId)
    const refreshedNode = this.inspectNode({
      sessionId: input.sessionId,
      packageId: input.packageId,
      componentId: input.componentId,
      targetPath: input.targetPath,
    })
    return { ok: true, summary, node: refreshedNode, revision: applied.data.revision, appliedPatch, inversePatch }
  }

  async rollbackToCheckpoint(input: {
    sessionId: string
    projectPath: string
    checkpointId: string
  }): Promise<
    | { ok: true; summary: DesktopProjectSummary; replayedCount: number; restoredMode: RollbackRestoredMode; threadId: string; turnMessageId: string }
    | { ok: false; error: string }
  > {
    if (!this.deps.checkpoints) return { ok: false, error: "当前宿主未启用单轮检查点服务。" }
    const canonicalDir = this.getCanonicalPathForSession(input.sessionId) ?? path.resolve(input.projectPath)
    const rememberedMeta = this.sessionPaths.get(input.sessionId)

    const hostController = this.hostController
    const result = await this.deps.checkpoints.rollbackToCheckpoint({
      projectPath: canonicalDir,
      checkpointId: input.checkpointId,
      currentSessionId: input.sessionId,
      runtime: this.deps.runtime,
      restoreNativeCheckpoint: hostController
        ? async ({ checkpointId: backendCheckpointId, expectedRevision }) => {
          const restored = await hostController.restoreCheckpoint({
            sessionId: input.sessionId,
            checkpointId: backendCheckpointId,
            expectedRevision,
          })
          if (!restored.ok) {
            return {
              ok: false as const,
              notFound: restored.error.code === "checkpoint_not_found",
              error: restored.error.message,
            }
          }
          return {
            ok: true as const,
            sessionId: restored.data.sessionId,
            revision: restored.data.revision,
            lastSavedRevision: restored.data.lastSavedRevision,
            dirty: restored.data.dirty,
          }
        }
        : undefined,
      discardNativeCheckpoint: hostController
        ? async (backendCheckpointId) => {
          await hostController.discardCheckpoint({
            sessionId: input.sessionId,
            checkpointId: backendCheckpointId,
          })
        }
        : undefined,
      revertInPlace: hostController
        ? async (expectedRevision) => {
          const reverted = await hostController.revertSession({
            sessionId: input.sessionId,
            expectedRevision,
          })
          if (!reverted.ok) throw new Error(reverted.error.message)
          return {
            sessionId: reverted.data.sessionId,
            revision: reverted.data.revision,
            lastSavedRevision: reverted.data.lastSavedRevision,
          }
        }
        : undefined,
      reopenCleanSession: async () => {
        this.sessionPaths.delete(input.sessionId)
        this.cleanBaselines.delete(input.sessionId)
        const { canonicalDir: resolvedDir, fairyFile } = rememberedMeta
          ? rememberedMeta
          : await resolveProjectDirectoryAndFairy(canonicalDir)
        const opened = await this.deps.runtime.openSession({ projectPath: resolvedDir })
        if (!opened.ok) throw new Error(opened.error.message)
        this.sessionPaths.set(opened.data.sessionId, { canonicalDir: resolvedDir, fairyFile })
        if (!this.hostController) {
          const baseline = buildOutlineSignature(this.deps.runtime, opened.data.sessionId)
          if (baseline) {
            this.cleanBaselines.set(opened.data.sessionId, {
              packageSignatures: baseline.packageSignatures,
              componentSignatures: baseline.componentSignatures,
            })
          }
        }
        return { sessionId: opened.data.sessionId, revision: opened.data.revision }
      },
    })

    if (!result.ok) return result
    const meta = this.sessionPaths.get(result.newSessionId)
    const projectName = meta?.fairyFile.replace(/\.fairy$/i, "") ?? path.basename(canonicalDir)
    const preview = this.deps.ensureSessionPreview(result.newSessionId, result.revision, {
      name: projectName,
      directoryName: path.basename(canonicalDir),
      fairyPath: meta?.fairyFile ?? "",
    })
    if (!preview.ok) return { ok: false, error: preview.error.message }
    return {
      ok: true,
      summary: this.computeSummary(preview.project, result.newSessionId),
      replayedCount: result.replayedCount,
      restoredMode: result.restoredMode,
      threadId: result.meta.threadId,
      turnMessageId: result.meta.turnMessageId,
    }
  }

  getSessionGuardSnapshot(sessionId: string): SessionGuardSnapshot | null {
    const session = this.deps.runtime.getSession({ sessionId })
    if (!session.ok) return null
    const meta = this.sessionPaths.get(sessionId)
    const projectName = meta?.fairyFile.replace(/\.fairy$/i, "") ?? path.basename(session.data.canonicalProjectPath)
    return {
      sessionId: session.data.sessionId,
      canonicalProjectPath: session.data.canonicalProjectPath,
      projectName,
      revision: session.data.revision,
      dirty: session.data.dirty,
    }
  }

  async resolveResourceDiskPath(input: {
    sessionId: string
    packageId: string
    resourceId?: string
  }): Promise<ResolvedResourceDiskPath | null> {
    if (this.hostController) {
      const resolved = await this.hostController.resolveResourceDiskPath(input)
      if (!resolved.ok) return null
      const outline = this.deps.runtime.getProjectOutline({ sessionId: input.sessionId })
      if (!outline.ok) return null
      const pkg = outline.data.packages.find((item) => item.id === input.packageId)
      if (!pkg) return null
      const canonicalDir = resolved.data.canonicalProjectPath
      const packageDir = resolved.data.packageDir
      const packageXmlPath = path.join(packageDir, "package.xml")
      if (!input.resourceId) {
        const fallbackDirExists = await pathExistsOnDisk(canonicalDir)
        return {
          projectDir: canonicalDir,
          packageId: pkg.id,
          packageName: pkg.name,
          packageDir,
          packageXmlPath,
          filePath: packageDir,
          existsOnDisk: resolved.data.existsOnDisk,
          fallbackDir: canonicalDir,
          fallbackDirExists,
        }
      }
      const resource = pkg.resources.find((item) => item.id === input.resourceId)
      if (!resource) return null
      const packageDirExists = await pathExistsOnDisk(packageDir)
      const fallbackDir = packageDirExists ? packageDir : canonicalDir
      const fallbackDirExists = packageDirExists || await pathExistsOnDisk(canonicalDir)
      return {
        projectDir: canonicalDir,
        packageId: pkg.id,
        packageName: pkg.name,
        packageDir,
        packageXmlPath,
        resourceId: resource.id,
        resourceName: resource.name,
        resourceKind: resource.kind,
        filePath: resolved.data.filePath ?? packageDir,
        existsOnDisk: resolved.data.existsOnDisk,
        fallbackDir,
        fallbackDirExists,
      }
    }

    const canonicalDir = this.getCanonicalPathForSession(input.sessionId)
    if (!canonicalDir) return null
    const state = this.deps.runtime.readSessionState({ sessionId: input.sessionId })
    if (!state.ok) return null
    const pkg = state.data.project.packages.find((item) => item.id === input.packageId)
    if (!pkg) return null

    const defaultPackageDir = resolveSafeProjectPath(canonicalDir, "assets", pkg.name)
    if (!defaultPackageDir) return null
    const defaultPackageXmlPath = path.join(defaultPackageDir, "package.xml")

    if (!input.resourceId) {
      const existsOnDisk = await pathExistsOnDisk(defaultPackageDir)
      const fallbackDirExists = await pathExistsOnDisk(canonicalDir)
      return {
        projectDir: canonicalDir,
        packageId: pkg.id,
        packageName: pkg.name,
        packageDir: defaultPackageDir,
        packageXmlPath: defaultPackageXmlPath,
        filePath: defaultPackageDir,
        existsOnDisk,
        fallbackDir: canonicalDir,
        fallbackDirExists,
      }
    }

    const resource = pkg.resources.find((item) => item.id === input.resourceId)
    if (!resource) return null

    const assetsRoot = resource.branch ? `assets_${resource.branch}` : "assets"
    const packageDir = resolveSafeProjectPath(canonicalDir, assetsRoot, pkg.name) ?? defaultPackageDir
    const packageXmlPath = path.join(packageDir, "package.xml")
    const rawFileName = resource.kind === "component"
      ? (resource.name.toLowerCase().endsWith(".xml") ? resource.name : `${resource.name}.xml`)
      : (("fileName" in resource && resource.fileName ? resource.fileName : "")
        || ("file" in resource && typeof resource.file === "string" ? resource.file : "")
        || resource.name)

    const primaryPath = resolveSafeProjectPath(canonicalDir, assetsRoot, pkg.name, resource.path || "", rawFileName)
    let filePath = primaryPath ?? packageDir
    let existsOnDisk = primaryPath ? await pathExistsOnDisk(primaryPath) : false

    if (!existsOnDisk && resource.kind !== "component" && resource.sourcePath) {
      const fromPkg = resolveSafeProjectPath(packageDir, resource.sourcePath)
      if (fromPkg && await pathExistsOnDisk(fromPkg)) {
        filePath = fromPkg
        existsOnDisk = true
      } else {
        const fromProject = resolveSafeProjectPath(canonicalDir, resource.sourcePath)
        if (fromProject && await pathExistsOnDisk(fromProject)) {
          filePath = fromProject
          existsOnDisk = true
        }
      }
    }

    const packageDirExists = await pathExistsOnDisk(packageDir)
    const fallbackDir = packageDirExists ? packageDir : canonicalDir
    const fallbackDirExists = packageDirExists || await pathExistsOnDisk(canonicalDir)

    return {
      projectDir: canonicalDir,
      packageId: pkg.id,
      packageName: pkg.name,
      packageDir,
      packageXmlPath,
      resourceId: resource.id,
      resourceName: resource.name,
      resourceKind: resource.kind,
      filePath,
      existsOnDisk,
      fallbackDir,
      fallbackDirExists,
    }
  }

  private findSummaryBySession(sessionId: string): DesktopProjectSummary | null {
    for (const project of this.deps.projects.values()) {
      if (project.backendSession?.sessionId === sessionId) {
        return this.computeSummary(project, sessionId)
      }
    }
    return null
  }
}
