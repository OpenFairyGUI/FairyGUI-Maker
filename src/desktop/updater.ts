import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import { access, mkdir, readdir, rename, rm, stat, unlink } from "node:fs/promises"
import path from "node:path"

import {
  getMakerConfigFilePaths,
  readConfigTextWithLegacyFallback,
  writeConfigFileAtomic,
} from "../server/maker-paths"

export type UpdateChannel = "stable" | "prerelease"
export type UpdateAssetKind = "win-nsis" | "win-portable" | "mac-dmg" | "mac-zip"
export type UpdateChecksumSource = "sha256sums" | "github-digest" | "none"

export type UpdateAssetInfo = {
  name: string
  downloadUrl: string
  size: number
  kind: UpdateAssetKind
  platform: "win32" | "darwin"
  arch: "x64" | "arm64"
  sha256?: string
  checksumSource?: UpdateChecksumSource
  recommended?: boolean
}

export type UpdateCheckResult = {
  status: "up-to-date" | "update-available" | "error"
  currentVersion: string
  channel: UpdateChannel
  latestVersion?: string
  tagName?: string
  releaseName?: string
  isPrerelease?: boolean
  publishedAt?: string
  releaseUrl?: string
  releaseNotes?: string
  matchedAsset?: UpdateAssetInfo | null
  availableAssets?: UpdateAssetInfo[]
  checksumsAssetUrl?: string | null
  skipped?: boolean
  checkedAt: string
  error?: string
}

export type DesktopUpdatePreferences = {
  channel: UpdateChannel
  autoCheckOnStartup: boolean
  skippedVersion: string | null
  lastCheckedAt: string | null
}

export type UpdateDownloadState = {
  status: "idle" | "downloading" | "verifying" | "ready" | "error" | "canceled"
  version?: string
  tagName?: string
  assetName?: string
  assetKind?: UpdateAssetKind
  filePath?: string
  bytesDownloaded: number
  totalBytes: number
  percent: number
  expectedSha256?: string
  actualSha256?: string
  checksumVerified: boolean
  checksumSource?: UpdateChecksumSource
  gatekeeperCommand?: string
  error?: string
}

export type DesktopUpdateStateSnapshot = {
  currentVersion: string
  platform: NodeJS.Platform
  arch: string
  isPortable: boolean
  preferences: DesktopUpdatePreferences
  checking: boolean
  lastCheck: UpdateCheckResult | null
  download: UpdateDownloadState
}

export type UpdateInstallLaunchResult =
  | {
    ok: true
    action: "launched-installer" | "opened-dmg" | "revealed-file"
    filePath: string
    shouldQuit: boolean
    message: string
    gatekeeperCommand?: string
  }
  | { ok: false; error: string }

const DEFAULT_RELEASES_API = "https://api.github.com/repos/OpenFairyGUI/FairyGUI-Maker/releases"
const DEFAULT_LATEST_RELEASE_API = `${DEFAULT_RELEASES_API}/latest`
const DEFAULT_RELEASES_WEB_URL = "https://github.com/OpenFairyGUI/FairyGUI-Maker/releases"
const MAX_RELEASE_NOTES_CHARS = 12_000
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024 // 1 GiB upper safety bound
const MAX_SHA256SUMS_BYTES = 256 * 1024

const TRUSTED_DOWNLOAD_HOST_SUFFIXES = [
  "github.com",
  "githubusercontent.com",
]

type ParsedSemver = {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

export type GitHubReleaseAssetPayload = {
  name?: string
  browser_download_url?: string
  size?: number
  digest?: string | null
}

export type GitHubReleasePayload = {
  tag_name?: string
  version?: string
  name?: string
  draft?: boolean
  prerelease?: boolean
  published_at?: string
  html_url?: string
  url?: string
  body?: string
  notes?: string
  assets?: GitHubReleaseAssetPayload[]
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

export function isPrereleaseVersion(version: string): boolean {
  const parsed = parseSemver(version)
  return Boolean(parsed && parsed.prerelease.length > 0)
}

export function defaultUpdateChannelForVersion(version: string): UpdateChannel {
  return isPrereleaseVersion(version) ? "prerelease" : "stable"
}

export function createDefaultUpdatePreferences(currentVersion: string): DesktopUpdatePreferences {
  return {
    channel: defaultUpdateChannelForVersion(currentVersion),
    autoCheckOnStartup: true,
    skippedVersion: null,
    lastCheckedAt: null,
  }
}

export function createIdleDownloadState(): UpdateDownloadState {
  return {
    status: "idle",
    bytesDownloaded: 0,
    totalBytes: 0,
    percent: 0,
    checksumVerified: false,
  }
}

export function detectPortableMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.PORTABLE_EXECUTABLE_DIR?.trim() || env.PORTABLE_EXECUTABLE_FILE?.trim())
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

export function parseSha256Sums(text: string): Map<string, string> {
  const map = new Map<string, string>()
  const cleaned = text.replace(/^\uFEFF/, "")
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+?)\s*$/.exec(line)
    if (!match) continue
    const hash = match[1]!.toLowerCase()
    const fileName = path.basename(match[2]!.trim())
    if (fileName) map.set(fileName, hash)
  }
  return map
}

function parseGitHubDigest(digest: string | null | undefined): string | undefined {
  if (typeof digest !== "string") return undefined
  const match = /^sha256:([a-fA-F0-9]{64})$/i.exec(digest.trim())
  return match?.[1]?.toLowerCase()
}

export function isTrustedUpdateAssetUrl(rawUrl: string, allowCustomOrigin?: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (allowCustomOrigin) {
      const allowed = new URL(allowCustomOrigin)
      if (parsed.origin === allowed.origin && (parsed.protocol === "https:" || parsed.protocol === "http:")) {
        return true
      }
    }
    if (parsed.protocol !== "https:") return false
    const host = parsed.hostname.toLowerCase()
    return TRUSTED_DOWNLOAD_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
  } catch {
    return false
  }
}

export function classifyReleaseAsset(asset: GitHubReleaseAssetPayload): Omit<UpdateAssetInfo, "recommended"> | null {
  const name = typeof asset.name === "string" ? asset.name.trim() : ""
  const downloadUrl = typeof asset.browser_download_url === "string" ? asset.browser_download_url.trim() : ""
  const size = typeof asset.size === "number" && Number.isFinite(asset.size) && asset.size >= 0 ? asset.size : 0
  if (!name || !downloadUrl || name.endsWith(".blockmap")) return null

  const githubSha = parseGitHubDigest(asset.digest)
  const baseChecksum = githubSha ? { sha256: githubSha, checksumSource: "github-digest" as const } : {}

  // Match FairyGUI-Maker-<version>-win-<arch>-(setup|portable).exe
  const winMatch = /-win-(x64|arm64)-(setup|portable)\.exe$/i.exec(name)
  if (winMatch) {
    const arch = winMatch[1]!.toLowerCase() as "x64" | "arm64"
    const variant = winMatch[2]!.toLowerCase()
    return {
      name,
      downloadUrl,
      size,
      kind: variant === "portable" ? "win-portable" : "win-nsis",
      platform: "win32",
      arch,
      ...baseChecksum,
    }
  }

  // Match FairyGUI-Maker-<version>-mac-<arch>.(dmg|zip)
  const macMatch = /-mac-(arm64|x64)\.(dmg|zip)$/i.exec(name)
  if (macMatch) {
    const arch = macMatch[1]!.toLowerCase() as "x64" | "arm64"
    const ext = macMatch[2]!.toLowerCase()
    return {
      name,
      downloadUrl,
      size,
      kind: ext === "zip" ? "mac-zip" : "mac-dmg",
      platform: "darwin",
      arch,
      ...baseChecksum,
    }
  }

  return null
}

export function selectPlatformAssets(
  assets: GitHubReleaseAssetPayload[] | undefined,
  options: {
    platform: NodeJS.Platform
    arch: string
    isPortable: boolean
    checksums?: Map<string, string>
  },
): {
  matchedAsset: UpdateAssetInfo | null
  availableAssets: UpdateAssetInfo[]
  checksumsAssetUrl: string | null
} {
  const list = Array.isArray(assets) ? assets : []
  let checksumsAssetUrl: string | null = null
  const classified: UpdateAssetInfo[] = []

  for (const raw of list) {
    const name = typeof raw.name === "string" ? raw.name.trim() : ""
    const url = typeof raw.browser_download_url === "string" ? raw.browser_download_url.trim() : ""
    if (/^SHA256SUMS\.txt$/i.test(name) && url) {
      checksumsAssetUrl = url
      continue
    }
    const item = classifyReleaseAsset(raw)
    if (!item) continue
    const fromSums = options.checksums?.get(item.name)
    if (fromSums) {
      classified.push({ ...item, sha256: fromSums, checksumSource: "sha256sums" })
    } else if (item.sha256) {
      classified.push(item)
    } else {
      classified.push({ ...item, checksumSource: "none" })
    }
  }

  const normalizedArch: "x64" | "arm64" = options.arch === "arm64" ? "arm64" : "x64"
  const platformAssets = classified.filter((item) => item.platform === options.platform)
  const archAssets = platformAssets.filter((item) => item.arch === normalizedArch)
  const candidates = archAssets.length > 0 ? archAssets : platformAssets

  let preferredKinds: UpdateAssetKind[] = []
  if (options.platform === "win32") {
    preferredKinds = options.isPortable ? ["win-portable", "win-nsis"] : ["win-nsis", "win-portable"]
  } else if (options.platform === "darwin") {
    preferredKinds = ["mac-dmg", "mac-zip"]
  }

  let matched: UpdateAssetInfo | null = null
  for (const kind of preferredKinds) {
    const found = candidates.find((item) => item.kind === kind)
    if (found) {
      matched = found
      break
    }
  }

  const marked = classified.map((item) => ({
    ...item,
    recommended: matched ? item.name === matched.name : false,
  }))
  const matchedMarked = matched ? marked.find((item) => item.name === matched.name) ?? null : null

  return {
    matchedAsset: matchedMarked,
    availableAssets: marked,
    checksumsAssetUrl,
  }
}

export function selectCandidateRelease(
  payload: GitHubReleasePayload | GitHubReleasePayload[],
  channel: UpdateChannel,
): GitHubReleasePayload | null {
  const list = Array.isArray(payload) ? payload : [payload]
  const eligible = list.filter((release) => {
    if (!release || release.draft) return false
    const rawVer = String(release.tag_name ?? release.version ?? "").trim()
    if (!rawVer) return false
    const isPre = Boolean(release.prerelease) || isPrereleaseVersion(rawVer)
    if (channel === "stable" && isPre) return false
    return true
  })
  if (eligible.length === 0) return null
  eligible.sort((a, b) => {
    const va = String(a.tag_name ?? a.version ?? "").trim().replace(/^v/i, "")
    const vb = String(b.tag_name ?? b.version ?? "").trim().replace(/^v/i, "")
    return compareSemver(vb, va)
  })
  return eligible[0] ?? null
}

function buildFeedUrl(channel: UpdateChannel, feedUrl?: string): string {
  const explicit = feedUrl?.trim() || process.env.FAIRYGUI_MAKER_UPDATE_URL?.trim()
  if (explicit) return explicit
  if (channel === "prerelease") return `${DEFAULT_RELEASES_API}?per_page=20`
  return DEFAULT_LATEST_RELEASE_API
}

function sanitizeDownloadFileName(rawName: string): string {
  const base = path.basename(rawName.trim())
  if (!base || base === "." || base === ".." || /[<>:"/\\|?*\x00-\x1f]/.test(base)) {
    throw new Error(`非法更新文件名：${rawName}`)
  }
  return base
}

export async function loadUpdatePreferences(
  dataDir: string | null | undefined,
  currentVersion: string,
): Promise<DesktopUpdatePreferences> {
  const fallback = createDefaultUpdatePreferences(currentVersion)
  if (!dataDir) return fallback
  try {
    const paths = getMakerConfigFilePaths(dataDir, "updater")
    const text = await readConfigTextWithLegacyFallback(paths.path, paths.legacyPath)
    if (!text) return fallback
    const parsed = JSON.parse(text) as Partial<DesktopUpdatePreferences>
    return {
      channel: parsed.channel === "stable" || parsed.channel === "prerelease" ? parsed.channel : fallback.channel,
      autoCheckOnStartup: typeof parsed.autoCheckOnStartup === "boolean" ? parsed.autoCheckOnStartup : fallback.autoCheckOnStartup,
      skippedVersion: typeof parsed.skippedVersion === "string" && parsed.skippedVersion.trim() ? parsed.skippedVersion.trim().replace(/^v/i, "") : null,
      lastCheckedAt: typeof parsed.lastCheckedAt === "string" && parsed.lastCheckedAt.trim() ? parsed.lastCheckedAt.trim() : null,
    }
  } catch {
    return fallback
  }
}

export async function saveUpdatePreferences(
  dataDir: string | null | undefined,
  prefs: DesktopUpdatePreferences,
): Promise<void> {
  if (!dataDir) return
  const paths = getMakerConfigFilePaths(dataDir, "updater")
  await writeConfigFileAtomic(paths.path, JSON.stringify(prefs, null, 2), { legacyPath: paths.legacyPath })
}

export async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256")
  const { createReadStream } = await import("node:fs")
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath)
    stream.on("data", (chunk) => hash.update(chunk))
    stream.once("end", () => resolve())
    stream.once("error", reject)
  })
  return hash.digest("hex")
}

async function fetchSha256SumsMap(
  checksumsUrl: string,
  currentVersion: string,
  fetchFn: typeof fetch,
  allowCustomOrigin?: string,
): Promise<Map<string, string> | null> {
  if (!isTrustedUpdateAssetUrl(checksumsUrl, allowCustomOrigin)) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8_000)
  try {
    const response = await fetchFn(checksumsUrl, {
      headers: {
        "User-Agent": `FairyGUI-Maker-Desktop/${currentVersion}`,
      },
      signal: controller.signal,
    })
    if (!response.ok) return null
    const text = await response.text()
    if (Buffer.byteLength(text, "utf-8") > MAX_SHA256SUMS_BYTES) return null
    return parseSha256Sums(text)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function checkForDesktopUpdates(options: {
  currentVersion: string
  channel?: UpdateChannel
  platform?: NodeJS.Platform
  arch?: string
  isPortable?: boolean
  skippedVersion?: string | null
  feedUrl?: string
  fetchImpl?: typeof fetch
}): Promise<UpdateCheckResult> {
  const checkedAt = new Date().toISOString()
  const channel = options.channel ?? defaultUpdateChannelForVersion(options.currentVersion)
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const isPortable = options.isPortable ?? detectPortableMode()
  const feedUrl = buildFeedUrl(channel, options.feedUrl)
  const fetchFn = options.fetchImpl ?? fetch

  try {
    const parsedUrl = new URL(feedUrl)
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      throw new Error("更新检查地址必须使用 http:// 或 https://")
    }
    const allowCustomOrigin = options.feedUrl?.trim() || process.env.FAIRYGUI_MAKER_UPDATE_URL?.trim() ? parsedUrl.origin : undefined
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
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
          channel,
          latestVersion: options.currentVersion,
          checkedAt,
        }
      }
      if (!response.ok) {
        const rateLimitRemaining = response.headers.get("x-ratelimit-remaining")
        const suffix = response.status === 403 && rateLimitRemaining === "0" ? "（GitHub API 速率限制，请稍后重试）" : ""
        return {
          status: "error",
          currentVersion: options.currentVersion,
          channel,
          checkedAt,
          error: `更新服务返回 HTTP ${response.status}${suffix}`,
        }
      }

      const rawPayload = await response.json() as GitHubReleasePayload | GitHubReleasePayload[]
      const selected = selectCandidateRelease(rawPayload, channel)
      if (!selected) {
        if (Array.isArray(rawPayload)) {
          return {
            status: "up-to-date",
            currentVersion: options.currentVersion,
            channel,
            latestVersion: options.currentVersion,
            checkedAt,
          }
        }
        return {
          status: "error",
          currentVersion: options.currentVersion,
          channel,
          checkedAt,
          error: "更新元数据缺少版本号字段。",
        }
      }

      const rawTag = String(selected.tag_name ?? selected.version ?? "").trim()
      const latestVersion = rawTag.replace(/^v/i, "")
      const isPre = Boolean(selected.prerelease) || isPrereleaseVersion(latestVersion)
      const hasUpdate = compareSemver(latestVersion, options.currentVersion) > 0

      // Pre-classify assets to see whether SHA256SUMS.txt is attached.
      const initialSelection = selectPlatformAssets(selected.assets, {
        platform,
        arch,
        isPortable,
      })
      let finalSelection = initialSelection
      if (hasUpdate && initialSelection.checksumsAssetUrl) {
        const sumsMap = await fetchSha256SumsMap(
          initialSelection.checksumsAssetUrl,
          options.currentVersion,
          fetchFn,
          allowCustomOrigin,
        )
        if (sumsMap && sumsMap.size > 0) {
          finalSelection = selectPlatformAssets(selected.assets, {
            platform,
            arch,
            isPortable,
            checksums: sumsMap,
          })
        }
      }

      const skipped = Boolean(
        hasUpdate
        && options.skippedVersion
        && compareSemver(latestVersion, options.skippedVersion) === 0,
      )

      const releaseNotesRaw = selected.body ?? selected.notes
      const releaseNotes = typeof releaseNotesRaw === "string" && releaseNotesRaw.trim()
        ? releaseNotesRaw.trim().slice(0, MAX_RELEASE_NOTES_CHARS)
        : undefined

      return {
        status: hasUpdate ? "update-available" : "up-to-date",
        currentVersion: options.currentVersion,
        channel,
        latestVersion,
        tagName: rawTag.startsWith("v") ? rawTag : `v${latestVersion}`,
        releaseName: typeof selected.name === "string" && selected.name.trim() ? selected.name.trim() : undefined,
        isPrerelease: isPre,
        publishedAt: typeof selected.published_at === "string" ? selected.published_at : undefined,
        releaseUrl: selected.html_url || selected.url || DEFAULT_RELEASES_WEB_URL,
        releaseNotes,
        matchedAsset: finalSelection.matchedAsset,
        availableAssets: finalSelection.availableAssets,
        checksumsAssetUrl: finalSelection.checksumsAssetUrl,
        skipped,
        checkedAt,
      }
    } finally {
      clearTimeout(timer)
    }
  } catch (error) {
    return {
      status: "error",
      currentVersion: options.currentVersion,
      channel,
      checkedAt,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export async function downloadAndVerifyUpdateAsset(options: {
  asset: UpdateAssetInfo
  version: string
  tagName?: string
  updatesDir: string
  currentVersion: string
  checksumsAssetUrl?: string | null
  allowCustomOrigin?: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  onProgress?: (state: UpdateDownloadState) => void
}): Promise<UpdateDownloadState> {
  const fetchFn = options.fetchImpl ?? fetch
  const safeFileName = sanitizeDownloadFileName(options.asset.name)
  if (!isTrustedUpdateAssetUrl(options.asset.downloadUrl, options.allowCustomOrigin)) {
    throw new Error(`拒绝从不受信任的下载地址拉取更新包：${options.asset.downloadUrl}`)
  }

  const versionDir = path.join(options.updatesDir, options.version.replace(/[^a-zA-Z0-9._-]/g, "_"))
  await mkdir(versionDir, { recursive: true })
  const finalPath = path.join(versionDir, safeFileName)
  const partPath = `${finalPath}.part`

  // Resolve expected SHA-256 (prefer asset.sha256, fallback to fetching SHA256SUMS.txt if present).
  let expectedSha256 = options.asset.sha256?.toLowerCase()
  let checksumSource: UpdateChecksumSource = options.asset.checksumSource ?? (expectedSha256 ? "sha256sums" : "none")
  if (!expectedSha256 && options.checksumsAssetUrl) {
    const sums = await fetchSha256SumsMap(
      options.checksumsAssetUrl,
      options.currentVersion,
      fetchFn,
      options.allowCustomOrigin,
    )
    const matchedHash = sums?.get(safeFileName)
    if (matchedHash) {
      expectedSha256 = matchedHash
      checksumSource = "sha256sums"
    }
  }

  const gatekeeperCommand = options.asset.platform === "darwin"
    ? 'xattr -cr "/Applications/FairyGUI Maker.app" && open "/Applications/FairyGUI Maker.app"'
    : undefined

  // Reuse an already-downloaded file in cache when it passes SHA-256 verification.
  if (expectedSha256) {
    const cachedExists = await access(finalPath).then(() => true, () => false)
    if (cachedExists) {
      const cachedStat = await stat(finalPath).catch(() => null)
      const cachedHash = await computeFileSha256(finalPath).catch(() => "")
      if (cachedHash && cachedHash === expectedSha256) {
        const size = cachedStat?.size ?? options.asset.size
        const readyState: UpdateDownloadState = {
          status: "ready",
          version: options.version,
          tagName: options.tagName,
          assetName: safeFileName,
          assetKind: options.asset.kind,
          filePath: finalPath,
          bytesDownloaded: size,
          totalBytes: size,
          percent: 100,
          expectedSha256,
          actualSha256: cachedHash,
          checksumVerified: true,
          checksumSource,
          gatekeeperCommand,
        }
        options.onProgress?.(readyState)
        return readyState
      }
      await unlink(finalPath).catch(() => undefined)
    }
  }

  let totalBytes = options.asset.size > 0 ? options.asset.size : 0
  let bytesDownloaded = 0
  let lastProgressEmit = 0

  const emitProgress = (force = false) => {
    const now = Date.now()
    if (!force && now - lastProgressEmit < 120) return
    lastProgressEmit = now
    const percent = totalBytes > 0 ? Math.min(100, Math.round((bytesDownloaded / totalBytes) * 100)) : 0
    options.onProgress?.({
      status: "downloading",
      version: options.version,
      tagName: options.tagName,
      assetName: safeFileName,
      assetKind: options.asset.kind,
      bytesDownloaded,
      totalBytes,
      percent,
      expectedSha256,
      checksumVerified: false,
      checksumSource,
      gatekeeperCommand,
    })
  }

  emitProgress(true)

  const response = await fetchFn(options.asset.downloadUrl, {
    headers: {
      Accept: "application/octet-stream",
      "User-Agent": `FairyGUI-Maker-Desktop/${options.currentVersion}`,
    },
    redirect: "follow",
    signal: options.signal,
  })
  if (!response.ok) {
    throw new Error(`下载更新包失败：HTTP ${response.status}`)
  }
  if (response.url && !isTrustedUpdateAssetUrl(response.url, options.allowCustomOrigin)) {
    throw new Error(`更新包重定向到了不受信任的主机：${response.url}`)
  }
  const contentLength = Number.parseInt(response.headers.get("content-length") ?? "", 10)
  if (Number.isFinite(contentLength) && contentLength > 0) {
    totalBytes = contentLength
    if (totalBytes > MAX_DOWNLOAD_BYTES) {
      throw new Error(`更新包体积超出安全上限（${totalBytes} bytes）`)
    }
  }
  if (!response.body) {
    throw new Error("更新包响应缺少可读数据流。")
  }

  const hash = createHash("sha256")
  const writer = createWriteStream(partPath)
  const reader = response.body.getReader()
  try {
    for (;;) {
      if (options.signal?.aborted) {
        throw new Error("更新下载已取消。")
      }
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      bytesDownloaded += value.byteLength
      if (bytesDownloaded > MAX_DOWNLOAD_BYTES) {
        throw new Error("下载字节数超出安全上限，已中止。")
      }
      hash.update(value)
      await new Promise<void>((resolve, reject) => {
        if (writer.write(value)) {
          resolve()
        } else {
          writer.once("drain", resolve)
          writer.once("error", reject)
        }
      })
      emitProgress(false)
    }
    await new Promise<void>((resolve, reject) => {
      writer.end((err?: Error | null) => (err ? reject(err) : resolve()))
    })
  } catch (error) {
    writer.destroy()
    await reader.cancel().catch(() => undefined)
    await unlink(partPath).catch(() => undefined)
    throw error
  }

  emitProgress(true)
  options.onProgress?.({
    status: "verifying",
    version: options.version,
    tagName: options.tagName,
    assetName: safeFileName,
    assetKind: options.asset.kind,
    bytesDownloaded,
    totalBytes: totalBytes || bytesDownloaded,
    percent: 100,
    expectedSha256,
    checksumVerified: false,
    checksumSource,
    gatekeeperCommand,
  })

  const actualSha256 = hash.digest("hex")
  if (expectedSha256 && actualSha256 !== expectedSha256) {
    await unlink(partPath).catch(() => undefined)
    throw new Error(`SHA-256 校验失败：期望 ${expectedSha256.slice(0, 16)}…，实际 ${actualSha256.slice(0, 16)}…`)
  }

  await rename(partPath, finalPath)

  // Prune older downloaded version directories to keep disk usage tidy.
  const entries = await readdir(options.updatesDir, { withFileTypes: true }).catch(() => [])
  const currentDirName = path.basename(versionDir)
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name !== currentDirName) {
      await rm(path.join(options.updatesDir, entry.name), { recursive: true, force: true }).catch(() => undefined)
    }
  }

  const readyState: UpdateDownloadState = {
    status: "ready",
    version: options.version,
    tagName: options.tagName,
    assetName: safeFileName,
    assetKind: options.asset.kind,
    filePath: finalPath,
    bytesDownloaded,
    totalBytes: totalBytes || bytesDownloaded,
    percent: 100,
    expectedSha256,
    actualSha256,
    checksumVerified: Boolean(expectedSha256),
    checksumSource,
    gatekeeperCommand,
  }
  options.onProgress?.(readyState)
  return readyState
}

export class DesktopUpdateManager {
  private preferences: DesktopUpdatePreferences
  private checking = false
  private lastCheck: UpdateCheckResult | null = null
  private download: UpdateDownloadState = createIdleDownloadState()
  private downloadAbort: AbortController | null = null
  private readonly listeners = new Set<(snapshot: DesktopUpdateStateSnapshot) => void>()

  constructor(private readonly options: {
    dataDir: string
    currentVersion: string
    platform?: NodeJS.Platform
    arch?: string
    isPortable?: boolean
    feedUrl?: string
    fetchImpl?: typeof fetch
  }) {
    this.preferences = createDefaultUpdatePreferences(options.currentVersion)
  }

  async init(): Promise<DesktopUpdateStateSnapshot> {
    this.preferences = await loadUpdatePreferences(this.options.dataDir, this.options.currentVersion)
    return this.getState()
  }

  subscribe(listener: (snapshot: DesktopUpdateStateSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    const snap = this.getState()
    for (const listener of this.listeners) {
      try {
        listener(snap)
      } catch {
        // Ignore renderer listener failures.
      }
    }
  }

  getState(): DesktopUpdateStateSnapshot {
    return {
      currentVersion: this.options.currentVersion,
      platform: this.options.platform ?? process.platform,
      arch: this.options.arch ?? process.arch,
      isPortable: this.options.isPortable ?? detectPortableMode(),
      preferences: { ...this.preferences },
      checking: this.checking,
      lastCheck: this.lastCheck ? { ...this.lastCheck } : null,
      download: { ...this.download },
    }
  }

  async updatePreferences(patch: Partial<Pick<DesktopUpdatePreferences, "channel" | "autoCheckOnStartup" | "skippedVersion">>): Promise<DesktopUpdateStateSnapshot> {
    const nextChannel = patch.channel === "stable" || patch.channel === "prerelease"
      ? patch.channel
      : this.preferences.channel
    const channelChanged = nextChannel !== this.preferences.channel
    this.preferences = {
      ...this.preferences,
      channel: nextChannel,
      autoCheckOnStartup: typeof patch.autoCheckOnStartup === "boolean"
        ? patch.autoCheckOnStartup
        : this.preferences.autoCheckOnStartup,
      skippedVersion: patch.skippedVersion !== undefined
        ? (patch.skippedVersion ? patch.skippedVersion.trim().replace(/^v/i, "") : null)
        : this.preferences.skippedVersion,
    }
    if (this.lastCheck && this.lastCheck.status === "update-available" && this.lastCheck.latestVersion) {
      this.lastCheck = {
        ...this.lastCheck,
        skipped: Boolean(
          this.preferences.skippedVersion
          && compareSemver(this.lastCheck.latestVersion, this.preferences.skippedVersion) === 0,
        ),
      }
    }
    if (channelChanged && this.download.status !== "downloading" && this.download.status !== "verifying") {
      this.lastCheck = null
      this.download = createIdleDownloadState()
    }
    await saveUpdatePreferences(this.options.dataDir, this.preferences)
    this.emit()
    return this.getState()
  }

  async checkForUpdates(input?: { channel?: UpdateChannel; feedUrl?: string; ignoreSkip?: boolean }): Promise<UpdateCheckResult> {
    const channel = input?.channel ?? this.preferences.channel
    this.checking = true
    this.emit()
    try {
      const result = await checkForDesktopUpdates({
        currentVersion: this.options.currentVersion,
        channel,
        platform: this.options.platform,
        arch: this.options.arch,
        isPortable: this.options.isPortable,
        skippedVersion: input?.ignoreSkip ? null : this.preferences.skippedVersion,
        feedUrl: input?.feedUrl ?? this.options.feedUrl,
        fetchImpl: this.options.fetchImpl,
      })
      this.lastCheck = result
      this.preferences = { ...this.preferences, lastCheckedAt: result.checkedAt }
      await saveUpdatePreferences(this.options.dataDir, this.preferences).catch(() => undefined)
      return result
    } finally {
      this.checking = false
      this.emit()
    }
  }

  async downloadUpdate(input?: { assetName?: string }): Promise<UpdateDownloadState> {
    if (this.download.status === "downloading" || this.download.status === "verifying") {
      return { ...this.download }
    }
    let check = this.lastCheck
    if (!check || check.status !== "update-available") {
      check = await this.checkForUpdates({ ignoreSkip: true })
    }
    if (check.status !== "update-available" || !check.latestVersion) {
      const errorState: UpdateDownloadState = {
        ...createIdleDownloadState(),
        status: "error",
        error: check.error || "当前没有可下载的新版本。",
      }
      this.download = errorState
      this.emit()
      return errorState
    }

    const asset = input?.assetName
      ? check.availableAssets?.find((item) => item.name === input.assetName) ?? null
      : check.matchedAsset ?? null
    if (!asset) {
      const errorState: UpdateDownloadState = {
        ...createIdleDownloadState(),
        status: "error",
        version: check.latestVersion,
        tagName: check.tagName,
        error: "该版本未找到匹配当前系统的安装包，请前往 GitHub Releases 页面手动选择下载。",
      }
      this.download = errorState
      this.emit()
      return errorState
    }

    const abort = new AbortController()
    this.downloadAbort = abort
    const explicitFeed = this.options.feedUrl?.trim() || process.env.FAIRYGUI_MAKER_UPDATE_URL?.trim()
    let allowCustomOrigin: string | undefined
    if (explicitFeed) {
      try {
        allowCustomOrigin = new URL(explicitFeed).origin
      } catch {
        allowCustomOrigin = undefined
      }
    }

    try {
      const result = await downloadAndVerifyUpdateAsset({
        asset,
        version: check.latestVersion,
        tagName: check.tagName,
        updatesDir: path.join(this.options.dataDir, "updates"),
        currentVersion: this.options.currentVersion,
        checksumsAssetUrl: check.checksumsAssetUrl,
        allowCustomOrigin,
        fetchImpl: this.options.fetchImpl,
        signal: abort.signal,
        onProgress: (next) => {
          this.download = next
          this.emit()
        },
      })
      this.download = result
      this.emit()
      return result
    } catch (error) {
      const canceled = abort.signal.aborted
      const failedState: UpdateDownloadState = {
        ...createIdleDownloadState(),
        status: canceled ? "canceled" : "error",
        version: check.latestVersion,
        tagName: check.tagName,
        assetName: asset.name,
        assetKind: asset.kind,
        error: canceled ? "已取消下载。" : (error instanceof Error ? error.message : String(error)),
      }
      this.download = failedState
      this.emit()
      return failedState
    } finally {
      if (this.downloadAbort === abort) this.downloadAbort = null
    }
  }

  cancelDownload(): DesktopUpdateStateSnapshot {
    if (this.downloadAbort) {
      this.downloadAbort.abort()
    }
    return this.getState()
  }

  dispose(): void {
    if (this.downloadAbort) {
      this.downloadAbort.abort()
      this.downloadAbort = null
    }
    this.listeners.clear()
  }
}
