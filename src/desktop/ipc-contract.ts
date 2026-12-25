import type {
  AgentProviderId,
  AgentSkillTargetId,
  AssetInsertMode,
  ExternalCliEngineId,
  ImageGenProviderId,
  McpClientCategory,
  McpClientId,
} from "../agent-catalog"
import type { ProjectAssetAnalysis } from "../asset-analysis"
import type {
  DesignPluginExtractOptions,
  DesignPluginExtractSelection,
  DesignPluginSource,
} from "../design-plugins/protocol"
import type { DesignPluginPublicInfo } from "../design-plugins/registry"
import type {
  AgentApprovalDecision,
  AgentAssetApprovalDecision,
  AgentAttachment,
  AgentConnectionTestResult,
  AgentContextRef,
  AgentHandoffRef,
  AgentProviderModelsResult,
  AgentStreamEvent,
  ChatThread,
  ChatThreadSummary,
  PendingGeneratedAssetItem,
} from "../server/agent-runner"
import type {
  DedupeDuplicateAssetsResult,
  DedupeSupportedKind,
  PruneSupportedKind,
  PruneUnusedAssetsResult,
} from "../server/asset-governance"
import type { CaptureArtboardsInput, CaptureArtboardsResult } from "../server/board-capture"
import type { DesignHandoffSummary, DesignInspectSessionResult } from "../server/design-handoff"
import type { TurnCheckpointMeta } from "../server/desktop-checkpoints"
import type {
  CreateDesktopProjectInput,
  DesktopProjectSummary,
  DesktopSampleProjectInfo,
  InspectedDisplayNode,
  OpenDesktopSampleProjectInput,
  PatchDisplayNodeInput,
  PatchDisplayNodeResult,
  RecentDesktopProject,
  ResolvedResourceDiskPath,
} from "../server/desktop-projects"
import type { ExternalCliEngineStatus } from "../server/external-cli-engine"
import type { GameExportProfile, GameExportResult, GameExportTarget } from "../server/export-game"
import type {
  GeneratedAssetCategory,
  GeneratedAssetMeta,
  GeneratedAssetScale9Option,
} from "../server/generated-assets"
import type { ImageConnectionTestResult } from "../server/image-providers"
import type { ExtractedStringsResult, LocaleSummary } from "../server/localization"
import type { ProjectUiSpec, SaveProjectUiSpecInput } from "../server/project-spec"
import type { CraftLintResult } from "../server/ui-craft-linter"
import type {
  CompareVisualBaselinePngResult,
  SaveVisualBaselinePngResult,
  VisualEnvironment,
} from "../server/visual-baselines"
import type { SliceImportApplyResult, SliceImportPreviewResult } from "../server/slice-import"
import type {
  DesktopUpdatePreferences,
  DesktopUpdateStateSnapshot,
  UpdateChannel,
  UpdateCheckResult,
  UpdateDownloadState,
  UpdateInstallLaunchResult,
} from "./updater"

export type { AgentSkillTargetId, McpClientCategory, McpClientId }

export type McpClientStatus = {
  id: McpClientId
  name: string
  category: McpClientCategory
  transportNote: string
  configPath: string
  detected: boolean
  configured: boolean
  endpointMatches: boolean
  tokenMatches: boolean
  configMatches: boolean
  configIssue?: string
  pairedSkillTargetId?: AgentSkillTargetId
  previewSnippet: string
}

export type McpInstallOptions = {
  includeSkill?: boolean
}

export type McpInstallResult = {
  ok: true
  clientId: McpClientId
  configPath: string
  message: string
  skillInstalled?: boolean
  skillTargetDir?: string
  skillError?: string
} | {
  ok: false
  clientId: McpClientId
  error: string
}

export type McpUninstallResult = {
  ok: true
  clientId: McpClientId
  configPath: string
  removed: boolean
  message: string
} | {
  ok: false
  clientId: McpClientId
  error: string
}

export type McpSyncAllResult = {
  updated: McpClientId[]
  failed: Array<{ clientId: McpClientId; error: string }>
  message: string
}

export type McpSetupDetectedResult = {
  installed: McpClientId[]
  skipped: McpClientId[]
  skillsInstalled: AgentSkillTargetId[]
  failed: Array<{ clientId: McpClientId; error: string }>
  message: string
}

export type McpEndpointVerifyResult = {
  ok: true
  latencyMs: number
  toolCount: number
  applyTransactionAvailable: boolean
  textMirrorActive: boolean
  summary: string
} | {
  ok: false
  latencyMs: number
  error: string
}

export type AgentSkillTargetStatus = {
  id: AgentSkillTargetId
  name: string
  description: string
  targetDir: string
  detected: boolean
  installed: boolean
  upToDate: boolean
}

export type AgentSkillInstallResult = {
  ok: true
  targetId: AgentSkillTargetId
  targetDir: string
  message: string
} | {
  ok: false
  targetId: AgentSkillTargetId
  error: string
}

export type DesktopHostInfo = {
  origin: string
  mcpEndpoint: string
  token: string
  tokenPersistent: boolean
  dataDir: string
}

export type SliceTransferFile = {
  name: string
  bytes: Uint8Array
  scale9Grid?: [number, number, number, number] | null
}

export type DesktopSaveProjectResult = {
  summary: DesktopProjectSummary
  artifact: { artifactId: string; name: string; playerUrl: string; digest: string } | null
  gameExport: GameExportResult | null
}

export type DesktopPublishResult = {
  artifactId: string
  name: string
  playerUrl: string
  digest: string
}

export type DesktopAgentEngineChoice = "builtin-api" | ExternalCliEngineId

export type DesktopImageGenClientConfig = {
  enabled: boolean
  provider: ImageGenProviderId
  model: string
  baseUrl?: string
  reuseChatApiKey?: boolean
  reuseFromChatProvider?: AgentProviderId
  maxImagesPerTurn?: number
}

export type DesktopSendChatTurnInput = {
  threadId?: string
  engine?: DesktopAgentEngineChoice
  projectPath: string
  projectId: string
  sessionId: string
  revision: number
  packages: Array<{ id: string; name: string; componentCount: number }>
  prompt: string
  contextRef?: AgentContextRef | null
  handoffRef?: AgentHandoffRef | null
  attachments?: AgentAttachment[]
  provider: AgentProviderId
  model: string
  baseUrl?: string
  visionEnabled: boolean
  cliExecutable?: string
  cliModel?: string
  imageGen?: DesktopImageGenClientConfig | null
  assetInsertMode?: AssetInsertMode
}

export type DesktopTestImageGenConnectionInput = {
  provider: ImageGenProviderId
  model: string
  baseUrl?: string
  reuseChatApiKey?: boolean
  reuseFromChatProvider?: AgentProviderId
  apiKeyOverride?: string
}

export type DesktopRegenerateResourceInput = {
  projectId?: string
  sessionId: string
  expectedRevision: number
  packageId: string
  resourceId: string
  prompt: string
  transparent?: boolean
  scale9?: GeneratedAssetScale9Option
  category?: GeneratedAssetCategory
  imageGen: DesktopImageGenClientConfig
}

export type DesktopRegenerateResourceResult =
  | {
    ok: true
    asset: GeneratedAssetMeta
    revision: number
    packageId: string
    resourceId: string
    previewDataUrl: string
    summary: DesktopProjectSummary | null
  }
  | { ok: false; error: { code: string; message: string } }

export type DesktopTestAgentConnectionInput = {
  provider: AgentProviderId
  model: string
  baseUrl?: string
  visionEnabled: boolean
  apiKeyOverride?: string
}

export type DesktopListProviderModelsInput = {
  provider: AgentProviderId
  baseUrl?: string
  apiKeyOverride?: string
}

export type DesktopRollbackTurnResult =
  | {
    ok: true
    summary: DesktopProjectSummary
    replayedCount: number
    restoredMode?: "native-checkpoint" | "journal-replay"
    threadId: string
    turnMessageId: string
    thread: ChatThread | null
  }
  | { ok: false; error: string }

export type DesktopSaveVisualBaselineInput = {
  suite: string
  key: string
  pngBytes: Uint8Array
  mode: "viewer" | "player"
  view: VisualEnvironment["view"]
  source: Record<string, unknown>
  replace?: boolean
  reason?: string
}

export type DesktopCompareVisualBaselineInput = {
  suite: string
  key: string
  pngBytes: Uint8Array
  mode: "viewer" | "player"
  view: VisualEnvironment["view"]
  tolerance?: { maxDifferentPixels?: number; maxMeanAbsoluteError?: number }
}

export type DesktopThemePreference = "dark" | "light" | "system"
export type DesktopMenuAction = "undo" | "redo"
export type DesktopWindowState = {
  isMaximized: boolean
  isFullScreen: boolean
  isFocused: boolean
}

export type MakerDesktopApi = {
  readonly isDesktop: true
  readonly platform: string
  getPathForFile(file: File): string
  getHostInfo(): Promise<DesktopHostInfo>
  pickProjectDirectory(): Promise<string | null>
  pickDirectory(options?: { title?: string; defaultPath?: string }): Promise<string | null>
  pickDesignSourceFile(): Promise<string | null>
  openInFolder(targetPath: string): Promise<void>
  revealInFolder(targetPath: string): Promise<{ ok: boolean; error?: string }>
  openLocalFile(targetPath: string): Promise<{ ok: boolean; error?: string }>
  pathExists(targetPath: string): Promise<boolean>
  copyImageToClipboard(pngBytes: Uint8Array): Promise<{ ok: boolean; error?: string }>
  savePngDialog(input: { defaultFileName: string; pngBytes: Uint8Array }): Promise<
    | { ok: true; filePath: string }
    | { ok: false; canceled?: boolean; error?: string }
  >
  resolveResourceDiskPath(input: { sessionId: string; packageId: string; resourceId?: string }): Promise<ResolvedResourceDiskPath | null>
  setWindowGuardState(input: { sessionId: string | null; projectName?: string | null; isAiStreaming?: boolean }): Promise<void>
  setNativeTheme(theme: DesktopThemePreference): Promise<void>
  getWindowState(): Promise<DesktopWindowState>
  minimizeWindow(): Promise<void>
  toggleMaximizeWindow(): Promise<DesktopWindowState>
  closeWindow(): Promise<void>
  onWindowStateChange(listener: (state: DesktopWindowState) => void): () => void
  onMenuAction(listener: (action: DesktopMenuAction) => void): () => void
  listRecentProjects(): Promise<RecentDesktopProject[]>
  removeRecentProject(projectPath: string): Promise<RecentDesktopProject[]>
  listSampleProjects(): Promise<DesktopSampleProjectInfo[]>
  openSampleProject(input?: OpenDesktopSampleProjectInput): Promise<DesktopProjectSummary>
  createProject(input: CreateDesktopProjectInput): Promise<DesktopProjectSummary>
  openProject(projectPath: string): Promise<DesktopProjectSummary>
  getProjectSummary(projectId: string): Promise<DesktopProjectSummary | null>
  saveProject(input: { sessionId: string; expectedRevision: number; publish?: boolean; exportToGame?: boolean }): Promise<DesktopSaveProjectResult>
  discardDraft(sessionId: string): Promise<DesktopProjectSummary>
  publishProject(sessionId: string, expectedRevision: number): Promise<DesktopPublishResult>
  exportToGame(input: {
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
  }): Promise<GameExportResult>
  getExportProfile(projectPath: string): Promise<GameExportProfile | null>
  saveExportProfile(input: {
    projectPath: string
    outputDir: string
    targetType: GameExportTarget
    exportOnSave: boolean
    generateCode?: boolean
    codeOutputDir?: string
    codeNamespace?: string
    codeIgnoreNoname?: boolean
    codeGetMemberByName?: boolean
  }): Promise<GameExportProfile>
  analyzeProject(projectId: string): Promise<ProjectAssetAnalysis>
  dedupeDuplicateAssets(input: {
    sessionId: string
    expectedRevision?: number
    dryRun?: boolean
    packageIds?: string[]
    preferPackages?: string[]
    kinds?: DedupeSupportedKind[]
    allowExportedDuplicates?: boolean
  }): Promise<DedupeDuplicateAssetsResult & { summary?: DesktopProjectSummary | null }>
  pruneUnusedAssets(input: {
    sessionId: string
    expectedRevision?: number
    dryRun?: boolean
    packageIds?: string[]
    kinds?: PruneSupportedKind[]
  }): Promise<PruneUnusedAssetsResult & { summary?: DesktopProjectSummary | null }>
  previewSlices(input: {
    sessionId: string
    expectedRevision: number
    packageId: string
    folderPath?: string
    files: SliceTransferFile[]
  }): Promise<SliceImportPreviewResult>
  applySlices(input: {
    sessionId: string
    expectedRevision: number
    packageId: string
    folderPath?: string
    files: SliceTransferFile[]
    skipDuplicates?: boolean
    replaceExisting?: boolean
  }): Promise<SliceImportApplyResult & { summary?: DesktopProjectSummary | null }>
  pickMediaFiles(): Promise<string[] | null>
  importMediaFiles(input: {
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
  }>
  listDesignPlugins(): Promise<DesignPluginPublicInfo[]>
  setDesignPluginEnabled(pluginId: string, enabled: boolean): Promise<DesignPluginPublicInfo>
  installDesignPlugin(sourceDir: string): Promise<DesignPluginPublicInfo>
  uninstallDesignPlugin(pluginId: string): Promise<boolean>
  reloadDesignPlugins(): Promise<DesignPluginPublicInfo[]>
  openDesignPluginsFolder(): Promise<void>
  inspectDesignSource(input: { source: DesignPluginSource; pluginId?: string }): Promise<DesignInspectSessionResult>
  extractDesignHandoff(input: {
    source: DesignPluginSource
    selection: DesignPluginExtractSelection
    options?: Partial<DesignPluginExtractOptions>
    pluginId?: string
  }): Promise<DesignHandoffSummary>
  compileHandoffToProject(input: { handoffId: string; outputDir: string }): Promise<unknown>
  listDesignHandoffs(limit?: number): Promise<DesignHandoffSummary[]>
  deleteDesignHandoff(handoffId: string): Promise<boolean>
  getHandoffReferenceImage(handoffId: string, boardId?: string): Promise<{
    name: string
    mimeType: string
    dataBase64: string
    dataUrl: string
  } | null>
  decideSaveApproval(approvalRequestId: string, decision: "approve" | "approve-session" | "reject" | "revoke"): Promise<unknown>
  setProjectAutoSave(projectPath: string, enabled: boolean): Promise<string[]>
  getMcpClients(): Promise<McpClientStatus[]>
  installMcpClient(clientId: McpClientId, options?: McpInstallOptions): Promise<McpInstallResult>
  uninstallMcpClient(clientId: McpClientId): Promise<McpUninstallResult>
  syncMcpClients(): Promise<McpSyncAllResult>
  setupDetectedMcpClients(options?: McpInstallOptions): Promise<McpSetupDetectedResult>
  verifyMcpEndpoint(): Promise<McpEndpointVerifyResult>
  getAgentSkills(): Promise<AgentSkillTargetStatus[]>
  installAgentSkill(targetId: AgentSkillTargetId): Promise<AgentSkillInstallResult>
  getSecretStatus(key: string): Promise<boolean>
  setSecret(key: string, value: string): Promise<void>
  deleteSecret(key: string): Promise<void>
  testAgentConnection(input: DesktopTestAgentConnectionInput): Promise<AgentConnectionTestResult>
  listProviderModels(input: DesktopListProviderModelsInput): Promise<AgentProviderModelsResult>
  testImageGenConnection(input: DesktopTestImageGenConnectionInput): Promise<ImageConnectionTestResult>
  syncImageGenConfig(config: DesktopImageGenClientConfig | null): Promise<boolean>
  captureArtboards(input: CaptureArtboardsInput): Promise<CaptureArtboardsResult>
  saveVisualBaseline(input: DesktopSaveVisualBaselineInput): Promise<SaveVisualBaselinePngResult>
  compareVisualBaseline(input: DesktopCompareVisualBaselineInput): Promise<CompareVisualBaselinePngResult>
  listChatThreads(projectPath: string): Promise<ChatThreadSummary[]>
  getChatThread(projectPath: string, threadId: string): Promise<ChatThread | null>
  archiveChatThread(projectPath: string, threadId: string, archived: boolean): Promise<ChatThread | null>
  deleteChatThread(projectPath: string, threadId: string): Promise<void>
  sendChatTurn(input: DesktopSendChatTurnInput): Promise<ChatThread>
  abortChatTurn(threadId: string): Promise<void>
  resolveAgentApproval(approvalRequestId: string, decision: AgentApprovalDecision): Promise<boolean>
  resolveAgentAssetApproval(approvalRequestId: string, decision: AgentAssetApprovalDecision): Promise<boolean>
  regeneratePendingAsset(input: {
    approvalRequestId: string
    assetId: string
    prompt: string
  }): Promise<{ ok: true; item: PendingGeneratedAssetItem; items: PendingGeneratedAssetItem[] } | { ok: false; error: string }>
  findGeneratedAssetByResource(packageId: string, resourceId: string): Promise<GeneratedAssetMeta | null>
  regenerateGeneratedResource(input: DesktopRegenerateResourceInput): Promise<DesktopRegenerateResourceResult>
  onAgentEvent(listener: (event: AgentStreamEvent) => void): () => void
  inspectNode(input: { sessionId: string; packageId: string; componentId: string; targetPath: string }): Promise<InspectedDisplayNode | null>
  patchNode(input: PatchDisplayNodeInput): Promise<PatchDisplayNodeResult>
  getProjectSpec(projectPath: string): Promise<ProjectUiSpec>
  saveProjectSpec(input: SaveProjectUiSpecInput): Promise<ProjectUiSpec>
  generateProjectSpecDraft(sessionId: string, projectPath: string): Promise<ProjectUiSpec>
  lintComponentCraft(input: { sessionId: string; packageId?: string; componentId?: string; maxIssues?: number }): Promise<CraftLintResult>
  listProjectLocales(input: { sessionId: string }): Promise<
    | { ok: true; totalTranslatableEntries: number; branches: string[]; locales: LocaleSummary[] }
    | { ok: false; error: string }
  >
  extractProjectStrings(input: { sessionId: string; packageId?: string; componentId?: string; locale?: string; includeNumeric?: boolean }): Promise<
    | ExtractedStringsResult
    | { ok: false; code: string; message: string }
  >
  getLocaleStringsXml(input: { projectPath: string; locale: string }): Promise<{ locale: string; stringsXml: string }>
  saveLocaleStrings(input: {
    sessionId: string
    projectId?: string
    locale: string
    label?: string
    rtl?: boolean
    entries?: Record<string, string>
    stringsXml?: string
    csvText?: string
    merge?: boolean
  }): Promise<
    | {
      ok: true
      locale: string
      label: string
      rtl: boolean
      updatedAt: string
      filePath: string
      stringsXml: string
      translations: Record<string, string>
      stats: {
        total: number
        translatedCount: number
        missingCount: number
        staleCount: number
        coveragePercent: number
        missingKeys: string[]
        staleKeys: string[]
      }
    }
    | { ok: false; error: string }
  >
  deleteLocale(input: { projectPath: string; projectId?: string; locale: string }): Promise<{ ok: true; deleted: boolean }>
  exportLocaleFile(input: { sessionId: string; projectPath: string; locale?: string; format: "xml" | "csv" }): Promise<
    | { ok: true; canceled?: boolean; filePath?: string }
    | { ok: false; error: string }
  >
  importLocaleFile(input: { sessionId: string; projectId?: string; locale: string; merge?: boolean }): Promise<
    | { ok: true; canceled?: boolean; locale?: string; translatedCount?: number; coveragePercent?: number }
    | { ok: false; error: string }
  >
  listCheckpoints(projectPath: string, threadId?: string): Promise<TurnCheckpointMeta[]>
  rollbackTurn(input: { sessionId: string; projectPath: string; checkpointId: string }): Promise<DesktopRollbackTurnResult>
  detectExternalClis(customCommands?: Partial<Record<ExternalCliEngineId, string>>): Promise<ExternalCliEngineStatus[]>
  getAppVersion(): Promise<string>
  checkForUpdates(input?: string | { channel?: UpdateChannel; feedUrl?: string; ignoreSkip?: boolean }): Promise<UpdateCheckResult>
  getUpdateState(): Promise<DesktopUpdateStateSnapshot>
  setUpdatePreferences(
    patch: Partial<Pick<DesktopUpdatePreferences, "channel" | "autoCheckOnStartup" | "skippedVersion">>,
  ): Promise<DesktopUpdateStateSnapshot>
  downloadUpdate(input?: { assetName?: string }): Promise<UpdateDownloadState>
  cancelUpdateDownload(): Promise<DesktopUpdateStateSnapshot>
  installDownloadedUpdate(input?: { quitAfterLaunch?: boolean }): Promise<UpdateInstallLaunchResult>
  onUpdateStateChange(listener: (snapshot: DesktopUpdateStateSnapshot) => void): () => void
  openExternalUrl(url: string): Promise<void>
}
