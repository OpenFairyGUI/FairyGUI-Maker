import { spawnSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { access, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const stagingDir = path.join(root, ".desktop-staging")
const args = process.argv.slice(2)

const dirOnly = args.includes("--dir")
const skipBuild = args.includes("--skip-build")
const hasMacFlag = args.includes("--mac")
const hasWinFlag = args.includes("--win")
if (hasMacFlag && hasWinFlag) {
  throw new Error("Cannot pass both --win and --mac in a single packaging invocation.")
}
const isMacTarget = hasMacFlag || (!hasWinFlag && process.platform === "darwin")
const targetOs = isMacTarget ? "darwin" : "win32"

function resolveTargetArch() {
  const archFlagIndex = args.indexOf("--arch")
  const explicitArch = archFlagIndex !== -1 ? args[archFlagIndex + 1] : undefined
  const archEquals = args.find((arg) => arg.startsWith("--arch="))?.slice("--arch=".length)
  const raw = explicitArch ?? archEquals ?? (args.includes("--arm64") ? "arm64" : args.includes("--x64") ? "x64" : undefined)
  if (raw) {
    if (raw !== "x64" && raw !== "arm64") {
      throw new Error(`Unsupported target architecture "${raw}". Expected "x64" or "arm64".`)
    }
    return raw
  }
  if (isMacTarget) {
    return process.arch === "arm64" ? "arm64" : "x64"
  }
  return "x64"
}

function resolvePublishMode() {
  const idx = args.indexOf("--publish")
  const explicit = idx !== -1 ? args[idx + 1] : args.find((arg) => arg.startsWith("--publish="))?.slice("--publish=".length)
  return explicit || "never"
}

const OPTIONAL_SIGNING_ENV_KEYS = [
  "CSC_LINK",
  "CSC_KEY_PASSWORD",
  "CSC_NAME",
  "CSC_ILINK",
  "CSC_IKEY_PASSWORD",
  "WIN_CSC_LINK",
  "WIN_CSC_KEY_PASSWORD",
  "APPLE_ID",
  "APPLE_APP_SPECIFIC_PASSWORD",
  "APPLE_TEAM_ID",
  "APPLE_API_KEY",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
]

const hasEnv = (key) => typeof process.env[key] === "string" && process.env[key].trim().length > 0
const targetArch = resolveTargetArch()
const publishMode = resolvePublishMode()
const macSigningEnabled = hasEnv("CSC_LINK") || hasEnv("CSC_NAME")
const notarizeEnabled = macSigningEnabled && (
  (hasEnv("APPLE_ID") && hasEnv("APPLE_APP_SPECIFIC_PASSWORD") && hasEnv("APPLE_TEAM_ID"))
  || (hasEnv("APPLE_API_KEY") && hasEnv("APPLE_API_KEY_ID") && hasEnv("APPLE_API_ISSUER"))
)

function run(command, commandArgs, cwd = root, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv }
  // GitHub Actions expands unset secrets to empty strings (""); electron-builder treats CSC_LINK=""
  // as a relative file path (resolving to projectDir) and fails with "<projectDir> not a file".
  for (const key of OPTIONAL_SIGNING_ENV_KEYS) {
    if (typeof env[key] === "string" && env[key].trim() === "") {
      delete env[key]
    }
  }
  const result = process.platform === "win32"
    ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", command, ...commandArgs], {
      cwd,
      env,
      stdio: "inherit",
      shell: false,
    })
    : spawnSync(command, commandArgs, {
      cwd,
      env,
      stdio: "inherit",
      shell: false,
    })
  if (result.status !== 0) {
    throw new Error(`Command failed (${result.status}): ${command} ${commandArgs.join(" ")}`)
  }
}

async function assertPathExists(filePath, hint) {
  const ok = await access(filePath).then(() => true, () => false)
  if (!ok) {
    throw new Error(`Missing required packaging asset: ${filePath}${hint ? ` (${hint})` : ""}`)
  }
}

// Verify required build resources exist before building.
await assertPathExists(
  path.join(root, "examples", "jelly-match-demo", "JellyMatchDemo.fairy"),
  "Official JellyMatchDemo sample project must exist for desktop extraResources",
)
await assertPathExists(
  path.join(root, "examples", "slacker-squad-demo", "SlackerSquadDemo.fairy"),
  "Official SlackerSquadDemo sample project must exist for desktop extraResources",
)
if (isMacTarget) {
  await assertPathExists(path.join(root, "build", "icon.icns"), "Run `pnpm icons:desktop` to generate icons")
  await assertPathExists(path.join(root, "build", "entitlements.mac.plist"), "Required for macOS packaging")
} else {
  await assertPathExists(path.join(root, "build", "icon.ico"), "Run `pnpm icons:desktop` to generate icons")
}

if (!skipBuild) {
  run("pnpm", ["build:web"])
  run("pnpm", ["build:server"])
  run("pnpm", ["build:desktop"])
}

const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf-8"))
const electronVersion = String(pkg.devDependencies?.electron ?? "").replace(/^[^\d]*/, "")
if (!electronVersion) throw new Error("electron version missing in package.json devDependencies")

await rm(stagingDir, { recursive: true, force: true })
await mkdir(stagingDir, { recursive: true })

// Stage a minimal flat production dependency tree scoped to the exact target OS + CPU architecture.
// Pure-JS dependencies are bundled into dist-desktop/main.mjs and dist/design-plugins/*/worker.mjs;
// only native addons (+ sharp's tiny JS deps) and jiti (dynamically loaded by @openfairygui/functions
// for user TS codegen plugins) need to remain in node_modules.
function resolveInstalledJitiVersion() {
  const functionsPkgPath = realpathSync(path.join(root, "node_modules", "@openfairygui", "functions", "package.json"))
  const fromFunctions = createRequire(functionsPkgPath)
  const jitiPkg = fromFunctions("jiti/package.json")
  if (typeof jitiPkg?.version !== "string" || !jitiPkg.version) {
    throw new Error("Unable to resolve installed jiti version from @openfairygui/functions")
  }
  return jitiPkg.version
}

const RUNTIME_EXTERNAL_DEP_NAMES = ["@resvg/resvg-js", "sharp"]
const runtimeDeps = {}
for (const depName of RUNTIME_EXTERNAL_DEP_NAMES) {
  const version = pkg.dependencies?.[depName]
  if (!version) throw new Error(`Missing required desktop runtime dependency "${depName}" in package.json`)
  runtimeDeps[depName] = version
}
runtimeDeps.jiti = resolveInstalledJitiVersion()

const stagedPackageJson = {
  name: "fairygui-maker-desktop",
  productName: "FairyGUI Maker",
  version: pkg.version,
  description: pkg.description,
  author: "OpenFairyGUI Contributors",
  license: pkg.license,
  type: "module",
  main: "dist-desktop/main.mjs",
  dependencies: runtimeDeps,
  pnpm: {
    ...(pkg.pnpm ?? {}),
    supportedArchitectures: {
      os: [targetOs],
      cpu: [targetArch],
    },
  },
}

await writeFile(path.join(stagingDir, "package.json"), `${JSON.stringify(stagedPackageJson, null, 2)}\n`, "utf-8")
await writeFile(path.join(stagingDir, ".npmrc"), "node-linker=hoisted\nshamefully-hoist=true\n", "utf-8")

run(
  "pnpm",
  ["install", "--prod", "--no-frozen-lockfile", "--prefer-offline"],
  stagingDir,
  { npm_config_arch: targetArch },
)

// Guard against silent wrong-arch packaging by verifying every required native addon matches target OS + CPU.
const msvcSuffix = targetOs === "win32" ? "-msvc" : ""
const expectedNativePackages = [
  path.join("@img", `sharp-${targetOs}-${targetArch}`),
  path.join("@resvg", `resvg-js-${targetOs}-${targetArch}${msvcSuffix}`),
  "detect-libc",
  "semver",
  "jiti",
]
for (const nativePkg of expectedNativePackages) {
  await assertPathExists(
    path.join(stagingDir, "node_modules", nativePkg),
    `Expected native prebuild for ${targetOs}-${targetArch} in staged node_modules`,
  )
}

for (const item of [
  "build",
  "dist/web",
  "dist/design-plugins",
  "dist-desktop",
  "examples/jelly-match-demo",
  "examples/slacker-squad-demo",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "vendor-runtime.lock.json",
  ".agents/skills",
]) {
  await cp(path.join(root, item), path.join(stagingDir, item), { recursive: true })
}

const builderEnv = {}
const platformArgs = isMacTarget
  ? [
      "--mac",
      `--${targetArch}`,
      ...(macSigningEnabled
        ? [
            "-c.mac.hardenedRuntime=true",
            `-c.mac.notarize=${notarizeEnabled ? "true" : "false"}`,
          ]
        : [
            // Explicitly ad-hoc sign when no Developer ID cert is present so Apple Silicon .app bundles
            // and unpacked native .node addons keep a valid bundle signature and launch cleanly.
            "-c.mac.identity=-",
            "-c.mac.hardenedRuntime=false",
            "-c.mac.notarize=false",
          ]),
    ]
  : ["--win", `--${targetArch}`]

if (isMacTarget && !macSigningEnabled) {
  builderEnv.CSC_IDENTITY_AUTO_DISCOVERY = "false"
  console.log(`[package-desktop] macOS (${targetArch}): no CSC_LINK/CSC_NAME detected; using ad-hoc signing (identity="-", notarize=false).`)
}

const builderArgs = [
  "exec",
  "electron-builder",
  "--config",
  path.join(root, "electron-builder.yml"),
  `--projectDir=${stagingDir}`,
  `--publish=${publishMode}`,
  `-c.electronVersion=${electronVersion}`,
  `-c.afterPack=${path.join(root, "scripts", "electron-after-pack.cjs")}`,
  `-c.directories.buildResources=${path.join(stagingDir, "build")}`,
  `-c.directories.output=${path.join(root, "release")}`,
  ...platformArgs,
  ...(dirOnly ? ["--dir"] : []),
]

run("pnpm", builderArgs, root, builderEnv)
console.log(`\nDesktop package output (${targetOs}-${targetArch}) ready under: ${path.join(root, "release")}`)
