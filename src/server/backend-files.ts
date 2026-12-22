import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { createNodeBackendFileSystem, type BackendFileSystem } from "@openfairygui/backend/node"
import { getMakerLocksDir } from "./maker-paths"

/**
 * Canonicalizes a filesystem path for stable Map keys / hashes across Windows 8.3 short paths
 * (e.g. `RUNNER~1` vs `runneradmin`), symlinks (e.g. macOS `/var` vs `/private/var`), and casing.
 */
export function canonicalPathKey(target: string): string {
  const resolved = resolve(target)
  let canonical = resolved
  try {
    canonical = realpathSync.native(resolved)
  } catch {
    let cur = resolved
    const suffix: string[] = []
    for (;;) {
      const parent = dirname(cur)
      if (parent === cur) break
      suffix.unshift(basename(cur))
      cur = parent
      try {
        canonical = join(realpathSync.native(cur), ...suffix)
        break
      } catch {
        // Keep walking up until an existing ancestor can be canonicalized.
      }
    }
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical
}

export const PRIVATE_PROJECT_ERROR = "maker_private_path_forbidden"
export const PRIVATE_PROJECT_MESSAGE = "Maker private data cannot be opened or replaced through project writes. Choose a separate project directory."

const contains = (parent: string, child: string) => {
  const path = relative(parent, child)
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

export async function assertNotPrivateMakerPath(targetPath: string, dataDir: string) {
  const base = createNodeBackendFileSystem()
  const privateRoots = [resolve(dataDir), await base.resolvePath(dataDir)]
  const canonical = await base.resolvePath(targetPath)
  if ([resolve(targetPath), canonical].some((candidate) => privateRoots.some((root) => contains(root, candidate) || contains(candidate, root)))) {
    throw Object.assign(new Error(PRIVATE_PROJECT_MESSAGE), { code: PRIVATE_PROJECT_ERROR })
  }
}

/**
 * Computes a consolidated, collision-resistant lock file path inside Maker's private `<dataDir>/locks/` directory
 * so opening projects never leaves `.openfairygui.backend.lock` or `.coordination` entries beside user projects.
 */
export function getHostSessionLockPath(dataDir: string, canonicalProjectPath: string): string {
  const key = canonicalPathKey(canonicalProjectPath)
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 24)
  return join(getMakerLocksDir(dataDir), `${hash}.openfairygui.backend.lock`)
}

export async function createHostBackendFileSystem(dataDir: string): Promise<BackendFileSystem> {
  const base = createNodeBackendFileSystem()
  const canonicalDataDir = await base.resolvePath(dataDir)
  const privateRoots = [resolve(dataDir), canonicalDataDir]
  const assertProjectRoot = async (projectRoot: string) => {
    const canonical = await base.resolvePath(projectRoot)
    const roots = [...privateRoots, await base.resolvePath(dataDir)]
    // Node commits replace project-owned entries (assets*, settings) under the root; refuse overlap in either direction.
    if ([resolve(projectRoot), canonical].some((project) => roots.some((root) => contains(root, project) || contains(project, root)))) {
      throw Object.assign(new Error(PRIVATE_PROJECT_MESSAGE), { code: PRIVATE_PROJECT_ERROR })
    }
  }
  return {
    ...base,
    getSessionLockPath(canonicalProjectPath) {
      return getHostSessionLockPath(canonicalDataDir, canonicalProjectPath)
    },
    async acquireSessionLock(lockPath) {
      await mkdir(dirname(lockPath), { recursive: true })
      return await base.acquireSessionLock(lockPath)
    },
    async validateProjectRoot(projectRoot) {
      await assertProjectRoot(projectRoot)
      await base.validateProjectRoot!(projectRoot)
    },
    async runProjectWriteTransaction(projectRoot, write) {
      // Recheck at every save, not just open; existing ancestors can be retargeted through a link.
      await assertProjectRoot(projectRoot)
      return await base.runProjectWriteTransaction!(projectRoot, write)
    },
  }
}
