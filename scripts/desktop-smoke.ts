import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Document, GraphType } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const args = process.argv.slice(2)
const exeIndex = args.indexOf("--exe")
const packagedExe = exeIndex !== -1 && args[exeIndex + 1] ? path.resolve(args[exeIndex + 1]!) : null

const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-desktop-smoke-"))
const projectDir = path.join(tempRoot, "SmokeProject")
const dataDir = path.join(tempRoot, "maker-data")

try {
  const document = new Document()
  document.getRoot().setProjectId("desktop-smoke-test")
  const pkg = document.createPackage("Main").setId("MAIN0001")
  const panel = document.createComponent("SmokePanel").setId("SMOK0001").setExported(true).setSize(320, 180)
  const bg = document.createGGraph("bg").setId("n0").setSize(320, 180).setGraphType(GraphType.Rect).setFillColor("#2563ebff")
  panel.addChild(bg)
  pkg.addResource(panel)
  await mkdir(projectDir, { recursive: true })
  await new NodeIO().writeProject(document, path.join(projectDir, "SmokeProject.fairy"))

  const useSoftwareGl = args.includes("--software-gl") || process.env.FAIRYGUI_MAKER_SOFTWARE_GL === "1"
  const skipWebgl = args.includes("--skip-webgl") || process.env.FAIRYGUI_MAKER_DESKTOP_SMOKE_SKIP_WEBGL === "1"
  const executable = packagedExe ?? (createRequire(import.meta.url)("electron") as unknown as string)
  const glArgs = useSoftwareGl
    ? ["--software-gl", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--disable-gpu-sandbox"]
    : []
  const smokeFlags = ["--desktop-smoke", "--smoke-project", projectDir, ...(skipWebgl ? ["--skip-webgl"] : [])]
  const spawnArgs = packagedExe
    ? [...glArgs, ...smokeFlags]
    : [...glArgs, path.join(root, "dist-desktop/main.mjs"), ...smokeFlags]

  const result = spawnSync(executable, spawnArgs, {
    cwd: root,
    env: {
      ...process.env,
      FAIRYGUI_MAKER_DATA_DIR: dataDir,
      FAIRYGUI_MAKER_DESKTOP_SMOKE: "1",
      ...(useSoftwareGl ? { FAIRYGUI_MAKER_SOFTWARE_GL: "1" } : {}),
      ...(skipWebgl ? { FAIRYGUI_MAKER_DESKTOP_SMOKE_SKIP_WEBGL: "1" } : {}),
    },
    encoding: "utf-8",
    timeout: 90_000,
    shell: false,
  })

  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  assert.equal(result.status, 0, `Desktop smoke exited with code ${result.status}`)

  const match = /DESKTOP_SMOKE_RESULT=(\{[^\r\n]+\})/.exec(result.stdout ?? "")
  assert.ok(match, "Missing DESKTOP_SMOKE_RESULT JSON in stdout")
  const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf-8")) as { version: string }
  const report = JSON.parse(match[1]!) as {
    ok: boolean
    bridgeCheck: boolean
    appVersion?: string
    windowStateCheck?: boolean
    sharpBytes: number
    resvgBytes: number
    desktopEnabled: boolean
    jellySampleAvailable?: boolean
    slackerSampleAvailable?: boolean
    psdPluginHealthy?: boolean
    figmaPluginHealthy?: boolean
    openedProjectName: string | null
    webglSkipped?: boolean
    headlessPngBytes: number
    multiArtboardCount: number
  }
  assert.equal(report.ok, true, JSON.stringify(report))
  assert.equal(report.bridgeCheck, true)
  assert.equal(report.appVersion, packageJson.version, `Desktop app version must match package.json (${packageJson.version}), got ${report.appVersion}`)
  assert.equal(report.windowStateCheck, true, "Custom frameless window state IPC must return structured boolean state")
  assert.equal(report.desktopEnabled, true)
  assert.equal(report.jellySampleAvailable, true, "Bundled jelly-match-demo sample project must be discoverable")
  assert.equal(report.slackerSampleAvailable, true, "Bundled slacker-squad-demo sample project must be discoverable")
  assert.equal(report.psdPluginHealthy, true, "Builtin PSD design plugin worker must pass health check")
  assert.equal(report.figmaPluginHealthy, true, "Builtin Figma design plugin worker must pass health check")
  assert.equal(report.openedProjectName, "SmokeProject")
  assert.ok(report.sharpBytes > 0, "sharp native module must encode PNG")
  assert.ok(report.resvgBytes > 0, "@resvg/resvg-js native module must render PNG")
  if (skipWebgl) {
    assert.equal(report.webglSkipped, true)
  } else {
    assert.ok(report.headlessPngBytes > 0, "Electron hidden BrowserWindow must render FairyGUI component and return PNG")
    assert.equal(report.multiArtboardCount, 2, "Multi-artboard capture must return 2 PNG boards")
  }
  const strayLocks = (await readdir(tempRoot)).filter((name) => name.includes(".openfairygui.backend.lock"))
  assert.deepEqual(strayLocks, [], `Desktop must not leave backend lock/coordination files beside the project: ${strayLocks.join(", ")}`)
  console.log(
    `\n[PASS] Desktop smoke verified (${packagedExe ? "packaged exe" : "dev electron"}): `
    + `native(sharp=${report.sharpBytes}B, resvg=${report.resvgBytes}B), `
    + `plugins(psd=ok, figma=ok), `
    + (skipWebgl ? "webgl=skipped (GPU-less VM)" : `headless LayaAir PNG = ${report.headlessPngBytes} bytes, multi-artboards = ${report.multiArtboardCount}`),
  )
} finally {
  await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined)
}
