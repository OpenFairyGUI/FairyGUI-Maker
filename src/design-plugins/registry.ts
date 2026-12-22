import { access, cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"

import { designPluginManifestSchema, type DesignPluginManifest, type DesignPluginSource } from "./protocol"
import {
  getMakerConfigFilePaths,
  readConfigTextWithLegacyFallback,
  writeConfigFileAtomic,
} from "../server/maker-paths"

export type RegisteredDesignPlugin = {
  manifest: DesignPluginManifest
  pluginDir: string
  entryPath: string
  enabled: boolean
  isTsSourceEntry: boolean
}

export type DesignPluginPublicInfo = {
  id: string
  name: string
  version: string
  kind: "builtin" | "external"
  enabled: boolean
  extensions: string[]
  urlPatterns: string[]
  capabilities: DesignPluginManifest["capabilities"]
  requiredSecrets: string[]
  limits: DesignPluginManifest["limits"]
  pluginDir: string
}

const persistedStateSchema = z.object({
  schemaVersion: z.literal(1),
  externalEnabled: z.record(z.string(), z.boolean()).default({}),
})

function isInsideDir(rootCanonical: string, targetCanonical: string): boolean {
  const rel = path.relative(rootCanonical, targetCanonical)
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
}

async function exists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

export async function resolveDefaultBuiltinPluginsDir(): Promise<string | null> {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates: string[] = []
  // Packaged Electron: prefer unpacked dist/design-plugins outside app.asar so child_process can run it.
  if (here.includes("app.asar")) {
    const unpackedRoot = here.replace(/app\.asar([\\/].*)?$/, "app.asar.unpacked")
    candidates.push(path.join(unpackedRoot, "dist", "design-plugins"))
  }
  const repoRootCandidates = [
    path.resolve(here, "../../dist/design-plugins"),
    path.resolve(here, "../design-plugins"),
    path.resolve(here, "../../src/design-plugins"),
    path.resolve(process.cwd(), "dist/design-plugins"),
    path.resolve(process.cwd(), "src/design-plugins"),
  ]
  candidates.push(...repoRootCandidates)

  for (const candidate of candidates) {
    if (await exists(path.join(candidate, "psd", "plugin.json"))) {
      return candidate
    }
  }
  return null
}

export class DesignPluginRegistry {
  private readonly statePath: string
  private readonly legacyStatePath: string
  private readonly externalPluginsRoot: string
  private readonly builtinDirOverride: string | null
  private externalEnabled: Record<string, boolean> = {}
  private plugins = new Map<string, RegisteredDesignPlugin>()
  private loadErrors: Array<{ dir: string; error: string }> = []

  constructor(options: { dataDir: string; builtinPluginsDir?: string | null }) {
    const paths = getMakerConfigFilePaths(options.dataDir, "designPlugins")
    this.statePath = paths.path
    this.legacyStatePath = paths.legacyPath
    this.externalPluginsRoot = path.join(options.dataDir, "plugins")
    this.builtinDirOverride = options.builtinPluginsDir ?? null
  }

  async init(): Promise<void> {
    await this.loadPersistedState()
    await this.reload()
  }

  private async loadPersistedState(): Promise<void> {
    try {
      const text = await readConfigTextWithLegacyFallback(this.statePath, this.legacyStatePath)
      if (!text) {
        this.externalEnabled = {}
        return
      }
      const raw = JSON.parse(text)
      const parsed = persistedStateSchema.safeParse(raw)
      this.externalEnabled = parsed.success ? parsed.data.externalEnabled : {}
    } catch {
      this.externalEnabled = {}
    }
  }

  private async savePersistedState(): Promise<void> {
    await writeConfigFileAtomic(
      this.statePath,
      `${JSON.stringify({ schemaVersion: 1, externalEnabled: this.externalEnabled }, null, 2)}\n`,
      { legacyPath: this.legacyStatePath },
    )
  }

  async reload(): Promise<void> {
    this.plugins.clear()
    this.loadErrors = []

    const builtinDir = this.builtinDirOverride ?? await resolveDefaultBuiltinPluginsDir()
    if (builtinDir) {
      await this.scanDirectory(builtinDir, "builtin")
    }
    if (await exists(this.externalPluginsRoot)) {
      await this.scanDirectory(this.externalPluginsRoot, "external")
    }
  }

  private async scanDirectory(rootDir: string, expectedKind: "builtin" | "external"): Promise<void> {
    const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const pluginDir = path.join(rootDir, entry.name)
      const manifestPath = path.join(pluginDir, "plugin.json")
      if (!(await exists(manifestPath))) continue
      try {
        const loaded = await this.loadSinglePlugin(pluginDir, expectedKind)
        if (this.plugins.has(loaded.manifest.id)) {
          this.loadErrors.push({ dir: pluginDir, error: `Duplicate plugin id: ${loaded.manifest.id}` })
          continue
        }
        this.plugins.set(loaded.manifest.id, loaded)
      } catch (error) {
        this.loadErrors.push({ dir: pluginDir, error: error instanceof Error ? error.message : String(error) })
      }
    }
  }

  private async loadSinglePlugin(
    pluginDir: string,
    expectedKind: "builtin" | "external",
  ): Promise<RegisteredDesignPlugin> {
    const canonicalDir = await realpath(pluginDir)
    const raw = JSON.parse(await readFile(path.join(canonicalDir, "plugin.json"), "utf-8"))
    const manifest = designPluginManifestSchema.parse(raw)

    if (expectedKind === "external") {
      if (manifest.kind !== "external" || manifest.id.startsWith("maker.builtin.")) {
        throw new Error(`External plugin cannot declare builtin kind or reserved id: ${manifest.id}`)
      }
    } else if (manifest.kind !== "builtin") {
      throw new Error(`Builtin plugin directory contains non-builtin manifest: ${manifest.id}`)
    }

    if (path.isAbsolute(manifest.entry) || manifest.entry.includes("..")) {
      throw new Error(`Invalid plugin entry path: ${manifest.entry}`)
    }

    let candidateEntry = path.resolve(canonicalDir, manifest.entry)
    let isTsSourceEntry = false
    if (!(await exists(candidateEntry)) && expectedKind === "builtin" && manifest.entry.endsWith(".mjs")) {
      // Dev fallback when running directly via tsx before `pnpm build:server`.
      const tsCandidate = path.resolve(canonicalDir, manifest.entry.replace(/\.mjs$/, ".ts"))
      if (await exists(tsCandidate)) {
        candidateEntry = tsCandidate
        isTsSourceEntry = true
      }
    }

    const canonicalEntry = await realpath(candidateEntry).catch(() => {
      throw new Error(`Plugin entry not found: ${manifest.entry}`)
    })
    if (!isInsideDir(canonicalDir, canonicalEntry)) {
      throw new Error(`Plugin entry escapes plugin directory: ${manifest.entry}`)
    }
    if (canonicalEntry.endsWith(".ts")) {
      isTsSourceEntry = true
    }

    const enabled = expectedKind === "builtin"
      ? true
      : this.externalEnabled[manifest.id] === true

    return {
      manifest,
      pluginDir: canonicalDir,
      entryPath: canonicalEntry,
      enabled,
      isTsSourceEntry,
    }
  }

  list(): DesignPluginPublicInfo[] {
    return [...this.plugins.values()]
      .sort((a, b) => {
        if (a.manifest.kind !== b.manifest.kind) return a.manifest.kind === "builtin" ? -1 : 1
        return a.manifest.id.localeCompare(b.manifest.id)
      })
      .map((item) => ({
        id: item.manifest.id,
        name: item.manifest.name,
        version: item.manifest.version,
        kind: item.manifest.kind,
        enabled: item.enabled,
        extensions: [...item.manifest.inputs.extensions],
        urlPatterns: [...item.manifest.inputs.urlPatterns],
        capabilities: { ...item.manifest.capabilities },
        requiredSecrets: [...item.manifest.requiredSecrets],
        limits: { ...item.manifest.limits },
        pluginDir: item.pluginDir,
      }))
  }

  getLoadErrors(): Array<{ dir: string; error: string }> {
    return [...this.loadErrors]
  }

  getExternalPluginsDir(): string {
    return this.externalPluginsRoot
  }

  get(pluginId: string): RegisteredDesignPlugin | undefined {
    return this.plugins.get(pluginId)
  }

  /**
   * Validates and installs an external DesignSourcePlugin v1 directory into `<dataDir>/plugins/`.
   * Newly installed external plugins start disabled until explicitly enabled by the user.
   */
  async installExternalPluginFromDir(sourceDir: string): Promise<DesignPluginPublicInfo> {
    const canonicalSource = await realpath(path.resolve(sourceDir)).catch(() => {
      throw new Error(`外部插件目录不存在或无法访问：${sourceDir}`)
    })
    const loaded = await this.loadSinglePlugin(canonicalSource, "external")
    if (this.plugins.has(loaded.manifest.id)) {
      throw new Error(`插件 ${loaded.manifest.id} 已存在，请先卸载旧版本再重新安装。`)
    }

    // Recursively reject any symlink escaping the source plugin directory before copying.
    const verifyTree = async (dir: string) => {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        const lst = await lstat(full)
        if (lst.isSymbolicLink()) {
          const target = await realpath(full).catch(() => {
            throw new Error(`外部插件包含损坏的符号链接：${entry.name}`)
          })
          if (!isInsideDir(canonicalSource, target)) {
            throw new Error(`外部插件包含越界符号链接：${entry.name}`)
          }
        } else if (lst.isDirectory()) {
          await verifyTree(full)
        }
      }
    }
    await verifyTree(canonicalSource)

    await mkdir(this.externalPluginsRoot, { recursive: true })
    const folderName = loaded.manifest.id.replace(/[^a-z0-9._-]+/gi, "_")
    const targetDir = path.join(this.externalPluginsRoot, folderName)
    if (await exists(targetDir)) {
      throw new Error(`插件目标目录已存在：${folderName}`)
    }
    const tmpDir = path.join(this.externalPluginsRoot, `.tmp-${folderName}-${randomUUID().slice(0, 8)}`)
    try {
      await cp(canonicalSource, tmpDir, { recursive: true, dereference: true })
      await rename(tmpDir, targetDir)
    } catch (error) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }

    // Security invariant: newly installed external plugins start disabled by default.
    this.externalEnabled[loaded.manifest.id] = false
    await this.savePersistedState()
    await this.reload()
    const installed = this.list().find((item) => item.id === loaded.manifest.id)
    if (!installed) throw new Error(`插件安装后未能加载：${loaded.manifest.id}`)
    return installed
  }

  async uninstallExternalPlugin(pluginId: string): Promise<boolean> {
    const plugin = this.plugins.get(pluginId)
    if (!plugin) return false
    if (plugin.manifest.kind === "builtin") {
      throw new Error(`官方内置插件 ${pluginId} 不支持卸载。`)
    }
    const canonicalRoot = await realpath(this.externalPluginsRoot).catch(() => this.externalPluginsRoot)
    if (!isInsideDir(canonicalRoot, plugin.pluginDir)) {
      throw new Error(`拒绝删除外部插件目录之外的路径：${plugin.pluginDir}`)
    }
    await rm(plugin.pluginDir, { recursive: true, force: true })
    delete this.externalEnabled[pluginId]
    await this.savePersistedState()
    await this.reload()
    return true
  }

  async setExternalPluginEnabled(pluginId: string, enabled: boolean): Promise<DesignPluginPublicInfo> {
    const plugin = this.plugins.get(pluginId)
    if (!plugin) throw new Error(`Plugin not found: ${pluginId}`)
    if (plugin.manifest.kind === "builtin") {
      throw new Error(`Builtin plugin ${pluginId} cannot be disabled via external plugin toggle`)
    }
    this.externalEnabled[pluginId] = enabled
    plugin.enabled = enabled
    await this.savePersistedState()
    return this.list().find((item) => item.id === pluginId)!
  }

  resolveForSource(source: DesignPluginSource, explicitPluginId?: string): RegisteredDesignPlugin | null {
    if (explicitPluginId) {
      const target = this.plugins.get(explicitPluginId)
      return target && target.enabled ? target : null
    }
    if (source.kind === "file") {
      const ext = path.extname(source.path).toLowerCase()
      if (!ext) return null
      for (const plugin of this.plugins.values()) {
        if (!plugin.enabled) continue
        if (plugin.manifest.inputs.extensions.includes(ext)) return plugin
      }
      return null
    }
    for (const plugin of this.plugins.values()) {
      if (!plugin.enabled) continue
      if (plugin.manifest.inputs.urlPatterns.some((prefix) => source.url.startsWith(prefix))) {
        return plugin
      }
    }
    return null
  }
}
