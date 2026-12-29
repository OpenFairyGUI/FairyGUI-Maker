import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import path from "node:path"
import test from "node:test"

const root = process.cwd()

test("macOS entitlements plist exists and declares Hardened Runtime keys required by Electron + native addons", async () => {
  const plistPath = path.join(root, "build", "entitlements.mac.plist")
  const xml = await readFile(plistPath, "utf-8")
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/)
  assert.match(xml, /<plist version="1\.0">/)
  for (const key of [
    "com.apple.security.cs.allow-jit",
    "com.apple.security.cs.allow-unsigned-executable-memory",
    "com.apple.security.cs.disable-library-validation",
    "com.apple.security.network.client",
    "com.apple.security.network.server",
  ]) {
    assert.ok(xml.includes(`<key>${key}</key>`), `entitlements.mac.plist must include ${key}`)
  }
})

test("desktop build icons (.png, .ico, .icns) exist with valid multi-resolution binary containers", async () => {
  const png = await readFile(path.join(root, "build", "icon.png"))
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "icon.png must have PNG magic header")
  assert.equal(png.readUInt32BE(16), 1024, "icon.png width must be 1024")
  assert.equal(png.readUInt32BE(20), 1024, "icon.png height must be 1024")

  const ico = await readFile(path.join(root, "build", "icon.ico"))
  assert.equal(ico.readUInt16LE(0), 0, "ICO reserved header must be 0")
  assert.equal(ico.readUInt16LE(2), 1, "ICO type must be 1")
  const icoCount = ico.readUInt16LE(4)
  assert.ok(icoCount >= 6, `ICO should embed at least 6 resolutions, got ${icoCount}`)
  const sizes = new Set<number>()
  for (let i = 0; i < icoCount; i += 1) {
    const entryOffset = 6 + i * 16
    const w = ico.readUInt8(entryOffset) || 256
    const bytesInRes = ico.readUInt32LE(entryOffset + 8)
    const imgOffset = ico.readUInt32LE(entryOffset + 12)
    sizes.add(w)
    assert.ok(bytesInRes > 0 && imgOffset + bytesInRes <= ico.byteLength, `ICO entry ${i} bounds must be valid`)
    assert.deepEqual(
      [...ico.subarray(imgOffset, imgOffset + 8)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      `ICO entry ${i} (${w}px) must embed valid PNG payload`,
    )
  }
  assert.ok(sizes.has(16) && sizes.has(32) && sizes.has(48) && sizes.has(256), "ICO must cover 16, 32, 48, and 256px")

  const icns = await readFile(path.join(root, "build", "icon.icns"))
  assert.equal(icns.subarray(0, 4).toString("ascii"), "icns", "ICNS magic header must be 'icns'")
  assert.equal(icns.readUInt32BE(4), icns.byteLength, "ICNS declared file size must equal actual byte length")
  const chunkTypes = new Set<string>()
  let cursor = 8
  while (cursor < icns.byteLength) {
    const type = icns.subarray(cursor, cursor + 4).toString("ascii")
    const len = icns.readUInt32BE(cursor + 4)
    assert.ok(len >= 16 && cursor + len <= icns.byteLength, `ICNS chunk ${type} length must be valid`)
    assert.deepEqual(
      [...icns.subarray(cursor + 8, cursor + 16)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      `ICNS chunk ${type} must contain PNG payload`,
    )
    chunkTypes.add(type)
    cursor += len
  }
  assert.equal(cursor, icns.byteLength)
  for (const required of ["icp4", "icp5", "ic07", "ic08", "ic09", "ic10"]) {
    assert.ok(chunkTypes.has(required), `ICNS must include chunk ${required}`)
  }
})

test("electron-builder.yml, package.json, and release.yml stay aligned for Win x64 & macOS arm64/x64 releases", async () => {
  const [builderYml, pkgText, releaseYml] = await Promise.all([
    readFile(path.join(root, "electron-builder.yml"), "utf-8"),
    readFile(path.join(root, "package.json"), "utf-8"),
    readFile(path.join(root, ".github", "workflows", "release.yml"), "utf-8"),
  ])
  const pkg = JSON.parse(pkgText) as {
    scripts: Record<string, string>
    dependencies: Record<string, string>
  }

  // Every production dependency must stay exact-pinned so desktop staging stays deterministic.
  for (const [dep, range] of Object.entries(pkg.dependencies)) {
    assert.ok(!/^[\^~]/.test(range), `Production dependency "${dep}" must use an exact version pin, got "${range}"`)
  }
  assert.equal(pkg.dependencies["@napi-rs/canvas"], undefined, "@napi-rs/canvas should stay removed in favor of @resvg/resvg-js + sharp")
  assert.ok(pkg.scripts["icons:desktop"])
  assert.ok(pkg.scripts["package:win"])
  assert.ok(pkg.scripts["package:mac:arm64"])
  assert.ok(pkg.scripts["package:mac:x64"])

  // electron-builder.yml checks: icons, entitlements, APFS DMG, URL-safe artifact names (no spaces), CLI-controlled arch.
  assert.match(builderYml, /buildResources:\s*build/)
  assert.match(builderYml, /electronLanguages:\s*\r?\n\s*-\s*en-US\r?\n\s*-\s*zh-CN/)
  assert.match(builderYml, /afterPack:\s*scripts\/electron-after-pack\.cjs/)
  assert.match(builderYml, /differentialPackage:\s*false/)
  assert.match(builderYml, /\*\*\/node_modules\/detect-libc\/\*\*/)
  assert.match(builderYml, /\*\*\/node_modules\/semver\/\*\*/)
  assert.doesNotMatch(builderYml, /@napi-rs/, "electron-builder.yml should no longer reference removed @napi-rs/canvas")
  assert.doesNotMatch(builderYml, /^\s*-\s*dist\/server\/\*\*/m, "desktop bundle should not ship unused dist/server")
  assert.match(builderYml, /!node_modules\/\*\*\/\.v8-cache\/\*\*/)
  assert.match(builderYml, /!node_modules\/\*\*\/\*\.map/)
  assert.match(builderYml, /icon:\s*build\/icon\.ico/)
  assert.match(builderYml, /icon:\s*build\/icon\.icns/)
  assert.match(builderYml, /entitlements:\s*build\/entitlements\.mac\.plist/)
  assert.match(builderYml, /filesystem:\s*APFS/)
  assert.match(builderYml, /extraResources:[\s\S]*from:\s*examples\/jelly-match-demo[\s\S]*to:\s*examples\/jelly-match-demo/)
  assert.match(builderYml, /extraResources:[\s\S]*from:\s*examples\/slacker-squad-demo[\s\S]*to:\s*examples\/slacker-squad-demo/)
  assert.doesNotMatch(builderYml, /artifactName:\s*"[^"]*\$\{productName\}/, "artifactName must not embed spaces via ${productName}")
  assert.match(builderYml, /FairyGUI-Maker-\$\{version\}-win-\$\{arch\}-setup\.\$\{ext\}/)
  assert.match(builderYml, /FairyGUI-Maker-\$\{version\}-win-\$\{arch\}-portable\.\$\{ext\}/)
  assert.match(builderYml, /FairyGUI-Maker-\$\{version\}-mac-\$\{arch\}\.\$\{ext\}/)

  // release.yml checks: Win x64 + macOS arm64 + macOS x64 + packaged smoke + prerelease npm guard + SHA256SUMS.
  assert.match(releaseYml, /workflow_dispatch:/)
  assert.match(releaseYml, /windows-latest/)
  assert.match(releaseYml, /os:\s*macos-15\r?$/m)
  assert.match(releaseYml, /macos-15-intel/)
  assert.match(releaseYml, /package:win/)
  assert.match(releaseYml, /package:mac:arm64/)
  assert.match(releaseYml, /package:mac:x64/)
  assert.match(releaseYml, /scripts\/desktop-smoke\.ts --exe/)
  assert.match(releaseYml, /!github\.event\.release\.prerelease/)
  assert.match(releaseYml, /SHA256SUMS\.txt/)
  assert.match(releaseYml, /sha256sum -c SHA256SUMS\.txt/)
  assert.match(releaseYml, /gh release upload .*--repo "\$GITHUB_REPOSITORY"/)

  // package-desktop.mjs must strip blank signing secrets (e.g. GitHub Actions CSC_LINK="") before invoking electron-builder.
  const packageScript = await readFile(path.join(root, "scripts", "package-desktop.mjs"), "utf-8")
  assert.match(packageScript, /OPTIONAL_SIGNING_ENV_KEYS/)
  assert.match(packageScript, /delete env\[key\]/)
  assert.match(packageScript, /"examples\/jelly-match-demo"/, "package-desktop.mjs must stage examples/jelly-match-demo for extraResources")
  assert.match(packageScript, /"examples\/slacker-squad-demo"/, "package-desktop.mjs must stage examples/slacker-squad-demo for extraResources")
  assert.doesNotMatch(packageScript, /"dist\/server"/, "package-desktop.mjs should not stage unused dist/server")
  assert.match(packageScript, /RUNTIME_EXTERNAL_DEP_NAMES/, "package-desktop.mjs should only stage minimal runtime external dependencies")

  // Non-web Vite builds must disable publicDir so public/viewer-runtime is not duplicated into server/desktop/plugin outputs,
  // and desktop/plugin bundles must inline pure-JS dependencies while keeping playwright-core lazy-loaded.
  const [serverVite, desktopVite, pluginsScript, headlessBrowserSrc, afterPackSrc] = await Promise.all([
    readFile(path.join(root, "vite.server.config.ts"), "utf-8"),
    readFile(path.join(root, "vite.desktop.config.ts"), "utf-8"),
    readFile(path.join(root, "scripts", "build-design-plugins.mjs"), "utf-8"),
    readFile(path.join(root, "src", "server", "headless-browser.ts"), "utf-8"),
    readFile(path.join(root, "scripts", "electron-after-pack.cjs"), "utf-8"),
  ])
  assert.match(serverVite, /publicDir:\s*false/)
  assert.match(desktopVite, /publicDir:\s*false/)
  assert.match(desktopVite, /noExternal:/)
  assert.match(pluginsScript, /publicDir:\s*false/)
  assert.match(pluginsScript, /noExternal:/)
  assert.doesNotMatch(headlessBrowserSrc, /^import\s+\{[^}]*\bchromium\b[^}]*\}\s+from\s+["']playwright-core["']/m, "playwright-core must be lazy-imported so packaged desktop builds never fail on startup")
  assert.match(afterPackSrc, /dxcompiler\.dll/, "afterPack hook must prune unused Windows dxcompiler.dll")
})
