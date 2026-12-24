import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"

import type { LanguageModel } from "ai"

import type { DesignPluginSecretResolver } from "../design-plugins/host"
import type { AgentModelConfig } from "./agent-runner"
import type { ExternalCliSpawner, LinkedMcpClientChecker, LinkedMcpClientSyncer } from "./external-cli-engine"
import type { HeadlessBrowserChannel, HeadlessBrowserInstance } from "./headless-browser"
import type { ImageGeneratorFn, ImageGenRuntimeConfig } from "./image-providers"

export type BackendSession = {
  id: string
  projectName: string
  revision?: number
  lastSavedRevision?: number
  dirty?: boolean
  lockHeld?: boolean
  createdAt: string
  lastActivityAt?: string
  lastMethod?: string
  lastError?: string | null
}

export type McpSession = {
  id: string | null
  createdAt: string
  lastActivityAt: string
  lastError: string | null
  activeRequests: number
  clientName: string | null
  clientVersion: string | null
  internalCli: string | null
  transport: WebStandardStreamableHTTPServerTransport
  server: McpServer
}

export type BackendActivity = { method: string; sessionId: string | null; at: string; errorCode: string | null }

export type RegisteredProject = {
  projectId: string
  fairyguiProjectId: string
  bindingId: string
  name: string
  directoryName: string
  fairyPath: string
  revision: number
  sourceRevision: string
  sourceOwner: "browser" | "host" | "session"
  backendSession?: { sessionId: string; revision: number; lastSavedRevision: number; dirty: boolean }
  access: "read-only"
  status: "ready"
  viewerUrl: string
  assetManagerUrl: string
  createdAt: string
  updatedAt: string
}

export type HostHttpRequestMeta = {
  method: string
  url: string
  secFetchDest?: string
  secFetchSite?: string
  origin?: string
  hasCookie: boolean
  hasAuthorization: boolean
}

export type StartMakerHostOptions = {
  port?: number
  token?: string
  approvalToken?: string
  runtime?: OpenFairyGuiBackendRuntime
  dataDir?: string
  webDist?: string
  desktopMode?: boolean
  builtinPluginsDir?: string
  sampleProjectsDir?: string
  sampleWorkspaceDir?: string
  resolveDesignPluginSecrets?: DesignPluginSecretResolver
  createAgentModel?: (config: AgentModelConfig) => LanguageModel
  imageGenConfig?: ImageGenRuntimeConfig | null
  generateImage?: ImageGeneratorFn
  externalCliSpawner?: ExternalCliSpawner
  checkLinkedMcpClient?: LinkedMcpClientChecker
  syncLinkedMcpClient?: LinkedMcpClientSyncer
  projectPath?: string
  /** Project directories (or .fairy files) whose ordinary saves need no Workbench approval; force, targetPath and materialize still do. */
  allowSave?: string[]
  /** Render with a Host-owned headless browser when no Workbench page is connected. Off unless requested. */
  headless?: boolean | {
    channel?: HeadlessBrowserChannel
    maxPages?: number
    idleTtlMs?: number
    launchBrowser?: () => Promise<HeadlessBrowserInstance>
    now?: () => number
  }
  /** Optional read-only hook for tests to inspect raw incoming HTTP wire metadata without exposing secret values. */
  onHttpRequest?: (info: HostHttpRequestMeta) => void
}
