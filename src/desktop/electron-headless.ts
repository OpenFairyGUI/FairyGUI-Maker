import { BrowserWindow, session } from "electron"

import type { HeadlessBrowserInstance, HeadlessPage } from "../server/headless-browser"

export type ElectronHeadlessOptions = {
  partition?: string
}

/**
 * Implements Maker's HeadlessBrowserInstance contract using hidden Electron BrowserWindows.
 * Replaces external playwright-core / Chrome / Edge probing inside the desktop shell.
 * Disables backgroundThrottling so LayaAir's requestAnimationFrame loop renders reliably while hidden.
 */
export function createElectronHeadlessLauncher(options: ElectronHeadlessOptions = {}): () => Promise<HeadlessBrowserInstance> {
  const partition = options.partition ?? "maker-headless"

  return async () => {
    const targetSession = session.fromPartition(partition, { cache: false })
    const openWindows = new Set<BrowserWindow>()

    const createHiddenPage = (): HeadlessPage => {
      const win = new BrowserWindow({
        show: false,
        width: 1280,
        height: 720,
        useContentSize: true,
        backgroundColor: "#202226",
        paintWhenInitiallyHidden: true,
        webPreferences: {
          partition,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
          spellcheck: false,
        },
      })
      openWindows.add(win)
      win.webContents.setUserAgent(`${win.webContents.getUserAgent()} FairyGUIMakerHeadless/1`)
      win.webContents.setZoomFactor(1)
      win.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
      win.once("closed", () => {
        openWindows.delete(win)
      })

      const page: HeadlessPage = {
        async goto(url: string) {
          if (win.isDestroyed()) throw new Error("electron_headless_window_destroyed")
          await win.loadURL(url)
          return null
        },
        async close() {
          if (!win.isDestroyed()) win.destroy()
          openWindows.delete(win)
        },
        isClosed() {
          return win.isDestroyed()
        },
        once(event: string, listener: (...args: any[]) => void) {
          if (event === "close") {
            win.once("closed", () => listener())
          }
          return page as never
        },
      }
      return page
    }

    return {
      browser: {
        async close() {
          for (const win of [...openWindows]) {
            if (!win.isDestroyed()) win.destroy()
          }
          openWindows.clear()
        },
      },
      context: {
        async addCookies(cookies) {
          for (const cookie of cookies) {
            if (!cookie.url) continue
            await targetSession.cookies.set({
              url: cookie.url,
              name: cookie.name,
              value: cookie.value,
              httpOnly: cookie.httpOnly ?? true,
              sameSite: cookie.sameSite === "Lax" ? "lax" : cookie.sameSite === "None" ? "no_restriction" : "strict",
            })
          }
        },
        async newPage() {
          return createHiddenPage()
        },
      },
    }
  }
}
