import {
  BackendRuntime,
  listBackendResourceDigests,
  readBackendResourceBytesBatch,
} from "@openfairygui/backend/node"
import {
  collectInboundResourceReferences,
  collectProjectResourceReferences,
  planResourceReferenceRetarget,
  type UamProject,
  type UamResource,
  type UamResourceSelector,
  type UamTransactionOperation,
} from "@openfairygui/core"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"

import {
  analyzeProjectAssets,
  assetResourceKey,
  displayAssetPath,
  type AssetResource,
  type PrecomputedAssetDigest,
} from "../asset-analysis"

export const DEDUPE_SUPPORTED_KINDS = ["image", "sound", "misc"] as const
export type DedupeSupportedKind = typeof DEDUPE_SUPPORTED_KINDS[number]

export const PRUNE_SUPPORTED_KINDS = ["image", "sound", "font", "movieClip", "spine", "dragonBones", "misc"] as const
export type PruneSupportedKind = typeof PRUNE_SUPPORTED_KINDS[number]

const SHARED_PACKAGE_PATTERN = /^(?:common|shared|basic|base|public|global|ui[_-]?common|comm)$/i

export type AssetGovernanceResourceRef = {
  key: string
  packageId: string
  packageName: string
  resourceId: string
  kind: UamResource["kind"]
  name: string
  path: string
  branch: string
  exported: boolean
  byteLength: number
  incomingReferences: number
}

export type DedupeSkippedItem = {
  resource: AssetGovernanceResourceRef
  reason: string
}

export type DedupeGroupPlan = {
  sha256: string
  kind: DedupeSupportedKind
  branch: string
  byteLength: number
  canonical: AssetGovernanceResourceRef
  merged: Array<AssetGovernanceResourceRef & { retargetedReferences: number }>
  skipped: DedupeSkippedItem[]
  savedBytes: number
}

export type DedupeDuplicateAssetsResult =
  | {
    ok: true
    dryRun: boolean
    sessionId: string
    baseRevision: number
    revision: number
    dirty: boolean
    groupsAnalyzed: number
    mergedCount: number
    retargetedReferenceCount: number
    skippedCount: number
    savedBytes: number
    groups: DedupeGroupPlan[]
    warnings: string[]
    hint: string
  }
  | {
    ok: false
    code: string
    message: string
  }

export type PruneUnusedAssetsResult =
  | {
    ok: true
    dryRun: boolean
    sessionId: string
    baseRevision: number
    revision: number
    dirty: boolean
    removedCount: number
    savedBytes: number
    removed: AssetGovernanceResourceRef[]
    warnings: string[]
    hint: string
  }
  | {
    ok: false
    code: string
    message: string
  }

function toRef(res: AssetResource): AssetGovernanceResourceRef {
  return {
    key: res.key,
    packageId: res.packageId,
    packageName: res.packageName,
    resourceId: res.resourceId,
    kind: res.kind,
    name: res.name,
    path: res.path,
    branch: res.branch,
    exported: res.exported,
    byteLength: res.byteLength ?? 0,
    incomingReferences: res.incomingReferences,
  }
}

function imageVisualSignature(resource: UamResource | undefined): string {
  if (!resource || resource.kind !== "image") return ""
  const img = resource.image
  return JSON.stringify([
    img?.scaleOption ?? 0,
    img?.scale9Grid ?? null,
    img?.tileGridIndice ?? null,
    img?.duplicatePadding ?? false,
  ])
}

const MAX_BYTES_BATCH_SELECTORS = 256

async function hydrateProjectForGovernance(
  runtime: OpenFairyGuiBackendRuntime,
  sessionId: string,
  expectedRevision: number,
  project: UamProject,
  options: {
    backendRuntime?: BackendRuntime
    includeSha256: boolean
  },
): Promise<{
  project: UamProject
  rawResourceByKey: Map<string, UamResource>
  branchTargetKeys: Set<string>
  missingBytesCount: number
  precomputedDigests?: Map<string, PrecomputedAssetDigest>
}> {
  const rawResourceByKey = new Map<string, UamResource>()
  const branchTargetKeys = new Set<string>()
  let missingBytesCount = 0

  const resolvedBackend = options.backendRuntime ?? (runtime instanceof BackendRuntime ? runtime : undefined)

  // Fast path (0.15.0+): read cached digests/byte lengths without copying binary payloads out of the session,
  // and batch-read only bitmap font `.fnt` payloads needed for glyph texture reference inspection.
  if (resolvedBackend) {
    let digestSnap: Awaited<ReturnType<typeof listBackendResourceDigests>> | null = null
    try {
      digestSnap = await listBackendResourceDigests(resolvedBackend, {
        sessionId,
        expectedRevision,
        includeSha256: options.includeSha256,
      })
    } catch {
      // Proxied or mock runtime without host-control registration falls through to legacy hydration.
      digestSnap = null
    }
    if (digestSnap?.ok) {
      const precomputedDigests = new Map<string, PrecomputedAssetDigest>()
      for (const entry of digestSnap.data.resources) {
        try {
          precomputedDigests.set(assetResourceKey(entry.packageId, entry.resourceId), {
            byteLength: entry.byteLength,
            ...(options.includeSha256 ? { sha256: entry.sha256 ?? null } : {}),
          })
        } catch {
          // Ignore malformed ids; analysis will surface invalid entries.
        }
      }

      const fontSelectors: UamResourceSelector[] = []
      for (const pkg of project.packages) {
        for (const resource of pkg.resources) {
          for (const branchItemId of resource.branchItemIds ?? []) {
            if (branchItemId) {
              try {
                branchTargetKeys.add(assetResourceKey(pkg.id, branchItemId))
              } catch {
                // Ignore malformed ids.
              }
            }
          }
          if (resource.kind === "font" && !resource.sourceBytes?.byteLength) {
            fontSelectors.push({ packageId: pkg.id, resourceId: resource.id })
          }
        }
      }

      const hydratedFontBytes = new Map<string, Uint8Array>()
      for (let offset = 0; offset < fontSelectors.length; offset += MAX_BYTES_BATCH_SELECTORS) {
        const chunk = fontSelectors.slice(offset, offset + MAX_BYTES_BATCH_SELECTORS)
        let batchOk = false
        try {
          const batch = readBackendResourceBytesBatch(resolvedBackend, {
            sessionId,
            expectedRevision,
            selectors: chunk,
          })
          if (batch.ok) {
            batchOk = true
            for (const item of batch.data.items) {
              if (item.sourceBytes.byteLength > 0) {
                hydratedFontBytes.set(`${item.selector.packageId}/${item.selector.resourceId}`, item.sourceBytes)
              }
            }
          }
        } catch {
          batchOk = false
        }
        if (!batchOk) {
          for (const selector of chunk) {
            const read = runtime.readResourceBytes({ sessionId, expectedRevision, selector })
            if (read.ok && read.data.sourceBytes.byteLength > 0) {
              hydratedFontBytes.set(`${selector.packageId}/${selector.resourceId}`, read.data.sourceBytes)
            }
          }
        }
      }

      const hydratedPackages = project.packages.map((pkg) => ({
        ...pkg,
        resources: pkg.resources.map((resource) => {
          let nextResource: UamResource = resource
          if (resource.kind !== "component") {
            let key: string | null = null
            try {
              key = assetResourceKey(pkg.id, resource.id)
            } catch {
              key = null
            }
            if (resource.kind === "font" && !resource.sourceBytes?.byteLength) {
              const fontBytes = hydratedFontBytes.get(`${pkg.id}/${resource.id}`)
              if (fontBytes) {
                nextResource = { ...resource, sourceBytes: fontBytes }
              }
            }
            const digest = key ? precomputedDigests.get(key) : undefined
            const byteLen = (nextResource.kind !== "component" ? nextResource.sourceBytes?.byteLength : undefined) ?? digest?.byteLength ?? 0
            if (byteLen <= 0) missingBytesCount += 1
          }
          try {
            rawResourceByKey.set(assetResourceKey(pkg.id, nextResource.id), nextResource)
          } catch {
            // Ignore malformed ids.
          }
          return nextResource
        }),
      }))

      return {
        project: { ...project, packages: hydratedPackages },
        rawResourceByKey,
        branchTargetKeys,
        missingBytesCount,
        precomputedDigests,
      }
    }
  }

  const hydratedPackages = project.packages.map((pkg) => {
    const hydratedResources = pkg.resources.map((resource) => {
      for (const branchItemId of resource.branchItemIds ?? []) {
        if (branchItemId) {
          try {
            branchTargetKeys.add(assetResourceKey(pkg.id, branchItemId))
          } catch {
            // Ignore malformed ids; analysis will surface invalid entries.
          }
        }
      }
      let nextResource: UamResource = resource
      if (resource.kind !== "component" && !resource.sourceBytes?.byteLength) {
        const read = runtime.readResourceBytes({
          sessionId,
          expectedRevision,
          selector: { packageId: pkg.id, resourceId: resource.id },
        })
        if (read.ok && read.data.sourceBytes.byteLength > 0) {
          nextResource = {
            ...resource,
            sourceBytes: read.data.sourceBytes,
          }
        } else {
          missingBytesCount += 1
        }
      }
      try {
        rawResourceByKey.set(assetResourceKey(pkg.id, nextResource.id), nextResource)
      } catch {
        // Ignore malformed ids.
      }
      return nextResource
    })
    return {
      ...pkg,
      resources: hydratedResources,
    }
  })

  return {
    project: {
      ...project,
      packages: hydratedPackages,
    },
    rawResourceByKey,
    branchTargetKeys,
    missingBytesCount,
  }
}

function pickCanonicalResource(
  entries: AssetResource[],
  preferPackages: Set<string>,
  rawResourceByKey: Map<string, UamResource>,
): AssetResource {
  const score = (res: AssetResource) => {
    const pkgKey = res.packageName.toLowerCase()
    const isExplicitPreferred = preferPackages.has(pkgKey) || preferPackages.has(res.packageId.toLowerCase())
    const isSharedName = SHARED_PACKAGE_PATTERN.test(res.packageName)
    const raw = rawResourceByKey.get(res.key)
    const hasScale9 = raw?.kind === "image" && (raw.image?.scaleOption ?? 0) !== 0
    return {
      exported: res.exported ? 1 : 0,
      explicitPreferred: isExplicitPreferred ? 1 : 0,
      sharedName: isSharedName ? 1 : 0,
      hasScale9: hasScale9 ? 1 : 0,
      incoming: res.incomingReferences,
      pathKey: `${res.packageName}/${displayAssetPath(res)}/${res.resourceId}`,
    }
  }

  return [...entries].sort((left, right) => {
    const a = score(left)
    const b = score(right)
    if (a.exported !== b.exported) return b.exported - a.exported
    if (a.explicitPreferred !== b.explicitPreferred) return b.explicitPreferred - a.explicitPreferred
    if (a.sharedName !== b.sharedName) return b.sharedName - a.sharedName
    if (a.hasScale9 !== b.hasScale9) return b.hasScale9 - a.hasScale9
    if (a.incoming !== b.incoming) return b.incoming - a.incoming
    return a.pathKey.localeCompare(b.pathKey)
  })[0]!
}

/**
 * Deduplicate byte-identical binary resources (images/sounds/misc) inside an open Backend session
 * using a single atomic UAM transaction (`retargetResourceReferences` + `removeResource`).
 * Never writes to disk directly; changes remain in the unsaved draft until the user saves.
 */
export async function dedupeDuplicateAssets(input: {
  runtime: OpenFairyGuiBackendRuntime
  backendRuntime?: BackendRuntime
  sessionId: string
  expectedRevision?: number
  dryRun?: boolean
  packageIds?: string[]
  preferPackages?: string[]
  kinds?: DedupeSupportedKind[]
  allowExportedDuplicates?: boolean
  maxGroups?: number
}): Promise<DedupeDuplicateAssetsResult> {
  const state = input.runtime.readSessionState({
    sessionId: input.sessionId,
    ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
  })
  if (!state.ok) {
    return { ok: false, code: state.error.code, message: state.error.message }
  }
  const baseRevision = state.data.revision
  const dryRun = input.dryRun ?? false
  const allowedKinds = new Set<string>(input.kinds?.length ? input.kinds : DEDUPE_SUPPORTED_KINDS)
  const scopedPackageIds = input.packageIds?.length ? new Set(input.packageIds) : null
  const preferPackages = new Set((input.preferPackages ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean))
  const allowExportedDuplicates = input.allowExportedDuplicates ?? false
  const maxGroups = Math.max(1, Math.min(500, input.maxGroups ?? 100))

  const { project: hydratedProject, rawResourceByKey, branchTargetKeys, missingBytesCount, precomputedDigests } = await hydrateProjectForGovernance(
    input.runtime,
    input.sessionId,
    baseRevision,
    state.data.project,
    { backendRuntime: input.backendRuntime, includeSha256: true },
  )

  const analysis = await analyzeProjectAssets(hydratedProject, {
    projectId: input.sessionId,
    sourceRevision: String(baseRevision),
  }, { precomputedDigests })

  const warnings: string[] = []
  if (missingBytesCount > 0) {
    warnings.push(`有 ${missingBytesCount} 个非组件资源无法读取字节内容，已跳过其重复比对。`)
  }
  const invalidUrlIssues = analysis.issues.filter((issue) => issue.kind === "invalid-url")
  if (invalidUrlIssues.length > 0) {
    warnings.push(`工程中存在 ${invalidUrlIssues.length} 处无法解析的 ui:// URL，重复合并仅重定向静态确认的有效引用。`)
  }

  // Group strictly by (kind, branch, byteLength, sha256) so we never attempt cross-branch retargeting.
  const buckets = new Map<string, AssetResource[]>()
  for (const res of analysis.resources) {
    if (!allowedKinds.has(res.kind) || !res.sha256 || !res.byteLength) continue
    const key = `${res.kind}\0${res.branch}\0${res.byteLength}\0${res.sha256}`
    const bucket = buckets.get(key) ?? []
    bucket.push(res)
    buckets.set(key, bucket)
  }

  const groups: DedupeGroupPlan[] = []
  const operations: UamTransactionOperation[] = []
  let mergedCount = 0
  let retargetedReferenceCount = 0
  let skippedCount = 0
  let savedBytes = 0

  const duplicateBuckets = [...buckets.values()]
    .filter((bucket) => bucket.length >= 2)
    .sort((left, right) => {
      const byteDiff = ((right[0]?.byteLength ?? 0) * (right.length - 1)) - ((left[0]?.byteLength ?? 0) * (left.length - 1))
      if (byteDiff !== 0) return byteDiff
      return (left[0]?.key ?? "").localeCompare(right[0]?.key ?? "")
    })
    .slice(0, maxGroups)

  for (const bucket of duplicateBuckets) {
    const canonical = pickCanonicalResource(bucket, preferPackages, rawResourceByKey)
    const canonicalRaw = rawResourceByKey.get(canonical.key)
    const canonicalImgSig = imageVisualSignature(canonicalRaw)

    const merged: Array<AssetGovernanceResourceRef & { retargetedReferences: number }> = []
    const skipped: DedupeSkippedItem[] = []
    let groupSavedBytes = 0

    for (const candidate of bucket) {
      if (candidate.key === canonical.key) continue
      if (scopedPackageIds && !scopedPackageIds.has(candidate.packageId)) continue

      const candidateRef = toRef(candidate)
      if (candidate.exported && !allowExportedDuplicates) {
        skipped.push({ resource: candidateRef, reason: "该重复副本已设为导出（可能被游戏代码按名称/URL动态加载），默认保留" })
        skippedCount += 1
        continue
      }
      if (branchTargetKeys.has(candidate.key)) {
        skipped.push({ resource: candidateRef, reason: "该资源被分支覆盖映射（branchItemIds）引用，已保留" })
        skippedCount += 1
        continue
      }
      if (candidate.kind === "image") {
        const candidateImgSig = imageVisualSignature(rawResourceByKey.get(candidate.key))
        if (candidateImgSig !== canonicalImgSig) {
          skipped.push({ resource: candidateRef, reason: "九宫格/平铺元数据与主资源不一致，已保留以防视觉变形" })
          skippedCount += 1
          continue
        }
      }

      const plan = planResourceReferenceRetarget(hydratedProject, {
        from: { packageId: candidate.packageId, resourceId: candidate.resourceId },
        to: { packageId: canonical.packageId, resourceId: canonical.resourceId },
      })
      if (candidate.kind === "image" && plan.uninspectedBitmapFonts.length > 0) {
        skipped.push({ resource: candidateRef, reason: "工程存在未加载字节的位图字体，无法安全校验图元引用" })
        skippedCount += 1
        continue
      }
      const blockedRef = plan.references.find((ref) => (
        !ref.retargetable
        || !ref.allowedKinds.includes(canonical.kind)
        || (ref.samePackageOnly && canonical.packageId !== ref.ownerPackageId)
      ))
      if (blockedRef) {
        const reason = !blockedRef.retargetable
          ? (blockedRef.unsupportedReason || `引用 ${blockedRef.path} 不支持重定向`)
          : (blockedRef.samePackageOnly && canonical.packageId !== blockedRef.ownerPackageId)
            ? `引用 ${blockedRef.path} 仅支持同包资源，无法跨包重定向到 ${canonical.packageName}`
            : `引用 ${blockedRef.path} 不接受目标资源类型 ${canonical.kind}`
        skipped.push({ resource: candidateRef, reason })
        skippedCount += 1
        continue
      }

      if (plan.references.length > 0) {
        operations.push({
          kind: "retargetResourceReferences",
          from: { packageId: candidate.packageId, resourceId: candidate.resourceId },
          to: { packageId: canonical.packageId, resourceId: canonical.resourceId },
          expectedReferenceCount: plan.references.length,
        })
      }
      operations.push({
        kind: "removeResource",
        selector: { packageId: candidate.packageId, resourceId: candidate.resourceId },
      })
      merged.push({ ...candidateRef, retargetedReferences: plan.references.length })
      mergedCount += 1
      retargetedReferenceCount += plan.references.length
      groupSavedBytes += candidate.byteLength ?? 0
      savedBytes += candidate.byteLength ?? 0
    }

    if (merged.length > 0 || skipped.length > 0) {
      groups.push({
        sha256: canonical.sha256!,
        kind: canonical.kind as DedupeSupportedKind,
        branch: canonical.branch,
        byteLength: canonical.byteLength ?? 0,
        canonical: toRef(canonical),
        merged,
        skipped,
        savedBytes: groupSavedBytes,
      })
    }
  }

  if (dryRun || operations.length === 0) {
    const sessionSnap = input.runtime.getSession({ sessionId: input.sessionId })
    return {
      ok: true,
      dryRun,
      sessionId: input.sessionId,
      baseRevision,
      revision: baseRevision,
      dirty: sessionSnap.ok ? sessionSnap.data.dirty : false,
      groupsAnalyzed: groups.length,
      mergedCount,
      retargetedReferenceCount,
      skippedCount,
      savedBytes,
      groups,
      warnings,
      hint: mergedCount === 0
        ? (skippedCount > 0
          ? `检测到 ${skippedCount} 个重复资源副本，但因导出/九宫格/同包限制未自动合并，请检查 skipped 详情。`
          : "未检测到可安全合并的完全重复资源。")
        : `预演完成：可安全合并 ${mergedCount} 个重复副本、重定向 ${retargetedReferenceCount} 条引用，预计节省 ${(savedBytes / 1024).toFixed(1)} KB。传 dryRun=false 执行事务。`,
    }
  }

  const applied = await input.runtime.applyTransaction({
    sessionId: input.sessionId,
    expectedRevision: baseRevision,
    operations,
  })
  if (!applied.ok) {
    return { ok: false, code: applied.error.code, message: applied.error.message }
  }

  return {
    ok: true,
    dryRun: false,
    sessionId: input.sessionId,
    baseRevision,
    revision: applied.data.revision,
    dirty: applied.data.dirty,
    groupsAnalyzed: groups.length,
    mergedCount,
    retargetedReferenceCount,
    skippedCount,
    savedBytes,
    groups,
    warnings,
    hint: `已在草稿事务中合并 ${mergedCount} 个重复资源副本（重定向 ${retargetedReferenceCount} 条引用，节省 ${(savedBytes / 1024).toFixed(1)} KB，revision r${baseRevision} → r${applied.data.revision}）。更改仅保存在草稿会话中，可随时撤销或保存。`,
  }
}

/**
 * Prune strictly unused, unexported non-component resources (zero inbound references in both
 * Maker's asset analyzer and @openfairygui/core's inbound reference collector) inside one atomic UAM transaction.
 * Never removes components, exported resources, branch targets, or project-setting references, and never writes disk directly.
 */
export async function pruneUnusedAssets(input: {
  runtime: OpenFairyGuiBackendRuntime
  backendRuntime?: BackendRuntime
  sessionId: string
  expectedRevision?: number
  dryRun?: boolean
  packageIds?: string[]
  kinds?: PruneSupportedKind[]
  maxRemovals?: number
}): Promise<PruneUnusedAssetsResult> {
  const state = input.runtime.readSessionState({
    sessionId: input.sessionId,
    ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
  })
  if (!state.ok) {
    return { ok: false, code: state.error.code, message: state.error.message }
  }
  const baseRevision = state.data.revision
  const dryRun = input.dryRun ?? false
  const allowedKinds = new Set<string>(input.kinds?.length ? input.kinds : PRUNE_SUPPORTED_KINDS)
  const scopedPackageIds = input.packageIds?.length ? new Set(input.packageIds) : null
  const maxRemovals = Math.max(1, Math.min(2_000, input.maxRemovals ?? 500))

  const { project: hydratedProject, branchTargetKeys, missingBytesCount, precomputedDigests } = await hydrateProjectForGovernance(
    input.runtime,
    input.sessionId,
    baseRevision,
    state.data.project,
    { backendRuntime: input.backendRuntime, includeSha256: false },
  )

  const analysis = await analyzeProjectAssets(hydratedProject, {
    projectId: input.sessionId,
    sourceRevision: String(baseRevision),
  }, { precomputedDigests })

  const warnings: string[] = []
  if (missingBytesCount > 0) {
    warnings.push(`有 ${missingBytesCount} 个非组件资源无法读取字节内容（若包含未读取字节的位图字体，将自动跳过所有图片清理以防误删字图）。`)
  }
  const invalidUrlIssues = analysis.issues.filter((issue) => issue.kind === "invalid-url")
  if (invalidUrlIssues.length > 0) {
    warnings.push(`工程中存在 ${invalidUrlIssues.length} 处无法解析的 ui:// URL，清理仅针对静态零引用的非导出资源。`)
  }

  // Single-pass whole-project reference graph (includes branchOverride edges and uninspected bitmap fonts).
  const projectRefs = collectProjectResourceReferences(hydratedProject)
  const referencedTargetKeys = new Set<string>(
    projectRefs.references.map((ref) => `${ref.target.packageId}/${ref.target.resourceId}`),
  )
  const uninspectedBitmapFontPackages = new Set<string>(
    projectRefs.uninspectedBitmapFonts.map((font) => font.packageId),
  )

  const removed: AssetGovernanceResourceRef[] = []
  const operations: UamTransactionOperation[] = []
  let savedBytes = 0

  for (const res of analysis.resources) {
    if (removed.length >= maxRemovals) break
    if (res.kind === "component") continue
    if (!allowedKinds.has(res.kind)) continue
    if (scopedPackageIds && !scopedPackageIds.has(res.packageId)) continue
    if (res.exported) continue
    if (res.incomingReferences > 0) continue
    if (branchTargetKeys.has(res.key)) continue
    if (referencedTargetKeys.has(res.key)) continue
    if (res.kind === "image" && uninspectedBitmapFontPackages.has(res.packageId)) continue

    operations.push({
      kind: "removeResource",
      selector: { packageId: res.packageId, resourceId: res.resourceId },
    })
    removed.push(toRef(res))
    savedBytes += res.byteLength ?? 0
  }

  if (dryRun || operations.length === 0) {
    const sessionSnap = input.runtime.getSession({ sessionId: input.sessionId })
    return {
      ok: true,
      dryRun,
      sessionId: input.sessionId,
      baseRevision,
      revision: baseRevision,
      dirty: sessionSnap.ok ? sessionSnap.data.dirty : false,
      removedCount: removed.length,
      savedBytes,
      removed,
      warnings,
      hint: removed.length === 0
        ? "未发现可安全清理的未导出零引用资源。"
        : `预演完成：发现 ${removed.length} 个未导出且零引用的闲置资源（预计释放 ${(savedBytes / 1024).toFixed(1)} KB）。传 dryRun=false 执行事务清理。`,
    }
  }

  const applied = await input.runtime.applyTransaction({
    sessionId: input.sessionId,
    expectedRevision: baseRevision,
    operations,
  })
  if (!applied.ok) {
    return { ok: false, code: applied.error.code, message: applied.error.message }
  }

  return {
    ok: true,
    dryRun: false,
    sessionId: input.sessionId,
    baseRevision,
    revision: applied.data.revision,
    dirty: applied.data.dirty,
    removedCount: removed.length,
    savedBytes,
    removed,
    warnings,
    hint: `已在草稿事务中清理 ${removed.length} 个未用资源（释放 ${(savedBytes / 1024).toFixed(1)} KB，revision r${baseRevision} → r${applied.data.revision}）。更改仅保存在草稿会话中，可随时撤销或保存。`,
  }
}
