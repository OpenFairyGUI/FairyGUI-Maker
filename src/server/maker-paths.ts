import { randomUUID } from "node:crypto"
import { access, chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"

export type MakerConfigKey =
  | "theme"
  | "windowState"
  | "secrets"
  | "recentProjects"
  | "exportProfiles"
  | "designPlugins"
  | "updater"

const CONFIG_SPECS: Record<MakerConfigKey, { fileName: string; legacyFileName: string }> = {
  theme: { fileName: "theme.json", legacyFileName: "desktop-theme.json" },
  windowState: { fileName: "window-state.json", legacyFileName: "desktop-window-state.json" },
  secrets: { fileName: "secrets.json", legacyFileName: "desktop-secrets.json" },
  recentProjects: { fileName: "recent-projects.json", legacyFileName: "desktop-recent-projects.json" },
  exportProfiles: { fileName: "export-profiles.json", legacyFileName: "desktop-export-profiles.json" },
  designPlugins: { fileName: "design-plugins.json", legacyFileName: "design-plugins-state.json" },
  updater: { fileName: "updater.json", legacyFileName: "desktop-updater.json" },
}

export function getMakerConfigDir(dataDir: string): string {
  return resolve(dataDir, "config")
}

export function getMakerLocksDir(dataDir: string): string {
  return resolve(dataDir, "locks")
}

export function getMakerConfigFilePaths(dataDir: string, key: MakerConfigKey): { path: string; legacyPath: string } {
  const spec = CONFIG_SPECS[key]
  return {
    path: join(getMakerConfigDir(dataDir), spec.fileName),
    legacyPath: join(resolve(dataDir), spec.legacyFileName),
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  return access(filePath).then(() => true, () => false)
}

/**
 * Atomically writes a config file under `<dataDir>/config/` and cleans up any legacy root-level duplicate.
 */
export async function writeConfigFileAtomic(
  targetPath: string,
  content: string | Uint8Array,
  options?: { mode?: number; legacyPath?: string },
): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true })
  const temp = `${targetPath}.${randomUUID()}.tmp`
  try {
    if (typeof content === "string") {
      await writeFile(temp, content, options?.mode !== undefined ? { encoding: "utf-8", mode: options.mode } : "utf-8")
    } else {
      await writeFile(temp, content, options?.mode !== undefined ? { mode: options.mode } : undefined)
    }
    await rename(temp, targetPath)
    if (options?.mode !== undefined) {
      await chmod(targetPath, options.mode).catch(() => undefined)
    }
  } catch (error) {
    await unlink(temp).catch(() => undefined)
    throw error
  }
  if (options?.legacyPath && resolve(options.legacyPath) !== resolve(targetPath)) {
    await unlink(options.legacyPath).catch(() => undefined)
  }
}

/**
 * Migrates a legacy root-level config file into `<dataDir>/config/` when the consolidated file does not yet exist.
 * Returns the path that should be read (`targetPath` if present or migrated, otherwise `legacyPath` if migration failed).
 */
export async function resolveReadableConfigPath(
  targetPath: string,
  legacyPath: string,
  options?: { mode?: number },
): Promise<string> {
  if (await fileExists(targetPath)) return targetPath
  if (resolve(legacyPath) === resolve(targetPath) || !(await fileExists(legacyPath))) return targetPath
  try {
    const raw = await readFile(legacyPath)
    await writeConfigFileAtomic(targetPath, raw, { mode: options?.mode, legacyPath })
    return targetPath
  } catch {
    return legacyPath
  }
}

/**
 * Reads a config file from `<dataDir>/config/`, transparently migrating any legacy root-level config file first.
 */
export async function readConfigTextWithLegacyFallback(
  targetPath: string,
  legacyPath: string,
  options?: { mode?: number },
): Promise<string | null> {
  const readablePath = await resolveReadableConfigPath(targetPath, legacyPath, options)
  try {
    return await readFile(readablePath, "utf-8")
  } catch {
    return null
  }
}
