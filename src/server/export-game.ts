import { randomUUID } from "node:crypto"
import { copyFile, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import {
  materializeSessionDocument,
  publishBackendSession,
  type BackendRuntime,
} from "@openfairygui/backend/node"
import { ProjectType, type Document } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import {
  publishCodeGeneration,
  resolveCodegenEmitter,
  resolvePublishOptions,
  type PublishFileSystem,
} from "@openfairygui/functions"
import { publishNode } from "@openfairygui/functions/node"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import { z } from "zod"

import { assertNotPrivateMakerPath, canonicalPathKey } from "./backend-files"
import { BINARY_INTEGER_SANITIZE_PLUGIN } from "./publish-sanitize"
import {
  getMakerConfigFilePaths,
  readConfigTextWithLegacyFallback,
  writeConfigFileAtomic,
} from "./maker-paths"

export const GAME_EXPORT_TARGETS = ["project", "unity", "layabox", "cocos", "unreal"] as const
export type GameExportTarget = typeof GAME_EXPORT_TARGETS[number]

export type GameExportProfile = {
  projectPath: string
  outputDir: string
  targetType: GameExportTarget
  exportOnSave: boolean
  generateCode?: boolean
  codeOutputDir?: string
  codeNamespace?: string
  codeIgnoreNoname?: boolean
  codeGetMemberByName?: boolean
  updatedAt: string
}

export type GameExportFileSummary = {
  relativePath: string
  size: number
  replaced: boolean
}

export type GameExportResult =
  | {
    ok: true
    outputDir: string
    targetType: GameExportTarget
    resolvedProjectType: number
    exportedPackages: string[]
    files: GameExportFileSummary[]
    codeOutputDir?: string
    codeEmitterId?: string
    codeFiles?: GameExportFileSummary[]
  }
  | { ok: false; error: { code: string; message: string } }

const CODE_NAMESPACE_PATTERN = /^[A-Za-z_][0-9A-Za-z_]*(?:\.[A-Za-z_][0-9A-Za-z_]*)*$/u

const profileSchema = z.object({
  projectPath: z.string().min(1).max(4_096),
  outputDir: z.string().min(1).max(4_096),
  targetType: z.enum(GAME_EXPORT_TARGETS),
  exportOnSave: z.boolean(),
  generateCode: z.boolean().optional(),
  codeOutputDir: z.string().max(4_096).optional(),
  codeNamespace: z.string().max(256).optional(),
  codeIgnoreNoname: z.boolean().optional(),
  codeGetMemberByName: z.boolean().optional(),
  updatedAt: z.string(),
})

export const saveExportProfileInput = z.object({
  projectPath: z.string().min(1).max(4_096),
  outputDir: z.string().min(1).max(4_096),
  targetType: z.enum(GAME_EXPORT_TARGETS).default("project"),
  exportOnSave: z.boolean().default(false),
  generateCode: z.boolean().optional(),
  codeOutputDir: z.string().max(4_096).optional(),
  codeNamespace: z.string().max(256).optional(),
  codeIgnoreNoname: z.boolean().optional(),
  codeGetMemberByName: z.boolean().optional(),
}).strict()

export const exportGameInput = z.object({
  sessionId: z.string().min(1).max(256),
  expectedRevision: z.number().int().nonnegative(),
  outputDir: z.string().min(1).max(4_096),
  targetType: z.enum(GAME_EXPORT_TARGETS).default("project"),
  packageNames: z.array(z.string().min(1).max(256)).max(500).optional(),
  generateCode: z.boolean().optional(),
  codeOutputDir: z.string().max(4_096).optional(),
  codeNamespace: z.string().max(256).optional(),
  codeIgnoreNoname: z.boolean().optional(),
  codeGetMemberByName: z.boolean().optional(),
}).strict()

const normalizeKey = (target: string) => canonicalPathKey(target)

const isContained = (parent: string, child: string) => {
  const rel = path.relative(parent, child)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

function targetToProjectType(targetType: GameExportTarget, projectType: number): number {
  switch (targetType) {
    case "unity": return ProjectType.Unity
    case "layabox": return ProjectType.LayaBox
    case "cocos": return ProjectType.CocosCreator
    case "unreal": return ProjectType.Unreal
    case "project": return projectType
  }
}

async function resolveFairyPath(projectPath: string) {
  const info = await stat(projectPath)
  if (info.isFile()) {
    if (!projectPath.toLowerCase().endsWith(".fairy")) throw new Error("export_project_not_fairy")
    return projectPath
  }
  const fairyFiles = (await readdir(projectPath)).filter((name) => name.toLowerCase().endsWith(".fairy"))
  if (fairyFiles.length !== 1) throw new Error(`export_project_requires_one_fairy_file:${fairyFiles.length}`)
  return path.join(projectPath, fairyFiles[0])
}

async function resolveSafeDirectory(dirPath: string): Promise<string> {
  const resolved = path.resolve(dirPath)
  if (!path.isAbsolute(resolved)) throw new Error("export_output_must_be_absolute")
  const existing = await stat(resolved).catch(() => null)
  if (existing && !existing.isDirectory()) throw new Error("export_output_not_directory")
  if (!existing) await mkdir(resolved, { recursive: true })
  return await realpath(resolved)
}

/**
 * Owner-only game export service. Never exposed to MCP or AI Agents:
 * only the desktop main process invokes it on explicit user clicks.
 * Writes only emitted publish files via per-file atomic replace and never removes unrelated files (such as Unity .meta).
 */
export class GameExportService {
  private readonly profilesFile: string
  private readonly legacyProfilesFile: string
  private readonly stagingRoot: string
  private profiles = new Map<string, GameExportProfile>()
  private exporting = false

  constructor(
    private readonly runtime: Pick<OpenFairyGuiBackendRuntime, "getSession">,
    private readonly dataDir: string,
    private readonly backendRuntime?: BackendRuntime,
  ) {
    const paths = getMakerConfigFilePaths(dataDir, "exportProfiles")
    this.profilesFile = paths.path
    this.legacyProfilesFile = paths.legacyPath
    this.stagingRoot = path.join(dataDir, "game-exports")
  }

  async init() {
    await rm(this.stagingRoot, { recursive: true, force: true }).catch(() => undefined)
    await mkdir(this.stagingRoot, { recursive: true })
    try {
      const text = await readConfigTextWithLegacyFallback(this.profilesFile, this.legacyProfilesFile)
      if (!text) {
        this.profiles = new Map()
        return
      }
      const raw = JSON.parse(text)
      const list = z.array(profileSchema).safeParse(raw)
      if (list.success) {
        this.profiles = new Map(list.data.map((item) => [normalizeKey(item.projectPath), item]))
      }
    } catch {
      this.profiles = new Map()
    }
  }

  getProfile(projectPath: string): GameExportProfile | null {
    return this.profiles.get(normalizeKey(projectPath)) ?? null
  }

  async saveProfile(input: z.infer<typeof saveExportProfileInput>): Promise<GameExportProfile> {
    const parsed = saveExportProfileInput.parse(input)
    await assertNotPrivateMakerPath(parsed.outputDir, this.dataDir)
    const trimmedCodeDir = parsed.codeOutputDir?.trim()
    if (trimmedCodeDir) {
      await assertNotPrivateMakerPath(trimmedCodeDir, this.dataDir)
    }
    const profile: GameExportProfile = {
      projectPath: path.resolve(parsed.projectPath),
      outputDir: path.resolve(parsed.outputDir),
      targetType: parsed.targetType,
      exportOnSave: parsed.exportOnSave,
      ...(parsed.generateCode ? { generateCode: true } : {}),
      ...(trimmedCodeDir ? { codeOutputDir: path.resolve(trimmedCodeDir) } : {}),
      ...(parsed.codeNamespace?.trim() ? { codeNamespace: parsed.codeNamespace.trim() } : {}),
      ...(parsed.codeIgnoreNoname !== undefined ? { codeIgnoreNoname: parsed.codeIgnoreNoname } : {}),
      ...(parsed.codeGetMemberByName !== undefined ? { codeGetMemberByName: parsed.codeGetMemberByName } : {}),
      updatedAt: new Date().toISOString(),
    }
    this.profiles.set(normalizeKey(profile.projectPath), profile)
    await this.persistProfiles()
    return profile
  }

  private async persistProfiles() {
    await writeConfigFileAtomic(this.profilesFile, JSON.stringify([...this.profiles.values()], null, 2), {
      legacyPath: this.legacyProfilesFile,
    })
  }

  async exportSession(input: z.infer<typeof exportGameInput>): Promise<GameExportResult> {
    const parsed = exportGameInput.safeParse(input)
    if (!parsed.success) return { ok: false, error: { code: "export_input_invalid", message: "导出参数不合法。" } }
    if (this.exporting) return { ok: false, error: { code: "export_busy", message: "正在执行导出，请稍候重试。" } }

    const session = this.runtime.getSession({ sessionId: parsed.data.sessionId })
    if (!session.ok) return { ok: false, error: { code: "export_session_unavailable", message: "当前工程会话不可用，请重新打开工程。" } }
    const { revision, lastSavedRevision, dirty, canonicalProjectPath } = session.data
    if (revision !== parsed.data.expectedRevision) {
      return { ok: false, error: { code: "export_revision_stale", message: "工程状态已更新，请刷新后重新导出。" } }
    }
    if (dirty || lastSavedRevision !== revision) {
      return { ok: false, error: { code: "export_requires_saved_session", message: "导出前请先保存工程修改，确保导出的 .fui 与磁盘一致。" } }
    }

    this.exporting = true
    const staging = path.join(this.stagingRoot, `export_${randomUUID()}`)
    const stagingOutput = path.join(staging, "output")
    const stagingCodeOutput = path.join(staging, "code-output")
    try {
      await assertNotPrivateMakerPath(parsed.data.outputDir, this.dataDir)
      const outputDir = await resolveSafeDirectory(parsed.data.outputDir)
      await assertNotPrivateMakerPath(outputDir, this.dataDir)
      const projectRoot = await realpath(canonicalProjectPath)
      const assetsDir = path.join(projectRoot, "assets")
      const settingsDir = path.join(projectRoot, "settings")
      if (isContained(assetsDir, outputDir) || isContained(settingsDir, outputDir) || normalizeKey(outputDir) === normalizeKey(projectRoot)) {
        return { ok: false, error: { code: "export_output_overlaps_project", message: "导出目录不能与 FairyGUI 工程根目录、assets 或 settings 重叠。" } }
      }

      const wantsCodegen = Boolean(parsed.data.generateCode)
      let resolvedCodeOutputDir: string | undefined
      const trimmedCodeNamespace = parsed.data.codeNamespace?.trim() ?? ""
      if (wantsCodegen) {
        const rawCodeDir = parsed.data.codeOutputDir?.trim() ?? ""
        if (!rawCodeDir) {
          return { ok: false, error: { code: "export_code_dir_required", message: "启用绑定代码生成时，请先指定客户端代码输出目录。" } }
        }
        if (trimmedCodeNamespace && !CODE_NAMESPACE_PATTERN.test(trimmedCodeNamespace)) {
          return { ok: false, error: { code: "export_code_namespace_invalid", message: `命名空间 "${trimmedCodeNamespace}" 不合法，仅支持点分隔的 ASCII 标识符（如 Game.UI）。` } }
        }
        await assertNotPrivateMakerPath(rawCodeDir, this.dataDir)
        resolvedCodeOutputDir = await resolveSafeDirectory(rawCodeDir)
        await assertNotPrivateMakerPath(resolvedCodeOutputDir, this.dataDir)
        if (
          isContained(assetsDir, resolvedCodeOutputDir)
          || isContained(settingsDir, resolvedCodeOutputDir)
          || normalizeKey(resolvedCodeOutputDir) === normalizeKey(projectRoot)
        ) {
          return { ok: false, error: { code: "export_code_output_overlaps_project", message: "代码输出目录不能与 FairyGUI 工程根目录、assets 或 settings 重叠。" } }
        }
      }

      let resolvedProjectType: number
      let selectedPackages: string[]
      let publishedFiles: Array<{ path: string; size: number }>
      let exportDocument: Document

      if (this.backendRuntime) {
        const materialized = await materializeSessionDocument(this.backendRuntime, {
          sessionId: parsed.data.sessionId,
          expectedRevision: parsed.data.expectedRevision,
          allowDirty: false,
        })
        if (!materialized.ok) {
          if (materialized.error.code === "session_not_found") {
            return { ok: false, error: { code: "export_session_unavailable", message: "当前工程会话不可用，请重新打开工程。" } }
          }
          if (materialized.error.code === "stale_write") {
            return { ok: false, error: { code: "export_revision_stale", message: "工程状态已更新，请刷新后重新导出。" } }
          }
          if (materialized.error.code === "session_dirty") {
            return { ok: false, error: { code: "export_requires_saved_session", message: "导出前请先保存工程修改，确保导出的 .fui 与磁盘一致。" } }
          }
          return { ok: false, error: { code: "export_failed", message: materialized.error.message } }
        }
        const document = materialized.data.document
        exportDocument = document
        resolvedProjectType = targetToProjectType(parsed.data.targetType, document.getRoot().getProjectType())
        const resolved = resolvePublishOptions(document, { targetProjectType: resolvedProjectType })
        const allPackageNames = resolved.packages && resolved.packages.length > 0
          ? resolved.packages
          : document.getRoot().listPackages().map((pkg) => pkg.getName())
        const requestedNames = parsed.data.packageNames?.length ? new Set(parsed.data.packageNames) : null
        selectedPackages = requestedNames
          ? allPackageNames.filter((pkgName) => requestedNames.has(pkgName))
          : allPackageNames
        if (selectedPackages.length === 0) {
          return { ok: false, error: { code: "export_no_matching_packages", message: "未匹配到可导出的 FairyGUI 包。" } }
        }
        const published = await publishBackendSession(this.backendRuntime, {
          sessionId: parsed.data.sessionId,
          expectedRevision: parsed.data.expectedRevision,
          allowDirty: false,
          output: stagingOutput,
          targetProjectType: resolvedProjectType,
          compressed: resolved.compressed,
          fileExtension: resolved.fileExtension,
          packages: selectedPackages,
          atlas: resolved.atlas,
          plugins: [BINARY_INTEGER_SANITIZE_PLUGIN],
          allowProjectPlugins: false,
          codeGeneration: false,
        })
        if (!published.ok) {
          return { ok: false, error: { code: "export_failed", message: published.error.message } }
        }
        publishedFiles = published.data.files
      } else {
        const fairyPath = await resolveFairyPath(projectRoot)
        const document = await new NodeIO().readProject(fairyPath)
        exportDocument = document
        resolvedProjectType = targetToProjectType(parsed.data.targetType, document.getRoot().getProjectType())
        document.getRoot().setProjectType(resolvedProjectType)
        const resolved = resolvePublishOptions(document, { targetProjectType: resolvedProjectType })

        const allPackageNames = resolved.packages && resolved.packages.length > 0
          ? resolved.packages
          : document.getRoot().listPackages().map((pkg) => pkg.getName())
        const requestedNames = parsed.data.packageNames?.length ? new Set(parsed.data.packageNames) : null
        selectedPackages = requestedNames
          ? allPackageNames.filter((pkgName) => requestedNames.has(pkgName))
          : allPackageNames
        if (selectedPackages.length === 0) {
          return { ok: false, error: { code: "export_no_matching_packages", message: "未匹配到可导出的 FairyGUI 包。" } }
        }

        const result = await publishNode({
          document,
          output: stagingOutput,
          compressed: resolved.compressed,
          fileExtension: resolved.fileExtension,
          packages: selectedPackages,
          assetsPath: path.join(path.dirname(fairyPath), "assets"),
          atlas: resolved.atlas,
          plugins: [BINARY_INTEGER_SANITIZE_PLUGIN],
          codeGeneration: false,
        })
        publishedFiles = result.files
      }

      // Optional client binding code generation staged strictly inside stagingCodeOutput.
      let codeEmitterId: string | undefined
      const stagedCodeFiles: Array<{ absolutePath: string; relativePath: string; size: number }> = []
      if (wantsCodegen && resolvedCodeOutputDir) {
        const existingSettings = exportDocument.getRoot().getSettings()
        const existingCodegen = existingSettings.publish?.codeGeneration
        const existingCodeType = existingCodegen?.codeType?.trim() ?? ""
        const matchedEmitter = resolveCodegenEmitter(resolvedProjectType, existingCodeType)
          ?? resolveCodegenEmitter(resolvedProjectType, "")
        if (!matchedEmitter) {
          return {
            ok: false,
            error: {
              code: "export_codegen_unsupported_target",
              message: "当前目标引擎暂不支持内置客户端绑定代码生成（支持 Unity C#、LayaBox / Cocos Creator / Three.js / Egret TypeScript、Cocos2d-x / Unreal C++）。",
            },
          }
        }
        codeEmitterId = matchedEmitter.id
        const effectiveCodeType = resolveCodegenEmitter(resolvedProjectType, existingCodeType) ? existingCodeType : ""
        exportDocument.getRoot().setSettings({
          ...existingSettings,
          publish: {
            ...(existingSettings.publish ?? {}),
            codeGeneration: {
              ...(existingCodegen ?? {}),
              allowGenCode: true,
              codePath: stagingCodeOutput,
              codeType: effectiveCodeType,
              ...(trimmedCodeNamespace ? { packageName: trimmedCodeNamespace } : {}),
              ...(parsed.data.codeIgnoreNoname !== undefined ? { ignoreNoname: parsed.data.codeIgnoreNoname } : {}),
              ...(parsed.data.codeGetMemberByName !== undefined ? { getMemberByName: parsed.data.codeGetMemberByName } : {}),
            },
          },
        })
        const selectedPkgSet = new Set(selectedPackages)
        const selectedPkgObjects = exportDocument.getRoot().listPackages().filter((pkg) => selectedPkgSet.has(pkg.getName()))
        for (const pkg of selectedPkgObjects) {
          pkg.setGenCode(true)
          pkg.setCodePath("")
        }
        await mkdir(stagingCodeOutput, { recursive: true })
        const stagedCodeMap = new Map<string, number>()
        const assertInStagingCode = (targetPath: string) => {
          const abs = path.resolve(targetPath)
          if (!isContained(stagingCodeOutput, abs)) {
            throw new Error(`export_code_output_outside_staging:${abs}`)
          }
          return abs
        }
        const codeFs: PublishFileSystem = {
          async readFileRaw(filePath) {
            const abs = assertInStagingCode(filePath)
            const data = await readFile(abs)
            return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          },
          async writeFileRaw(filePath, data) {
            const abs = assertInStagingCode(filePath)
            await mkdir(path.dirname(abs), { recursive: true })
            await writeFile(abs, data)
            stagedCodeMap.set(abs, data.byteLength)
          },
          async mkdir(dirPath) {
            const abs = assertInStagingCode(dirPath)
            await mkdir(abs, { recursive: true })
          },
          async readdir(dirPath) {
            const abs = assertInStagingCode(dirPath)
            return await readdir(abs)
          },
          async deleteFile(filePath) {
            const abs = assertInStagingCode(filePath)
            await rm(abs, { force: true })
            stagedCodeMap.delete(abs)
          },
          join(...segments) {
            return path.join(...segments)
          },
        }
        await publishCodeGeneration(exportDocument, {
          basePath: projectRoot,
          fs: codeFs,
          packages: selectedPkgObjects,
          projectType: resolvedProjectType,
          plugins: [],
        })
        for (const [absolutePath, size] of stagedCodeMap.entries()) {
          const relativePath = path.relative(stagingCodeOutput, absolutePath)
          if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
            return { ok: false, error: { code: "export_code_output_outside_staging", message: "绑定代码输出越出暂存目录，已中止导出。" } }
          }
          stagedCodeFiles.push({ absolutePath, relativePath, size })
        }
        stagedCodeFiles.sort((left, right) => left.relativePath.localeCompare(right.relativePath))
      }

      // Ensure every emitted file lies strictly inside stagingOutput before touching outputDir.
      const stagedFiles: Array<{ absolutePath: string; relativePath: string; size: number }> = []
      for (const file of publishedFiles) {
        const absolutePath = path.resolve(file.path)
        const relativePath = path.relative(stagingOutput, absolutePath)
        if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
          return { ok: false, error: { code: "export_output_outside_staging", message: "发布输出越出暂存目录，已中止导出。" } }
        }
        stagedFiles.push({ absolutePath, relativePath, size: file.size })
      }

      // Verify the session was not modified while publishing.
      const after = this.runtime.getSession({ sessionId: parsed.data.sessionId })
      if (!after.ok || after.data.revision !== parsed.data.expectedRevision || after.data.dirty) {
        return { ok: false, error: { code: "export_session_changed", message: "导出过程中工程发生了变化，已取消写入目标目录。" } }
      }

      const atomicCopyInto = async (
        targetRoot: string,
        entries: Array<{ absolutePath: string; relativePath: string; size: number }>,
      ): Promise<GameExportFileSummary[] | null> => {
        const copied: GameExportFileSummary[] = []
        for (const file of entries) {
          const targetFile = path.resolve(targetRoot, file.relativePath)
          if (!isContained(targetRoot, targetFile)) return null
          await mkdir(path.dirname(targetFile), { recursive: true })
          const existed = await stat(targetFile).then(() => true, () => false)
          const tempTarget = path.join(path.dirname(targetFile), `.${path.basename(targetFile)}.${randomUUID()}.tmp`)
          try {
            await copyFile(file.absolutePath, tempTarget)
            await rename(tempTarget, targetFile)
          } finally {
            await rm(tempTarget, { force: true }).catch(() => undefined)
          }
          copied.push({
            relativePath: file.relativePath.replaceAll("\\", "/"),
            size: file.size,
            replaced: existed,
          })
        }
        return copied
      }

      // Copy ONLY emitted files via per-file atomic replace; never remove existing files (protects Unity .meta).
      const exportedFiles = await atomicCopyInto(outputDir, stagedFiles)
      if (!exportedFiles) {
        return { ok: false, error: { code: "export_target_escape", message: "目标文件路径非法，已中止导出。" } }
      }

      let exportedCodeFiles: GameExportFileSummary[] | undefined
      if (wantsCodegen && resolvedCodeOutputDir) {
        const copiedCode = await atomicCopyInto(resolvedCodeOutputDir, stagedCodeFiles)
        if (!copiedCode) {
          return { ok: false, error: { code: "export_code_target_escape", message: "绑定代码目标路径非法，已中止导出。" } }
        }
        exportedCodeFiles = copiedCode
      }

      return {
        ok: true,
        outputDir,
        targetType: parsed.data.targetType,
        resolvedProjectType,
        exportedPackages: selectedPackages,
        files: exportedFiles,
        ...(wantsCodegen && resolvedCodeOutputDir ? {
          codeOutputDir: resolvedCodeOutputDir,
          codeEmitterId,
          codeFiles: exportedCodeFiles ?? [],
        } : {}),
      }
    } catch (error) {
      return { ok: false, error: { code: "export_failed", message: error instanceof Error ? error.message : String(error) } }
    } finally {
      this.exporting = false
      await rm(staging, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined)
    }
  }
}
