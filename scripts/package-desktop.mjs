import { spawnSync } from "node:child_process"
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const stagingDir = path.join(root, ".desktop-staging")
const args = process.argv.slice(2)
const dirOnly = args.includes("--dir")
const skipBuild = args.includes("--skip-build")
const isMacTarget = args.includes("--mac")
const notarizeEnabled = Boolean(process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD && process.env.APPLE_TEAM_ID)

function run(command, commandArgs, cwd = root) {
  const result = process.platform === "win32"
    ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", command, ...commandArgs], {
      cwd,
      stdio: "inherit",
      shell: false,
    })
    : spawnSync(command, commandArgs, {
      cwd,
      stdio: "inherit",
      shell: false,
    })
  if (result.status !== 0) {
    throw new Error(`Command failed (${result.status}): ${command} ${commandArgs.join(" ")}`)
  }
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

// Stage a clean flat production dependency tree without pnpm symlinks and without playwright-core.
const prodDeps = { ...(pkg.dependencies ?? {}) }
delete prodDeps["playwright-core"]
const stagedPackageJson = {
  name: "fairygui-maker-desktop",
  productName: "FairyGUI Maker",
  version: pkg.version,
  description: pkg.description,
  author: "OpenFairyGUI Contributors",
  license: pkg.license,
  type: "module",
  main: "dist-desktop/main.mjs",
  dependencies: prodDeps,
  pnpm: pkg.pnpm,
}

await writeFile(path.join(stagingDir, "package.json"), `${JSON.stringify(stagedPackageJson, null, 2)}\n`, "utf-8")
await writeFile(path.join(stagingDir, ".npmrc"), "node-linker=hoisted\nshamefully-hoist=true\n", "utf-8")

run("pnpm", ["install", "--prod", "--no-frozen-lockfile", "--prefer-offline"], stagingDir)

for (const item of ["dist/web", "dist/server", "dist/design-plugins", "dist-desktop", "LICENSE", "THIRD_PARTY_NOTICES.md", "vendor-runtime.lock.json", ".agents/skills"]) {
  await cp(path.join(root, item), path.join(stagingDir, item), { recursive: true })
}

const builderArgs = [
  "exec",
  "electron-builder",
  "--config",
  path.join(root, "electron-builder.yml"),
  `--projectDir=${stagingDir}`,
  `-c.electronVersion=${electronVersion}`,
  `-c.directories.output=${path.join(root, "release")}`,
  ...(isMacTarget
    ? ["--mac", ...(notarizeEnabled ? ["-c.mac.notarize=true"] : ["-c.mac.notarize=false"])]
    : ["--win", "--x64"]),
  ...(dirOnly ? ["--dir"] : []),
]

run("pnpm", builderArgs, root)
console.log(`\nDesktop package output ready under: ${path.join(root, "release")}`)
