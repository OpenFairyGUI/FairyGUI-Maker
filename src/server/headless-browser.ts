import type { Browser, BrowserContext, Page } from "playwright-core"

import { COOKIE_NAME } from "./auth"

export const HEADLESS_BROWSER_CHANNELS = ["chrome", "msedge", "chromium"] as const
export type HeadlessBrowserChannel = typeof HEADLESS_BROWSER_CHANNELS[number]
export const DEFAULT_HEADLESS_MAX_PAGES = 4
export const DEFAULT_HEADLESS_IDLE_TTL_MS = 10 * 60_000

const LAUNCH_ARGS = ["--use-gl=angle", "--use-angle=swiftshader"]

export type HeadlessPage = Pick<Page, "goto" | "close" | "isClosed" | "once">
export type HeadlessBrowserContext = {
  addCookies: BrowserContext["addCookies"]
  newPage(): Promise<HeadlessPage>
}
export type HeadlessBrowserInstance = {
  browser: Pick<Browser, "close">
  context: HeadlessBrowserContext
}
export type HeadlessBrowserOptions = {
  token: string
  channel?: HeadlessBrowserChannel
  maxPages?: number
  idleTtlMs?: number
  now?: () => number
  isBusy?: (url: string) => boolean
  onPageClosed?: (url: string) => void
  launchBrowser?: () => Promise<HeadlessBrowserInstance>
}

type TrackedPage = { page: HeadlessPage; lastUsedAt: number }

// Host-owned browser for Viewer/Player pages, so Agents can render without a person keeping Workbench open.
// It launches on first use, prefers the installed Chrome or Edge, and never downloads a browser.
export function createHeadlessBrowser({
  token,
  channel,
  maxPages = DEFAULT_HEADLESS_MAX_PAGES,
  idleTtlMs = DEFAULT_HEADLESS_IDLE_TTL_MS,
  now = Date.now,
  isBusy,
  onPageClosed,
  launchBrowser,
}: HeadlessBrowserOptions) {
  if (!Number.isInteger(maxPages) || maxPages < 1) throw new Error("headless maxPages must be a positive integer")
  if (!Number.isFinite(idleTtlMs) || idleTtlMs <= 0) throw new Error("headless idleTtlMs must be a positive number")

  const authorize = async (context: HeadlessBrowserContext, url: string) => {
    // The same HttpOnly cookie the token bootstrap sets; the token never appears in URLs, history or error messages.
    await context.addCookies([{ name: COOKIE_NAME, value: token, url: new URL(url).origin, httpOnly: true, sameSite: "Strict" }])
  }
  let launching: Promise<HeadlessBrowserInstance> | null = null
  // Map insertion order doubles as LRU order: oldest entries are evicted first.
  const pages = new Map<string, TrackedPage>()
  const generations = new Map<string, number>()
  let inFlightOpens = 0
  let lastActivityAt = now()
  let closed = false

  const bumpGeneration = (url: string) => {
    const next = (generations.get(url) ?? 0) + 1
    generations.set(url, next)
    return next
  }

  const closeEntry = async (url: string, entry: TrackedPage) => {
    if (pages.get(url) !== entry) return
    pages.delete(url)
    onPageClosed?.(url)
    await entry.page.close().catch(() => undefined)
  }

  const evictIfNeeded = async (keepUrl: string) => {
    while (pages.size >= maxPages) {
      let victim: [string, TrackedPage] | undefined
      for (const candidate of pages.entries()) {
        if (candidate[0] === keepUrl) continue
        if (!isBusy?.(candidate[0])) {
          victim = candidate
          break
        }
        victim ??= candidate
      }
      if (!victim) return
      bumpGeneration(victim[0])
      await closeEntry(victim[0], victim[1])
    }
  }

  const launch = async (): Promise<HeadlessBrowserInstance> => {
    if (launchBrowser) return launchBrowser()
    const { chromium } = await import("playwright-core")
    const failures: string[] = []
    for (const candidate of channel ? [channel] : ["chrome", "msedge"] as const) {
      try {
        // "chromium" is Playwright's full Chromium in new headless mode (`npx playwright install chromium`), not the separate headless shell.
        const browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS, channel: candidate })
        const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
        // Mark Host-owned headless pages so Workbench does not race MCP agents with unsolicited initial view/render commands.
        await context.addInitScript(() => {
          (globalThis as Record<string, unknown>).__FAIRYGUI_MAKER_HEADLESS__ = true
        })
        return { browser, context }
      } catch (error) {
        failures.push(`${candidate}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`)
      }
    }
    throw new Error(`headless_browser_unavailable: install Google Chrome or Microsoft Edge, or run "npx playwright install chromium" and start Maker with --headless-browser chromium (${failures.join("; ")})`)
  }

  const touch = (url: string) => {
    const timestamp = now()
    lastActivityAt = timestamp
    const current = pages.get(url)
    if (!current || current.page.isClosed()) return
    pages.delete(url)
    pages.set(url, { page: current.page, lastUsedAt: timestamp })
  }

  const prune = async () => {
    if (closed) return
    const timestamp = now()
    for (const [url, entry] of [...pages.entries()]) {
      if (entry.page.isClosed()) {
        pages.delete(url)
        onPageClosed?.(url)
        continue
      }
      if (timestamp - entry.lastUsedAt >= idleTtlMs && !isBusy?.(url)) {
        bumpGeneration(url)
        await closeEntry(url, entry)
      }
    }
    // Reclaim the idle browser process itself once all tabs have aged out; the next open() relaunches lazily.
    if (pages.size === 0 && inFlightOpens === 0 && launching && timestamp - lastActivityAt >= idleTtlMs) {
      const current = launching
      launching = null
      await current.then(({ browser }) => browser.close(), () => undefined)
    }
  }

  return {
    /** Loads a Workbench page and keeps it bounded in an LRU cache; pass reload: true to replace a stale/errored tab. */
    async open(url: string, options: { reload?: boolean } = {}) {
      if (closed) throw new Error("headless_browser_closed")
      lastActivityAt = now()
      const existing = pages.get(url)
      if (!options.reload && existing && !existing.page.isClosed()) {
        touch(url)
        return
      }
      await prune()
      const generation = bumpGeneration(url)
      const stale = pages.get(url)
      if (stale) await closeEntry(url, stale)

      inFlightOpens += 1
      try {
        launching ??= launch().catch((error) => { launching = null; throw error })
        const { context } = await launching
        if (closed) throw new Error("headless_browser_closed")
        if (generations.get(url) !== generation) return
        await evictIfNeeded(url)
        if (closed) throw new Error("headless_browser_closed")
        if (generations.get(url) !== generation) return
        await authorize(context, url)
        const page = await context.newPage()
        if (closed || generations.get(url) !== generation) {
          await page.close().catch(() => undefined)
          if (closed) throw new Error("headless_browser_closed")
          return
        }
        page.once("close", () => {
          if (pages.get(url)?.page !== page) return
          pages.delete(url)
          onPageClosed?.(url)
        })
        try {
          await page.goto(url, { waitUntil: "domcontentloaded" })
        } catch (error) {
          await page.close().catch(() => undefined)
          throw new Error(`headless_page_load_failed: ${url} (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`)
        }
        if (closed || generations.get(url) !== generation) {
          await page.close().catch(() => undefined)
          if (closed) throw new Error("headless_browser_closed")
          return
        }
        if (page.isClosed()) throw new Error(`headless_page_load_failed: ${url} (page closed)`)
        await evictIfNeeded(url)
        if (closed || generations.get(url) !== generation) {
          await page.close().catch(() => undefined)
          if (closed) throw new Error("headless_browser_closed")
          return
        }
        const timestamp = now()
        lastActivityAt = timestamp
        pages.set(url, { page, lastUsedAt: timestamp })
      } finally {
        inFlightOpens -= 1
      }
    },
    touch,
    hasPage(url: string) {
      const current = pages.get(url)
      return Boolean(current && !current.page.isClosed())
    },
    openUrls() {
      return [...pages.keys()]
    },
    async closePage(url: string) {
      bumpGeneration(url)
      const current = pages.get(url)
      if (current) await closeEntry(url, current)
    },
    prune,
    async close() {
      closed = true
      const current = launching
      launching = null
      const entries = [...pages.entries()]
      pages.clear()
      generations.clear()
      await Promise.allSettled(entries.map(([, entry]) => entry.page.close().catch(() => undefined)))
      if (current) await current.then(({ browser }) => browser.close(), () => undefined)
    },
  }
}

export type HeadlessBrowser = ReturnType<typeof createHeadlessBrowser>
