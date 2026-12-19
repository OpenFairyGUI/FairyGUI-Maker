import { randomBytes, randomUUID } from "node:crypto"
import { access } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from "electron"

import {
  getAgentProviderPreset,
  isExternalCliEngineId,
  type AgentSkillTargetId,
  type ExternalCliEngineId,
} from "../agent-catalog"
import type { AgentApprovalDecision } from "../server/agent-runner"
import { COOKIE_NAME } from "../server/auth"
import { startMakerHost } from "../server/host"
import { createElectronHeadlessLauncher } from "./electron-headless"
import type {
  DesktopListProviderModelsInput,
  DesktopSendChatTurnInput,
  DesktopTestAgentConnectionInput,
  McpClientId,
} from "./ipc-contract"
import {
  inspectAgentSkills,
  inspectMcpClients,
  installAgentSkill,
  installMcpClientConfig,
  syncConfiguredMcpClients,
  uninstallMcpClientConfig,
} from "./mcp-installer"
import { DesktopSecretStore } from "./secret-store"
import { checkForDesktopUpdates } from "./updater"

const PREFERRED_PORT = Number(process.env.FAIRYGUI_MAKER_PORT ?? 3847)
const SMOKE_MODE = process.env.FAIRYGUI_MAKER_DESKTOP_SMOKE === "1" || process.argv.includes("--desktop-smoke")
const SMOKE_PROJECT_ARG = (() => {
  const index = process.argv.indexOf("--smoke-project")
  if (index !== -1 && process.argv[index + 1]) return process.argv[index + 1]!
  return process.env.FAIRYGUI_MAKER_DESKTOP_SMOKE_PROJECT ?? ""
})()

const currentDir = path.dirname(fileURLToPath(import.meta.url))

async function resolveWebDist(): Promise<string> {
  const candidates = [
    path.resolve(app.getAppPath(), "dist/web"),
    path.resolve(currentDir, "../dist/web"),
    path.resolve(process.resourcesPath, "app.asar/dist/web"),
    path.resolve(process.resourcesPath, "app/dist/web"),
  ]
  for (const candidate of candidates) {
    if (await access(path.join(candidate, "index.html")).then(() => true, () => false)) {
      return candidate
    }
  }
  throw new Error(`Unable to locate dist/web/index.html. Checked: ${candidates.join(", ")}`)
}

function resolvePreloadPath(): string {
  return path.resolve(currentDir, "preload.cjs")
}

async function startHostWithFallback(options: Parameters<typeof startMakerHost>[0]) {
  const preferred = options?.port ?? PREFERRED_PORT
  try {
    return await startMakerHost({ ...options, port: preferred })
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EADDRINUSE" && preferred !== 0) {
      return await startMakerHost({ ...options, port: 0 })
    }
    throw error
  }
}

let mainWindow: BrowserWindow | null = null
let activeHost: Awaited<ReturnType<typeof startMakerHost>> | null = null
let quitting = false

const singleInstance = SMOKE_MODE || app.requestSingleInstanceLock()
if (!singleInstance) {
  app.quit()
}

app.on("second-instance", () => {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.focus()
})

async function createMainWindow(origin: string, token: string): Promise<BrowserWindow> {
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    show: !SMOKE_MODE,
    title: "FairyGUI Maker",
    backgroundColor: "#14161a",
    webPreferences: {
      preload: resolvePreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  })

  await win.webContents.session.cookies.set({
    url: origin,
    name: COOKIE_NAME,
    value: token,
    httpOnly: true,
    sameSite: "strict",
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url)
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        if (parsed.origin !== origin) void shell.openExternal(url)
      }
    } catch {
      // Ignore malformed URLs.
    }
    return { action: "deny" }
  })

  await win.loadURL(`${origin}/`)
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null
  })
  return win
}

function registerIpc(
  host: Awaited<ReturnType<typeof startMakerHost>>,
  dataDir: string,
  secretStore: DesktopSecretStore,
  tokenPersistent: boolean,
) {
  const getWindow = () => mainWindow ?? BrowserWindow.getFocusedWindow() ?? undefined

  ipcMain.handle("maker:get-host-info", () => ({
    origin: host.origin,
    mcpEndpoint: `${host.origin}/mcp`,
    token: host.token,
    tokenPersistent,
    dataDir,
  }))

  ipcMain.handle("maker:pick-project-directory", async () => {
    const win = getWindow()
    const result = await dialog.showOpenDialog(win ?? ({} as BrowserWindow), {
      title: "打开 FairyGUI 工程文件夹",
      properties: ["openDirectory"],
    })
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  ipcMain.handle("maker:pick-directory", async (_event, options?: { title?: string; defaultPath?: string }) => {
    const win = getWindow()
    const result = await dialog.showOpenDialog(win ?? ({} as BrowserWindow), {
      title: options?.title ?? "选择目录",
      defaultPath: options?.defaultPath,
      properties: ["openDirectory", "createDirectory"],
    })
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  ipcMain.handle("maker:open-in-folder", async (_event, targetPath: string) => {
    if (typeof targetPath !== "string" || !targetPath.trim()) return
    const resolved = path.resolve(targetPath)
    await shell.openPath(resolved)
  })

  ipcMain.handle("maker:list-recent-projects", () => host.desktop.listRecentProjects())
  ipcMain.handle("maker:remove-recent-project", (_event, projectPath: string) => host.desktop.removeRecentProject(projectPath))
  ipcMain.handle("maker:open-project", (_event, projectPath: string) => host.desktop.openProject(projectPath))
  ipcMain.handle("maker:get-project-summary", (_event, projectId: string) => host.desktop.getProjectSummary(projectId))
  ipcMain.handle("maker:save-project", (_event, input) => host.desktop.saveProject(input))
  ipcMain.handle("maker:discard-draft", (_event, sessionId: string) => host.desktop.discardDraft(sessionId))
  ipcMain.handle("maker:publish-project", (_event, input: { sessionId: string; expectedRevision: number }) =>
    host.desktop.publishProject(input.sessionId, input.expectedRevision),
  )
  ipcMain.handle("maker:export-to-game", (_event, input) => host.desktop.exportToGame(input))
  ipcMain.handle("maker:get-export-profile", (_event, projectPath: string) => host.desktop.getExportProfile(projectPath))
  ipcMain.handle("maker:save-export-profile", (_event, input) => host.desktop.saveExportProfile(input))
  ipcMain.handle("maker:analyze-project", (_event, projectId: string) => host.desktop.analyzeProject(projectId))
  ipcMain.handle("maker:preview-slices", (_event, input) => host.desktop.previewSlices(input))
  ipcMain.handle("maker:apply-slices", (_event, input) => host.desktop.applySlices(input))
  ipcMain.handle("maker:decide-save-approval", (_event, input: { approvalRequestId: string; decision: "approve" | "approve-session" | "reject" | "revoke" }) =>
    host.desktop.decideSaveApproval(input.approvalRequestId, input.decision),
  )
  ipcMain.handle("maker:set-project-auto-save", (_event, input: { projectPath: string; enabled: boolean }) =>
    host.desktop.setProjectAutoSave(input.projectPath, input.enabled),
  )
  ipcMain.handle("maker:get-mcp-clients", () => inspectMcpClients({ mcpEndpoint: `${host.origin}/mcp`, token: host.token }))
  ipcMain.handle("maker:install-mcp-client", (_event, clientId: McpClientId) =>
    installMcpClientConfig(clientId, { mcpEndpoint: `${host.origin}/mcp`, token: host.token }),
  )
  ipcMain.handle("maker:uninstall-mcp-client", (_event, clientId: McpClientId) =>
    uninstallMcpClientConfig(clientId, { mcpEndpoint: `${host.origin}/mcp`, token: host.token }),
  )
  ipcMain.handle("maker:sync-mcp-clients", () =>
    syncConfiguredMcpClients({ mcpEndpoint: `${host.origin}/mcp`, token: host.token }),
  )
  ipcMain.handle("maker:get-agent-skills", () => inspectAgentSkills())
  ipcMain.handle("maker:install-agent-skill", (_event, targetId: AgentSkillTargetId) => installAgentSkill(targetId))
  ipcMain.handle("maker:get-secret-status", (_event, key: string) => secretStore.has(key))
  ipcMain.handle("maker:set-secret", (_event, input: { key: string; value: string }) => secretStore.set(input.key, input.value))
  ipcMain.handle("maker:delete-secret", (_event, key: string) => secretStore.delete(key))
  ipcMain.handle("maker:test-agent-connection", async (_event, input: DesktopTestAgentConnectionInput) => {
    const storedKey = secretStore.get(`byok.${input.provider}.apiKey`) ?? ""
    const apiKey = input.apiKeyOverride?.trim() || storedKey
    return await host.desktop.agent.testConnection({
      provider: input.provider,
      model: input.model,
      apiKey,
      baseUrl: input.baseUrl,
      visionEnabled: input.visionEnabled,
    })
  })
  ipcMain.handle("maker:list-provider-models", async (_event, input: DesktopListProviderModelsInput) => {
    const storedKey = secretStore.get(`byok.${input.provider}.apiKey`) ?? ""
    const apiKey = input.apiKeyOverride?.trim() || storedKey
    return await host.desktop.agent.listProviderModels({
      provider: input.provider,
      baseUrl: input.baseUrl,
      apiKey,
    })
  })

  ipcMain.handle("maker:capture-artboards", (_event, input) => host.desktop.captureArtboards(input))
  ipcMain.handle("maker:chat-list-threads", (_event, projectPath: string) => host.desktop.agent.listThreads(projectPath))
  ipcMain.handle("maker:chat-get-thread", (_event, input: { projectPath: string; threadId: string }) =>
    host.desktop.agent.getThread(input.projectPath, input.threadId),
  )
  ipcMain.handle("maker:chat-delete-thread", (_event, input: { projectPath: string; threadId: string }) =>
    host.desktop.agent.deleteThread(input.projectPath, input.threadId),
  )
  ipcMain.handle("maker:chat-abort-turn", (_event, threadId: string) => {
    host.desktop.agent.abortTurn(threadId)
    host.desktop.abortAllExternalCliTurns(threadId)
  })
  ipcMain.handle("maker:chat-resolve-approval", (_event, input: { approvalRequestId: string; decision: AgentApprovalDecision }) =>
    host.desktop.agent.resolveApproval(input.approvalRequestId, input.decision),
  )
  ipcMain.handle("maker:chat-send-turn", async (event, input: DesktopSendChatTurnInput) => {
    const emit = (streamEvent: Parameters<Parameters<typeof host.desktop.agent.runTurn>[1]>[0]) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send("maker:agent-event", streamEvent)
      }
    }

    if (isExternalCliEngineId(input.engine)) {
      return await host.desktop.runExternalCliTurn(
        input.engine,
        {
          threadId: input.threadId,
          projectPath: input.projectPath,
          projectId: input.projectId,
          sessionId: input.sessionId,
          revision: input.revision,
          packages: input.packages,
          prompt: input.prompt,
          contextRef: input.contextRef,
          attachments: input.attachments,
          cliExecutable: input.cliExecutable,
          cliModel: input.cliModel,
          modelConfig: {
            provider: input.provider,
            model: input.model,
            apiKey: "",
            baseUrl: input.baseUrl,
            visionEnabled: input.visionEnabled,
          },
        },
        emit,
      )
    }

    const preset = getAgentProviderPreset(input.provider)
    const apiKey = secretStore.get(`byok.${input.provider}.apiKey`) ?? ""
    if (preset.requiresApiKey && !apiKey) {
      throw new Error(`尚未配置 ${preset.name} 的 API Key，请先点击右上角「模型设置」填入密钥。`)
    }
    return await host.desktop.agent.runTurn(
      {
        threadId: input.threadId,
        projectPath: input.projectPath,
        projectId: input.projectId,
        sessionId: input.sessionId,
        revision: input.revision,
        packages: input.packages,
        prompt: input.prompt,
        contextRef: input.contextRef,
        attachments: input.attachments,
        modelConfig: {
          provider: input.provider,
          model: input.model,
          apiKey,
          baseUrl: input.baseUrl,
          visionEnabled: input.visionEnabled,
        },
      },
      emit,
    )
  })

  ipcMain.handle("maker:inspect-node", (_event, input) => host.desktop.inspectNode(input))
  ipcMain.handle("maker:patch-node", (_event, input) => host.desktop.patchNode(input))
  ipcMain.handle("maker:get-project-spec", (_event, projectPath: string) => host.desktop.getProjectSpec(projectPath))
  ipcMain.handle("maker:save-project-spec", (_event, input) => host.desktop.saveProjectSpec(input))
  ipcMain.handle("maker:generate-project-spec-draft", (_event, input: { sessionId: string; projectPath: string }) =>
    host.desktop.generateProjectSpecDraft(input.sessionId, input.projectPath),
  )
  ipcMain.handle("maker:list-checkpoints", (_event, input: { projectPath: string; threadId?: string }) =>
    host.desktop.listCheckpoints(input.projectPath, input.threadId),
  )
  ipcMain.handle("maker:rollback-turn", (_event, input) => host.desktop.rollbackTurn(input))
  ipcMain.handle("maker:detect-external-clis", (_event, customCommands?: Partial<Record<ExternalCliEngineId, string>>) =>
    host.desktop.detectExternalClis(customCommands),
  )
  ipcMain.handle("maker:get-app-version", () => app.getVersion())
  ipcMain.handle("maker:check-for-updates", (_event, feedUrl?: string) =>
    checkForDesktopUpdates({ currentVersion: app.getVersion(), feedUrl }),
  )
  ipcMain.handle("maker:open-external-url", async (_event, rawUrl: string) => {
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        await shell.openExternal(parsed.toString())
      }
    } catch {
      // Ignore invalid URLs.
    }
  })
}

async function runDesktopSmoke(host: Awaited<ReturnType<typeof startMakerHost>>, win: BrowserWindow) {
  const { default: sharp } = await import("sharp")
  const { Resvg } = await import("@resvg/resvg-js")

  const png = await sharp({
    create: { width: 16, height: 16, channels: 4, background: { r: 64, g: 128, b: 255, alpha: 1 } },
  }).png().toBuffer()
  const svgPng = new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#22c55e"/></svg>').render().asPng()
  const bridgeCheck = await win.webContents.executeJavaScript("Boolean(window.makerDesktop && window.makerDesktop.isDesktop === true)")
  const statusResponse = await fetch(`${host.origin}/api/status`, {
    headers: { Authorization: `Bearer ${host.token}` },
  })
  const statusJson = await statusResponse.json() as { desktop?: { enabled?: boolean }; host?: { status?: string } }

  let openedProjectName: string | null = null
  let headlessPngBytes = 0
  let multiArtboardCount = 0
  let specDraftPackages = 0
  if (SMOKE_PROJECT_ARG) {
    const opened = await host.desktop.openProject(SMOKE_PROJECT_ARG)
    openedProjectName = opened.project.name
    const specDraft = await host.desktop.generateProjectSpecDraft(opened.session.sessionId, opened.session.canonicalProjectPath)
    specDraftPackages = specDraft.commonPackages.length
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js")
    const mcpClient = new Client({ name: "desktop-smoke", version: "1" })
    try {
      await mcpClient.connect(new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${host.token}` } },
      }))
      const listed = (await mcpClient.callTool({
        name: "list_viewer_components",
        arguments: { projectId: opened.project.projectId },
      })).structuredContent as { projects?: Array<{ packages?: Array<{ packageId: string; components: Array<{ id: string }> }>; headlessError?: string }>; headlessError?: string }
      const pkg = listed.projects?.[0]?.packages?.find((candidate) => candidate.components.length > 0)
      if (!pkg) throw new Error(`Smoke project has no renderable components (${JSON.stringify(listed)})`)
      const rendered = await mcpClient.callTool({
        name: "render_component_preview",
        arguments: {
          projectId: opened.project.projectId,
          requestId: randomUUID(),
          packageId: pkg.packageId,
          componentId: pkg.components[0]!.id,
          capture: true,
        },
      })
      if (rendered.isError) throw new Error(`render_component_preview failed: ${JSON.stringify(rendered.content)}`)
      const imageContent = (rendered.content as Array<{ type: string; data?: string }>).find((part) => part.type === "image" && typeof part.data === "string")
      headlessPngBytes = imageContent?.data ? Buffer.from(imageContent.data, "base64").byteLength : 0

      // Also verify Phase 2 sequential multi-artboard capture over the single hidden Electron BrowserWindow.
      const board = await host.desktop.captureArtboards({
        projectId: opened.project.projectId,
        packageId: pkg.packageId,
        componentId: pkg.components[0]!.id,
        artboards: [
          { id: "hd", label: "1280x720", width: 1280, height: 720 },
          { id: "portrait", label: "750x1334", width: 750, height: 1334 },
        ],
      })
      if (!board.ok) throw new Error(`captureArtboards failed: ${board.error.message}`)
      if (board.artboards.every((item) => item.dataUrl.startsWith("data:image/png;base64,") && item.dataUrl.length > 100)) {
        multiArtboardCount = board.artboards.length
      }
    } finally {
      await mcpClient.close().catch(() => undefined)
    }
  }

  const report = {
    ok: bridgeCheck === true
      && statusJson.host?.status === "running"
      && statusJson.desktop?.enabled === true
      && png.byteLength > 0
      && svgPng.byteLength > 0
      && (!SMOKE_PROJECT_ARG || (headlessPngBytes > 0 && multiArtboardCount === 2)),
    origin: host.origin,
    bridgeCheck,
    sharpBytes: png.byteLength,
    resvgBytes: svgPng.byteLength,
    desktopEnabled: statusJson.desktop?.enabled ?? false,
    openedProjectName,
    headlessPngBytes,
    multiArtboardCount,
    specDraftPackages,
  }
  console.log(`DESKTOP_SMOKE_RESULT=${JSON.stringify(report)}`)
  if (!report.ok) throw new Error("Desktop smoke assertions failed")
}

async function bootstrap() {
  if (!singleInstance) return
  Menu.setApplicationMenu(null)

  const dataDir = path.resolve(process.env.FAIRYGUI_MAKER_DATA_DIR ?? path.join(app.getPath("userData"), "maker-data"))
  const webDist = await resolveWebDist()
  const secretStore = new DesktopSecretStore(dataDir)
  await secretStore.init()

  let desktopMcpToken = process.env.FAIRYGUI_MAKER_TOKEN
  let tokenPersistent = Boolean(desktopMcpToken)
  if (!desktopMcpToken && !SMOKE_MODE) {
    try {
      const savedToken = secretStore.get("host.mcpToken")
      if (savedToken && savedToken.length >= 24 && savedToken !== process.env.FAIRYGUI_MAKER_APPROVAL_TOKEN) {
        desktopMcpToken = savedToken
        tokenPersistent = true
      } else {
        const generated = randomBytes(24).toString("base64url")
        await secretStore.set("host.mcpToken", generated)
        desktopMcpToken = generated
        tokenPersistent = true
      }
    } catch {
      tokenPersistent = false
    }
  }

  const host = await startHostWithFallback({
    port: SMOKE_MODE ? 0 : PREFERRED_PORT,
    token: desktopMcpToken,
    dataDir,
    webDist,
    desktopMode: true,
    headless: {
      launchBrowser: createElectronHeadlessLauncher(),
    },
  })
  activeHost = host
  registerIpc(host, dataDir, secretStore, tokenPersistent)
  mainWindow = await createMainWindow(host.origin, host.token)

  if (SMOKE_MODE) {
    try {
      await runDesktopSmoke(host, mainWindow)
      await shutdown()
      app.exit(0)
    } catch (error) {
      console.error("DESKTOP_SMOKE_ERROR:", error)
      await shutdown()
      app.exit(1)
    }
  }
}

async function shutdown() {
  if (quitting) return
  quitting = true
  const host = activeHost
  activeHost = null
  if (host) {
    await host.close().catch(() => undefined)
  }
}

app.whenReady().then(() => {
  void bootstrap().catch(async (error) => {
    console.error("FairyGUI Maker Desktop failed to start:", error)
    if (!SMOKE_MODE) {
      dialog.showErrorBox("FairyGUI Maker 启动失败", error instanceof Error ? error.message : String(error))
    }
    await shutdown()
    app.exit(1)
  })
})

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    void shutdown().finally(() => app.quit())
  }
})

app.on("before-quit", (event) => {
  if (activeHost && !quitting) {
    event.preventDefault()
    void shutdown().finally(() => app.quit())
  }
})
