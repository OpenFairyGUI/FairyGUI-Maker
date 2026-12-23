import { createHash, randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import type { UamTransactionOperation } from "@openfairygui/core"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import { z } from "zod"

import { canonicalPathKey } from "./backend-files"

export type TurnCheckpointMeta = {
  checkpointId: string
  projectPath: string
  threadId: string
  turnMessageId: string
  label: string
  createdAt: string
  sessionId: string
  beforeRevision: number
  beforeLastSavedRevision: number
  journalLength: number
  backendCheckpointId?: string
}

export type RollbackRestoredMode = "native-checkpoint" | "journal-replay"

type JournalEntry = {
  fromRevision: number
  toRevision: number
  operations: UamTransactionOperation[]
}

type StoredCheckpoint = TurnCheckpointMeta & {
  journal: unknown[]
}

export const MAX_CHECKPOINTS_PER_PROJECT = 40

const storedCheckpointSchema = z.object({
  checkpointId: z.string(),
  projectPath: z.string(),
  threadId: z.string(),
  turnMessageId: z.string(),
  label: z.string(),
  createdAt: z.string(),
  sessionId: z.string(),
  beforeRevision: z.number().int().nonnegative(),
  beforeLastSavedRevision: z.number().int().nonnegative(),
  journalLength: z.number().int().nonnegative(),
  backendCheckpointId: z.string().optional(),
  journal: z.array(z.any()),
})

function projectHash(projectPath: string) {
  return createHash("sha256").update(canonicalPathKey(projectPath)).digest("hex").slice(0, 16)
}

function serializeValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { __uamUint8Base64: Buffer.from(value).toString("base64") }
  }
  if (Array.isArray(value)) return value.map(serializeValue)
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key] = serializeValue(item)
    }
    return out
  }
  return value
}

function deserializeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(deserializeValue)
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    if (typeof record.__uamUint8Base64 === "string" && Object.keys(record).length === 1) {
      return new Uint8Array(Buffer.from(record.__uamUint8Base64, "base64"))
    }
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(record)) {
      out[key] = deserializeValue(item)
    }
    return out
  }
  return value
}

function cloneOperations(operations: UamTransactionOperation[]): UamTransactionOperation[] {
  return deserializeValue(serializeValue(operations)) as UamTransactionOperation[]
}

/**
 * Tracks ordered UAM transactions per open Backend session since its last clean disk state,
 * allowing fast (~10ms) per-turn draft rollback while preserving real Backend locks, revisions,
 * and dirty state semantics.
 */
export class DesktopCheckpointService {
  private readonly rootDir: string
  private readonly sessionJournals = new Map<string, JournalEntry[]>()
  private readonly sessionBaselineEpoch = new Map<string, number>()

  constructor(dataDir: string) {
    this.rootDir = path.join(dataDir, "chat-sessions")
  }

  private checkpointDir(projectPath: string) {
    return path.join(this.rootDir, projectHash(projectPath), "checkpoints")
  }

  private checkpointFile(projectPath: string, checkpointId: string) {
    const safeId = checkpointId.replace(/[^a-zA-Z0-9_-]/g, "")
    if (!safeId) throw new Error("Invalid checkpointId")
    return path.join(this.checkpointDir(projectPath), `${safeId}.json`)
  }

  recordTransaction(sessionId: string, entry: { fromRevision: number; toRevision: number; operations: UamTransactionOperation[] }) {
    const list = this.sessionJournals.get(sessionId) ?? []
    list.push({
      fromRevision: entry.fromRevision,
      toRevision: entry.toRevision,
      operations: cloneOperations(entry.operations),
    })
    this.sessionJournals.set(sessionId, list)
  }

  markSessionSaved(sessionId: string) {
    this.sessionJournals.set(sessionId, [])
    this.sessionBaselineEpoch.set(sessionId, (this.sessionBaselineEpoch.get(sessionId) ?? 0) + 1)
  }

  clearSession(sessionId: string) {
    this.sessionJournals.delete(sessionId)
    this.sessionBaselineEpoch.delete(sessionId)
  }

  getJournalLength(sessionId: string): number {
    return this.sessionJournals.get(sessionId)?.length ?? 0
  }

  async createCheckpoint(input: {
    projectPath: string
    sessionId: string
    threadId: string
    turnMessageId: string
    label: string
    beforeRevision: number
    beforeLastSavedRevision: number
    backendCheckpointId?: string
  }): Promise<TurnCheckpointMeta> {
    const checkpointId = `ckpt_${randomUUID()}`
    const currentJournal = this.sessionJournals.get(input.sessionId) ?? []
    const meta: TurnCheckpointMeta = {
      checkpointId,
      projectPath: path.resolve(input.projectPath),
      threadId: input.threadId,
      turnMessageId: input.turnMessageId,
      label: input.label.trim().slice(0, 80) || "AI 修改前检查点",
      createdAt: new Date().toISOString(),
      sessionId: input.sessionId,
      beforeRevision: input.beforeRevision,
      beforeLastSavedRevision: input.beforeLastSavedRevision,
      journalLength: currentJournal.length,
      ...(input.backendCheckpointId ? { backendCheckpointId: input.backendCheckpointId } : {}),
    }
    const stored: StoredCheckpoint = {
      ...meta,
      journal: currentJournal.map((item) => ({
        fromRevision: item.fromRevision,
        toRevision: item.toRevision,
        operations: serializeValue(item.operations),
      })),
    }

    const dir = this.checkpointDir(meta.projectPath)
    await mkdir(dir, { recursive: true })
    const target = this.checkpointFile(meta.projectPath, checkpointId)
    const temp = `${target}.${randomUUID()}.tmp`
    await writeFile(temp, JSON.stringify(stored), "utf-8")
    await rename(temp, target)

    // Keep disk usage bounded per project.
    const all = await this.listCheckpoints(meta.projectPath)
    for (const stale of all.slice(MAX_CHECKPOINTS_PER_PROJECT)) {
      await rm(this.checkpointFile(meta.projectPath, stale.checkpointId), { force: true }).catch(() => undefined)
    }
    return meta
  }

  async listCheckpoints(projectPath: string, threadId?: string): Promise<TurnCheckpointMeta[]> {
    const dir = this.checkpointDir(projectPath)
    const entries = await readdir(dir).catch(() => [])
    const items: TurnCheckpointMeta[] = []
    for (const file of entries) {
      if (!file.endsWith(".json")) continue
      try {
        const parsed = storedCheckpointSchema.safeParse(JSON.parse(await readFile(path.join(dir, file), "utf-8")))
        if (!parsed.success) continue
        if (threadId && parsed.data.threadId !== threadId) continue
        const { journal: _unused, ...meta } = parsed.data
        items.push(meta)
      } catch {
        // Ignore corrupted checkpoint files.
      }
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  async loadCheckpoint(projectPath: string, checkpointId: string): Promise<{ meta: TurnCheckpointMeta; journal: JournalEntry[] } | null> {
    try {
      const parsed = storedCheckpointSchema.safeParse(JSON.parse(await readFile(this.checkpointFile(projectPath, checkpointId), "utf-8")))
      if (!parsed.success) return null
      const { journal, ...meta } = parsed.data
      const restored: JournalEntry[] = (journal as Array<{ fromRevision: number; toRevision: number; operations: unknown }>).map((entry) => ({
        fromRevision: entry.fromRevision,
        toRevision: entry.toRevision,
        operations: deserializeValue(entry.operations) as UamTransactionOperation[],
      }))
      return { meta, journal: restored }
    } catch {
      return null
    }
  }

  async rollbackToCheckpoint(input: {
    projectPath: string
    checkpointId: string
    currentSessionId: string
    runtime: OpenFairyGuiBackendRuntime
    restoreNativeCheckpoint?: (input: {
      checkpointId: string
      expectedRevision: number
    }) => Promise<
      | { ok: true; sessionId: string; revision: number; lastSavedRevision: number; dirty: boolean }
      | { ok: false; notFound?: boolean; error: string }
    >
    discardNativeCheckpoint?: (checkpointId: string) => Promise<void>
    revertInPlace?: (expectedRevision: number) => Promise<{ sessionId: string; revision: number; lastSavedRevision: number }>
    reopenCleanSession: () => Promise<{ sessionId: string; revision: number }>
  }): Promise<
    | { ok: true; newSessionId: string; revision: number; replayedCount: number; restoredMode: RollbackRestoredMode; meta: TurnCheckpointMeta }
    | { ok: false; error: string }
  > {
    const loaded = await this.loadCheckpoint(input.projectPath, input.checkpointId)
    if (!loaded) {
      return { ok: false, error: "未找到对应的单轮草稿检查点，可能已被清理。" }
    }

    const currentSession = input.runtime.getSession({ sessionId: input.currentSessionId })
    if (!currentSession.ok) {
      return { ok: false, error: currentSession.error.message }
    }

    // Prefer 0.13.1+ native in-memory Backend session checkpoints for O(1) rollback with shared sourceBytes
    // and safe cross-saveEpoch recovery; fall back to disk revert + journal replay after restart or eviction.
    if (
      loaded.meta.backendCheckpointId
      && input.restoreNativeCheckpoint
      && currentSession.data.sessionId === loaded.meta.sessionId
    ) {
      const restored = await input.restoreNativeCheckpoint({
        checkpointId: loaded.meta.backendCheckpointId,
        expectedRevision: currentSession.data.revision,
      })
      if (restored.ok) {
        const sameSaveBaseline = currentSession.data.lastSavedRevision === loaded.meta.beforeLastSavedRevision
        this.sessionJournals.set(
          restored.sessionId,
          sameSaveBaseline
            ? loaded.journal.map((entry) => ({
              fromRevision: entry.fromRevision,
              toRevision: entry.toRevision,
              operations: cloneOperations(entry.operations),
            }))
            : [],
        )

        const siblings = await this.listCheckpoints(input.projectPath, loaded.meta.threadId)
        for (const sibling of siblings) {
          if (sibling.createdAt >= loaded.meta.createdAt) {
            await rm(this.checkpointFile(input.projectPath, sibling.checkpointId), { force: true }).catch(() => undefined)
            if (sibling.backendCheckpointId && input.discardNativeCheckpoint) {
              await input.discardNativeCheckpoint(sibling.backendCheckpointId).catch(() => undefined)
            }
          } else if (sameSaveBaseline) {
            const siblingLoaded = await this.loadCheckpoint(input.projectPath, sibling.checkpointId)
            if (siblingLoaded) {
              const updated: StoredCheckpoint = {
                ...siblingLoaded.meta,
                sessionId: restored.sessionId,
                beforeLastSavedRevision: restored.lastSavedRevision,
                journal: siblingLoaded.journal.map((entry) => ({
                  fromRevision: entry.fromRevision,
                  toRevision: entry.toRevision,
                  operations: serializeValue(entry.operations),
                })),
              }
              const file = this.checkpointFile(input.projectPath, sibling.checkpointId)
              const temp = `${file}.${randomUUID()}.tmp`
              await writeFile(temp, JSON.stringify(updated), "utf-8")
              await rename(temp, file)
            }
          }
        }

        return {
          ok: true,
          newSessionId: restored.sessionId,
          revision: restored.revision,
          replayedCount: 0,
          restoredMode: "native-checkpoint",
          meta: loaded.meta,
        }
      }
      if (!restored.notFound) {
        return { ok: false, error: restored.error }
      }
    }

    // Fallback journal-replay path requires an unchanged disk baseline.
    if (
      currentSession.data.sessionId === loaded.meta.sessionId
      && currentSession.data.lastSavedRevision !== loaded.meta.beforeLastSavedRevision
    ) {
      return {
        ok: false,
        error: "该轮修改之后已执行过「保存到磁盘」，磁盘基线已变化，无法仅通过草稿检查点回退。",
      }
    }

    // Prefer in-place disk revert (0.13.1+) to preserve sessionId and advisory lock; fall back to close + reopen.
    let targetSessionId: string
    let revision: number
    let cleanSavedRevision: number
    if (input.revertInPlace) {
      try {
        const reverted = await input.revertInPlace(currentSession.data.revision)
        targetSessionId = reverted.sessionId
        revision = reverted.revision
        cleanSavedRevision = reverted.lastSavedRevision
        this.sessionJournals.set(targetSessionId, [])
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    } else {
      const closed = await input.runtime.closeSession({ sessionId: input.currentSessionId })
      if (!closed.ok) {
        return { ok: false, error: closed.error.message }
      }
      this.clearSession(input.currentSessionId)

      const reopened = await input.reopenCleanSession()
      targetSessionId = reopened.sessionId
      revision = reopened.revision
      cleanSavedRevision = 0
    }
    const replayedJournal: JournalEntry[] = []

    for (const batch of loaded.journal) {
      if (batch.operations.length === 0) continue
      const applied = await input.runtime.applyTransaction({
        sessionId: targetSessionId,
        expectedRevision: revision,
        operations: cloneOperations(batch.operations),
      })
      if (!applied.ok) {
        return {
          ok: false,
          error: `回放检查点事务失败（第 ${replayedJournal.length + 1} 步）：${applied.error.message}`,
        }
      }
      replayedJournal.push({
        fromRevision: revision,
        toRevision: applied.data.revision,
        operations: cloneOperations(batch.operations),
      })
      revision = applied.data.revision
    }

    // Overwrite journal cleanly with exact replayed entries (avoid double-counting if tracked runtime also recorded them).
    this.sessionJournals.set(targetSessionId, replayedJournal)

    // Remap earlier checkpoints in the same thread to the active sessionId & clean saved revision, and remove newer checkpoints.
    const siblings = await this.listCheckpoints(input.projectPath, loaded.meta.threadId)
    for (const sibling of siblings) {
      if (sibling.createdAt >= loaded.meta.createdAt) {
        await rm(this.checkpointFile(input.projectPath, sibling.checkpointId), { force: true }).catch(() => undefined)
        if (sibling.backendCheckpointId && input.discardNativeCheckpoint) {
          await input.discardNativeCheckpoint(sibling.backendCheckpointId).catch(() => undefined)
        }
      } else {
        const siblingLoaded = await this.loadCheckpoint(input.projectPath, sibling.checkpointId)
        if (siblingLoaded) {
          const updated: StoredCheckpoint = {
            ...siblingLoaded.meta,
            sessionId: targetSessionId,
            beforeLastSavedRevision: cleanSavedRevision,
            journal: siblingLoaded.journal.map((entry) => ({
              fromRevision: entry.fromRevision,
              toRevision: entry.toRevision,
              operations: serializeValue(entry.operations),
            })),
          }
          const file = this.checkpointFile(input.projectPath, sibling.checkpointId)
          const temp = `${file}.${randomUUID()}.tmp`
          await writeFile(temp, JSON.stringify(updated), "utf-8")
          await rename(temp, file)
        }
      }
    }

    return {
      ok: true,
      newSessionId: targetSessionId,
      revision,
      replayedCount: replayedJournal.length,
      restoredMode: "journal-replay",
      meta: loaded.meta,
    }
  }
}
