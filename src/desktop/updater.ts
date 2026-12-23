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

type ParsedSemver = {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim().replace(/^v/i, "").split("+", 1)[0] ?? ""
  const dashIndex = trimmed.indexOf("-")
  const core = dashIndex >= 0 ? trimmed.slice(0, dashIndex) : trimmed
  const pre = dashIndex >= 0 ? trimmed.slice(dashIndex + 1) : ""
  const parts = core.split(".")
  if (parts.length < 3) return null
  const nums = parts.slice(0, 3).map((part) => Number.parseInt(part, 10))
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null
  return {
    major: nums[0]!,
    minor: nums[1]!,
    patch: nums[2]!,
    prerelease: pre ? pre.split(".").filter(Boolean) : [],
  }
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
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1
  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i += 1) {
    const idA = aPre[i]
    const idB = bPre[i]
    if (idA === undefined) return -1
    if (idB === undefined) return 1
    if (idA === idB) continue
    const numA = /^\d+$/.test(idA)
    const numB = /^\d+$/.test(idB)
    if (numA && numB) return Number.parseInt(idA, 10) - Number.parseInt(idB, 10)
    if (numA) return -1
    if (numB) return 1
    return idA.localeCompare(idB)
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
