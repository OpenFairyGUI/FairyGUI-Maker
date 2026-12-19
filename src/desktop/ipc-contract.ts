import type { ProjectAssetAnalysis } from "../asset-analysis"
import type {
  AgentApprovalDecision,
  AgentAttachment,
  AgentContextRef,
  AgentProviderId,
  AgentStreamEvent,
  ChatThread,
  ChatThreadSummary,
} from "../server/agent-runner"
import type { CaptureArtboardsInput, CaptureArtboardsResult } from "../server/board-capture"
import type { TurnCheckpointMeta } from "../server/desktop-checkpoints"
import type {
  DesktopProjectSummary,
  InspectedDisplayNode,
  PatchDisplayNodeInput,
  PatchDisplayNodeResult,
  RecentDesktopProject,
} from "../server/desktop-projects"
import type { ExternalCliEngineId, ExternalCliEngineStatus } from "../server/external-cli-engine"
import type { GameExportProfile, GameExportResult, GameExportTarget } from "../server/export-game"
import type { ProjectUiSpec, SaveProjectUiSpecInput } from "../server/project-spec"
import type { SliceImportApplyResult, SliceImportPreviewResult } from "../server/slice-import"
import type { UpdateCheckResult } from "./updater"

export type McpClientId = "claude" | "codex" | "cursor"

export type McpClientStatus = {
  id: McpClientId
  name: string
  configPath: string
  detected: boolean
  configured: boolean
  endpointMatches: boolean
  previewSnippet: string
}

export type McpInstallResult = {
  ok: true
  clientId: McpClientId
  configPath: string
  message: string
} | {
  ok: false
  clientId: McpClientId
  error: string
}

export type DesktopHostInfo = {
  origin: string
  mcpEndpoint: string
  token: string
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
  attachments?: AgentAttachment[]
  provider: AgentProviderId
  model: string
  baseUrl?: string
  visionEnabled: boolean
}

export type DesktopRollbackTurnResult =
  | { ok: true; summary: DesktopProjectSummary; replayedCount: number; threadId: string; turnMessageId: string; thread: ChatThread | null }
  | { ok: false; error: string }

export type MakerDesktopApi = {
  readonly isDesktop: true
  readonly platform: string
  getPathForFile(file: File): string
  getHostInfo(): Promise<DesktopHostInfo>
  pickProjectDirectory(): Promise<string | null>
  pickDirectory(options?: { title?: string; defaultPath?: string }): Promise<string | null>
  openInFolder(targetPath: string): Promise<void>
  listRecentProjects(): Promise<RecentDesktopProject[]>
  removeRecentProject(projectPath: string): Promise<RecentDesktopProject[]>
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
  }): Promise<GameExportResult>
  getExportProfile(projectPath: string): Promise<GameExportProfile | null>
  saveExportProfile(input: { projectPath: string; outputDir: string; targetType: GameExportTarget; exportOnSave: boolean }): Promise<GameExportProfile>
  analyzeProject(projectId: string): Promise<ProjectAssetAnalysis>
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
  decideSaveApproval(approvalRequestId: string, decision: "approve" | "approve-session" | "reject" | "revoke"): Promise<unknown>
  setProjectAutoSave(projectPath: string, enabled: boolean): Promise<string[]>
  getMcpClients(): Promise<McpClientStatus[]>
  installMcpClient(clientId: McpClientId): Promise<McpInstallResult>
  getSecretStatus(key: string): Promise<boolean>
  setSecret(key: string, value: string): Promise<void>
  deleteSecret(key: string): Promise<void>
  captureArtboards(input: CaptureArtboardsInput): Promise<CaptureArtboardsResult>
  listChatThreads(projectPath: string): Promise<ChatThreadSummary[]>
  getChatThread(projectPath: string, threadId: string): Promise<ChatThread | null>
  deleteChatThread(projectPath: string, threadId: string): Promise<void>
  sendChatTurn(input: DesktopSendChatTurnInput): Promise<ChatThread>
  abortChatTurn(threadId: string): Promise<void>
  resolveAgentApproval(approvalRequestId: string, decision: AgentApprovalDecision): Promise<boolean>
  onAgentEvent(listener: (event: AgentStreamEvent) => void): () => void
  inspectNode(input: { sessionId: string; packageId: string; componentId: string; targetPath: string }): Promise<InspectedDisplayNode | null>
  patchNode(input: PatchDisplayNodeInput): Promise<PatchDisplayNodeResult>
  getProjectSpec(projectPath: string): Promise<ProjectUiSpec>
  saveProjectSpec(input: SaveProjectUiSpecInput): Promise<ProjectUiSpec>
  generateProjectSpecDraft(sessionId: string, projectPath: string): Promise<ProjectUiSpec>
  listCheckpoints(projectPath: string, threadId?: string): Promise<TurnCheckpointMeta[]>
  rollbackTurn(input: { sessionId: string; projectPath: string; checkpointId: string }): Promise<DesktopRollbackTurnResult>
  detectExternalClis(): Promise<ExternalCliEngineStatus[]>
  getAppVersion(): Promise<string>
  checkForUpdates(feedUrl?: string): Promise<UpdateCheckResult>
  openExternalUrl(url: string): Promise<void>
}
