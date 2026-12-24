import { randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { copyFile, cp, lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import {
  ProjectWriteTransactionError,
  type ProjectWriteTransactionResult,
} from "@openfairygui/backend"
import {
  createNodeBackendFileSystem,
  type BackendFileSystem,
  type NodeBackendFileSystemOptions,
} from "@openfairygui/backend/node"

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

const WINDOWS_RENAME_LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES"])

function isProjectEntry(name: string): boolean {
  return name.endsWith(".fairy") || name === "settings" || name === "assets" || name.startsWith("assets_")
}

function isProjectEntryCaseInsensitive(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith(".fairy") || lower === "settings" || lower === "assets" || lower.startsWith("assets_")
}

async function pathExists(filePath: string): Promise<boolean> {
  return stat(filePath).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false
      throw error
    },
  )
}

async function assertPathNotSymlink(filePath: string): Promise<void> {
  const info = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null
    throw error
  })
  if (info?.isSymbolicLink()) {
    throw Object.assign(new Error(`Symbolic links are not supported in project directories: ${filePath}`), { code: "ELOOP" })
  }
}

async function ownedProjectEntries(root: string): Promise<Set<string>> {
  const names = await readdir(root)
  const owned = new Set(names.filter(isProjectEntry))
  for (const alias of names) {
    if (owned.has(alias) || !isProjectEntryCaseInsensitive(alias)) continue
    const canonicalLower = alias.toLowerCase()
    let actual
    try {
      actual = await lstat(join(root, canonicalLower), { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
      throw error
    }
    const entry = await lstat(join(root, alias), { bigint: true })
    if (entry.dev === actual.dev && entry.ino === actual.ino) owned.add(alias)
  }
  return owned
}

async function assertNoSymlinksInProject(dirPath: string, projectRoot = false): Promise<void> {
  const owned = projectRoot ? await ownedProjectEntries(dirPath) : null
  for (const entry of await readdir(dirPath, { withFileTypes: true })) {
    if (owned && !owned.has(entry.name)) continue
    const entryPath = join(dirPath, entry.name)
    if (entry.isSymbolicLink()) {
      throw Object.assign(new Error(`Symbolic links are not supported in project directories: ${entryPath}`), { code: "ELOOP" })
    }
    if (entry.isDirectory()) await assertNoSymlinksInProject(entryPath, false)
  }
}

function createStagedFallbackFileSystem(projectRoot: string, stagingRoot: string, base: BackendFileSystem): BackendFileSystem {
  const { runProjectWriteTransaction: _ignored, ...rest } = base
  const translate = (filePath: string) => {
    const rel = relative(projectRoot, resolve(filePath))
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || (rel && !isProjectEntry(rel.split(sep)[0] ?? ""))) {
      throw Object.assign(new Error(`Project path escapes the staged root: ${filePath}`), { code: "EACCES" })
    }
    return join(stagingRoot, rel)
  }
  return {
    ...rest,
    stat: (filePath) => stat(translate(filePath)),
    async readdir(dirPath) {
      const entries = await readdir(translate(dirPath), { withFileTypes: true })
      const link = entries.find((entry) => entry.isSymbolicLink())
      if (link) {
        throw Object.assign(new Error(`Symbolic links are not supported in project directories: ${join(dirPath, link.name)}`), { code: "ELOOP" })
      }
      return entries.map((entry) => entry.name)
    },
    readFile: (filePath) => readFile(translate(filePath), "utf-8"),
    async readFileRaw(filePath) {
      const buffer = await readFile(translate(filePath))
      return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    },
    writeFile: (filePath, content) => writeFile(translate(filePath), content, "utf-8"),
    writeFileRaw: (filePath, data) => writeFile(translate(filePath), data),
    async mkdir(dirPath, options) {
      await mkdir(translate(dirPath), { recursive: options?.recursive ?? false })
    },
    resolvePath: (filePath) => base.resolvePath(translate(filePath)),
    unlink: (filePath) => unlink(translate(filePath)),
    rmdir: (dirPath) => rmdir(translate(dirPath)),
  }
}

async function retryTransientFileOp<T>(op: () => Promise<T>, maxAttempts = 5): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await op()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? ""
      if (attempt >= maxAttempts - 1 || !WINDOWS_RENAME_LOCK_CODES.has(code)) throw error
      await new Promise((done) => setTimeout(done, 15 * 2 ** attempt))
    }
  }
}

async function collectOwnedTree(root: string): Promise<{ files: Map<string, number>; dirs: Set<string> }> {
  const files = new Map<string, number>()
  const dirs = new Set<string>()
  if (!(await pathExists(root))) return { files, dirs }
  const owned = await ownedProjectEntries(root)
  const walk = async (absDir: string, relPrefix: string, filterOwned: boolean) => {
    for (const entry of await readdir(absDir, { withFileTypes: true })) {
      if (filterOwned && !owned.has(entry.name)) continue
      const rel = relPrefix ? join(relPrefix, entry.name) : entry.name
      const abs = join(absDir, entry.name)
      if (entry.isSymbolicLink()) {
        throw Object.assign(new Error(`Symbolic links are not supported in project directories: ${abs}`), { code: "ELOOP" })
      }
      if (entry.isDirectory()) {
        dirs.add(rel)
        await walk(abs, rel, false)
      } else if (entry.isFile()) {
        const info = await stat(abs)
        files.set(rel, info.size)
      }
    }
  }
  await walk(root, "", true)
  return { files, dirs }
}

async function writeFileSafely(targetPath: string, bytes: Buffer): Promise<void> {
  await assertPathNotSymlink(targetPath)
  await mkdir(dirname(targetPath), { recursive: true })
  const tempPath = join(dirname(targetPath), `.${basename(targetPath)}.tmp-${randomUUID()}`)
  await writeFile(tempPath, bytes)
  try {
    await retryTransientFileOp(() => rename(tempPath, targetPath))
  } catch (error) {
    await unlink(tempPath).catch(() => void 0)
    const code = (error as NodeJS.ErrnoException)?.code ?? ""
    if (!WINDOWS_RENAME_LOCK_CODES.has(code)) throw error
    // If atomic sibling-temp rename is blocked by an indexer/AV handle, fall back to in-place overwrite.
    await retryTransientFileOp(() => writeFile(targetPath, bytes))
  }
}

/**
 * Returns true when an error from `@openfairygui/backend/node`'s directory-swap commit
 * indicates a non-partial Windows directory rename lock (e.g. Explorer/watcher open inside `assets/`).
 */
export function isWindowsDirectoryRenameLockError(error: unknown, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return false
  if (ProjectWriteTransactionError.is(error) && error.diskMayBePartiallyUpdated) return false
  const visited = new Set<unknown>()
  const inspect = (current: unknown): boolean => {
    if (!current || typeof current !== "object" || visited.has(current)) return false
    visited.add(current)
    const err = current as NodeJS.ErrnoException & { cause?: unknown; errors?: unknown[] }
    if (err.code && WINDOWS_RENAME_LOCK_CODES.has(err.code) && err.syscall === "rename") {
      return true
    }
    if (Array.isArray(err.errors) && err.errors.some(inspect)) return true
    if (err.cause && inspect(err.cause)) return true
    return false
  }
  return inspect(error)
}

/**
 * Per-file staged commit fallback used on Windows when whole-directory rename (`assets -> backup/assets`)
 * fails with `EPERM`/`EBUSY`/`EACCES` (for instance when File Explorer holds a handle to a subfolder).
 * Preserves the exact security boundary (owned entries only, no symlinks, re-checked project root)
 * and rolls back all modified/deleted files from a sibling backup directory on any commit failure.
 */
export async function runPerFileProjectWriteTransaction(
  projectRoot: string,
  write: (fs: BackendFileSystem) => Promise<void>,
  options: {
    baseFs?: BackendFileSystem
    assertProjectRoot?: (projectRoot: string) => Promise<void>
  } = {},
): Promise<ProjectWriteTransactionResult> {
  const base = options.baseFs ?? createNodeBackendFileSystem()
  if (options.assertProjectRoot) await options.assertProjectRoot(projectRoot)
  const root = resolve(projectRoot)
  const parent = dirname(root)
  const name = basename(root)
  const staging = join(parent, `.${name}.save-perfile-${randomUUID()}`)
  const backup = join(parent, `.${name}.save-perfile-backup-${randomUUID()}`)
  const existed = await pathExists(root)
  const appliedChanges: Array<{ rel: string; existedBefore: boolean }> = []

  try {
    await mkdir(staging, { recursive: true })
    await mkdir(backup, { recursive: true })
    if (existed) {
      await assertNoSymlinksInProject(root, true)
      const originalOwned = [...(await ownedProjectEntries(root))]
      for (const entry of originalOwned) {
        await cp(join(root, entry), join(staging, entry), { recursive: true, errorOnExist: true, force: false })
      }
      await assertNoSymlinksInProject(staging, true)
    }

    await write(createStagedFallbackFileSystem(root, staging, base))

    if (options.assertProjectRoot) await options.assertProjectRoot(projectRoot)
    if (await pathExists(root)) await assertNoSymlinksInProject(root, true)

    const liveTree = await collectOwnedTree(root)
    const stagedTree = await collectOwnedTree(staging)

    const toWrite: Array<{ rel: string; bytes: Buffer; existedBefore: boolean }> = []
    for (const [rel, stagedSize] of stagedTree.files) {
      const stagedPath = join(staging, rel)
      const livePath = join(root, rel)
      const liveSize = liveTree.files.get(rel)
      const stagedBytes = await readFile(stagedPath)
      if (liveSize === undefined) {
        toWrite.push({ rel, bytes: stagedBytes, existedBefore: false })
      } else if (liveSize !== stagedSize) {
        toWrite.push({ rel, bytes: stagedBytes, existedBefore: true })
      } else {
        const liveBytes = await readFile(livePath)
        if (!liveBytes.equals(stagedBytes)) {
          toWrite.push({ rel, bytes: stagedBytes, existedBefore: true })
        }
      }
    }

    const toDelete: string[] = []
    for (const rel of liveTree.files.keys()) {
      if (!stagedTree.files.has(rel)) toDelete.push(rel)
    }

    const dirsToCreate = [...stagedTree.dirs].filter((rel) => !liveTree.dirs.has(rel)).sort((a, b) => a.length - b.length)
    const dirsToPrune = [...liveTree.dirs].filter((rel) => !stagedTree.dirs.has(rel)).sort((a, b) => b.length - a.length)

    if (!existed) await mkdir(root, { recursive: true })
    try {
      for (const relDir of dirsToCreate) {
        await mkdir(join(root, relDir), { recursive: true })
      }
      // Delete removed paths before creating/updating so case-only renames on Windows stay intact.
      for (const rel of toDelete) {
        const livePath = join(root, rel)
        const backupPath = join(backup, rel)
        await assertPathNotSymlink(livePath)
        await mkdir(dirname(backupPath), { recursive: true })
        await copyFile(livePath, backupPath)
        appliedChanges.push({ rel, existedBefore: true })
        await retryTransientFileOp(() => unlink(livePath))
      }
      for (const item of toWrite) {
        const livePath = join(root, item.rel)
        const backupPath = join(backup, item.rel)
        if (item.existedBefore) {
          await mkdir(dirname(backupPath), { recursive: true })
          await copyFile(livePath, backupPath)
        }
        appliedChanges.push({ rel: item.rel, existedBefore: item.existedBefore })
        await writeFileSafely(livePath, item.bytes)
      }
    } catch (commitError) {
      const errors: unknown[] = [commitError]
      for (const change of appliedChanges.reverse()) {
        const livePath = join(root, change.rel)
        const backupPath = join(backup, change.rel)
        try {
          if (change.existedBefore) {
            await mkdir(dirname(livePath), { recursive: true })
            await retryTransientFileOp(() => copyFile(backupPath, livePath))
          } else {
            await unlink(livePath).catch((unlinkErr: NodeJS.ErrnoException) => {
              if (unlinkErr.code !== "ENOENT") throw unlinkErr
            })
          }
        } catch (rollbackError) {
          errors.push(rollbackError)
        }
      }
      if (errors.length > 1) {
        throw new ProjectWriteTransactionError(
          new AggregateError(errors, "Per-file project commit and rollback both failed."),
          true,
          [backup, staging],
        )
      }
      if (!existed) await rmdir(root).catch(() => void 0)
      throw commitError
    }

    // Best-effort prune removed empty directories; ignore EPERM/EBUSY when Explorer watches an empty folder.
    for (const relDir of dirsToPrune) {
      await rmdir(join(root, relDir)).catch(() => void 0)
    }
  } catch (error) {
    if (ProjectWriteTransactionError.is(error)) throw error
    await rm(staging, { recursive: true, force: true }).catch(() => void 0)
    await rm(backup, { recursive: true, force: true }).catch(() => void 0)
    throw new ProjectWriteTransactionError(error, false)
  }

  const retainedBackupPaths: string[] = []
  for (const directory of [backup, staging]) {
    try {
      await rm(directory, { recursive: true, force: true })
    } catch {
      retainedBackupPaths.push(directory)
    }
  }
  return { retainedBackupPaths }
}

/**
 * Creates a Maker Host backend filesystem enforcing Maker's private data-dir boundary.
 * Uses `@openfairygui/backend/node`'s default `'user-local'` lock strategy (OS per-user local lock dir)
 * so user project parent directories stay clean while preserving cross-tool advisory locking across
 * FairyGUI Maker, standalone `@openfairygui/mcp`, and CLI tooling.
 */
export async function createHostBackendFileSystem(
  dataDir: string,
  options?: NodeBackendFileSystemOptions,
  deps?: { baseFs?: BackendFileSystem; platform?: NodeJS.Platform },
): Promise<BackendFileSystem> {
  const base = deps?.baseFs ?? createNodeBackendFileSystem(options)
  const platform = deps?.platform ?? process.platform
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
    async validateProjectRoot(projectRoot) {
      await assertProjectRoot(projectRoot)
      await base.validateProjectRoot!(projectRoot)
    },
    async runProjectWriteTransaction(projectRoot, write) {
      // Recheck at every save, not just open; existing ancestors can be retargeted through a link.
      await assertProjectRoot(projectRoot)
      try {
        return await base.runProjectWriteTransaction!(projectRoot, write)
      } catch (error) {
        if (!isWindowsDirectoryRenameLockError(error, platform)) throw error
        return await runPerFileProjectWriteTransaction(projectRoot, write, {
          baseFs: base,
          assertProjectRoot,
        })
      }
    },
  }
}
