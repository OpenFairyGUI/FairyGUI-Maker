import { randomBytes, randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import { access, mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, Menu, nativeImage, nativeTheme, safeStorage, screen, shell } from "electron"

import {
  getAgentProviderPreset,
  getImageGenProviderPreset,
  isExternalCliEngineId,
  type AgentProviderId,
  type AgentSkillTargetId,
  type ExternalCliEngineId,
} from "../agent-catalog"
import type { AgentApprovalDecision, AgentAssetApprovalDecision } from "../server/agent-runner"
import { COOKIE_NAME } from "../server/auth"
import { startMakerHost } from "../server/host"
import { PACKAGE_VERSION } from "../server/host-config"
import type { ImageGenRuntimeConfig } from "../server/image-providers"
import {
  getMakerConfigFilePaths,
  readConfigTextWithLegacyFallback,
  resolveReadableConfigPath,
  writeConfigFileAtomic,
} from "../server/maker-paths"
import { compareBaselineWithPng, saveBaselineFromPng } from "../server/visual-baselines"
import { createElectronHeadlessLauncher } from "./electron-headless"
import type {
  DesktopCompareVisualBaselineInput,
  DesktopImageGenClientConfig,
  DesktopListProviderModelsInput,
  DesktopMenuAction,
  DesktopRegenerateResourceInput,
  DesktopSaveVisualBaselineInput,
  DesktopSendChatTurnInput,
  DesktopTestAgentConnectionInput,
  DesktopTestImageGenConnectionInput,
  DesktopThemePreference,
  DesktopWindowState,
  McpClientId,
  McpInstallOptions,
} from "./ipc-contract"
import {
  inspectAgentSkills,
  inspectMcpClients,
  installAgentSkill,
  installMcpClientConfig,
  setupDetectedMcpClients,
  syncConfiguredMcpClients,
  uninstallMcpClientConfig,
  verifyMcpEndpoint,
} from "./mcp-installer"
import { DesktopSecretStore } from "./secret-store"
import {
  DesktopUpdateManager,
  resolveDesktopAppVersion,
  type DesktopUpdatePreferences,
  type UpdateChannel,
  type UpdateInstallLaunchResult,
} from "./updater"
import { canSendToWebContents, safeSendToIpcTarget, safeSendToWindow } from "./webcontents-safe"
import { loadWindowState, saveWindowState, type PersistedWindowState } from "./window-state"

const PREFERRED_PORT = Number(process.env.FAIRYGUI_MAKER_PORT ?? 3847)
const SMOKE_MODE = process.env.FAIRYGUI_MAKER_DESKTOP_SMOKE === "1" || process.argv.includes("--desktop-smoke")
const SMOKE_SKIP_WEBGL = process.env.FAIRYGUI_MAKER_DESKTOP_SMOKE_SKIP_WEBGL === "1" || process.argv.includes("--skip-webgl")
const SMOKE_PROJECT_ARG = (() => {
  const index = process.argv.indexOf("--smoke-project")
  if (index !== -1 && process.argv[index + 1]) return process.argv[index + 1]!
  return process.env.FAIRYGUI_MAKER_DESKTOP_SMOKE_PROJECT ?? ""
})()

// Allow CI smoke runs on GPU-less VMs (such as macos-15-intel) to render WebGL via ANGLE SwiftShader
// without changing hardware GPU defaults for normal desktop users.
if (SMOKE_MODE && (process.env.FAIRYGUI_MAKER_SOFTWARE_GL === "1" || process.argv.includes("--software-gl"))) {
  app.commandLine.appendSwitch("use-gl", "angle")
  app.commandLine.appendSwitch("use-angle", "swiftshader")
  app.commandLine.appendSwitch("enable-unsafe-swiftshader")
  app.commandLine.appendSwitch("disable-gpu-sandbox")
}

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

async function resolveSampleProjectsDir(): Promise<string | undefined> {
  const candidates = [
    path.resolve(process.resourcesPath, "examples"),
    path.resolve(app.getAppPath(), "examples"),
    path.resolve(currentDir, "../examples"),
  ]
  for (const candidate of candidates) {
    if (await access(path.join(candidate, "jelly-match-demo", "JellyMatchDemo.fairy")).then(() => true, () => false)) {
      return candidate
    }
  }
  return undefined
}

function resolveSampleWorkspaceDir(): string {
  try {
    const documents = app.getPath("documents")
    if (documents) return path.join(documents, "FairyGUI Maker Examples")
  } catch {
    // Fall back to a sibling directory beside maker-data under userData.
  }
  return path.join(app.getPath("userData"), "sample-projects")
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
let activeDataDir: string | null = null
let activeUpdateManager: DesktopUpdateManager | null = null
let startupUpdateTimer: ReturnType<typeof setTimeout> | null = null
let quitting = false
let windowGuardState: { sessionId: string | null; projectName: string | null; isAiStreaming: boolean } = {
  sessionId: null,
  projectName: null,
  isAiStreaming: false,
}

function getDesktopAppVersion(): string {
  return resolveDesktopAppVersion({
    isPackaged: app.isPackaged,
    electronAppVersion: app.getVersion(),
    electronRuntimeVersion: process.versions.electron,
    packageVersion: PACKAGE_VERSION,
  })
}

function readWindowState(win: BrowserWindow | null | undefined): DesktopWindowState {
  if (!win || win.isDestroyed()) {
    return { isMaximized: false, isFullScreen: false, isFocused: false }
  }
  return {
    isMaximized: win.isMaximized(),
    isFullScreen: win.isFullScreen(),
    isFocused: win.isFocused(),
  }
}

function resolveWindowBgColor(theme: DesktopThemePreference): string {
  const isDark = theme === "dark" || (theme === "system" && nativeTheme.shouldUseDarkColors)
  return isDark ? "#14161a" : "#f8f9fb"
}

async function loadPersistedThemePreference(dataDir?: string): Promise<DesktopThemePreference> {
  if (!dataDir) return "dark"
  try {
    const paths = getMakerConfigFilePaths(dataDir, "theme")
    const text = await readConfigTextWithLegacyFallback(paths.path, paths.legacyPath)
    if (!text) return "dark"
    const parsed = JSON.parse(text) as { theme?: unknown }
    if (parsed.theme === "dark" || parsed.theme === "light" || parsed.theme === "system") return parsed.theme
  } catch {
    // Use default theme.
  }
  return "dark"
}

async function persistThemePreference(dataDir: string | null, theme: DesktopThemePreference): Promise<void> {
  if (!dataDir) return
  const paths = getMakerConfigFilePaths(dataDir, "theme")
  await writeConfigFileAtomic(paths.path, JSON.stringify({ theme }, null, 2), { legacyPath: paths.legacyPath })
}

async function dispatchUndoOrRedoToWindow(win: BrowserWindow | null, action: DesktopMenuAction): Promise<void> {
  if (!win || win.isDestroyed() || !canSendToWebContents(win.webContents)) return
  try {
    const isTyping = await win.webContents.executeJavaScript(
      `(() => { const el = document.activeElement; return Boolean(el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)); })()`,
      true,
    )
    if (win.isDestroyed() || !canSendToWebContents(win.webContents)) return
    if (isTyping) {
      if (action === "undo") win.webContents.undo()
      else win.webContents.redo()
      return
    }
  } catch {
    // Fall through to studio edit action when the render frame is still usable.
  }
  safeSendToWindow(win, "maker:menu-action", action)
}

function configureApplicationMenu() {
  if (process.platform === "darwin") {
    const template: Electron.MenuItemConstructorOptions[] = [
      { role: "appMenu" },
      {
        label: "Edit",
        submenu: [
          {
            label: "Undo",
            accelerator: "CmdOrCtrl+Z",
            click: (_item, focusedWindow) => {
              void dispatchUndoOrRedoToWindow((focusedWindow as BrowserWindow | undefined) ?? mainWindow, "undo")
            },
          },
          {
            label: "Redo",
            accelerator: "Shift+CmdOrCtrl+Z",
            click: (_item, focusedWindow) => {
              void dispatchUndoOrRedoToWindow((focusedWindow as BrowserWindow | undefined) ?? mainWindow, "redo")
            },
          },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "pasteAndMatchStyle" },
          { role: "delete" },
          { role: "selectAll" },
        ],
      },
      {
        label: "View",
        submenu: [
          { role: "reload" },
          { role: "forceReload" },
          { role: "toggleDevTools" },
          { type: "separator" },
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      },
      { role: "windowMenu" },
    ]
    Menu.setApplicationMenu(Menu.buildFromTemplate(template))
    return
  }
  Menu.setApplicationMenu(null)
}

const singleInstance = SMOKE_MODE || app.requestSingleInstanceLock()
if (!singleInstance) {
  app.quit()
}

app.on("second-instance", () => {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.focus()
})

async function createMainWindow(origin: string, token: string, dataDir?: string): Promise<BrowserWindow> {
  const persistedTheme = await loadPersistedThemePreference(dataDir)
  nativeTheme.themeSource = persistedTheme
  const windowStatePaths = dataDir ? getMakerConfigFilePaths(dataDir, "windowState") : null
  const windowStatePath = windowStatePaths?.path ?? null
  const readableWindowStatePath = !SMOKE_MODE && windowStatePaths
    ? await resolveReadableConfigPath(windowStatePaths.path, windowStatePaths.legacyPath)
    : null
  const initialState: PersistedWindowState = !SMOKE_MODE && readableWindowStatePath
    ? await loadWindowState(readableWindowStatePath, screen.getAllDisplays())
    : { width: 1440, height: 920, isMaximized: false }

  const win = new BrowserWindow({
    ...(initialState.x !== undefined && initialState.y !== undefined ? { x: initialState.x, y: initialState.y } : {}),
    width: initialState.width,
    height: initialState.height,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    frame: false,
    title: "FairyGUI Maker",
    backgroundColor: resolveWindowBgColor(persistedTheme),
    webPreferences: {
      preload: resolvePreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  })

  let lastNormalBounds = {
    x: initialState.x,
    y: initialState.y,
    width: initialState.width,
    height: initialState.height,
  }
  let saveBoundsTimer: ReturnType<typeof setTimeout> | null = null
  const persistCurrentWindowState = () => {
    if (SMOKE_MODE || !windowStatePath || win.isDestroyed()) return
    const maximized = win.isMaximized()
    if (!maximized && !win.isMinimized()) {
      lastNormalBounds = win.getBounds()
    }
    const payload: PersistedWindowState = {
      ...(lastNormalBounds.x !== undefined && lastNormalBounds.y !== undefined
        ? { x: lastNormalBounds.x, y: lastNormalBounds.y }
        : {}),
      width: lastNormalBounds.width,
      height: lastNormalBounds.height,
      isMaximized: maximized,
    }
    void saveWindowState(windowStatePath, payload).catch(() => undefined)
  }
  const schedulePersistWindowState = () => {
    if (SMOKE_MODE || !windowStatePath) return
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
    saveBoundsTimer = setTimeout(() => {
      saveBoundsTimer = null
      persistCurrentWindowState()
    }, 250)
  }

  let windowClosing = false
  const emitWindowState = () => {
    if (windowClosing) return
    safeSendToWindow(win, "maker:window-state", readWindowState(win))
  }
  win.on("maximize", emitWindowState)
  win.on("unmaximize", emitWindowState)
  win.on("enter-full-screen", emitWindowState)
  win.on("leave-full-screen", emitWindowState)
  win.on("focus", emitWindowState)
  win.on("blur", emitWindowState)
  win.webContents.on("did-finish-load", emitWindowState)
  win.webContents.on("will-prevent-unload", () => {
    windowClosing = false
  })
  win.webContents.once("destroyed", () => {
    windowClosing = true
  })

  if (!SMOKE_MODE && windowStatePath) {
    win.on("resize", schedulePersistWindowState)
    win.on("move", schedulePersistWindowState)
    win.on("maximize", schedulePersistWindowState)
    win.on("unmaximize", schedulePersistWindowState)
  }

  if (!SMOKE_MODE) {
    win.once("ready-to-show", () => {
      if (win.isDestroyed()) return
      if (initialState.isMaximized) win.maximize()
      if (!win.isVisible()) win.show()
    })
  }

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

  // Native text-editing context menu for inputs, textareas, and selected prose.
  // Custom Radix ContextMenu triggers call event.preventDefault(), so they will not collide.
  win.webContents.on("context-menu", (_event, params) => {
    const hasSelection = Boolean(params.selectionText?.trim())
    if (!params.isEditable && !hasSelection) return
    const items: Electron.MenuItemConstructorOptions[] = []
    if (params.isEditable) {
      items.push({ label: "剪切", role: "cut", enabled: params.editFlags.canCut })
    }
    if (params.isEditable || hasSelection) {
      items.push({ label: "复制", role: "copy", enabled: params.editFlags.canCopy })
    }
    if (params.isEditable) {
      items.push({ label: "粘贴", role: "paste", enabled: params.editFlags.canPaste })
      if (params.editFlags.canDelete) {
        items.push({ label: "删除", role: "delete" })
      }
      items.push({ type: "separator" })
      items.push({ label: "全选", role: "selectAll", enabled: params.editFlags.canSelectAll })
    } else if (hasSelection) {
      items.push({ type: "separator" })
      items.push({ label: "全选", role: "selectAll", enabled: params.editFlags.canSelectAll })
    }
    if (items.length > 0 && !win.isDestroyed()) {
      Menu.buildFromTemplate(items).popup({ window: win })
    }
  })

  let allowWindowClose = false
  let confirmingClose = false
  win.on("close", (event) => {
    if (saveBoundsTimer) {
      clearTimeout(saveBoundsTimer)
      saveBoundsTimer = null
    }
    persistCurrentWindowState()
    if (SMOKE_MODE || allowWindowClose) {
      windowClosing = true
      return
    }
    const host = activeHost
    const guardSessionId = windowGuardState.sessionId
    const snapshot = host && guardSessionId ? host.desktop.getSessionGuardSnapshot(guardSessionId) : null
    const hasUnsaved = Boolean(snapshot?.dirty)
    const isAiStreaming = windowGuardState.isAiStreaming
    if (!hasUnsaved && !isAiStreaming) {
      windowClosing = true
      return
    }

    event.preventDefault()
    if (confirmingClose) return
    confirmingClose = true

    void (async () => {
      try {
        if (hasUnsaved && snapshot && host) {
          const projectLabel = snapshot.projectName || windowGuardState.projectName || "当前工程"
          const { response } = await dialog.showMessageBox(win, {
            type: "warning",
            title: "存在未保存的工程草稿",
            message: `工程「${projectLabel}」还有未保存到磁盘的草稿改动${isAiStreaming ? "（且 AI 任务正在执行）" : ""}。`,
            detail: "如果直接退出，当前内存中的未保存草稿将丢失。你可以选择先保存到磁盘后再退出。",
            buttons: ["保存并退出", "放弃更改并退出", "取消"],
            defaultId: 0,
            cancelId: 2,
            noLink: true,
          })
          if (response === 0) {
            try {
              await host.desktop.saveProject({
                sessionId: snapshot.sessionId,
                expectedRevision: snapshot.revision,
              })
              allowWindowClose = true
              if (!win.isDestroyed()) win.close()
            } catch (error) {
              dialog.showErrorBox(
                "保存失败，已取消退出",
                error instanceof Error ? error.message : String(error),
              )
            }
            return
          }
          if (response === 1) {
            allowWindowClose = true
            if (!win.isDestroyed()) win.close()
          }
          return
        }

        const { response } = await dialog.showMessageBox(win, {
          type: "warning",
          title: "AI 任务正在进行中",
          message: "内置 AI 助手仍在执行当前修改任务，确定直接退出吗？",
          detail: "退出后将中止当前轮次的生成与工具调用。",
          buttons: ["强制退出", "取消"],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        })
        if (response === 0) {
          allowWindowClose = true
          if (!win.isDestroyed()) win.close()
        }
      } finally {
        confirmingClose = false
      }
    })()
  })

  await win.loadURL(`${origin}/`)
  if (!SMOKE_MODE && !win.isDestroyed() && !win.isVisible()) {
    win.show()
  }
  win.on("closed", () => {
    windowClosing = true
    if (saveBoundsTimer) {
      clearTimeout(saveBoundsTimer)
      saveBoundsTimer = null
    }
    if (mainWindow === win) {
      mainWindow = null
      windowGuardState = { sessionId: null, projectName: null, isAiStreaming: false }
    }
  })
  return win
}

function registerIpc(
  host: Awaited<ReturnType<typeof startMakerHost>>,
  dataDir: string,
  secretStore: DesktopSecretStore,
  tokenPersistent: boolean,
  updateManager: DesktopUpdateManager,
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

  ipcMain.handle("maker:pick-design-source-file", async () => {
    const win = getWindow()
    const enabledExts = host.desktop
      .listDesignPlugins()
      .filter((plugin) => plugin.enabled)
      .flatMap((plugin) => plugin.extensions.map((ext) => ext.replace(/^\./, "")))
    const extensions = [...new Set(["psd", "fig", ...enabledExts])]
    const result = await dialog.showOpenDialog(win ?? ({} as BrowserWindow), {
      title: "选择设计稿文件（PSD / Figma .fig）",
      properties: ["openFile"],
      filters: [
        { name: "支持的设计稿", extensions },
        { name: "所有文件", extensions: ["*"] },
      ],
    })
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  ipcMain.handle("maker:open-in-folder", async (_event, targetPath: string) => {
    if (typeof targetPath !== "string" || !targetPath.trim()) return
    const resolved = path.resolve(targetPath)
    await shell.openPath(resolved)
  })

  ipcMain.handle("maker:reveal-in-folder", async (_event, targetPath: string) => {
    if (typeof targetPath !== "string" || !targetPath.trim()) {
      return { ok: false, error: "目标路径为空。" }
    }
    const resolved = path.resolve(targetPath)
    const exists = await access(resolved).then(() => true, () => false)
    if (!exists) {
      return { ok: false, error: `本地路径不存在：${resolved}` }
    }
    shell.showItemInFolder(resolved)
    return { ok: true }
  })

  ipcMain.handle("maker:open-local-file", async (_event, targetPath: string) => {
    if (typeof targetPath !== "string" || !targetPath.trim()) {
      return { ok: false, error: "目标路径为空。" }
    }
    const resolved = path.resolve(targetPath)
    const exists = await access(resolved).then(() => true, () => false)
    if (!exists) {
      return { ok: false, error: `本地文件不存在：${resolved}` }
    }
    const errorMessage = await shell.openPath(resolved)
    return errorMessage ? { ok: false, error: errorMessage } : { ok: true }
  })

  ipcMain.handle("maker:path-exists", async (_event, targetPath: string) => {
    if (typeof targetPath !== "string" || !targetPath.trim()) return false
    return access(path.resolve(targetPath)).then(() => true, () => false)
  })

  ipcMain.handle("maker:copy-image-to-clipboard", async (_event, pngBytes: Uint8Array) => {
    try {
      const buffer = Buffer.from(pngBytes)
      const img = nativeImage.createFromBuffer(buffer)
      if (img.isEmpty()) {
        return { ok: false, error: "截图数据无效，无法写入系统剪贴板。" }
      }
      const normalized = new Uint8Array(buffer.byteLength)
      normalized.set(buffer)
      await clipboard.write([new ClipboardItem({ "image/png": new Blob([normalized.buffer], { type: "image/png" }) })])
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle("maker:save-png-dialog", async (_event, input: { defaultFileName: string; pngBytes: Uint8Array }) => {
    const win = getWindow()
    const safeName = (input?.defaultFileName || "fairygui-capture.png").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    const result = await dialog.showSaveDialog(win ?? ({} as BrowserWindow), {
      title: "保存画布截图",
      defaultPath: path.join(app.getPath("pictures"), safeName.toLowerCase().endsWith(".png") ? safeName : `${safeName}.png`),
      filters: [{ name: "PNG 图片", extensions: ["png"] }],
    })
    if (result.canceled || !result.filePath) {
      return { ok: false as const, canceled: true }
    }
    try {
      await writeFile(result.filePath, Buffer.from(input.pngBytes))
      return { ok: true as const, filePath: result.filePath }
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle("maker:resolve-resource-disk-path", (_event, input: { sessionId: string; packageId: string; resourceId?: string }) =>
    host.desktop.resolveResourceDiskPath(input),
  )

  ipcMain.handle("maker:set-window-guard-state", (_event, input: { sessionId: string | null; projectName?: string | null; isAiStreaming?: boolean }) => {
    windowGuardState = {
      sessionId: typeof input?.sessionId === "string" && input.sessionId.trim() ? input.sessionId : null,
      projectName: typeof input?.projectName === "string" && input.projectName.trim() ? input.projectName : null,
      isAiStreaming: Boolean(input?.isAiStreaming),
    }
  })

  ipcMain.handle("maker:set-native-theme", async (_event, theme: DesktopThemePreference) => {
    const next: DesktopThemePreference = theme === "light" || theme === "system" ? theme : "dark"
    nativeTheme.themeSource = next
    const win = getWindow()
    if (win && !win.isDestroyed()) {
      win.setBackgroundColor(resolveWindowBgColor(next))
    }
    await persistThemePreference(activeDataDir, next).catch(() => undefined)
  })

  ipcMain.handle("maker:save-visual-baseline", (_event, input: DesktopSaveVisualBaselineInput) => {
    const win = getWindow()
    const userAgent = win && !win.isDestroyed() && !win.webContents.isDestroyed()
      ? win.webContents.getUserAgent()
      : null
    return saveBaselineFromPng(host.visualBaselines, {
      suite: input.suite,
      key: input.key,
      png: Buffer.from(input.pngBytes),
      mode: input.mode,
      view: input.view,
      userAgent,
      source: input.source,
      replace: input.replace,
      reason: input.reason ?? null,
    })
  })

  ipcMain.handle("maker:compare-visual-baseline", (_event, input: DesktopCompareVisualBaselineInput) => {
    const win = getWindow()
    const userAgent = win && !win.isDestroyed() && !win.webContents.isDestroyed()
      ? win.webContents.getUserAgent()
      : null
    return compareBaselineWithPng(host.visualBaselines, {
      suite: input.suite,
      key: input.key,
      png: Buffer.from(input.pngBytes),
      mode: input.mode,
      view: input.view,
      userAgent,
      tolerance: input.tolerance,
    })
  })

  ipcMain.handle("maker:list-recent-projects", () => host.desktop.listRecentProjects())
  ipcMain.handle("maker:remove-recent-project", (_event, projectPath: string) => host.desktop.removeRecentProject(projectPath))
  ipcMain.handle("maker:list-sample-projects", () => host.desktop.listSampleProjects())
  ipcMain.handle("maker:open-sample-project", (_event, input) => host.desktop.openSampleProject(input))
  ipcMain.handle("maker:create-project", (_event, input) => host.desktop.createProject(input))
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
  ipcMain.handle("maker:dedupe-duplicate-assets", (_event, input) => host.desktop.dedupeDuplicateAssets(input))
  ipcMain.handle("maker:prune-unused-assets", (_event, input) => host.desktop.pruneUnusedAssets(input))
  ipcMain.handle("maker:preview-slices", (_event, input) => host.desktop.previewSlices(input))
  ipcMain.handle("maker:apply-slices", (_event, input) => host.desktop.applySlices(input))
  ipcMain.handle("maker:pick-media-files", async () => {
    const win = getWindow()
    const result = await dialog.showOpenDialog(win ?? ({} as BrowserWindow), {
      title: "选择外部媒体资源（音效 / 位图字体 / 序列帧 / Spine）",
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: "支持的外部媒体", extensions: ["wav", "mp3", "ogg", "fnt", "jta", "json", "skel", "png", "jpg", "webp"] },
        { name: "音效 (WAV / MP3 / OGG)", extensions: ["wav", "mp3", "ogg"] },
        { name: "位图字体 (BMFont .fnt)", extensions: ["fnt"] },
        { name: "序列帧 (.jta / PNG 序列)", extensions: ["jta", "png", "jpg", "webp"] },
        { name: "Spine 骨骼 (.json / .skel)", extensions: ["json", "skel"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    })
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths
  })
  ipcMain.handle("maker:import-media-files", (_event, input) => host.desktop.importMediaFiles(input))
  ipcMain.handle("maker:list-design-plugins", () => host.desktop.listDesignPlugins())
  ipcMain.handle("maker:set-design-plugin-enabled", (_event, input: { pluginId: string; enabled: boolean }) =>
    host.desktop.setDesignPluginEnabled(input.pluginId, input.enabled),
  )
  ipcMain.handle("maker:install-design-plugin", (_event, sourceDir: string) =>
    host.desktop.installExternalDesignPlugin(sourceDir),
  )
  ipcMain.handle("maker:uninstall-design-plugin", (_event, pluginId: string) =>
    host.desktop.uninstallExternalDesignPlugin(pluginId),
  )
  ipcMain.handle("maker:reload-design-plugins", () => host.desktop.reloadDesignPlugins())
  ipcMain.handle("maker:open-design-plugins-folder", async () => {
    const dir = host.desktop.getExternalDesignPluginsDir()
    await mkdir(dir, { recursive: true })
    await shell.openPath(dir)
  })
  ipcMain.handle("maker:inspect-design-source", (_event, input) => host.desktop.inspectDesignSource(input))
  ipcMain.handle("maker:extract-design-handoff", (_event, input) => host.desktop.extractDesignHandoff(input))
  ipcMain.handle("maker:compile-handoff-to-project", (_event, input: { handoffId: string; outputDir: string }) =>
    host.desktop.compileHandoffToProject(input),
  )
  ipcMain.handle("maker:list-design-handoffs", (_event, limit?: number) => host.desktop.listDesignHandoffs(limit))
  ipcMain.handle("maker:delete-design-handoff", (_event, handoffId: string) => host.desktop.deleteDesignHandoff(handoffId))
  ipcMain.handle("maker:get-handoff-reference-image", async (_event, input: { handoffId: string; boardId?: string }) => {
    const ref = await host.desktop.getHandoffReferenceImage(input.handoffId, input.boardId)
    if (!ref) return null
    return {
      name: `${ref.board.name || "reference"}.png`,
      mimeType: "image/png",
      dataBase64: ref.base64,
      dataUrl: ref.dataUrl,
    }
  })
  ipcMain.handle("maker:decide-save-approval", (_event, input: { approvalRequestId: string; decision: "approve" | "approve-session" | "reject" | "revoke" }) =>
    host.desktop.decideSaveApproval(input.approvalRequestId, input.decision),
  )
  ipcMain.handle("maker:set-project-auto-save", (_event, input: { projectPath: string; enabled: boolean }) =>
    host.desktop.setProjectAutoSave(input.projectPath, input.enabled),
  )
  ipcMain.handle("maker:get-mcp-clients", () => inspectMcpClients({ mcpEndpoint: `${host.origin}/mcp`, token: host.token }))
  ipcMain.handle("maker:install-mcp-client", (_event, clientId: McpClientId, options?: McpInstallOptions) =>
    installMcpClientConfig(clientId, { mcpEndpoint: `${host.origin}/mcp`, token: host.token }, options),
  )
  ipcMain.handle("maker:uninstall-mcp-client", (_event, clientId: McpClientId) =>
    uninstallMcpClientConfig(clientId, { mcpEndpoint: `${host.origin}/mcp`, token: host.token }),
  )
  ipcMain.handle("maker:sync-mcp-clients", () =>
    syncConfiguredMcpClients({ mcpEndpoint: `${host.origin}/mcp`, token: host.token }),
  )
  ipcMain.handle("maker:setup-detected-mcp-clients", (_event, options?: McpInstallOptions) =>
    setupDetectedMcpClients({ mcpEndpoint: `${host.origin}/mcp`, token: host.token }, options),
  )
  ipcMain.handle("maker:verify-mcp-endpoint", () =>
    verifyMcpEndpoint({ mcpEndpoint: `${host.origin}/mcp`, token: host.token }),
  )
  ipcMain.handle("maker:get-agent-skills", () => inspectAgentSkills())
  ipcMain.handle("maker:install-agent-skill", (_event, targetId: AgentSkillTargetId) => installAgentSkill(targetId))
  ipcMain.handle("maker:get-secret-status", (_event, key: string) => secretStore.has(key))
  ipcMain.handle("maker:set-secret", (_event, input: { key: string; value: string }) => secretStore.set(input.key, input.value))
  ipcMain.handle("maker:delete-secret", (_event, key: string) => secretStore.delete(key))
  ipcMain.handle("maker:test-agent-connection", async (_event, input: DesktopTestAgentConnectionInput) => {
    const storedKey = (await secretStore.get(`byok.${input.provider}.apiKey`)) ?? ""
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
    const storedKey = (await secretStore.get(`byok.${input.provider}.apiKey`)) ?? ""
    const apiKey = input.apiKeyOverride?.trim() || storedKey
    return await host.desktop.agent.listProviderModels({
      provider: input.provider,
      baseUrl: input.baseUrl,
      apiKey,
    })
  })

  const resolveImageGenRuntimeConfig = async (
    clientConfig: DesktopImageGenClientConfig | null | undefined,
    fallbackChatProvider?: AgentProviderId,
    apiKeyOverride?: string,
  ): Promise<ImageGenRuntimeConfig | null> => {
    if (!clientConfig?.enabled) return null
    const preset = getImageGenProviderPreset(clientConfig.provider)
    let resolvedKey = apiKeyOverride?.trim() || ""
    if (!resolvedKey && clientConfig.reuseChatApiKey) {
      const chatProvider = clientConfig.reuseFromChatProvider
        ?? fallbackChatProvider
        ?? preset.linkedChatProviders[0]
      if (chatProvider) {
        resolvedKey = (await secretStore.get(`byok.${chatProvider}.apiKey`)) ?? ""
      }
    }
    if (!resolvedKey) {
      resolvedKey = (await secretStore.get(`imageGen.${clientConfig.provider}.apiKey`)) ?? ""
    }
    return {
      enabled: true,
      provider: clientConfig.provider,
      model: clientConfig.model.trim() || preset.defaultModel,
      apiKey: resolvedKey,
      baseUrl: clientConfig.baseUrl?.trim() || undefined,
      maxImagesPerTurn: clientConfig.maxImagesPerTurn,
    }
  }

  ipcMain.handle("maker:test-image-gen-connection", async (_event, input: DesktopTestImageGenConnectionInput) => {
    const runtimeCfg = await resolveImageGenRuntimeConfig(
      {
        enabled: true,
        provider: input.provider,
        model: input.model,
        baseUrl: input.baseUrl,
        reuseChatApiKey: input.reuseChatApiKey,
        reuseFromChatProvider: input.reuseFromChatProvider,
      },
      input.reuseFromChatProvider,
      input.apiKeyOverride,
    )
    if (!runtimeCfg) {
      return { ok: false as const, latencyMs: 0, error: "图像生成配置无效。" }
    }
    return await host.desktop.testImageGenConnection(runtimeCfg)
  })
  ipcMain.handle("maker:sync-image-gen-config", async (_event, config: DesktopImageGenClientConfig | null) => {
    const runtimeCfg = await resolveImageGenRuntimeConfig(config, config?.reuseFromChatProvider)
    return host.desktop.setHostImageGenConfig(runtimeCfg)
  })
  ipcMain.handle("maker:chat-resolve-asset-approval", (_event, input: { approvalRequestId: string; decision: AgentAssetApprovalDecision }) =>
    host.desktop.agent.resolveAssetApproval(input.approvalRequestId, input.decision),
  )
  ipcMain.handle("maker:chat-regenerate-pending-asset", (_event, input: { approvalRequestId: string; assetId: string; prompt: string }) =>
    host.desktop.agent.regeneratePendingAsset(input),
  )
  ipcMain.handle("maker:find-generated-asset-by-resource", (_event, input: { packageId: string; resourceId: string }) =>
    host.desktop.findGeneratedAssetByResource(input.packageId, input.resourceId),
  )
  ipcMain.handle("maker:regenerate-generated-resource", async (_event, input: DesktopRegenerateResourceInput) => {
    const runtimeCfg = await resolveImageGenRuntimeConfig(input.imageGen, input.imageGen.reuseFromChatProvider)
    if (!runtimeCfg) {
      return {
        ok: false as const,
        error: { code: "image_gen_disabled", message: "请先在「设置 → 图像生成」中启用并配置 AI 生图模型。" },
      }
    }
    return await host.desktop.regenerateGeneratedResource({
      projectId: input.projectId,
      sessionId: input.sessionId,
      expectedRevision: input.expectedRevision,
      packageId: input.packageId,
      resourceId: input.resourceId,
      prompt: input.prompt,
      transparent: input.transparent,
      scale9: input.scale9,
      category: input.category,
      config: runtimeCfg,
    })
  })

  ipcMain.handle("maker:capture-artboards", (_event, input) => host.desktop.captureArtboards(input))
  ipcMain.handle("maker:chat-list-threads", (_event, projectPath: string) => host.desktop.agent.listThreads(projectPath))
  ipcMain.handle("maker:chat-get-thread", (_event, input: { projectPath: string; threadId: string }) =>
    host.desktop.agent.getThread(input.projectPath, input.threadId),
  )
  ipcMain.handle("maker:chat-archive-thread", (_event, input: { projectPath: string; threadId: string; archived: boolean }) =>
    host.desktop.agent.setThreadArchived(input.projectPath, input.threadId, input.archived),
  )
  ipcMain.handle("maker:chat-delete-thread", (_event, input: { projectPath: string; threadId: string }) => {
    host.desktop.abortAllExternalCliTurns(input.threadId)
    return host.desktop.agent.deleteThread(input.projectPath, input.threadId)
  })
  ipcMain.handle("maker:chat-abort-turn", (_event, threadId: string) => {
    host.desktop.agent.abortTurn(threadId)
    host.desktop.abortAllExternalCliTurns(threadId)
  })
  ipcMain.handle("maker:chat-resolve-approval", (_event, input: { approvalRequestId: string; decision: AgentApprovalDecision }) =>
    host.desktop.agent.resolveApproval(input.approvalRequestId, input.decision),
  )
  ipcMain.handle("maker:chat-send-turn", async (event, input: DesktopSendChatTurnInput) => {
    const sender = event.sender
    const senderFrame = event.senderFrame
    let activeThreadId = input.threadId
    let senderGone = false
    const abortActiveTurn = () => {
      senderGone = true
      if (!activeThreadId) return
      host.desktop.agent.abortTurn(activeThreadId)
      host.desktop.abortAllExternalCliTurns(activeThreadId)
    }
    sender.once("destroyed", abortActiveTurn)
    sender.once("render-process-gone", abortActiveTurn)

    const emit = (streamEvent: Parameters<Parameters<typeof host.desktop.agent.runTurn>[1]>[0]) => {
      if (streamEvent.threadId) activeThreadId = streamEvent.threadId
      if (senderGone) {
        abortActiveTurn()
        return
      }
      safeSendToIpcTarget(sender, senderFrame, "maker:agent-event", streamEvent)
    }

    try {
      if (isExternalCliEngineId(input.engine)) {
        const syncedImageGen = await resolveImageGenRuntimeConfig(input.imageGen, input.provider)
        host.desktop.setHostImageGenConfig(syncedImageGen)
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
            handoffRef: input.handoffRef,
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
            imageGenConfig: syncedImageGen ? { ...syncedImageGen, apiKey: "" } : null,
          },
          emit,
        )
      }

      const preset = getAgentProviderPreset(input.provider)
      const apiKey = (await secretStore.get(`byok.${input.provider}.apiKey`)) ?? ""
      if (preset.requiresApiKey && !apiKey) {
        throw new Error(`尚未配置 ${preset.name} 的 API Key，请先点击右上角「模型设置」填入密钥。`)
      }
      const imageGenConfig = await resolveImageGenRuntimeConfig(input.imageGen, input.provider)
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
          handoffRef: input.handoffRef,
          attachments: input.attachments,
          modelConfig: {
            provider: input.provider,
            model: input.model,
            apiKey,
            baseUrl: input.baseUrl,
            visionEnabled: input.visionEnabled,
          },
          imageGenConfig,
          assetInsertMode: input.assetInsertMode,
        },
        emit,
      )
    } finally {
      if (!sender.isDestroyed()) {
        sender.removeListener("destroyed", abortActiveTurn)
        sender.removeListener("render-process-gone", abortActiveTurn)
      }
    }
  })

  ipcMain.handle("maker:inspect-node", (_event, input) => host.desktop.inspectNode(input))
  ipcMain.handle("maker:patch-node", (_event, input) => host.desktop.patchNode(input))
  ipcMain.handle("maker:get-project-spec", (_event, projectPath: string) => host.desktop.getProjectSpec(projectPath))
  ipcMain.handle("maker:save-project-spec", (_event, input) => host.desktop.saveProjectSpec(input))
  ipcMain.handle("maker:generate-project-spec-draft", (_event, input: { sessionId: string; projectPath: string }) =>
    host.desktop.generateProjectSpecDraft(input.sessionId, input.projectPath),
  )
  ipcMain.handle("maker:lint-component-craft", (_event, input) => host.desktop.lintComponentCraft(input))
  ipcMain.handle("maker:list-project-locales", (_event, input) => host.desktop.listProjectLocales(input))
  ipcMain.handle("maker:extract-project-strings", (_event, input) => host.desktop.extractProjectStrings(input))
  ipcMain.handle("maker:get-locale-strings-xml", (_event, input) => host.desktop.getLocaleStringsXml(input))
  ipcMain.handle("maker:save-locale-strings", (_event, input) => host.desktop.saveLocaleStrings(input))
  ipcMain.handle("maker:delete-locale", (_event, input) => host.desktop.deleteLocale(input))
  ipcMain.handle("maker:export-locale-file", async (event, input: { sessionId: string; projectPath: string; locale?: string; format: "xml" | "csv" }) => {
    try {
      const win = BrowserWindow.fromWebContents(event.sender) ?? getWindow()
      const suffix = input.locale ? `_${input.locale}` : "_source"
      const defaultFile = `strings${suffix}.${input.format}`
      const saveRes = await dialog.showSaveDialog(win ?? ({} as BrowserWindow), {
        title: input.format === "xml" ? "导出 FairyGUI 多语言 strings.xml" : "导出多语言 CSV 表格",
        defaultPath: path.join(input.projectPath, defaultFile),
        filters: input.format === "xml"
          ? [{ name: "FairyGUI Strings XML", extensions: ["xml"] }]
          : [{ name: "CSV 表格 (UTF-8)", extensions: ["csv"] }],
      })
      if (saveRes.canceled || !saveRes.filePath) return { ok: true, canceled: true }
      let content = ""
      if (input.format === "xml" && input.locale) {
        const res = await host.desktop.getLocaleStringsXml({ projectPath: input.projectPath, locale: input.locale })
        content = res.stringsXml
      }
      if (!content) {
        const exported = await host.desktop.exportLocaleCsv({ sessionId: input.sessionId, locale: input.locale })
        if (!exported.ok) return { ok: false, error: exported.error }
        content = input.format === "csv" ? exported.csv : exported.stringsXml
      }
      await writeFile(saveRes.filePath, content, "utf-8")
      return { ok: true, filePath: saveRes.filePath }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle("maker:import-locale-file", async (event, input: { sessionId: string; projectId?: string; locale: string; merge?: boolean }) => {
    try {
      const win = BrowserWindow.fromWebContents(event.sender) ?? getWindow()
      const openRes = await dialog.showOpenDialog(win ?? ({} as BrowserWindow), {
        title: `导入 ${input.locale} 译文文件（strings.xml 或 CSV）`,
        properties: ["openFile"],
        filters: [{ name: "多语言文件 (XML / CSV)", extensions: ["xml", "csv"] }],
      })
      if (openRes.canceled || openRes.filePaths.length === 0) return { ok: true, canceled: true }
      const filePath = openRes.filePaths[0]!
      const text = await readFile(filePath, "utf-8")
      const isCsv = filePath.toLowerCase().endsWith(".csv")
      const saved = await host.desktop.saveLocaleStrings({
        sessionId: input.sessionId,
        projectId: input.projectId,
        locale: input.locale,
        ...(isCsv ? { csvText: text } : { stringsXml: text }),
        merge: input.merge,
      })
      if (!saved.ok) return { ok: false, error: saved.error }
      return {
        ok: true,
        locale: saved.locale,
        translatedCount: saved.stats.translatedCount,
        coveragePercent: saved.stats.coveragePercent,
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle("maker:list-checkpoints", (_event, input: { projectPath: string; threadId?: string }) =>
    host.desktop.listCheckpoints(input.projectPath, input.threadId),
  )
  ipcMain.handle("maker:rollback-turn", (_event, input) => host.desktop.rollbackTurn(input))
  ipcMain.handle("maker:detect-external-clis", (_event, customCommands?: Partial<Record<ExternalCliEngineId, string>>) =>
    host.desktop.detectExternalClis(customCommands),
  )
  ipcMain.handle("maker:get-window-state", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? getWindow()
    return readWindowState(win)
  })
  ipcMain.handle("maker:window-minimize", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? getWindow()
    if (win && !win.isDestroyed()) win.minimize()
  })
  ipcMain.handle("maker:window-toggle-maximize", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? getWindow()
    if (!win || win.isDestroyed()) return readWindowState(null)
    if (win.isFullScreen()) {
      win.setFullScreen(false)
    } else if (win.isMaximized()) {
      win.unmaximize()
    } else {
      win.maximize()
    }
    return readWindowState(win)
  })
  ipcMain.handle("maker:window-close", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? getWindow()
    if (win && !win.isDestroyed()) {
      setImmediate(() => {
        if (!win.isDestroyed()) win.close()
      })
    }
  })

  ipcMain.handle("maker:get-app-version", () => getDesktopAppVersion())
  ipcMain.handle(
    "maker:check-for-updates",
    (_event, input?: string | { channel?: UpdateChannel; feedUrl?: string; ignoreSkip?: boolean }) => {
      if (typeof input === "string") {
        return updateManager.checkForUpdates({ feedUrl: input, ignoreSkip: true })
      }
      return updateManager.checkForUpdates({
        channel: input?.channel,
        feedUrl: input?.feedUrl,
        ignoreSkip: input?.ignoreSkip ?? true,
      })
    },
  )
  ipcMain.handle("maker:get-update-state", () => updateManager.getState())
  ipcMain.handle(
    "maker:set-update-preferences",
    (_event, patch: Partial<Pick<DesktopUpdatePreferences, "channel" | "autoCheckOnStartup" | "skippedVersion">>) =>
      updateManager.updatePreferences(patch ?? {}),
  )
  ipcMain.handle("maker:download-update", (_event, input?: { assetName?: string }) =>
    updateManager.downloadUpdate(input),
  )
  ipcMain.handle("maker:cancel-update-download", () => updateManager.cancelDownload())
  ipcMain.handle(
    "maker:install-downloaded-update",
    async (event, input?: { quitAfterLaunch?: boolean }): Promise<UpdateInstallLaunchResult> => {
      const state = updateManager.getState()
      const dl = state.download
      if (dl.status !== "ready" || !dl.filePath) {
        return { ok: false, error: "尚未下载就绪的安装包。" }
      }
      const updatesRoot = path.resolve(dataDir, "updates")
      const resolvedFile = path.resolve(dl.filePath)
      if (!resolvedFile.startsWith(updatesRoot + path.sep)) {
        return { ok: false, error: "更新包路径超出安全下载目录，已拒绝启动。" }
      }
      const exists = await access(resolvedFile).then(() => true, () => false)
      if (!exists) {
        return { ok: false, error: "已下载的安装包文件不存在，请重新下载。" }
      }

      const win = BrowserWindow.fromWebContents(event.sender) ?? getWindow()
      const quitAfterLaunch = input?.quitAfterLaunch ?? (dl.assetKind === "win-nsis")

      if (quitAfterLaunch && !SMOKE_MODE) {
        const snapshot = windowGuardState.sessionId
          ? host.desktop.getSessionGuardSnapshot(windowGuardState.sessionId)
          : null
        const hasUnsaved = Boolean(snapshot?.dirty)
        const isAiStreaming = windowGuardState.isAiStreaming
        if (hasUnsaved || isAiStreaming) {
          const detailParts: string[] = []
          if (hasUnsaved) detailParts.push(`当前工程「${snapshot?.projectName || windowGuardState.projectName || "当前工程"}」有未保存修改`)
          if (isAiStreaming) detailParts.push("AI 对话仍在生成中")
          const choice = await dialog.showMessageBox(win ?? ({} as BrowserWindow), {
            type: "warning",
            title: "启动安装前确认",
            message: `${detailParts.join("，且")}。启动安装器将关闭 FairyGUI Maker，是否继续？`,
            detail: "建议先保存工程草稿后再安装更新；也可以选择先保存再手动启动下载目录中的安装程序。",
            buttons: ["仍要启动安装并退出", "取消"],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
          })
          if (choice.response !== 0) {
            return { ok: false, error: "已取消启动安装器，请先保存工程修改后再重试。" }
          }
        }
      }

      if (process.platform === "win32" && dl.assetKind === "win-nsis") {
        try {
          const child = spawn(resolvedFile, [], {
            detached: true,
            stdio: "ignore",
            shell: false,
          })
          child.unref()
          if (quitAfterLaunch) {
            setTimeout(() => {
              void shutdown().finally(() => app.exit(0))
            }, 350)
          }
          return {
            ok: true,
            action: "launched-installer",
            filePath: resolvedFile,
            shouldQuit: quitAfterLaunch,
            message: quitAfterLaunch
              ? "已启动 Windows 安装向导，应用即将自动退出以完成覆盖安装。"
              : "已启动 Windows 安装向导。",
          }
        } catch (error) {
          return { ok: false, error: `启动安装程序失败：${error instanceof Error ? error.message : String(error)}` }
        }
      }

      if (process.platform === "darwin" && dl.assetKind === "mac-dmg") {
        const openError = await shell.openPath(resolvedFile)
        if (openError) {
          return { ok: false, error: `打开 DMG 镜像失败：${openError}` }
        }
        return {
          ok: true,
          action: "opened-dmg",
          filePath: resolvedFile,
          shouldQuit: false,
          gatekeeperCommand: dl.gatekeeperCommand,
          message: "已挂载并打开 macOS DMG 镜像：请将 FairyGUI Maker.app 拖入「应用程序」替换旧版，首次启动如遇 Gatekeeper 拦截请执行下方命令。",
        }
      }

      shell.showItemInFolder(resolvedFile)
      return {
        ok: true,
        action: "revealed-file",
        filePath: resolvedFile,
        shouldQuit: false,
        gatekeeperCommand: dl.gatekeeperCommand,
        message: dl.assetKind === "win-portable"
          ? "已在资源管理器中定位便携版新程序，关闭当前应用后替换运行即可。"
          : "已在文件夹中定位已校验的更新包，解压或替换后即可启动新版本。",
      }
    },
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
  const svgPng = new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#22c55e"/></svg>', {
    font: { loadSystemFonts: false },
  }).render().asPng()
  const bridgeCheck = await win.webContents.executeJavaScript("Boolean(window.makerDesktop && window.makerDesktop.isDesktop === true)")
  const appVersion = await win.webContents.executeJavaScript("window.makerDesktop.getAppVersion()") as string
  const windowStateCheck = await win.webContents.executeJavaScript(
    "window.makerDesktop.getWindowState().then((s) => Boolean(s && typeof s.isMaximized === 'boolean' && typeof s.isFullScreen === 'boolean' && typeof s.isFocused === 'boolean'))",
  ) as boolean
  const statusResponse = await fetch(`${host.origin}/api/status`, {
    headers: { Authorization: `Bearer ${host.token}` },
  })
  const statusJson = await statusResponse.json() as { desktop?: { enabled?: boolean }; host?: { status?: string } }
  const sampleProjects = await host.desktop.listSampleProjects()
  const jellySampleAvailable = sampleProjects.some((item) => item.id === "jelly-match-demo" && item.available)
  const slackerSampleAvailable = sampleProjects.some((item) => item.id === "slacker-squad-demo" && item.available)
  const [psdPluginHealth, figmaPluginHealth] = await Promise.all([
    host.desktop.checkDesignPluginHealth("maker.builtin.psd"),
    host.desktop.checkDesignPluginHealth("maker.builtin.figma"),
  ])
  const psdPluginHealthy = psdPluginHealth.ready === true
  const figmaPluginHealthy = figmaPluginHealth.ready === true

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
      const outline = await mcpClient.callTool({
        name: "openfairygui_backend_get_project_outline",
        arguments: { sessionId: opened.session.sessionId },
      })
      if (outline.isError) throw new Error(`get_project_outline failed: ${JSON.stringify(outline.content)}`)

      if (!SMOKE_SKIP_WEBGL) {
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
      }
    } finally {
      await mcpClient.close().catch(() => undefined)
    }
  }

  const report = {
    ok: bridgeCheck === true
      && appVersion === getDesktopAppVersion()
      && appVersion !== process.versions.electron
      && windowStateCheck === true
      && statusJson.host?.status === "running"
      && statusJson.desktop?.enabled === true
      && jellySampleAvailable === true
      && slackerSampleAvailable === true
      && psdPluginHealthy === true
      && figmaPluginHealthy === true
      && png.byteLength > 0
      && svgPng.byteLength > 0
      && (!SMOKE_PROJECT_ARG || SMOKE_SKIP_WEBGL || (headlessPngBytes > 0 && multiArtboardCount === 2)),
    origin: host.origin,
    bridgeCheck,
    appVersion,
    windowStateCheck,
    sharpBytes: png.byteLength,
    resvgBytes: svgPng.byteLength,
    desktopEnabled: statusJson.desktop?.enabled ?? false,
    jellySampleAvailable,
    slackerSampleAvailable,
    psdPluginHealthy,
    figmaPluginHealthy,
    openedProjectName,
    webglSkipped: SMOKE_SKIP_WEBGL,
    headlessPngBytes,
    multiArtboardCount,
    specDraftPackages,
  }
  console.log(`DESKTOP_SMOKE_RESULT=${JSON.stringify(report)}`)
  if (!report.ok) throw new Error("Desktop smoke assertions failed")
}

async function bootstrap() {
  if (!singleInstance) return
  configureApplicationMenu()
  app.setAboutPanelOptions?.({
    applicationName: "FairyGUI Maker",
    applicationVersion: getDesktopAppVersion(),
    version: `Electron ${process.versions.electron}`,
    copyright: "Copyright © OpenFairyGUI Contributors",
  })

  const dataDir = path.resolve(process.env.FAIRYGUI_MAKER_DATA_DIR ?? path.join(app.getPath("userData"), "maker-data"))
  const webDist = await resolveWebDist()
  const sampleProjectsDir = await resolveSampleProjectsDir()
  const sampleWorkspaceDir = resolveSampleWorkspaceDir()
  const secretStore = new DesktopSecretStore(dataDir, safeStorage)
  await secretStore.init()

  let desktopMcpToken = process.env.FAIRYGUI_MAKER_TOKEN
  let tokenPersistent = Boolean(desktopMcpToken)
  if (!desktopMcpToken && !SMOKE_MODE) {
    try {
      const savedToken = await secretStore.get("host.mcpToken")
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
    sampleProjectsDir,
    sampleWorkspaceDir,
    checkLinkedMcpClient: async (clientId) => {
      if (!activeHost) return null
      const clients = await inspectMcpClients({ mcpEndpoint: `${activeHost.origin}/mcp`, token: activeHost.token })
      const matched = clients.find((item) => item.id === clientId)
      return matched
        ? {
          configured: matched.configured,
          endpointMatches: matched.endpointMatches,
          tokenMatches: matched.tokenMatches,
          configMatches: matched.configMatches,
          configIssue: matched.configIssue,
          configPath: matched.configPath,
        }
        : null
    },
    syncLinkedMcpClient: async (clientId) => {
      if (!activeHost) return { ok: false, error: "Maker Host 尚未就绪" }
      const res = await installMcpClientConfig(
        clientId,
        { mcpEndpoint: `${activeHost.origin}/mcp`, token: activeHost.token },
        { includeSkill: true },
      )
      return res.ok ? { ok: true, message: res.message } : { ok: false, error: res.error }
    },
    resolveDesignPluginSecrets: async (keys) => {
      const resolved: Record<string, string> = {}
      for (const key of keys) {
        if (!key.startsWith("plugin.")) continue
        try {
          const val = await secretStore.get(key)
          if (val) resolved[key] = val
        } catch {
          // Ignore unavailable OS credential storage.
        }
      }
      return resolved
    },
    headless: {
      launchBrowser: createElectronHeadlessLauncher(),
    },
  })
  activeHost = host
  activeDataDir = dataDir
  const updateManager = new DesktopUpdateManager({
    dataDir,
    currentVersion: getDesktopAppVersion(),
  })
  await updateManager.init()
  activeUpdateManager = updateManager
  updateManager.subscribe((snapshot) => {
    for (const win of BrowserWindow.getAllWindows()) {
      safeSendToWindow(win, "maker:update-state", snapshot)
    }
  })

  registerIpc(host, dataDir, secretStore, tokenPersistent, updateManager)
  // Silently keep already-configured external MCP clients aligned with the current port, token, and latest tool rules.
  if (!SMOKE_MODE) {
    void syncConfiguredMcpClients({ mcpEndpoint: `${host.origin}/mcp`, token: host.token }).catch(() => undefined)
  }
  mainWindow = await createMainWindow(host.origin, host.token, dataDir)

  if (!SMOKE_MODE && updateManager.getState().preferences.autoCheckOnStartup) {
    startupUpdateTimer = setTimeout(() => {
      startupUpdateTimer = null
      if (!quitting && activeUpdateManager === updateManager) {
        void updateManager.checkForUpdates({ ignoreSkip: false }).catch(() => undefined)
      }
    }, 4_500)
    startupUpdateTimer.unref?.()
  }

  if (SMOKE_MODE) {
    try {
      await runDesktopSmoke(host, mainWindow)
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy()
      await shutdown()
      app.exit(0)
    } catch (error) {
      console.error("DESKTOP_SMOKE_ERROR:", error)
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy()
      await shutdown()
      app.exit(1)
    }
  }
}

async function shutdown() {
  if (quitting) return
  quitting = true
  if (startupUpdateTimer) {
    clearTimeout(startupUpdateTimer)
    startupUpdateTimer = null
  }
  activeUpdateManager?.dispose()
  activeUpdateManager = null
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

app.on("activate", () => {
  if (process.platform !== "darwin" || SMOKE_MODE || quitting || !activeHost) return
  if (BrowserWindow.getAllWindows().length === 0 && !mainWindow) {
    void createMainWindow(activeHost.origin, activeHost.token, activeDataDir ?? undefined).then((win) => {
      mainWindow = win
    }).catch((error) => {
      console.error("Failed to recreate main window on macOS activate:", error)
    })
  }
})

app.on("before-quit", (event) => {
  if (activeHost && !quitting) {
    event.preventDefault()
    void shutdown().finally(() => app.quit())
  }
})
