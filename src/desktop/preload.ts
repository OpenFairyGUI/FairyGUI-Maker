import { contextBridge, ipcRenderer, webUtils } from "electron"

import type { DesktopMenuAction, DesktopWindowState, MakerDesktopApi } from "./ipc-contract"
import type { DesktopUpdateStateSnapshot } from "./updater"
import type { AgentStreamEvent } from "../server/agent-runner"

const api: MakerDesktopApi = {
  isDesktop: true,
  platform: process.platform,
  getPathForFile: (file) => webUtils.getPathForFile(file),
  getHostInfo: () => ipcRenderer.invoke("maker:get-host-info"),
  pickProjectDirectory: () => ipcRenderer.invoke("maker:pick-project-directory"),
  pickDirectory: (options) => ipcRenderer.invoke("maker:pick-directory", options),
  pickDesignSourceFile: () => ipcRenderer.invoke("maker:pick-design-source-file"),
  openInFolder: (targetPath) => ipcRenderer.invoke("maker:open-in-folder", targetPath),
  revealInFolder: (targetPath) => ipcRenderer.invoke("maker:reveal-in-folder", targetPath),
  openLocalFile: (targetPath) => ipcRenderer.invoke("maker:open-local-file", targetPath),
  pathExists: (targetPath) => ipcRenderer.invoke("maker:path-exists", targetPath),
  copyImageToClipboard: (pngBytes) => ipcRenderer.invoke("maker:copy-image-to-clipboard", pngBytes),
  savePngDialog: (input) => ipcRenderer.invoke("maker:save-png-dialog", input),
  resolveResourceDiskPath: (input) => ipcRenderer.invoke("maker:resolve-resource-disk-path", input),
  setWindowGuardState: (input) => ipcRenderer.invoke("maker:set-window-guard-state", input),
  setNativeTheme: (theme) => ipcRenderer.invoke("maker:set-native-theme", theme),
  getWindowState: () => ipcRenderer.invoke("maker:get-window-state"),
  minimizeWindow: () => ipcRenderer.invoke("maker:window-minimize"),
  toggleMaximizeWindow: () => ipcRenderer.invoke("maker:window-toggle-maximize"),
  closeWindow: () => ipcRenderer.invoke("maker:window-close"),
  onWindowStateChange: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: DesktopWindowState) => listener(state)
    ipcRenderer.on("maker:window-state", wrapped)
    return () => {
      ipcRenderer.removeListener("maker:window-state", wrapped)
    }
  },
  onMenuAction: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, action: DesktopMenuAction) => listener(action)
    ipcRenderer.on("maker:menu-action", wrapped)
    return () => {
      ipcRenderer.removeListener("maker:menu-action", wrapped)
    }
  },
  listRecentProjects: () => ipcRenderer.invoke("maker:list-recent-projects"),
  removeRecentProject: (projectPath) => ipcRenderer.invoke("maker:remove-recent-project", projectPath),
  listSampleProjects: () => ipcRenderer.invoke("maker:list-sample-projects"),
  openSampleProject: (input) => ipcRenderer.invoke("maker:open-sample-project", input),
  createProject: (input) => ipcRenderer.invoke("maker:create-project", input),
  openProject: (projectPath) => ipcRenderer.invoke("maker:open-project", projectPath),
  getProjectSummary: (projectId) => ipcRenderer.invoke("maker:get-project-summary", projectId),
  saveProject: (input) => ipcRenderer.invoke("maker:save-project", input),
  discardDraft: (sessionId) => ipcRenderer.invoke("maker:discard-draft", sessionId),
  publishProject: (sessionId, expectedRevision) => ipcRenderer.invoke("maker:publish-project", { sessionId, expectedRevision }),
  exportToGame: (input) => ipcRenderer.invoke("maker:export-to-game", input),
  getExportProfile: (projectPath) => ipcRenderer.invoke("maker:get-export-profile", projectPath),
  saveExportProfile: (input) => ipcRenderer.invoke("maker:save-export-profile", input),
  analyzeProject: (projectId) => ipcRenderer.invoke("maker:analyze-project", projectId),
  dedupeDuplicateAssets: (input) => ipcRenderer.invoke("maker:dedupe-duplicate-assets", input),
  pruneUnusedAssets: (input) => ipcRenderer.invoke("maker:prune-unused-assets", input),
  previewSlices: (input) => ipcRenderer.invoke("maker:preview-slices", input),
  applySlices: (input) => ipcRenderer.invoke("maker:apply-slices", input),
  pickMediaFiles: () => ipcRenderer.invoke("maker:pick-media-files"),
  importMediaFiles: (input) => ipcRenderer.invoke("maker:import-media-files", input),
  listDesignPlugins: () => ipcRenderer.invoke("maker:list-design-plugins"),
  setDesignPluginEnabled: (pluginId, enabled) => ipcRenderer.invoke("maker:set-design-plugin-enabled", { pluginId, enabled }),
  installDesignPlugin: (sourceDir) => ipcRenderer.invoke("maker:install-design-plugin", sourceDir),
  uninstallDesignPlugin: (pluginId) => ipcRenderer.invoke("maker:uninstall-design-plugin", pluginId),
  reloadDesignPlugins: () => ipcRenderer.invoke("maker:reload-design-plugins"),
  openDesignPluginsFolder: () => ipcRenderer.invoke("maker:open-design-plugins-folder"),
  inspectDesignSource: (input) => ipcRenderer.invoke("maker:inspect-design-source", input),
  extractDesignHandoff: (input) => ipcRenderer.invoke("maker:extract-design-handoff", input),
  compileHandoffToProject: (input) => ipcRenderer.invoke("maker:compile-handoff-to-project", input),
  listDesignHandoffs: (limit) => ipcRenderer.invoke("maker:list-design-handoffs", limit),
  deleteDesignHandoff: (handoffId) => ipcRenderer.invoke("maker:delete-design-handoff", handoffId),
  getHandoffReferenceImage: (handoffId, boardId) => ipcRenderer.invoke("maker:get-handoff-reference-image", { handoffId, boardId }),
  decideSaveApproval: (approvalRequestId, decision) => ipcRenderer.invoke("maker:decide-save-approval", { approvalRequestId, decision }),
  setProjectAutoSave: (projectPath, enabled) => ipcRenderer.invoke("maker:set-project-auto-save", { projectPath, enabled }),
  getMcpClients: () => ipcRenderer.invoke("maker:get-mcp-clients"),
  installMcpClient: (clientId, options) => ipcRenderer.invoke("maker:install-mcp-client", clientId, options),
  uninstallMcpClient: (clientId) => ipcRenderer.invoke("maker:uninstall-mcp-client", clientId),
  syncMcpClients: () => ipcRenderer.invoke("maker:sync-mcp-clients"),
  setupDetectedMcpClients: (options) => ipcRenderer.invoke("maker:setup-detected-mcp-clients", options),
  verifyMcpEndpoint: () => ipcRenderer.invoke("maker:verify-mcp-endpoint"),
  getAgentSkills: () => ipcRenderer.invoke("maker:get-agent-skills"),
  installAgentSkill: (targetId) => ipcRenderer.invoke("maker:install-agent-skill", targetId),
  getSecretStatus: (key) => ipcRenderer.invoke("maker:get-secret-status", key),
  setSecret: (key, value) => ipcRenderer.invoke("maker:set-secret", { key, value }),
  deleteSecret: (key) => ipcRenderer.invoke("maker:delete-secret", key),
  testAgentConnection: (input) => ipcRenderer.invoke("maker:test-agent-connection", input),
  listProviderModels: (input) => ipcRenderer.invoke("maker:list-provider-models", input),
  testImageGenConnection: (input) => ipcRenderer.invoke("maker:test-image-gen-connection", input),
  syncImageGenConfig: (config) => ipcRenderer.invoke("maker:sync-image-gen-config", config),
  captureArtboards: (input) => ipcRenderer.invoke("maker:capture-artboards", input),
  saveVisualBaseline: (input) => ipcRenderer.invoke("maker:save-visual-baseline", input),
  compareVisualBaseline: (input) => ipcRenderer.invoke("maker:compare-visual-baseline", input),
  listChatThreads: (projectPath) => ipcRenderer.invoke("maker:chat-list-threads", projectPath),
  getChatThread: (projectPath, threadId) => ipcRenderer.invoke("maker:chat-get-thread", { projectPath, threadId }),
  archiveChatThread: (projectPath, threadId, archived) => ipcRenderer.invoke("maker:chat-archive-thread", { projectPath, threadId, archived }),
  deleteChatThread: (projectPath, threadId) => ipcRenderer.invoke("maker:chat-delete-thread", { projectPath, threadId }),
  sendChatTurn: (input) => ipcRenderer.invoke("maker:chat-send-turn", input),
  abortChatTurn: (threadId) => ipcRenderer.invoke("maker:chat-abort-turn", threadId),
  resolveAgentApproval: (approvalRequestId, decision) => ipcRenderer.invoke("maker:chat-resolve-approval", { approvalRequestId, decision }),
  resolveAgentAssetApproval: (approvalRequestId, decision) => ipcRenderer.invoke("maker:chat-resolve-asset-approval", { approvalRequestId, decision }),
  regeneratePendingAsset: (input) => ipcRenderer.invoke("maker:chat-regenerate-pending-asset", input),
  findGeneratedAssetByResource: (packageId, resourceId) => ipcRenderer.invoke("maker:find-generated-asset-by-resource", { packageId, resourceId }),
  regenerateGeneratedResource: (input) => ipcRenderer.invoke("maker:regenerate-generated-resource", input),
  onAgentEvent: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: AgentStreamEvent) => listener(payload)
    ipcRenderer.on("maker:agent-event", wrapped)
    return () => {
      ipcRenderer.removeListener("maker:agent-event", wrapped)
    }
  },
  inspectNode: (input) => ipcRenderer.invoke("maker:inspect-node", input),
  patchNode: (input) => ipcRenderer.invoke("maker:patch-node", input),
  getProjectSpec: (projectPath) => ipcRenderer.invoke("maker:get-project-spec", projectPath),
  saveProjectSpec: (input) => ipcRenderer.invoke("maker:save-project-spec", input),
  generateProjectSpecDraft: (sessionId, projectPath) => ipcRenderer.invoke("maker:generate-project-spec-draft", { sessionId, projectPath }),
  lintComponentCraft: (input) => ipcRenderer.invoke("maker:lint-component-craft", input),
  listProjectLocales: (input) => ipcRenderer.invoke("maker:list-project-locales", input),
  extractProjectStrings: (input) => ipcRenderer.invoke("maker:extract-project-strings", input),
  getLocaleStringsXml: (input) => ipcRenderer.invoke("maker:get-locale-strings-xml", input),
  saveLocaleStrings: (input) => ipcRenderer.invoke("maker:save-locale-strings", input),
  deleteLocale: (input) => ipcRenderer.invoke("maker:delete-locale", input),
  exportLocaleFile: (input) => ipcRenderer.invoke("maker:export-locale-file", input),
  importLocaleFile: (input) => ipcRenderer.invoke("maker:import-locale-file", input),
  listCheckpoints: (projectPath, threadId) => ipcRenderer.invoke("maker:list-checkpoints", { projectPath, threadId }),
  rollbackTurn: (input) => ipcRenderer.invoke("maker:rollback-turn", input),
  detectExternalClis: (customCommands) => ipcRenderer.invoke("maker:detect-external-clis", customCommands),
  getAppVersion: () => ipcRenderer.invoke("maker:get-app-version"),
  checkForUpdates: (input) => ipcRenderer.invoke("maker:check-for-updates", input),
  getUpdateState: () => ipcRenderer.invoke("maker:get-update-state"),
  setUpdatePreferences: (patch) => ipcRenderer.invoke("maker:set-update-preferences", patch),
  downloadUpdate: (input) => ipcRenderer.invoke("maker:download-update", input),
  cancelUpdateDownload: () => ipcRenderer.invoke("maker:cancel-update-download"),
  installDownloadedUpdate: (input) => ipcRenderer.invoke("maker:install-downloaded-update", input),
  onUpdateStateChange: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, snapshot: DesktopUpdateStateSnapshot) => listener(snapshot)
    ipcRenderer.on("maker:update-state", wrapped)
    return () => {
      ipcRenderer.removeListener("maker:update-state", wrapped)
    }
  },
  openExternalUrl: (url) => ipcRenderer.invoke("maker:open-external-url", url),
}

contextBridge.exposeInMainWorld("makerDesktop", api)
