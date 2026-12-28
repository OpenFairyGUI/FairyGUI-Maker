import { access, readFile, stat } from "node:fs/promises"
import path from "node:path"
import {
  createDefaultUamImageResourceProperties,
  generateId,
  parseSpineAtlas,
  parseSpineJson,
  probeRasterImage,
  probeSpineSkelVersion,
  type UamGenericAssetResource,
  type UamImageResource,
  type UamSpineResource,
  type UamTransactionOperation,
} from "@openfairygui/core"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import { z } from "zod"

import { assertNotPrivateMakerPath } from "./backend-files"

const MAX_SKELETON_BYTES = 24 * 1024 * 1024
const MAX_ATLAS_BYTES = 4 * 1024 * 1024
const MAX_TEXTURE_BYTES = 24 * 1024 * 1024
const MAX_TEXTURE_PAGES = 16

export const spineConflictPolicySchema = z.enum(["replace", "rename"])
export type SpineConflictPolicy = z.infer<typeof spineConflictPolicySchema>

export type ParsedSpineMetadata = {
  format: "json" | "skel"
  spineVersion: string | null
  width: number
  height: number
  anchorX: number
  anchorY: number
  animations: string[]
  skins: string[]
}

const IMAGE_PAGE_EXT_RE = /\.(?:png|webp|jpe?g|ktx2?|pvr)$/i

/**
 * Parses texture page filenames declared in a Spine `.atlas` / `.atlas.txt` file
 * via `@openfairygui/core`'s `parseSpineAtlas()` with path-traversal hardening.
 */
export function parseSpineAtlasTextures(atlasText: string): string[] {
  const parsed = parseSpineAtlas(atlasText)
  const textures: string[] = []
  const seen = new Set<string>()

  for (const page of parsed.pages) {
    const rawName = page.name.trim()
    if (!rawName || rawName.includes(":")) continue
    const hasPageMeta = Boolean(
      page.size || page.format || page.filter || page.repeat || page.pma !== undefined || page.scale !== undefined,
    )
    if (!IMAGE_PAGE_EXT_RE.test(rawName) && !hasPageMeta) continue
    const clean = rawName.replaceAll("\\", "/")
    if (clean.includes("..") || path.posix.isAbsolute(clean) || clean.includes(":")) {
      throw new Error(`Spine .atlas 引用了不安全的纹理路径：${rawName}`)
    }
    const base = path.posix.basename(clean)
    if (base && !seen.has(base.toLowerCase())) {
      seen.add(base.toLowerCase())
      textures.push(base)
    }
  }
  return textures
}

/**
 * Parses Spine skeleton metadata from `.json` or `.skel` bytes via `@openfairygui/core`.
 */
export function parseSpineSkeletonMetadata(fileName: string, bytes: Uint8Array): ParsedSpineMetadata {
  const isSkel = /\.skel(?:\.bytes)?$/i.test(fileName)
  if (isSkel) {
    if (bytes.byteLength < 8) {
      throw new Error(`Spine 二进制文件过短或已损坏：${fileName}`)
    }
    const probed = probeSpineSkelVersion(bytes)
    let spineVersion = probed.version
    if (!spineVersion) {
      const headerSlice = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.byteLength, 128)))
      const match = /\b([34]\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?)\b/.exec(headerSlice)
      spineVersion = match ? match[1]! : null
    }
    const bounds = probed.bounds
    const width = bounds && bounds.width > 0 && bounds.width <= 16384 ? Math.round(bounds.width) : 0
    const height = bounds && bounds.height > 0 && bounds.height <= 16384 ? Math.round(bounds.height) : 0
    const anchorX = bounds && width > 0 ? Math.round(-bounds.x) : Math.round(width / 2)
    const anchorY = bounds && height > 0 ? Math.round(bounds.y + height) : height
    return {
      format: "skel",
      spineVersion,
      width,
      height,
      anchorX,
      anchorY,
      animations: [],
      skins: [],
    }
  }

  let parsedRaw: unknown
  try {
    parsedRaw = JSON.parse(new TextDecoder("utf-8").decode(bytes))
  } catch (error) {
    throw new Error(`Spine JSON 解析失败 (${fileName})：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    throw new Error(`Spine JSON 根节点必须为对象：${fileName}`)
  }
  const root = parsedRaw as Record<string, unknown>
  const hasSkeleton = root.skeleton && typeof root.skeleton === "object" && !Array.isArray(root.skeleton)
  if (!hasSkeleton && !Array.isArray(root.bones) && !root.animations) {
    throw new Error(`文件不包含有效 Spine 骨架字段（skeleton / bones / animations）：${fileName}`)
  }

  const meta = parseSpineJson(root)
  const width = meta.width !== null && meta.width > 0 ? Math.round(meta.width) : 0
  const height = meta.height !== null && meta.height > 0 ? Math.round(meta.height) : 0
  const anchorX = meta.x !== null ? Math.round(-meta.x) : Math.round(width / 2)
  const anchorY = meta.y !== null && height > 0 ? Math.round(meta.y + height) : height

  return {
    format: "json",
    spineVersion: meta.version,
    width,
    height,
    anchorX,
    anchorY,
    animations: meta.animations,
    skins: meta.skins,
  }
}

function normalizeFolderPath(folderPath?: string, fallback = "/spine/"): string {
  const cleaned = (folderPath ?? fallback).trim().replaceAll("\\", "/")
  if (!cleaned || cleaned === "/") return "/"
  const segments = cleaned.split("/").filter((part) => part && part !== "." && part !== "..")
  return segments.length ? `/${segments.join("/")}/` : "/"
}

function sanitizeSafeFileName(rawName: string): string | null {
  const base = path.posix.basename(rawName.replaceAll("\\", "/")).trim()
  if (!base || base === "." || base === ".." || base.includes("/") || base.includes("\\") || base.includes(":")) return null
  return base
}

function nextUniqueId(usedIds: Set<string>): string {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const candidate = generateId()
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate)
      return candidate
    }
  }
  throw new Error("spine_id_exhausted")
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

async function readSafeLocalFile(targetPath: string, maxBytes: number, label: string, dataDir?: string): Promise<
  | { ok: true; bytes: Uint8Array<ArrayBuffer>; resolvedPath: string }
  | { ok: false; error: { code: string; message: string } }
> {
  const resolvedPath = path.resolve(targetPath)
  if (dataDir) {
    try {
      await assertNotPrivateMakerPath(resolvedPath, dataDir)
    } catch (error) {
      return { ok: false, error: { code: "spine_path_forbidden", message: error instanceof Error ? error.message : String(error) } }
    }
  }
  let fileStat
  try {
    fileStat = await stat(resolvedPath)
  } catch {
    return { ok: false, error: { code: "spine_file_not_found", message: `${label}不存在：${targetPath}` } }
  }
  if (!fileStat.isFile() || fileStat.size === 0 || fileStat.size > maxBytes) {
    return { ok: false, error: { code: "spine_file_size_invalid", message: `${label}为空或超过体积限制：${targetPath}` } }
  }
  return { ok: true, bytes: Uint8Array.from(await readFile(resolvedPath)), resolvedPath }
}

export type SpineBundleImportResult =
  | {
    ok: true
    action: "added" | "replaced"
    packageId: string
    revision: number
    resourceId: string
    uiUrl: string
    name: string
    file: string
    path: string
    format: "json" | "skel"
    spineVersion: string | null
    width: number
    height: number
    anchor: { x: number; y: number }
    animations: string[]
    skins: string[]
    atlasName: string
    atlasResourceId: string
    textureResources: Array<{ resourceId: string; fileName: string; width: number; height: number }>
    requireIds: string[]
  }
  | { ok: false; error: { code: string; message: string } }

/**
 * Validates and imports a complete Spine bundle (`.json`/`.skel` + `.atlas` + referenced `.png` texture pages)
 * into an unsaved FairyGUI Backend session as standard `SpineResource` + `MiscResource` + `ImageResource`(s).
 */
export async function importSpineBundle(input: {
  runtime: OpenFairyGuiBackendRuntime
  sessionId: string
  expectedRevision: number
  packageId: string
  skeletonPath?: string
  skeletonFile?: { name: string; bytes: Uint8Array }
  atlasPath?: string
  atlasFile?: { name: string; bytes: Uint8Array }
  texturePaths?: string[]
  textureFiles?: Array<{ name: string; bytes: Uint8Array }>
  name?: string
  folderPath?: string
  width?: number
  height?: number
  anchorX?: number
  anchorY?: number
  conflictPolicy?: SpineConflictPolicy
  dataDir?: string
}): Promise<SpineBundleImportResult> {
  // 1. Load skeleton file (`.json` or `.skel`).
  let skeletonBytes: Uint8Array<ArrayBuffer>
  let rawSkeletonName: string
  let baseDir = ""

  if (input.skeletonFile) {
    skeletonBytes = Uint8Array.from(input.skeletonFile.bytes)
    rawSkeletonName = input.skeletonFile.name
  } else if (input.skeletonPath) {
    const read = await readSafeLocalFile(input.skeletonPath, MAX_SKELETON_BYTES, "Spine 骨架文件", input.dataDir)
    if (!read.ok) return read
    skeletonBytes = read.bytes
    rawSkeletonName = path.basename(read.resolvedPath)
    baseDir = path.dirname(read.resolvedPath)
  } else {
    return { ok: false, error: { code: "spine_source_missing", message: "请提供 skeletonPath（.json 或 .skel 文件路径）。" } }
  }

  // Normalize Unity `.skel.bytes` naming to canonical `.skel`.
  const normalizedSkeletonFile = sanitizeSafeFileName(rawSkeletonName.replace(/\.skel\.bytes$/i, ".skel"))
  if (!normalizedSkeletonFile || !/\.(?:json|skel)$/i.test(normalizedSkeletonFile)) {
    return {
      ok: false,
      error: {
        code: "spine_extension_unsupported",
        message: `Spine 主骨架文件必须为 .json 或 .skel（收到：${rawSkeletonName}）。`,
      },
    }
  }

  let parsedMeta: ParsedSpineMetadata
  try {
    parsedMeta = parseSpineSkeletonMetadata(normalizedSkeletonFile, skeletonBytes)
  } catch (error) {
    return {
      ok: false,
      error: { code: "spine_parse_failed", message: error instanceof Error ? error.message : String(error) },
    }
  }

  // 2. Locate and load companion `.atlas` / `.atlas.txt`.
  let atlasBytes: Uint8Array<ArrayBuffer>
  let rawAtlasName: string
  let atlasDir = baseDir

  if (input.atlasFile) {
    atlasBytes = Uint8Array.from(input.atlasFile.bytes)
    rawAtlasName = input.atlasFile.name
  } else if (input.atlasPath) {
    const read = await readSafeLocalFile(input.atlasPath, MAX_ATLAS_BYTES, "Spine .atlas 文件", input.dataDir)
    if (!read.ok) return read
    atlasBytes = read.bytes
    rawAtlasName = path.basename(read.resolvedPath)
    atlasDir = path.dirname(read.resolvedPath)
  } else if (baseDir) {
    const skelStem = normalizedSkeletonFile.replace(/\.(?:json|skel)$/i, "")
    const pmaStem = skelStem.replace(/-(?:pro|ess)$/i, "-pma")
    const candidates = [
      `${skelStem}.atlas`,
      `${skelStem}.atlas.txt`,
      ...(pmaStem !== skelStem ? [`${pmaStem}.atlas`, `${pmaStem}.atlas.txt`] : []),
    ]
    let foundPath = ""
    for (const candidate of candidates) {
      const candidatePath = path.join(baseDir, candidate)
      if (await fileExists(candidatePath)) {
        foundPath = candidatePath
        break
      }
    }
    if (!foundPath) {
      return {
        ok: false,
        error: {
          code: "spine_atlas_missing",
          message: `未在骨架同目录找到配套 .atlas 文件（已尝试：${candidates.join(", ")}），请通过 atlasPath 显式指定。`,
        },
      }
    }
    const read = await readSafeLocalFile(foundPath, MAX_ATLAS_BYTES, "Spine .atlas 文件", input.dataDir)
    if (!read.ok) return read
    atlasBytes = read.bytes
    rawAtlasName = path.basename(read.resolvedPath)
    atlasDir = path.dirname(read.resolvedPath)
  } else {
    return { ok: false, error: { code: "spine_atlas_missing", message: "缺少 Spine 配套 .atlas 文件。" } }
  }

  const normalizedAtlasFile = sanitizeSafeFileName(rawAtlasName.replace(/\.atlas\.txt$/i, ".atlas"))
  if (!normalizedAtlasFile || !normalizedAtlasFile.toLowerCase().endsWith(".atlas")) {
    return { ok: false, error: { code: "spine_atlas_invalid_name", message: `Spine .atlas 文件名非法：${rawAtlasName}` } }
  }
  const atlasBaseName = normalizedAtlasFile.replace(/\.atlas$/i, "")

  let declaredTextures: string[]
  try {
    declaredTextures = parseSpineAtlasTextures(new TextDecoder("utf-8").decode(atlasBytes))
  } catch (error) {
    return {
      ok: false,
      error: { code: "spine_atlas_invalid", message: error instanceof Error ? error.message : String(error) },
    }
  }
  if (declaredTextures.length === 0) {
    return {
      ok: false,
      error: { code: "spine_atlas_no_textures", message: `.atlas 文件中未声明任何纹理图片页：${normalizedAtlasFile}` },
    }
  }
  if (declaredTextures.length > MAX_TEXTURE_PAGES) {
    return {
      ok: false,
      error: { code: "spine_too_many_textures", message: `单个 Spine 资源最多支持 ${MAX_TEXTURE_PAGES} 张纹理页。` },
    }
  }

  // 3. Validate and load every texture page declared in `.atlas`.
  const explicitTexByName = new Map<string, { filePath?: string; bytes?: Uint8Array; name: string }>()
  for (const tp of input.texturePaths ?? []) {
    const base = path.basename(tp)
    explicitTexByName.set(base.toLowerCase(), { filePath: tp, name: base })
  }
  for (const tf of input.textureFiles ?? []) {
    const base = path.posix.basename(tf.name.replaceAll("\\", "/"))
    explicitTexByName.set(base.toLowerCase(), { bytes: tf.bytes, name: base })
  }

  const missingTextures: string[] = []
  const loadedTextures: Array<{ fileName: string; bytes: Uint8Array<ArrayBuffer>; width: number; height: number }> = []

  for (const pageFile of declaredTextures) {
    const explicit = explicitTexByName.get(pageFile.toLowerCase())
    let texBytes: Uint8Array<ArrayBuffer>
    if (explicit?.bytes) {
      texBytes = Uint8Array.from(explicit.bytes)
    } else if (explicit?.filePath) {
      const read = await readSafeLocalFile(explicit.filePath, MAX_TEXTURE_BYTES, `Spine 纹理 ${pageFile}`, input.dataDir)
      if (!read.ok) {
        missingTextures.push(pageFile)
        continue
      }
      texBytes = read.bytes
    } else if (atlasDir) {
      const candidate = path.join(atlasDir, pageFile)
      const read = await readSafeLocalFile(candidate, MAX_TEXTURE_BYTES, `Spine 纹理 ${pageFile}`, input.dataDir)
      if (!read.ok) {
        missingTextures.push(pageFile)
        continue
      }
      texBytes = read.bytes
    } else {
      missingTextures.push(pageFile)
      continue
    }

    const probed = probeRasterImage(texBytes)
    if (!probed) {
      return {
        ok: false,
        error: { code: "spine_texture_invalid", message: `Spine 纹理文件无效或已损坏：${pageFile}` },
      }
    }
    loadedTextures.push({
      fileName: pageFile,
      bytes: texBytes,
      width: probed.width,
      height: probed.height,
    })
  }

  if (missingTextures.length > 0) {
    return {
      ok: false,
      error: {
        code: "spine_textures_missing",
        message: `Spine .atlas 声明的纹理页缺失，已中止导入：${missingTextures.join(", ")}`,
      },
    }
  }

  // 4. Read Backend session and compose atomic UAM transaction.
  const stateResult = input.runtime.readSessionState({
    sessionId: input.sessionId,
    expectedRevision: input.expectedRevision,
  })
  if (!stateResult.ok) return { ok: false, error: stateResult.error }
  const { project, revision } = stateResult.data
  const targetPkg = project.packages.find((pkg) => pkg.id === input.packageId)
  if (!targetPkg) {
    return { ok: false, error: { code: "spine_package_not_found", message: `目标包不存在：${input.packageId}` } }
  }

  const folderPath = normalizeFolderPath(input.folderPath, "/spine/")
  const usedIds = new Set(targetPkg.resources.map((res) => res.id))
  const policy: SpineConflictPolicy = input.conflictPolicy ?? "replace"
  const operations: UamTransactionOperation[] = []

  // Import or replace texture images.
  const textureResources: Array<{ resourceId: string; fileName: string; width: number; height: number }> = []
  for (const tex of loadedTextures) {
    const existingImg = targetPkg.resources.find(
      (res): res is UamImageResource =>
        res.kind === "image"
        && normalizeFolderPath(res.path, "/") === folderPath
        && (res.fileName ?? res.name).toLowerCase() === tex.fileName.toLowerCase(),
    )
    if (existingImg && policy === "replace") {
      operations.push({
        kind: "replaceResourceBytes",
        selector: { packageId: input.packageId, resourceId: existingImg.id },
        sourceBytes: Uint8Array.from(tex.bytes),
      })
      textureResources.push({ resourceId: existingImg.id, fileName: existingImg.fileName ?? tex.fileName, width: tex.width, height: tex.height })
    } else {
      const texId = nextUniqueId(usedIds)
      const imgRes: UamImageResource = {
        kind: "image",
        id: texId,
        name: tex.fileName,
        path: folderPath,
        exported: false,
        favorite: false,
        branch: "",
        branchItemIds: [],
        fileName: tex.fileName,
        dimensions: { width: tex.width, height: tex.height },
        sourceBytes: Uint8Array.from(tex.bytes),
        image: createDefaultUamImageResourceProperties(),
      }
      operations.push({ kind: "addResource", selector: { packageId: input.packageId }, resource: imgRes })
      textureResources.push({ resourceId: texId, fileName: tex.fileName, width: tex.width, height: tex.height })
    }
  }

  // Import or replace `.atlas` misc resource.
  const existingAtlas = targetPkg.resources.find(
    (res): res is UamGenericAssetResource =>
      res.kind === "misc"
      && normalizeFolderPath(res.path, "/") === folderPath
      && (res.file ?? res.fileName ?? res.name).toLowerCase() === normalizedAtlasFile.toLowerCase(),
  )
  let atlasResourceId: string
  if (existingAtlas && policy === "replace") {
    atlasResourceId = existingAtlas.id
    operations.push({
      kind: "replaceResourceBytes",
      selector: { packageId: input.packageId, resourceId: atlasResourceId },
      sourceBytes: Uint8Array.from(atlasBytes),
    })
  } else {
    atlasResourceId = nextUniqueId(usedIds)
    const atlasRes: UamGenericAssetResource = {
      kind: "misc",
      id: atlasResourceId,
      name: atlasBaseName,
      path: folderPath,
      exported: false,
      favorite: false,
      branch: "",
      branchItemIds: [],
      file: normalizedAtlasFile,
      sourceBytes: Uint8Array.from(atlasBytes),
    }
    operations.push({ kind: "addResource", selector: { packageId: input.packageId }, resource: atlasRes })
  }

  // Import or replace primary `spine` resource.
  const requireIds = [atlasResourceId, ...textureResources.map((t) => t.resourceId)]
  const finalWidth = Math.max(0, Math.round(input.width ?? (parsedMeta.width || 256)))
  const finalHeight = Math.max(0, Math.round(input.height ?? (parsedMeta.height || 256)))
  const finalAnchorX = Math.round(input.anchorX ?? (parsedMeta.width > 0 ? parsedMeta.anchorX : Math.round(finalWidth / 2)))
  const finalAnchorY = Math.round(input.anchorY ?? (parsedMeta.height > 0 ? parsedMeta.anchorY : finalHeight))

  const rawStem = input.name?.trim()
    ? input.name.trim().replace(/\.(?:json|skel)$/i, "")
    : normalizedSkeletonFile.replace(/\.(?:json|skel)$/i, "")
  const safeStem = sanitizeSafeFileName(rawStem) || "spine_asset"
  const ext = path.posix.extname(normalizedSkeletonFile).toLowerCase()
  let finalFile = `${safeStem}${ext}`
  let finalName = safeStem

  const existingSpine = targetPkg.resources.find(
    (res): res is Omit<UamSpineResource, "sourceBytes"> =>
      res.kind === "spine"
      && normalizeFolderPath(res.path, "/") === folderPath
      && (res.file ?? res.name).toLowerCase() === finalFile.toLowerCase(),
  )

  let resourceId: string
  let action: "added" | "replaced"

  if (existingSpine && policy === "replace") {
    resourceId = existingSpine.id
    action = "replaced"
    finalName = existingSpine.name
    finalFile = existingSpine.file ?? finalFile
    operations.push({
      kind: "replaceResourceBytes",
      selector: { packageId: input.packageId, resourceId },
      sourceBytes: Uint8Array.from(skeletonBytes),
    })
    operations.push({
      kind: "setSkeletonResourceProps",
      selector: { packageId: input.packageId, resourceId },
      props: {
        dimensions: { width: finalWidth, height: finalHeight },
        anchorX: finalAnchorX,
        anchorY: finalAnchorY,
        requireIds,
        atlasNames: [atlasBaseName],
      },
    })
  } else {
    const takenSlots = new Set(
      targetPkg.resources
        .filter((res): res is Omit<UamSpineResource, "sourceBytes"> => res.kind === "spine")
        .map((res) => `${normalizeFolderPath(res.path, "/")}::${(res.file ?? res.name).toLowerCase()}`),
    )
    if (takenSlots.has(`${folderPath}::${finalFile.toLowerCase()}`)) {
      for (let suffix = 2; suffix < 1000; suffix += 1) {
        const candidateName = `${safeStem}_${suffix}`
        const candidateFile = `${candidateName}${ext}`
        if (!takenSlots.has(`${folderPath}::${candidateFile.toLowerCase()}`)) {
          finalName = candidateName
          finalFile = candidateFile
          break
        }
      }
    }
    resourceId = nextUniqueId(usedIds)
    action = "added"
    const spineRes: UamSpineResource = {
      kind: "spine",
      id: resourceId,
      name: finalName,
      path: folderPath,
      exported: true,
      favorite: false,
      branch: "",
      branchItemIds: [],
      file: finalFile,
      dimensions: { width: finalWidth, height: finalHeight },
      skeleton: {
        requireIds,
        atlasNames: [atlasBaseName],
        anchorX: finalAnchorX,
        anchorY: finalAnchorY,
      },
      sourceBytes: Uint8Array.from(skeletonBytes),
    }
    operations.push({ kind: "addResource", selector: { packageId: input.packageId }, resource: spineRes })
  }

  const applied = await input.runtime.applyTransaction({
    sessionId: input.sessionId,
    expectedRevision: revision,
    operations,
  })
  if (!applied.ok) return { ok: false, error: applied.error }

  return {
    ok: true,
    action,
    packageId: input.packageId,
    revision: applied.data.revision,
    resourceId,
    uiUrl: `ui://${input.packageId}${resourceId}`,
    name: finalName,
    file: finalFile,
    path: folderPath,
    format: parsedMeta.format,
    spineVersion: parsedMeta.spineVersion,
    width: finalWidth,
    height: finalHeight,
    anchor: { x: finalAnchorX, y: finalAnchorY },
    animations: parsedMeta.animations,
    skins: parsedMeta.skins,
    atlasName: atlasBaseName,
    atlasResourceId,
    textureResources,
    requireIds,
  }
}
