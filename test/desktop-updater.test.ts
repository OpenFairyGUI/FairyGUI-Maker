import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  DesktopUpdateManager,
  checkForDesktopUpdates,
  compareSemver,
  defaultUpdateChannelForVersion,
  downloadAndVerifyUpdateAsset,
  isTrustedUpdateAssetUrl,
  parseSha256Sums,
  selectCandidateRelease,
  selectPlatformAssets,
  type GitHubReleasePayload,
} from "../src/desktop/updater"

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex")
}

function makeSampleRelease(version: string, options: {
  prerelease?: boolean
  draft?: boolean
  winSetupBytes?: Buffer
  winPortableBytes?: Buffer
  macArmDmgBytes?: Buffer
  macX64DmgBytes?: Buffer
  includeChecksums?: boolean
} = {}): { release: GitHubReleasePayload; files: Map<string, Buffer> } {
  const winSetupName = `FairyGUI-Maker-${version}-win-x64-setup.exe`
  const winPortableName = `FairyGUI-Maker-${version}-win-x64-portable.exe`
  const macArmDmgName = `FairyGUI-Maker-${version}-mac-arm64.dmg`
  const macX64DmgName = `FairyGUI-Maker-${version}-mac-x64.dmg`

  const winSetupBytes = options.winSetupBytes ?? Buffer.from(`win-setup-${version}`)
  const winPortableBytes = options.winPortableBytes ?? Buffer.from(`win-portable-${version}`)
  const macArmDmgBytes = options.macArmDmgBytes ?? Buffer.from(`mac-arm64-dmg-${version}`)
  const macX64DmgBytes = options.macX64DmgBytes ?? Buffer.from(`mac-x64-dmg-${version}`)

  const base = `https://github.com/OpenFairyGUI/FairyGUI-Maker/releases/download/v${version}`
  const files = new Map<string, Buffer>([
    [`${base}/${winSetupName}`, winSetupBytes],
    [`${base}/${winPortableName}`, winPortableBytes],
    [`${base}/${macArmDmgName}`, macArmDmgBytes],
    [`${base}/${macX64DmgName}`, macX64DmgBytes],
  ])

  const sumsLines = [
    `${sha256Hex(winSetupBytes)}  ${winSetupName}`,
    `${sha256Hex(winPortableBytes)}  ${winPortableName}`,
    `${sha256Hex(macArmDmgBytes)}  ${macArmDmgName}`,
    `${sha256Hex(macX64DmgBytes)}  ${macX64DmgName}`,
  ]
  const sumsUrl = `${base}/SHA256SUMS.txt`
  if (options.includeChecksums !== false) {
    files.set(sumsUrl, Buffer.from(`${sumsLines.join("\n")}\n`, "utf-8"))
  }

  const release: GitHubReleasePayload = {
    tag_name: `v${version}`,
    name: `FairyGUI Maker v${version}`,
    draft: options.draft ?? false,
    prerelease: options.prerelease ?? version.includes("-"),
    published_at: "2026-12-23T10:00:00Z",
    html_url: `https://github.com/OpenFairyGUI/FairyGUI-Maker/releases/tag/v${version}`,
    body: `## Highlights\n\n- Release **v${version}**`,
    assets: [
      { name: winSetupName, browser_download_url: `${base}/${winSetupName}`, size: winSetupBytes.byteLength },
      { name: `${winSetupName}.blockmap`, browser_download_url: `${base}/${winSetupName}.blockmap`, size: 128 },
      { name: winPortableName, browser_download_url: `${base}/${winPortableName}`, size: winPortableBytes.byteLength },
      { name: macArmDmgName, browser_download_url: `${base}/${macArmDmgName}`, size: macArmDmgBytes.byteLength, digest: `sha256:${sha256Hex(macArmDmgBytes)}` },
      { name: macX64DmgName, browser_download_url: `${base}/${macX64DmgName}`, size: macX64DmgBytes.byteLength },
      ...(options.includeChecksums !== false
        ? [{ name: "SHA256SUMS.txt", browser_download_url: sumsUrl, size: Buffer.byteLength(sumsLines.join("\n")) }]
        : []),
    ],
  }
  return { release, files }
}

test("updater channel selection, semver ordering, SHA256SUMS parsing, and asset matching", () => {
  assert.equal(defaultUpdateChannelForVersion("0.2.0-rc.2"), "prerelease")
  assert.equal(defaultUpdateChannelForVersion("0.2.0"), "stable")
  assert.ok(compareSemver("0.2.0", "0.2.0-rc.2") > 0)
  assert.ok(compareSemver("0.2.0-rc.10", "0.2.0-rc.2") > 0)

  const sums = parseSha256Sums(`\uFEFF${"a".repeat(64)}  FairyGUI-Maker-0.2.0-win-x64-setup.exe\r\n${"B".repeat(64)} *path/FairyGUI-Maker-0.2.0-mac-arm64.dmg\r\n# comment\r\n`)
  assert.equal(sums.get("FairyGUI-Maker-0.2.0-win-x64-setup.exe"), "a".repeat(64))
  assert.equal(sums.get("FairyGUI-Maker-0.2.0-mac-arm64.dmg"), "b".repeat(64))

  const draft = makeSampleRelease("0.3.0", { draft: true }).release
  const pre = makeSampleRelease("0.2.0-rc.2", { prerelease: true }).release
  const stable = makeSampleRelease("0.1.2", { prerelease: false }).release
  assert.equal(selectCandidateRelease([draft, pre, stable], "stable")?.tag_name, "v0.1.2")
  assert.equal(selectCandidateRelease([draft, pre, stable], "prerelease")?.tag_name, "v0.2.0-rc.2")

  const winNsis = selectPlatformAssets(pre.assets, { platform: "win32", arch: "x64", isPortable: false })
  assert.equal(winNsis.matchedAsset?.kind, "win-nsis")
  assert.equal(winNsis.availableAssets.some((a) => a.name.endsWith(".blockmap")), false)

  const winPortable = selectPlatformAssets(pre.assets, { platform: "win32", arch: "x64", isPortable: true })
  assert.equal(winPortable.matchedAsset?.kind, "win-portable")

  const macArm = selectPlatformAssets(pre.assets, { platform: "darwin", arch: "arm64", isPortable: false })
  assert.equal(macArm.matchedAsset?.kind, "mac-dmg")
  assert.equal(macArm.matchedAsset?.arch, "arm64")
  assert.equal(macArm.matchedAsset?.checksumSource, "github-digest")

  const macX64 = selectPlatformAssets(pre.assets, { platform: "darwin", arch: "x64", isPortable: false })
  assert.equal(macX64.matchedAsset?.kind, "mac-dmg")
  assert.equal(macX64.matchedAsset?.arch, "x64")

  assert.equal(isTrustedUpdateAssetUrl("https://github.com/OpenFairyGUI/FairyGUI-Maker/releases/download/v0.2.0/a.exe"), true)
  assert.equal(isTrustedUpdateAssetUrl("https://objects.githubusercontent.com/github-production-release-asset/foo"), true)
  assert.equal(isTrustedUpdateAssetUrl("http://github.com/OpenFairyGUI/FairyGUI-Maker/releases/download/v0.2.0/a.exe"), false)
  assert.equal(isTrustedUpdateAssetUrl("https://evil.example.com/payload.exe"), false)
})

test("checkForDesktopUpdates resolves channel feed, fetches SHA256SUMS.txt, and marks skipped versions", async () => {
  const pre = makeSampleRelease("0.2.0-rc.3", { prerelease: true })
  const stable = makeSampleRelease("0.1.2", { prerelease: false })
  const seenUrls: string[] = []

  const fetchImpl: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    seenUrls.push(url)
    if (url.includes("/releases?per_page=")) {
      return new Response(JSON.stringify([pre.release, stable.release]), { status: 200 })
    }
    if (url.endsWith("/releases/latest")) {
      return new Response(JSON.stringify(stable.release), { status: 200 })
    }
    const fileBytes = pre.files.get(url)
    if (fileBytes) {
      return new Response(new Uint8Array(fileBytes), { status: 200 })
    }
    return new Response("Not Found", { status: 404 })
  }

  const preResult = await checkForDesktopUpdates({
    currentVersion: "0.2.0-rc.2",
    channel: "prerelease",
    platform: "win32",
    arch: "x64",
    isPortable: false,
    skippedVersion: "0.2.0-rc.3",
    fetchImpl,
  })
  assert.equal(preResult.status, "update-available")
  assert.equal(preResult.latestVersion, "0.2.0-rc.3")
  assert.equal(preResult.skipped, true)
  assert.equal(preResult.matchedAsset?.kind, "win-nsis")
  assert.equal(preResult.matchedAsset?.checksumSource, "sha256sums")
  assert.ok(preResult.matchedAsset?.sha256 && preResult.matchedAsset.sha256.length === 64)
  assert.ok(seenUrls.some((u) => u.endsWith("SHA256SUMS.txt")))

  const stableResult = await checkForDesktopUpdates({
    currentVersion: "0.2.0-rc.2",
    channel: "stable",
    platform: "win32",
    arch: "x64",
    fetchImpl,
  })
  assert.equal(stableResult.status, "up-to-date")
  assert.equal(stableResult.latestVersion, "0.1.2")
})

test("DesktopUpdateManager persists preferences, streams download with SHA-256 verification, reuses cache, and rejects tampered payloads", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-updater-test-"))
  try {
    const payload = Buffer.from("A".repeat(48 * 1024))
    const { release, files } = makeSampleRelease("0.2.0", {
      prerelease: false,
      winSetupBytes: payload,
    })

    let downloadFetches = 0
    let tamperDownload = false

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("/releases/latest") || url.includes("/releases?per_page=")) {
        return new Response(JSON.stringify(url.includes("per_page") ? [release] : release), { status: 200 })
      }
      const bytes = files.get(url)
      if (!bytes) return new Response("Not Found", { status: 404 })
      if (url.endsWith(".exe")) {
        downloadFetches += 1
        const bodyBytes = tamperDownload ? Buffer.from("TAMPERED-BYTES") : bytes
        const chunk1 = bodyBytes.subarray(0, Math.floor(bodyBytes.byteLength / 2))
        const chunk2 = bodyBytes.subarray(Math.floor(bodyBytes.byteLength / 2))
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(chunk1))
            controller.enqueue(new Uint8Array(chunk2))
            controller.close()
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { "content-length": String(bodyBytes.byteLength) },
        })
      }
      return new Response(new Uint8Array(bytes), { status: 200 })
    }

    const manager = new DesktopUpdateManager({
      dataDir: tempRoot,
      currentVersion: "0.2.0-rc.2",
      platform: "win32",
      arch: "x64",
      isPortable: false,
      fetchImpl,
    })
    await manager.init()
    assert.equal(manager.getState().preferences.channel, "prerelease")

    await manager.updatePreferences({ channel: "stable", autoCheckOnStartup: false })
    const reloaded = new DesktopUpdateManager({
      dataDir: tempRoot,
      currentVersion: "0.2.0-rc.2",
      platform: "win32",
      arch: "x64",
      isPortable: false,
      fetchImpl,
    })
    await reloaded.init()
    assert.equal(reloaded.getState().preferences.channel, "stable")
    assert.equal(reloaded.getState().preferences.autoCheckOnStartup, false)

    const events: string[] = []
    reloaded.subscribe((snap) => {
      events.push(`${snap.checking ? "checking" : "idle"}:${snap.download.status}`)
    })

    const check = await reloaded.checkForUpdates({ ignoreSkip: true })
    assert.equal(check.status, "update-available")
    assert.equal(check.latestVersion, "0.2.0")

    // First download tampered -> must fail SHA-256 verification and leave no final file behind.
    tamperDownload = true
    const failedDl = await reloaded.downloadUpdate()
    assert.equal(failedDl.status, "error")
    assert.match(failedDl.error ?? "", /SHA-256 校验失败/)
    assert.equal(downloadFetches, 1)

    // Retry with valid payload -> streams, verifies SHA-256, writes final file.
    tamperDownload = false
    const okDl = await reloaded.downloadUpdate()
    assert.equal(okDl.status, "ready")
    assert.equal(okDl.checksumVerified, true)
    assert.equal(okDl.actualSha256, sha256Hex(payload))
    assert.equal(okDl.percent, 100)
    assert.ok(okDl.filePath)
    assert.equal((await stat(okDl.filePath!)).size, payload.byteLength)
    assert.deepEqual(await readFile(okDl.filePath!), payload)
    assert.equal(downloadFetches, 2)

    // Second download of identical version hits verified cache without hitting the network again.
    const cachedDl = await reloaded.downloadUpdate()
    assert.equal(cachedDl.status, "ready")
    assert.equal(cachedDl.checksumVerified, true)
    assert.equal(downloadFetches, 2, "Verified local cache must avoid re-downloading")
    assert.ok(events.some((e) => e.endsWith(":verifying")))
    assert.ok(events.some((e) => e.endsWith(":ready")))

    // Direct call with untrusted host must be rejected before network I/O.
    await assert.rejects(
      () => downloadAndVerifyUpdateAsset({
        asset: {
          name: "FairyGUI-Maker-0.2.0-win-x64-setup.exe",
          downloadUrl: "https://untrusted.example.org/evil.exe",
          size: 100,
          kind: "win-nsis",
          platform: "win32",
          arch: "x64",
        },
        version: "0.2.0",
        updatesDir: path.join(tempRoot, "updates"),
        currentVersion: "0.2.0-rc.2",
        fetchImpl,
      }),
      /不受信任的下载地址/,
    )
  } finally {
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})
