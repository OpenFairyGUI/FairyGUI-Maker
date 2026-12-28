import { createHash } from "node:crypto"
import path from "node:path"
import { BackendRuntime, listBackendResourceDigests } from "@openfairygui/backend/node"
import {
  createDefaultUamImageResourceProperties,
  generateId,
  probeRasterImage,
  type UamImageResource,
  type UamTransactionOperation,
} from "@openfairygui/core"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import { z } from "zod"

import { scale9TupleSchema } from "../design-plugins/protocol"

const SUPPORTED_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"])
const FORMAT_MIGRATABLE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg"])
const MAX_BATCH_FILES = 100
const MAX_SINGLE_SLICE_BYTES = 16 * 1024 * 1024

export const sliceInputFileSchema = z.object({
  name: z.string().trim().min(1).max(255),
  bytes: z.instanceof(Uint8Array),
  scale9Grid: scale9TupleSchema.nullable().optional(),
  targetResourceId: z.string().trim().min(1).max(128).optional(),
})

export type SliceInputFile = z.infer<typeof sliceInputFileSchema>

export type SliceDuplicateMatch = {
  packageId: string
  packageName: string
  resourceId: string
  name: string
  path: string
}

export type SlicePreviewItem = {
  name: string
  folderPath: string
  byteLength: number
  sha256: string
  width: number | null
  height: number | null
  format: string | null
  action: "add" | "replace" | "invalid"
  error?: string
  existingResourceId?: string
  previousWidth?: number | null
  previousHeight?: number | null
  dimensionChanged: boolean
  duplicateOf: SliceDuplicateMatch | null
}

export type SliceImportPreviewResult =
  | {
    ok: true
    packageId: string
    packageName: string
    revision: number
    items: SlicePreviewItem[]
  }
  | { ok: false; error: { code: string; message: string } }

export type SliceImportApplyResult =
  | {
    ok: true
    revision: number
    packageId: string
    added: Array<{ resourceId: string; name: string; path: string }>
    replaced: Array<{ resourceId: string; name: string; path: string; dimensionChanged: boolean }>
    skipped: Array<{ name: string; reason: string }>
  }
  | { ok: false; error: { code: string; message: string } }

function normalizeFolderPath(folderPath?: string): string {
  const cleaned = (folderPath ?? "/").trim().replaceAll("\\", "/")
  if (!cleaned || cleaned === "/") return "/"
  const segments = cleaned.split("/").filter((part) => part && part !== "." && part !== "..")
  return segments.length ? `/${segments.join("/")}/` : "/"
}

function sanitizeFileName(rawName: string): string | null {
  const base = path.posix.basename(rawName.replaceAll("\\", "/")).trim()
  if (!base || base === "." || base === ".." || base.includes("/") || base.includes("\\")) return null
  return base
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function safeProbeDimensions(bytes: Uint8Array) {
  try {
    const info = probeRasterImage(bytes)
    return info ? { width: info.width, height: info.height, format: info.format } : { width: null, height: null, format: null }
  } catch {
    return { width: null, height: null, format: null }
  }
}

async function collectExistingHashes(
  runtime: OpenFairyGuiBackendRuntime,
  sessionId: string,
  expectedRevision: number,
  packages: Array<{ id: string; name: string; resources: Array<{ id: string; kind: string; name: string; path: string }> }>,
  backendRuntime?: BackendRuntime,
) {
  const byHash = new Map<string, SliceDuplicateMatch>()
  const resolvedBackend = backendRuntime ?? (runtime instanceof BackendRuntime ? runtime : undefined)
  if (resolvedBackend) {
    try {
      const digests = await listBackendResourceDigests(resolvedBackend, {
        sessionId,
        expectedRevision,
        includeSha256: true,
      })
      if (digests.ok) {
        const metaByKey = new Map<string, { packageName: string; name: string; path: string }>()
        for (const pkg of packages) {
          for (const resource of pkg.resources) {
            if (resource.kind !== "image") continue
            metaByKey.set(`${pkg.id}/${resource.id}`, {
              packageName: pkg.name,
              name: resource.name,
              path: resource.path,
            })
          }
        }
        for (const entry of digests.data.resources) {
          if (entry.kind !== "image" || !entry.sha256) continue
          const meta = metaByKey.get(`${entry.packageId}/${entry.resourceId}`)
          if (!meta || byHash.has(entry.sha256)) continue
          byHash.set(entry.sha256, {
            packageId: entry.packageId,
            packageName: meta.packageName,
            resourceId: entry.resourceId,
            name: meta.name,
            path: meta.path,
          })
        }
        return byHash
      }
    } catch {
      // Fall through to legacy readResourceBytes loop for proxied or mock runtimes.
    }
  }
  for (const pkg of packages) {
    for (const resource of pkg.resources) {
      if (resource.kind !== "image") continue
      const read = runtime.readResourceBytes({ sessionId, expectedRevision, selector: { packageId: pkg.id, resourceId: resource.id } })
      if (!read.ok) continue
      const hash = sha256Hex(read.data.sourceBytes)
      if (!byHash.has(hash)) {
        byHash.set(hash, {
          packageId: pkg.id,
          packageName: pkg.name,
          resourceId: resource.id,
          name: resource.name,
          path: resource.path,
        })
      }
    }
  }
  return byHash
}

export async function previewSliceImport(input: {
  runtime: OpenFairyGuiBackendRuntime
  backendRuntime?: BackendRuntime
  sessionId: string
  expectedRevision: number
  packageId: string
  folderPath?: string
  files: SliceInputFile[]
}): Promise<SliceImportPreviewResult> {
  if (input.files.length === 0 || input.files.length > MAX_BATCH_FILES) {
    return { ok: false, error: { code: "slice_batch_size_invalid", message: `单次批量导入支持 1–${MAX_BATCH_FILES} 张切图。` } }
  }
  const stateResult = input.runtime.readSessionState({ sessionId: input.sessionId, expectedRevision: input.expectedRevision })
  if (!stateResult.ok) return { ok: false, error: stateResult.error }
  const { project, revision } = stateResult.data
  const targetPkg = project.packages.find((pkg) => pkg.id === input.packageId)
  if (!targetPkg) return { ok: false, error: { code: "slice_package_not_found", message: `目标包不存在：${input.packageId}` } }

  const folderPath = normalizeFolderPath(input.folderPath)
  const existingHashes = await collectExistingHashes(
    input.runtime,
    input.sessionId,
    revision,
    project.packages,
    input.backendRuntime,
  )
  const existingImagesBySlot = new Map<string, { resource: UamImageResource; width: number | null; height: number | null }>()
  const existingImagesById = new Map<string, { resource: UamImageResource; width: number | null; height: number | null }>()
  for (const resource of targetPkg.resources) {
    if (resource.kind !== "image") continue
    const slotKey = `${normalizeFolderPath(resource.path)}::${resource.name.toLowerCase()}`
    let width = resource.dimensions?.width ?? null
    let height = resource.dimensions?.height ?? null
    if (width === null || height === null) {
      const read = input.runtime.readResourceBytes({ sessionId: input.sessionId, expectedRevision: revision, selector: { packageId: targetPkg.id, resourceId: resource.id } })
      if (read.ok) {
        const probed = safeProbeDimensions(read.data.sourceBytes)
        width = probed.width
        height = probed.height
      }
    }
    const entry = { resource, width, height }
    existingImagesBySlot.set(slotKey, entry)
    existingImagesById.set(resource.id, entry)
  }

  const items: SlicePreviewItem[] = input.files.map((file) => {
    const cleanName = sanitizeFileName(file.name)
    const ext = cleanName ? path.posix.extname(cleanName).toLowerCase() : ""
    const hash = sha256Hex(file.bytes)
    if (!cleanName || !SUPPORTED_EXTENSIONS.has(ext)) {
      return {
        name: file.name, folderPath, byteLength: file.bytes.byteLength, sha256: hash,
        width: null, height: null, format: null, action: "invalid",
        error: "仅支持 PNG / JPG / WebP 切图文件。", dimensionChanged: false, duplicateOf: null,
      }
    }
    if (file.bytes.byteLength === 0 || file.bytes.byteLength > MAX_SINGLE_SLICE_BYTES) {
      return {
        name: cleanName, folderPath, byteLength: file.bytes.byteLength, sha256: hash,
        width: null, height: null, format: null, action: "invalid",
        error: "单个切图不能为空且不能超过 16 MiB。", dimensionChanged: false, duplicateOf: null,
      }
    }
    const probed = safeProbeDimensions(file.bytes)
    if (probed.width === null || probed.height === null) {
      return {
        name: cleanName, folderPath, byteLength: file.bytes.byteLength, sha256: hash,
        width: null, height: null, format: null, action: "invalid",
        error: "无法解析图片尺寸，请检查图片文件是否损坏。", dimensionChanged: false, duplicateOf: null,
      }
    }

    const slotKey = `${folderPath}::${cleanName.toLowerCase()}`
    const existing = (file.targetResourceId ? existingImagesById.get(file.targetResourceId) : undefined)
      ?? existingImagesBySlot.get(slotKey)
    const duplicate = existingHashes.get(hash) ?? null
    if (existing) {
      const dimensionChanged = (existing.width !== null && existing.width !== probed.width)
        || (existing.height !== null && existing.height !== probed.height)
      return {
        name: cleanName,
        folderPath,
        byteLength: file.bytes.byteLength,
        sha256: hash,
        width: probed.width,
        height: probed.height,
        format: probed.format,
        action: "replace",
        existingResourceId: existing.resource.id,
        previousWidth: existing.width,
        previousHeight: existing.height,
        dimensionChanged,
        duplicateOf: duplicate && (duplicate.packageId !== targetPkg.id || duplicate.resourceId !== existing.resource.id) ? duplicate : null,
      }
    }

    return {
      name: cleanName,
      folderPath,
      byteLength: file.bytes.byteLength,
      sha256: hash,
      width: probed.width,
      height: probed.height,
      format: probed.format,
      action: "add",
      dimensionChanged: false,
      duplicateOf: duplicate,
    }
  })

  return { ok: true, packageId: targetPkg.id, packageName: targetPkg.name, revision, items }
}

export async function applySliceImport(input: {
  runtime: OpenFairyGuiBackendRuntime
  backendRuntime?: BackendRuntime
  sessionId: string
  expectedRevision: number
  packageId: string
  folderPath?: string
  files: SliceInputFile[]
  skipDuplicates?: boolean
  replaceExisting?: boolean
}): Promise<SliceImportApplyResult> {
  const preview = await previewSliceImport(input)
  if (!preview.ok) return preview

  const stateResult = input.runtime.readSessionState({ sessionId: input.sessionId, expectedRevision: preview.revision })
  if (!stateResult.ok) return { ok: false, error: stateResult.error }
  const targetPkg = stateResult.data.project.packages.find((pkg) => pkg.id === input.packageId)
  if (!targetPkg) return { ok: false, error: { code: "slice_package_not_found", message: `目标包不存在：${input.packageId}` } }
  const existingImagesById = new Map<string, UamImageResource>()
  for (const resource of targetPkg.resources) {
    if (resource.kind === "image") existingImagesById.set(resource.id, resource)
  }

  const usedIds = new Set(targetPkg.resources.map((resource) => resource.id))
  const nextUniqueId = () => {
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const candidate = generateId()
      if (!usedIds.has(candidate)) {
        usedIds.add(candidate)
        return candidate
      }
    }
    throw new Error("slice_id_generation_exhausted")
  }

  const operations: UamTransactionOperation[] = []
  const added: Array<{ resourceId: string; name: string; path: string }> = []
  const replaced: Array<{ resourceId: string; name: string; path: string; dimensionChanged: boolean }> = []
  const skipped: Array<{ name: string; reason: string }> = []
  const replaceExisting = input.replaceExisting ?? true
  const skipDuplicates = input.skipDuplicates ?? false
  const seenNames = new Set<string>()

  for (let index = 0; index < preview.items.length; index += 1) {
    const item = preview.items[index]!
    const file = input.files[index]!
    if (item.action === "invalid") {
      skipped.push({ name: item.name, reason: item.error ?? "不支持的文件" })
      continue
    }
    const dedupeKey = `${item.folderPath}::${item.name.toLowerCase()}`
    if (seenNames.has(dedupeKey)) {
      skipped.push({ name: item.name, reason: "同一批次中存在重复文件名" })
      continue
    }
    seenNames.add(dedupeKey)

    if (item.action === "add" && skipDuplicates && item.duplicateOf) {
      skipped.push({ name: item.name, reason: `与 ${item.duplicateOf.packageName}/${item.duplicateOf.name} 内容完全一致` })
      continue
    }
    if (item.action === "replace" && !replaceExisting) {
      skipped.push({ name: item.name, reason: "目标包内已存在同名切图（已选择不覆盖）" })
      continue
    }

    if (item.action === "replace" && item.existingResourceId) {
      const existingResource = existingImagesById.get(item.existingResourceId)
      const existingFileName = existingResource?.fileName || existingResource?.name || ""
      const existingExt = path.posix.extname(existingFileName).toLowerCase()
      const incomingExt = path.posix.extname(item.name).toLowerCase()
      const shouldMigrateFileName =
        existingExt !== ""
        && incomingExt !== ""
        && existingExt !== incomingExt
        && FORMAT_MIGRATABLE_EXTENSIONS.has(existingExt)
        && FORMAT_MIGRATABLE_EXTENSIONS.has(incomingExt)
      operations.push({
        kind: "replaceResourceBytes",
        selector: { packageId: input.packageId, resourceId: item.existingResourceId },
        sourceBytes: Uint8Array.from(file.bytes),
        ...(shouldMigrateFileName ? { fileName: item.name } : {}),
      })
      if (file.scale9Grid !== undefined) {
        operations.push({
          kind: "setImageResourceProps",
          selector: { packageId: input.packageId, resourceId: item.existingResourceId },
          props: {
            scaleOption: file.scale9Grid ? 1 : 0,
            scale9Grid: file.scale9Grid,
          },
        })
      }
      replaced.push({ resourceId: item.existingResourceId, name: item.name, path: item.folderPath, dimensionChanged: item.dimensionChanged })
      continue
    }

    const resourceId = nextUniqueId()
    const baseProps = createDefaultUamImageResourceProperties()
    const resource: UamImageResource = {
      kind: "image",
      id: resourceId,
      name: item.name,
      path: item.folderPath,
      exported: true,
      favorite: false,
      branch: "",
      branchItemIds: [],
      fileName: item.name,
      dimensions: item.width !== null && item.height !== null ? { width: item.width, height: item.height } : null,
      sourceBytes: Uint8Array.from(file.bytes),
      image: {
        ...baseProps,
        ...(file.scale9Grid ? { scaleOption: 1 as const, scale9Grid: file.scale9Grid } : {}),
      },
    }
    operations.push({
      kind: "addResource",
      selector: { packageId: input.packageId },
      resource,
    })
    added.push({ resourceId, name: item.name, path: item.folderPath })
  }

  if (operations.length === 0) {
    return { ok: true, revision: preview.revision, packageId: input.packageId, added, replaced, skipped }
  }

  const applied = await input.runtime.applyTransaction({
    sessionId: input.sessionId,
    expectedRevision: preview.revision,
    operations,
  })
  if (!applied.ok) return { ok: false, error: applied.error }
  return { ok: true, revision: applied.data.revision, packageId: input.packageId, added, replaced, skipped }
}
