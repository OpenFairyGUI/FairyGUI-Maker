import { contextBridge, ipcRenderer, webUtils } from "electron"

import type { MakerDesktopApi } from "./ipc-contract"
import type { AgentStreamEvent } from "../server/agent-runner"

const api: MakerDesktopApi = {
  isDesktop: true,
  platform: process.platform,
  getPathForFile: (file) => webUtils.getPathForFile(file),
  getHostInfo: () => ipcRenderer.invoke("maker:get-host-info"),
  pickProjectDirectory: () => ipcRenderer.invoke("maker:pick-project-directory"),
  pickDirectory: (options) => ipcRenderer.invoke("maker:pick-directory", options),
  openInFolder: (targetPath) => ipcRenderer.invoke("maker:open-in-folder", targetPath),
  listRecentProjects: () => ipcRenderer.invoke("maker:list-recent-projects"),
  removeRecentProject: (projectPath) => ipcRenderer.invoke("maker:remove-recent-project", projectPath),
  openProject: (projectPath) => ipcRenderer.invoke("maker:open-project", projectPath),
  getProjectSummary: (projectId) => ipcRenderer.invoke("maker:get-project-summary", projectId),
  saveProject: (input) => ipcRenderer.invoke("maker:save-project", input),
  discardDraft: (sessionId) => ipcRenderer.invoke("maker:discard-draft", sessionId),
  publishProject: (sessionId, expectedRevision) => ipcRenderer.invoke("maker:publish-project", { sessionId, expectedRevision }),
  exportToGame: (input) => ipcRenderer.invoke("maker:export-to-game", input),
  getExportProfile: (projectPath) => ipcRenderer.invoke("maker:get-export-profile", projectPath),
  saveExportProfile: (input) => ipcRenderer.invoke("maker:save-export-profile", input),
  analyzeProject: (projectId) => ipcRenderer.invoke("maker:analyze-project", projectId),
  previewSlices: (input) => ipcRenderer.invoke("maker:preview-slices", input),
  applySlices: (input) => ipcRenderer.invoke("maker:apply-slices", input),
  decideSaveApproval: (approvalRequestId, decision) => ipcRenderer.invoke("maker:decide-save-approval", { approvalRequestId, decision }),
  setProjectAutoSave: (projectPath, enabled) => ipcRenderer.invoke("maker:set-project-auto-save", { projectPath, enabled }),
  getMcpClients: () => ipcRenderer.invoke("maker:get-mcp-clients"),
  installMcpClient: (clientId) => ipcRenderer.invoke("maker:install-mcp-client", clientId),
  uninstallMcpClient: (clientId) => ipcRenderer.invoke("maker:uninstall-mcp-client", clientId),
  syncMcpClients: () => ipcRenderer.invoke("maker:sync-mcp-clients"),
  getAgentSkills: () => ipcRenderer.invoke("maker:get-agent-skills"),
  installAgentSkill: (targetId) => ipcRenderer.invoke("maker:install-agent-skill", targetId),
  getSecretStatus: (key) => ipcRenderer.invoke("maker:get-secret-status", key),
  setSecret: (key, value) => ipcRenderer.invoke("maker:set-secret", { key, value }),
  deleteSecret: (key) => ipcRenderer.invoke("maker:delete-secret", key),
  testAgentConnection: (input) => ipcRenderer.invoke("maker:test-agent-connection", input),
  listProviderModels: (input) => ipcRenderer.invoke("maker:list-provider-models", input),
  captureArtboards: (input) => ipcRenderer.invoke("maker:capture-artboards", input),
  listChatThreads: (projectPath) => ipcRenderer.invoke("maker:chat-list-threads", projectPath),
  getChatThread: (projectPath, threadId) => ipcRenderer.invoke("maker:chat-get-thread", { projectPath, threadId }),
  deleteChatThread: (projectPath, threadId) => ipcRenderer.invoke("maker:chat-delete-thread", { projectPath, threadId }),
  sendChatTurn: (input) => ipcRenderer.invoke("maker:chat-send-turn", input),
  abortChatTurn: (threadId) => ipcRenderer.invoke("maker:chat-abort-turn", threadId),
  resolveAgentApproval: (approvalRequestId, decision) => ipcRenderer.invoke("maker:chat-resolve-approval", { approvalRequestId, decision }),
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
  listCheckpoints: (projectPath, threadId) => ipcRenderer.invoke("maker:list-checkpoints", { projectPath, threadId }),
  rollbackTurn: (input) => ipcRenderer.invoke("maker:rollback-turn", input),
  detectExternalClis: (customCommands) => ipcRenderer.invoke("maker:detect-external-clis", customCommands),
  getAppVersion: () => ipcRenderer.invoke("maker:get-app-version"),
  checkForUpdates: (feedUrl) => ipcRenderer.invoke("maker:check-for-updates", feedUrl),
  openExternalUrl: (url) => ipcRenderer.invoke("maker:open-external-url", url),
}

contextBridge.exposeInMainWorld("makerDesktop", api)
