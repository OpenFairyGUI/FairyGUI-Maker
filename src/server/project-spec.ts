import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import { z } from "zod"

export const projectUiSpecSchema = z.object({
  projectPath: z.string().min(1).max(4_096),
  updatedAt: z.string(),
  enabled: z.boolean().default(true),
  commonPackages: z.array(z.string().max(128)).max(24).default([]),
  componentTemplates: z.string().max(6_000).default(""),
  paletteAndTypography: z.string().max(6_000).default(""),
  layoutRules: z.string().max(6_000).default(""),
  forbiddenPatterns: z.string().max(6_000).default(""),
  extraNotes: z.string().max(6_000).default(""),
})

export type ProjectUiSpec = z.infer<typeof projectUiSpecSchema>

export type SaveProjectUiSpecInput = Omit<ProjectUiSpec, "updatedAt">

function projectHash(projectPath: string) {
  const normalized = process.platform === "win32" ? path.resolve(projectPath).toLowerCase() : path.resolve(projectPath)
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16)
}

export function createEmptyProjectUiSpec(projectPath: string): ProjectUiSpec {
  return {
    projectPath: path.resolve(projectPath),
    updatedAt: "",
    enabled: true,
    commonPackages: [],
    componentTemplates: "",
    paletteAndTypography: "",
    layoutRules: "",
    forbiddenPatterns: "",
    extraNotes: "",
  }
}

export function hasProjectUiSpecContent(spec: ProjectUiSpec | null | undefined): boolean {
  if (!spec || !spec.enabled) return false
  return spec.commonPackages.length > 0
    || Boolean(spec.componentTemplates.trim())
    || Boolean(spec.paletteAndTypography.trim())
    || Boolean(spec.layoutRules.trim())
    || Boolean(spec.forbiddenPatterns.trim())
    || Boolean(spec.extraNotes.trim())
}

export function formatProjectUiSpecForPrompt(spec: ProjectUiSpec | null | undefined): string {
  if (!spec || !hasProjectUiSpecContent(spec)) return ""
  const lines: string[] = [
    "## 工程 UI 规范卡（项目设计规范，所有新建与改版必须优先遵守）",
  ]
  if (spec.commonPackages.length > 0) {
    lines.push(`- 推荐优先复用的通用包：${spec.commonPackages.join("、")}`)
  }
  if (spec.componentTemplates.trim()) {
    lines.push(`### 通用组件与模板清单\n${spec.componentTemplates.trim()}`)
  }
  if (spec.paletteAndTypography.trim()) {
    lines.push(`### 色板与字号规范\n${spec.paletteAndTypography.trim()}`)
  }
  if (spec.layoutRules.trim()) {
    lines.push(`### 分辨率、自适应 Relations 与安全区规范\n${spec.layoutRules.trim()}`)
  }
  if (spec.forbiddenPatterns.trim()) {
    lines.push(`### 禁用规则（严禁违反）\n${spec.forbiddenPatterns.trim()}`)
  }
  if (spec.extraNotes.trim()) {
    lines.push(`### 补充约定\n${spec.extraNotes.trim()}`)
  }
  return lines.join("\n\n")
}

export class ProjectSpecService {
  private readonly specRoot: string

  constructor(dataDir: string) {
    this.specRoot = path.join(dataDir, "project-specs")
  }

  private specFile(projectPath: string) {
    return path.join(this.specRoot, `${projectHash(projectPath)}.json`)
  }

  async getSpec(projectPath: string): Promise<ProjectUiSpec> {
    try {
      const raw = JSON.parse(await readFile(this.specFile(projectPath), "utf-8"))
      const parsed = projectUiSpecSchema.safeParse(raw)
      if (parsed.success) return parsed.data
    } catch {
      // No saved spec yet.
    }
    return createEmptyProjectUiSpec(projectPath)
  }

  async saveSpec(input: SaveProjectUiSpecInput): Promise<ProjectUiSpec> {
    const spec = projectUiSpecSchema.parse({
      ...input,
      projectPath: path.resolve(input.projectPath),
      commonPackages: input.commonPackages.map((item) => item.trim()).filter(Boolean),
      updatedAt: new Date().toISOString(),
    })
    await mkdir(this.specRoot, { recursive: true })
    const target = this.specFile(spec.projectPath)
    const temp = `${target}.${randomUUID()}.tmp`
    await writeFile(temp, `${JSON.stringify(spec, null, 2)}\n`, "utf-8")
    await rename(temp, target)
    return spec
  }

  async generateDraftFromSession(runtime: OpenFairyGuiBackendRuntime, sessionId: string, projectPath: string): Promise<ProjectUiSpec> {
    const existing = await this.getSpec(projectPath)
    const state = runtime.readSessionState({ sessionId })
    if (!state.ok) return existing

    const commonPackages: string[] = []
    const templateLines: string[] = []
    const colorCounts = new Map<string, number>()
    const fontSizeCounts = new Map<number, number>()
    const sizeCounts = new Map<string, number>()

    for (const pkg of state.data.project.packages) {
      const exportedComponents = pkg.resources.filter((res) => res.kind === "component" && res.exported)
      if (/^(common|basic|basics|shared|base|public|ui)$/i.test(pkg.name) || exportedComponents.length >= 3) {
        commonPackages.push(pkg.name)
      }
      for (const res of pkg.resources) {
        if (res.kind !== "component") continue
        const comp = res.component
        if (comp.size.width >= 600 && comp.size.height >= 400) {
          const sizeKey = `${comp.size.width}×${comp.size.height}`
          sizeCounts.set(sizeKey, (sizeCounts.get(sizeKey) ?? 0) + 1)
        }
        if (res.exported && templateLines.length < 18) {
          const ext = comp.properties.extensionType ? ` (${comp.properties.extensionType})` : ""
          templateLines.push(`- ${pkg.name}/${res.name}${ext} · ${comp.size.width}×${comp.size.height} [pkg=${pkg.id}, res=${res.id}]`)
        }
        for (const node of comp.displayList) {
          if (node.kind === "text" || node.kind === "richText" || node.kind === "textInput") {
            const color = String(node.color ?? "").toLowerCase()
            if (/^#[0-9a-f]{6}$/i.test(color)) colorCounts.set(color, (colorCounts.get(color) ?? 0) + 1)
            if (typeof node.fontSize === "number" && node.fontSize > 0) {
              fontSizeCounts.set(node.fontSize, (fontSizeCounts.get(node.fontSize) ?? 0) + 1)
            }
          }
        }
      }
    }

    const topColors = [...colorCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([c]) => c)
    const topFonts = [...fontSizeCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([s]) => `${s}px`)
    const topSizes = [...sizeCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([s]) => s)

    const paletteParts: string[] = []
    if (topColors.length > 0) paletteParts.push(`常用文字色板：${topColors.join(" / ")}`)
    if (topFonts.length > 0) paletteParts.push(`常用字号层级：${topFonts.join(" / ")}`)

    const layoutParts: string[] = []
    if (topSizes.length > 0) layoutParts.push(`主要画布参考尺寸：${topSizes.join("、")}`)
    layoutParts.push("全屏底板与弹窗遮罩需配置 Relations 居中或拉伸，按钮/标题避免定死单行窄框导致多语言溢出。")

    return {
      ...existing,
      projectPath: path.resolve(projectPath),
      enabled: true,
      commonPackages: commonPackages.length > 0 ? commonPackages : state.data.project.packages.slice(0, 2).map((p) => p.name),
      componentTemplates: templateLines.join("\n") || existing.componentTemplates,
      paletteAndTypography: paletteParts.join("\n") || existing.paletteAndTypography,
      layoutRules: layoutParts.join("\n") || existing.layoutRules,
      forbiddenPatterns: existing.forbiddenPatterns || "- 禁止在已有通用按钮/弹窗模板时重新手拼纯色方块替代\n- 禁止凭组件显示名称臆造 resourceId/packageId\n- 禁止忽略文本多语言与大数值溢出空间",
    }
  }
}
