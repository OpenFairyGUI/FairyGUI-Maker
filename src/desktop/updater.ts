export type UpdateCheckResult = {
  status: "up-to-date" | "update-available" | "error"
  currentVersion: string
  latestVersion?: string
  releaseUrl?: string
  releaseNotes?: string
  checkedAt: string
  error?: string
}

const DEFAULT_UPDATE_FEED = "https://api.github.com/repos/OpenFairyGUI/FairyGUI-Maker/releases/latest"

function parseSemver(raw: string): [number, number, number] | null {
  const cleaned = raw.trim().replace(/^v/i, "").split("-", 1)[0] ?? ""
  const parts = cleaned.split(".")
  if (parts.length < 3) return null
  const nums = parts.slice(0, 3).map((part) => Number.parseInt(part, 10))
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null
  return [nums[0]!, nums[1]!, nums[2]!]
}

export function resolveDesktopAppVersion(input: {
  isPackaged: boolean
  electronAppVersion?: string | null
  electronRuntimeVersion?: string | null
  packageVersion?: string | null
}): string {
  const pkgVer = input.packageVersion?.trim()
  const appVer = input.electronAppVersion?.trim()
  const runtimeVer = input.electronRuntimeVersion?.trim()
  if (input.isPackaged && appVer && appVer !== "0.0.0") {
    return appVer
  }
  if (pkgVer && pkgVer !== "0.0.0") {
    return pkgVer
  }
  if (appVer && appVer !== "0.0.0" && appVer !== runtimeVer) {
    return appVer
  }
  return "0.0.0"
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return a.localeCompare(b)
  for (let i = 0; i < 3; i += 1) {
    if (pa[i]! !== pb[i]!) return pa[i]! - pb[i]!
  }
  return 0
}

export async function checkForDesktopUpdates(options: {
  currentVersion: string
  feedUrl?: string
  fetchImpl?: typeof fetch
}): Promise<UpdateCheckResult> {
  const checkedAt = new Date().toISOString()
  const feedUrl = (options.feedUrl?.trim() || process.env.FAIRYGUI_MAKER_UPDATE_URL?.trim() || DEFAULT_UPDATE_FEED)
  const fetchFn = options.fetchImpl ?? fetch

  try {
    const parsedUrl = new URL(feedUrl)
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      throw new Error("更新检查地址必须使用 http:// 或 https://")
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8_000)
    try {
      const response = await fetchFn(feedUrl, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": `FairyGUI-Maker-Desktop/${options.currentVersion}`,
        },
        signal: controller.signal,
      })
      if (response.status === 404) {
        return {
          status: "up-to-date",
          currentVersion: options.currentVersion,
          latestVersion: options.currentVersion,
          checkedAt,
        }
      }
      if (!response.ok) {
        return {
          status: "error",
          currentVersion: options.currentVersion,
          checkedAt,
          error: `更新服务返回 HTTP ${response.status}`,
        }
      }
      const data = await response.json() as {
        tag_name?: string
        version?: string
        html_url?: string
        url?: string
        body?: string
        notes?: string
      }
      const rawLatest = String(data.tag_name ?? data.version ?? "").trim()
      if (!rawLatest) {
        return {
          status: "error",
          currentVersion: options.currentVersion,
          checkedAt,
          error: "更新元数据缺少版本号字段。",
        }
      }
      const latestVersion = rawLatest.replace(/^v/i, "")
      const hasUpdate = compareSemver(latestVersion, options.currentVersion) > 0
      return {
        status: hasUpdate ? "update-available" : "up-to-date",
        currentVersion: options.currentVersion,
        latestVersion,
        releaseUrl: data.html_url || data.url || "https://github.com/OpenFairyGUI/FairyGUI-Maker/releases",
        releaseNotes: typeof (data.body ?? data.notes) === "string" ? String(data.body ?? data.notes).slice(0, 1200) : undefined,
        checkedAt,
      }
    } finally {
      clearTimeout(timer)
    }
  } catch (error) {
    return {
      status: "error",
      currentVersion: options.currentVersion,
      checkedAt,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
