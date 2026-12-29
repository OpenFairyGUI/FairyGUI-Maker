import {
  lintUamProject,
  parseURL,
  RelationType,
  type UamComponentResource,
  type UamDisplayNode,
  type UamFontResource,
  type UamImageResource,
  type UamPackage,
  type UamProject,
  type UamRelation,
} from "@openfairygui/core"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"

export type CraftLintSeverity = "error" | "warning" | "info"
export type CraftLintCategory = "pivot" | "relations" | "interaction" | "layout" | "typography" | "media"

export type CraftLintIssue = {
  ruleId: string
  severity: CraftLintSeverity
  category: CraftLintCategory
  packageId: string
  packageName: string
  componentId: string
  componentName: string
  nodeId?: string
  nodeName?: string
  message: string
  suggestion: string
}

export type CraftLintSummary = {
  score: number
  checkedComponents: number
  checkedNodes: number
  totalIssues: number
  errorCount: number
  warningCount: number
  infoCount: number
  byCategory: Record<CraftLintCategory, number>
}

export type CraftLintReport = {
  ok: true
  sessionId?: string
  revision?: number
  scope: { packageId?: string; componentId?: string }
  summary: CraftLintSummary
  issues: CraftLintIssue[]
  truncated: boolean
  suggestedFixPrompt: string
}

export type CraftLintError = {
  ok: false
  code: string
  message: string
}

export type CraftLintResult = CraftLintReport | CraftLintError

export type CraftLintOptions = {
  packageId?: string
  componentId?: string
  maxIssues?: number
}

const DEFAULT_MAX_ISSUES = 120
const TOUCH_TARGET_MIN = 44
const SHARED_PACKAGE_NAME_RE = /^(?:common|shared|basic|basics|base|public|global|ui[_-]?common|comm)$/i
const COMMON_PACKAGE_RGBA_WARN_BYTES = 16 * 1024 * 1024

function isCenteredPivot(pivot?: { x: number; y: number } | null): boolean {
  if (!pivot) return false
  return Math.abs(pivot.x - 0.5) < 0.01 && Math.abs(pivot.y - 0.5) < 0.01
}

function hasExplicitPivot(pivot?: { x: number; y: number } | null, pivotAsAnchor?: boolean): boolean {
  if (!pivot) return Boolean(pivotAsAnchor)
  return pivot.x !== 0 || pivot.y !== 0 || Boolean(pivotAsAnchor)
}

function hasRelationType(relations: readonly UamRelation[], targetNodeId: string, types: readonly number[]): boolean {
  return relations.some((rel) => rel.targetNodeId === targetNodeId && types.includes(rel.type))
}

function hasParentWidthStretch(relations: readonly UamRelation[]): boolean {
  return hasRelationType(relations, "", [
    RelationType.Size,
    RelationType.Width,
    RelationType.RightExt_Right,
    RelationType.LeftExt_Left,
  ])
}

function hasParentHeightStretch(relations: readonly UamRelation[]): boolean {
  return hasRelationType(relations, "", [
    RelationType.Size,
    RelationType.Height,
    RelationType.BottomExt_Bottom,
    RelationType.TopExt_Top,
  ])
}

function parseColorAlpha(color: string | undefined): { alpha: number; luminance: number } | null {
  if (!color) return null
  const hex = color.trim().replace(/^#/, "")
  if (hex.length === 8) {
    const a = parseInt(hex.slice(0, 2), 16) / 255
    const r = parseInt(hex.slice(2, 4), 16)
    const g = parseInt(hex.slice(4, 6), 16)
    const b = parseInt(hex.slice(6, 8), 16)
    if ([a, r, g, b].some(Number.isNaN)) return null
    return { alpha: a, luminance: (0.299 * r + 0.587 * g + 0.114 * b) / 255 }
  }
  if (hex.length === 6) {
    const r = parseInt(hex.slice(0, 2), 16)
    const g = parseInt(hex.slice(2, 4), 16)
    const b = parseInt(hex.slice(4, 6), 16)
    if ([r, g, b].some(Number.isNaN)) return null
    return { alpha: 1, luminance: (0.299 * r + 0.587 * g + 0.114 * b) / 255 }
  }
  return null
}

function estimateTextPixelWidth(text: string, fontSize: number): number {
  const clean = text.replace(/\[\/?[a-z]+(?:=[^\]]*)?\]/gi, "")
  let units = 0
  for (const ch of clean) {
    if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef]/.test(ch)) units += 1.0
    else if (/[A-ZWM]/.test(ch)) units += 0.68
    else if (/[il1.,:;!|'\s]/.test(ch)) units += 0.34
    else units += 0.56
  }
  return units * Math.max(8, fontSize)
}

function detectRelationCycles(component: UamComponentResource["component"]): string[][] {
  const edges = new Map<string, Set<string>>()
  const addEdge = (from: string, to: string) => {
    let set = edges.get(from)
    if (!set) {
      set = new Set<string>()
      edges.set(from, set)
    }
    set.add(to)
  }
  for (const rel of component.relations ?? []) {
    if (rel.targetNodeId) addEdge("__self__", rel.targetNodeId)
  }
  for (const node of component.displayList) {
    for (const rel of node.relations) {
      addEdge(node.id, rel.targetNodeId || "__self__")
    }
  }
  const visited = new Set<string>()
  const onStack = new Set<string>()
  const cycles: string[][] = []
  const stack: string[] = []
  const dfs = (cur: string) => {
    visited.add(cur)
    onStack.add(cur)
    stack.push(cur)
    for (const next of edges.get(cur) ?? []) {
      if (!visited.has(next)) {
        dfs(next)
      } else if (onStack.has(next)) {
        const idx = stack.indexOf(next)
        if (idx >= 0) cycles.push([...stack.slice(idx), next])
      }
    }
    stack.pop()
    onStack.delete(cur)
  }
  for (const key of edges.keys()) {
    if (!visited.has(key)) dfs(key)
  }
  return cycles
}

function findComponentResource(
  packagesById: Map<string, UamPackage>,
  ownerPkgId: string,
  refPkgId: string | undefined,
  resourceId: string,
): UamComponentResource | null {
  const pkg = packagesById.get(refPkgId || ownerPkgId)
  const found = pkg?.resources.find((r): r is UamComponentResource => r.kind === "component" && r.id === resourceId)
  return found ?? null
}

function findImageResource(
  packagesById: Map<string, UamPackage>,
  ownerPkgId: string,
  refPkgId: string | undefined,
  resourceId: string,
): UamImageResource | null {
  const pkg = packagesById.get(refPkgId || ownerPkgId)
  const found = pkg?.resources.find((r): r is UamImageResource => r.kind === "image" && r.id === resourceId)
  return found ?? null
}

function findFontResourceByUrl(
  packagesById: Map<string, UamPackage>,
  packagesByName: Map<string, UamPackage>,
  fontUrl: string | undefined,
): { pkg: UamPackage; font: UamFontResource } | null {
  const raw = fontUrl?.trim()
  if (!raw || !raw.startsWith("ui://")) return null
  const body = raw.slice(5)
  const slashIdx = body.indexOf("/")
  if (slashIdx > 0) {
    const pkgKey = body.slice(0, slashIdx)
    const resName = body.slice(slashIdx + 1)
    const pkg = packagesByName.get(pkgKey) ?? packagesById.get(pkgKey)
    if (!pkg) return null
    const font = pkg.resources.find(
      (r): r is UamFontResource =>
        r.kind === "font" && (r.name === resName || r.fileName === resName || r.id === resName),
    )
    return font ? { pkg, font } : null
  }
  const parsed = parseURL(raw)
  if (!parsed) return null
  const pkg = packagesById.get(parsed.packageId)
  if (!pkg) return null
  const font = pkg.resources.find((r): r is UamFontResource => r.kind === "font" && r.id === parsed.resourceId)
  return font ? { pkg, font } : null
}

export function buildCraftLintFixPrompt(issues: readonly CraftLintIssue[], scopeLabel: string): string {
  if (issues.length === 0) return ""
  const grouped = issues.slice(0, 14)
  const lines = grouped.map((issue, idx) => {
    const loc = `${issue.packageName}/${issue.componentName}${issue.nodeName ? ` → ${issue.nodeName} (${issue.nodeId})` : ""}`
    return `${idx + 1}. [${issue.severity.toUpperCase()} · ${issue.ruleId}] ${loc}：${issue.message} → 建议：${issue.suggestion}`
  })
  return [
    `请根据以下 UI 工艺体检结果，修复「${scopeLabel}」中的 FairyGUI 细节问题（保持原有视觉风格和稳定 ID，改完后刷新画布复检）：`,
    ...lines,
    ...(issues.length > grouped.length ? [`（其余还有 ${issues.length - grouped.length} 项同类问题，可顺手一并排查）`] : []),
  ].join("\n")
}

export function lintUamProjectCraft(project: UamProject, options: CraftLintOptions = {}): CraftLintReport {
  const maxIssues = Math.max(1, Math.min(500, options.maxIssues ?? DEFAULT_MAX_ISSUES))
  const packagesById = new Map(project.packages.map((pkg) => [pkg.id, pkg]))
  const packagesByName = new Map(project.packages.map((pkg) => [pkg.name, pkg]))
  const issues: CraftLintIssue[] = []
  const reportedFontKeys = new Set<string>()
  let checkedComponents = 0
  let checkedNodes = 0

  const pushIssue = (issue: CraftLintIssue) => {
    issues.push(issue)
  }

  const checkFontAtlasDisableTrim = (
    fontPkg: UamPackage,
    fontRes: UamFontResource,
    context?: { pkg: UamPackage; comp: UamComponentResource; node: UamDisplayNode },
  ) => {
    const textureId = fontRes.font?.textureId?.trim()
    if (!textureId) return
    const key = `${fontPkg.id}/${fontRes.id}`
    if (reportedFontKeys.has(key)) return
    const atlasImg = findImageResource(packagesById, fontPkg.id, undefined, textureId)
    if (!atlasImg || atlasImg.image?.disableTrim === true) return
    reportedFontKeys.add(key)
    const targetPkg = context?.pkg ?? fontPkg
    const targetCompId = context?.comp.id ?? fontRes.id
    const targetCompName = context?.comp.name ?? fontRes.name
    pushIssue({
      ruleId: "bitmap-font-atlas-trim-enabled",
      severity: "warning",
      category: "typography",
      packageId: targetPkg.id,
      packageName: targetPkg.name,
      componentId: targetCompId,
      componentName: targetCompName,
      nodeId: context?.node.id ?? atlasImg.id,
      nodeName: context ? (context.node.name || context.node.id) : atlasImg.name,
      message: `位图字体「${fontPkg.name}/${fontRes.name}」的图集资源「${atlasImg.name}」（${atlasImg.id}）未开启 disableTrim，在 Publish.json 开启 trimImage: true 发布时会裁去外圈透明边并引入偏移，导致标准 FairyGUI 运行时切掉字形顶部或左侧。`,
      suggestion: `为图集资源 ${fontPkg.name}/${atlasImg.id} 设置 setImageResourceProps({ disableTrim: true })，或通过 build_bitmap_font / import_bitmap_font 重新导入以自动写入 disableTrim: true 并零外边打包。`,
    })
  }

  for (const pkg of project.packages) {
    if (options.packageId && pkg.id !== options.packageId) continue
    if (!options.componentId) {
      let pkgRgbaBytes = 0
      const oversizedImages: string[] = []
      for (const res of pkg.resources) {
        if (res.kind === "font") checkFontAtlasDisableTrim(pkg, res)
        if (res.kind === "image") {
          const w = res.dimensions?.width ?? 0
          const h = res.dimensions?.height ?? 0
          if (w > 0 && h > 0) {
            pkgRgbaBytes += w * h * 4
            if (Math.max(w, h) >= 1024) oversizedImages.push(`${res.name}(${w}×${h})`)
          }
        }
      }
      if (
        SHARED_PACKAGE_NAME_RE.test(pkg.name.trim())
        && (pkgRgbaBytes > COMMON_PACKAGE_RGBA_WARN_BYTES || oversizedImages.length >= 2)
      ) {
        const mb = (pkgRgbaBytes / (1024 * 1024)).toFixed(1)
        pushIssue({
          ruleId: "common-package-oversized-atlas",
          severity: "warning",
          category: "media",
          packageId: pkg.id,
          packageName: pkg.name,
          componentId: pkg.id,
          componentName: pkg.name,
          message: `常驻通用包「${pkg.name}」图片解码显存约 ${mb} MB RGBA${oversizedImages.length ? `，且包含大尺寸图像：${oversizedImages.slice(0, 4).join("、")}${oversizedImages.length > 4 ? " 等" : ""}` : ""}，会显著拖慢首屏加载并拆分多张大图集。`,
          suggestion: "用 slice_sprite_sheet_assets 将网格图标表切为独立小散图（如 128×128），并将场景大图/立绘移出常驻 Common 包按业务分包加载。",
        })
      }
    }
    for (const res of pkg.resources) {
      if (res.kind !== "component") continue
      if (options.componentId && res.id !== options.componentId) continue
      checkedComponents += 1
      if (/\.xml$/i.test(res.name)) {
        const cleanedName = res.name.replace(/(?:\.xml)+$/i, "") || res.name
        pushIssue({
          ruleId: "component-name-trailing-xml",
          severity: "error",
          category: "layout",
          packageId: pkg.id,
          packageName: pkg.name,
          componentId: res.id,
          componentName: res.name,
          message: `组件逻辑名「${res.name}」包含多余的 .xml 后缀，保存时会落盘为「${res.name}.xml」并污染导出的组件名称。`,
          suggestion: `使用 renameResource 将该组件重命名为「${cleanedName}」（FairyGUI 组件逻辑名不应携带 .xml 后缀，保存时会自动补齐 .xml）。`,
        })
      }
      const comp = res.component
      const compW = Math.max(1, comp.size.width)
      const compH = Math.max(1, comp.size.height)
      const extType = (comp.properties.extensionType || "").trim()
      const extLower = extType.toLowerCase()
      const isButtonComp = extLower === "button"
      const isSliderComp = extLower === "slider"
      const isReusableControl = ["button", "label", "progressbar", "slider", "combobox"].includes(extLower)
      const isScreenOrPanel = compW >= 600 && compH >= 400
      const nodeById = new Map(comp.displayList.map((n) => [n.id, n]))

      // Track nodes targeted by Scale (2) or Rotation (5) transitions
      const scaleOrRotateTargets = new Map<string, Set<string>>()
      for (const transition of comp.transitions) {
        for (const item of transition.items) {
          if (item.targetNodeId && (item.actionType === 2 || item.actionType === 5)) {
            let names = scaleOrRotateTargets.get(item.targetNodeId)
            if (!names) {
              names = new Set<string>()
              scaleOrRotateTargets.set(item.targetNodeId, names)
            }
            names.add(transition.name)
          }
        }
      }

      // 1. Button component-level pivot, buttonMode & downEffect craft checks
      if (isButtonComp) {
        const downEffect = comp.properties.downEffect ?? 0
        const downEffectValue = comp.properties.downEffectValue ?? 0.8
        const buttonMode = comp.properties.buttonMode ?? 0
        const hasButtonCtrl = comp.controllers.some((c) => c.name === "button")
        const hasButtonGear = comp.displayList.some((n) => n.gears.some((g) => g.controllerName === "button"))
        if ((buttonMode === 1 || buttonMode === 2) && !hasButtonGear) {
          const modeLabel = buttonMode === 2 ? "Radio" : "Check"
          pushIssue({
            ruleId: "radio-button-missing-selected-visual",
            severity: "warning",
            category: "interaction",
            packageId: pkg.id,
            packageName: pkg.name,
            componentId: res.id,
            componentName: res.name,
            message: `按钮组件「${res.name}」设为 mode="${modeLabel}"，但没有任何节点绑定 button 控制器的状态 Gear，选中与未选中外观完全一致（或普通动作按钮误设为了 ${modeLabel}）。`,
            suggestion: "普通点击按钮请保持默认 mode=\"Common\"(0)；若是 Tab/复选框，请为 button 控制器的 down(1)/selectedOver(3) 页补充换底图、高亮框或文字变色 Gear，切勿仅靠外部细线示意。",
          })
        }
        if (downEffect === 2) {
          if (!isCenteredPivot(comp.properties.pivot)) {
            pushIssue({
              ruleId: "button-scale-missing-center-pivot",
              severity: "warning",
              category: "pivot",
              packageId: pkg.id,
              packageName: pkg.name,
              componentId: res.id,
              componentName: res.name,
              message: `按钮组件开启了缩放按下反馈（downEffect=2），但组件自身轴心仍为 (${comp.properties.pivot.x}, ${comp.properties.pivot.y}) 而非中心 (0.5, 0.5)。`,
              suggestion: "建议显式设置组件 pivot: { x: 0.5, y: 0.5 }, pivotAsAnchor: false，确保编辑器、Viewer、Player 与动效轴心一致且不偏移布局坐标。",
            })
          }
          if (downEffectValue > 0 && downEffectValue < 0.85) {
            pushIssue({
              ruleId: "button-down-effect-too-harsh",
              severity: "info",
              category: "interaction",
              packageId: pkg.id,
              packageName: pkg.name,
              componentId: res.id,
              componentName: res.name,
              message: `按钮按下缩放系数 downEffectValue=${downEffectValue} 偏大（缩小超过 15%），游戏点击手感易显突兀。`,
              suggestion: "推荐将 downEffectValue 调整为 0.94–0.96，获得更克制、细腻的按压回弹手感。",
            })
          }
        } else if (downEffect === 0) {
          if (!hasButtonCtrl || !hasButtonGear) {
            pushIssue({
              ruleId: "button-missing-down-feedback",
              severity: "info",
              category: "interaction",
              packageId: pkg.id,
              packageName: pkg.name,
              componentId: res.id,
              componentName: res.name,
              message: "按钮组件未配置 downEffect 按下反馈，且缺少绑定 button 控制器的状态 Gear，点击时缺乏视觉回馈。",
              suggestion: "建议设置 downEffect: 2、downEffectValue: 0.95 并配合 pivot: { x: 0.5, y: 0.5 }, pivotAsAnchor: false（或为 button 控制器补充 down 页状态变化）。",
            })
          }
        }
      }

      // 1b. Slider grip must bind Relation to bar/bar_v (never only parent "")
      if (isSliderComp) {
        const gripNode = comp.displayList.find((n) => n.name === "grip")
        const barIds = new Set(comp.displayList.filter((n) => n.name === "bar" || n.name === "bar_v").map((n) => n.id))
        if (gripNode && barIds.size > 0) {
          const boundToBar = gripNode.relations.some((r) => Boolean(r.targetNodeId) && barIds.has(r.targetNodeId))
          if (!boundToBar) {
            pushIssue({
              ruleId: "slider-grip-missing-bar-relation",
              severity: "error",
              category: "interaction",
              packageId: pkg.id,
              packageName: pkg.name,
              componentId: res.id,
              componentName: res.name,
              nodeId: gripNode.id,
              nodeName: gripNode.name,
              message: `滑动条「${res.name}」的 grip 节点未绑定到 bar/bar_v 的 Relation（当前绑到了父容器或无关联），在发布后的原生 FairyGUI 运行时中滑块手柄会卡死在端头不随数值移动！`,
              suggestion: `将 grip 的位置关联改为指向进度条节点（例如 targetNodeId: "${[...barIds][0]}", type: Right_Right(6) 水平或 Bottom_Bottom(13) 垂直），并在发布后的 Player 中复检。`,
            })
          }
        }
      }

      // 1c. Mask anti-patterns: masked sprite-sheet crop wrappers & redundant mask on scrolling GList
      if (comp.properties.mask) {
        const hasCroppedSheetImage = comp.displayList.some((n) => {
          if (n.kind !== "image") return false
          const imgRes = findImageResource(packagesById, pkg.id, n.resource.packageId, n.resource.resourceId)
          const natMax = Math.max(imgRes?.dimensions?.width ?? 0, imgRes?.dimensions?.height ?? 0)
          const negativeOffset = n.position.x < -8 || n.position.y < -8
          const muchLargerThanComp = n.size.width >= compW * 1.8 || n.size.height >= compH * 1.8
          return natMax >= 512 && (negativeOffset || muchLargerThanComp)
        })
        if (hasCroppedSheetImage) {
          pushIssue({
            ruleId: "masked-spritesheet-component",
            severity: "warning",
            category: "media",
            packageId: pkg.id,
            packageName: pkg.name,
            componentId: res.id,
            componentName: res.name,
            message: `组件「${res.name}」通过 mask 遮罩 + 偏移裁切整张大雪碧图模拟单张图标：每个实例都会触发独立 Stencil 遮罩打断合批、无法直接用于 Button.icon/GearIcon 纹理绑定，且在发布后 Player 放大时会因遮罩离屏缓存出现锯齿马赛克。`,
            suggestion: "调用 slice_sprite_sheet_assets 将雪碧图直接切分为独立小尺寸 ImageResource，再用 ui:// URL 绑定到 GButton.icon / GLoader / GearIcon。",
          })
        }
        const scrollListNode = comp.displayList.find((n) => n.kind === "list" && n.overflow === 2)
        if (scrollListNode) {
          pushIssue({
            ruleId: "list-redundant-parent-mask",
            severity: "warning",
            category: "media",
            packageId: pkg.id,
            packageName: pkg.name,
            componentId: res.id,
            componentName: res.name,
            nodeId: scrollListNode.id,
            nodeName: scrollListNode.name || scrollListNode.id,
            message: `滚动列表「${scrollListNode.name || scrollListNode.id}」本身已开启 overflow=scroll 裁切，外层组件「${res.name}」再叠加 mask 属于冗余遮罩开销。`,
            suggestion: "移除外层组件的 mask 属性及对应遮罩图形，直接使用 GList 自身的 overflow=scroll 裁切区域。",
          })
        }
      }

      // 2. Component-level relation targets & cycle checks
      for (const rel of comp.relations ?? []) {
        if (rel.targetNodeId && !nodeById.has(rel.targetNodeId)) {
          pushIssue({
            ruleId: "relations-dangling-target",
            severity: "error",
            category: "relations",
            packageId: pkg.id,
            packageName: pkg.name,
            componentId: res.id,
            componentName: res.name,
            message: `组件自身的 Relation 指向了不存在的子节点 ID "${rel.targetNodeId}"。`,
            suggestion: "清理失效关联或改为实际存在的子节点 id。",
          })
        }
      }
      const cycles = detectRelationCycles(comp)
      for (const cycle of cycles) {
        pushIssue({
          ruleId: "relations-cycle",
          severity: "error",
          category: "relations",
          packageId: pkg.id,
          packageName: pkg.name,
          componentId: res.id,
          componentName: res.name,
          message: `检测到循环关联布局：${cycle.join(" → ")}，会导致运行时尺寸/位置抖动或死循环。`,
          suggestion: "确立单向依赖（例如由父容器驱动子节点，或由文本撑开父容器，不可双向互绑）。",
        })
      }

      let totalNodeRelations = (comp.relations ?? []).length
      let hasFullBleedSkin = false
      let nonTrivialScreenRelations = 0
      let hasRightOrBottomContent = false
      let staticCenterPivotCount = 0
      const siblingNameCounts = new Map<string, number>()
      const iconCapableEmptyButtons: Array<{ id: string; name: string; x: number; y: number; w: number; h: number }> = []
      const loaderNodesForPatternCheck: Array<{
        id: string
        name: string
        x: number
        y: number
        w: number
        h: number
        touchable: boolean
        displayControllers: string[]
      }> = []
      const spacePaddedTextNodes: string[] = []

      for (const node of comp.displayList) {
        checkedNodes += 1
        totalNodeRelations += node.relations.length
        const nodeLabel = node.name || node.id
        const nodeW = Math.max(0, node.size.width)
        const nodeH = Math.max(0, node.size.height)
        if (node.name && node.name.trim()) {
          siblingNameCounts.set(node.name, (siblingNameCounts.get(node.name) ?? 0) + 1)
        }

        // 3. Relations dangling targets & CSS Left+Right / Top+Bottom stretch trap
        for (const rel of node.relations) {
          if (rel.targetNodeId && !nodeById.has(rel.targetNodeId)) {
            pushIssue({
              ruleId: "relations-dangling-target",
              severity: "error",
              category: "relations",
              packageId: pkg.id,
              packageName: pkg.name,
              componentId: res.id,
              componentName: res.name,
              nodeId: node.id,
              nodeName: nodeLabel,
              message: `节点「${nodeLabel}」的 Relation 指向了不存在的兄弟节点 ID "${rel.targetNodeId}"。`,
              suggestion: "若意图关联父容器请设 targetNodeId: \"\"；若关联兄弟节点请填写其稳定 id 而非显示名称。",
            })
          }
        }

        const hasParentLeftAndRight = hasRelationType(node.relations, "", [RelationType.Left_Left])
          && hasRelationType(node.relations, "", [RelationType.Right_Right])
        if (hasParentLeftAndRight && !hasParentWidthStretch(node.relations)) {
          pushIssue({
            ruleId: "relations-css-stretch-trap",
            severity: "error",
            category: "relations",
            packageId: pkg.id,
            packageName: pkg.name,
            componentId: res.id,
            componentName: res.name,
            nodeId: node.id,
            nodeName: nodeLabel,
            message: `节点「${nodeLabel}」同时对父容器绑定了 Left_Left(0) 和 Right_Right(6)：在 FairyGUI 中这不会拉伸宽度，只会把节点向右平移！`,
            suggestion: "改用 Width(14)（或 Size(24) / RightExt_Right(19)）即可保持左右边距并随父容器宽度拉伸。",
          })
        }

        const hasParentTopAndBottom = hasRelationType(node.relations, "", [RelationType.Top_Top])
          && hasRelationType(node.relations, "", [RelationType.Bottom_Bottom])
        if (hasParentTopAndBottom && !hasParentHeightStretch(node.relations)) {
          pushIssue({
            ruleId: "relations-css-stretch-trap",
            severity: "error",
            category: "relations",
            packageId: pkg.id,
            packageName: pkg.name,
            componentId: res.id,
            componentName: res.name,
            nodeId: node.id,
            nodeName: nodeLabel,
            message: `节点「${nodeLabel}」同时对父容器绑定了 Top_Top(7) 和 Bottom_Bottom(13)：在 FairyGUI 中这不会拉伸高度，只会把节点向下平移！`,
            suggestion: "改用 Height(15)（或 Size(24) / BottomExt_Bottom(23)）即可保持上下边距并随父容器高度拉伸。",
          })
        }

        // 4. Center pivot checks for GearSize scaling or Scale/Rotation Transitions
        const hasScaleGear = node.gears.some(
          (g) => g.kind === "size" && (
            g.states.some((s) => Boolean(s.value && (s.value.scaleX !== 1 || s.value.scaleY !== 1)))
            || Boolean(g.defaultValue && (g.defaultValue.scaleX !== 1 || g.defaultValue.scaleY !== 1))
          ),
        )
        const animatedTransitions = scaleOrRotateTargets.get(node.id)
        if ((hasScaleGear || animatedTransitions) && !isCenteredPivot(node.pivot)) {
          const reason = animatedTransitions
            ? `Transition（${[...animatedTransitions].join(", ")}）对其进行缩放/旋转动效`
            : "GearSize 对其进行缩放切换"
          pushIssue({
            ruleId: "scaled-node-missing-center-pivot",
            severity: "error",
            category: "pivot",
            packageId: pkg.id,
            packageName: pkg.name,
            componentId: res.id,
            componentName: res.name,
            nodeId: node.id,
            nodeName: nodeLabel,
            message: `节点「${nodeLabel}」存在 ${reason}，但轴心仍为 (${node.pivot?.x ?? 0}, ${node.pivot?.y ?? 0})，运行时会以左上角偏心缩放/旋转。`,
            suggestion: "为该节点显式设置 pivot: { x: 0.5, y: 0.5 }, pivotAsAnchor: false。",
          })
        }

        const isStaticTransform = !hasScaleGear
          && !animatedTransitions
          && !node.pivotAsAnchor
          && Math.abs((node.rotation ?? 0)) < 0.01
          && Math.abs((node.scale?.x ?? 1) - 1) < 0.01
          && Math.abs((node.scale?.y ?? 1) - 1) < 0.01
        if (isStaticTransform && isCenteredPivot(node.pivot)) {
          staticCenterPivotCount += 1
        }

        // Track non-trivial screen relations (excluding full-bleed background/frame skins)
        const isFullBleedBgOrFrame = nodeW >= compW * 0.9 && nodeH >= compH * 0.9
        if (isScreenOrPanel && !isFullBleedBgOrFrame) {
          if (node.position.x + nodeW > compW * 0.62 || node.position.y + nodeH > compH * 0.68) {
            hasRightOrBottomContent = true
          }
          for (const rel of node.relations) {
            const isTrivialTopLeft = rel.targetNodeId === ""
              && !rel.usePercent
              && (rel.type === RelationType.Left_Left || rel.type === RelationType.Top_Top)
            if (!isTrivialTopLeft) nonTrivialScreenRelations += 1
          }
        }

        if (node.kind === "loader") {
          const displayControllers = node.gears
            .filter((g) => g.kind === "display")
            .map((g) => g.controllerName)
          loaderNodesForPatternCheck.push({
            id: node.id,
            name: nodeLabel,
            x: node.position.x,
            y: node.position.y,
            w: nodeW,
            h: nodeH,
            touchable: node.touchable,
            displayControllers,
          })
        }

        // 5. Button instance checks: pivot override & touch target size
        if (node.kind === "component" || node.kind === "button") {
          const refComp = node.kind === "component"
            ? findComponentResource(packagesById, pkg.id, node.resource.packageId, node.resource.resourceId)
            : (node.src ? findComponentResource(packagesById, pkg.id, node.packageId, node.src) : null)
          const refIsButton = node.kind === "button"
            || refComp?.component.properties.extensionType?.toLowerCase() === "button"
            || (node.kind === "component" && node.instanceProperties?.extensionType === "Button")

          if (refIsButton) {
            const refDownEffect = node.kind === "button"
              ? node.downEffect
              : (refComp?.component.properties.downEffect ?? 0)
            if (refDownEffect === 2 && hasExplicitPivot(node.pivot, node.pivotAsAnchor) && !isCenteredPivot(node.pivot)) {
              pushIssue({
                ruleId: "button-instance-pivot-override",
                severity: "warning",
                category: "pivot",
                packageId: pkg.id,
                packageName: pkg.name,
                componentId: res.id,
                componentName: res.name,
                nodeId: node.id,
                nodeName: nodeLabel,
                message: `按钮实例「${nodeLabel}」显式覆盖了非中心轴心 (${node.pivot?.x ?? 0}, ${node.pivot?.y ?? 0})，会覆盖按钮原生的中心点击缩放轴心。`,
                suggestion: "恢复实例轴心为默认 (0, 0) 或设为 (0.5, 0.5) 且 pivotAsAnchor: false。",
              })
            }
            const effW = nodeW || refComp?.component.size.width || 0
            const effH = nodeH || refComp?.component.size.height || 0
            if (effW > 0 && effH > 0 && (effW < TOUCH_TARGET_MIN || effH < TOUCH_TARGET_MIN)) {
              pushIssue({
                ruleId: "touch-target-too-small",
                severity: "warning",
                category: "interaction",
                packageId: pkg.id,
                packageName: pkg.name,
                componentId: res.id,
                componentName: res.name,
                nodeId: node.id,
                nodeName: nodeLabel,
                message: `可点击按钮「${nodeLabel}」热区尺寸仅 ${Math.round(effW)}×${Math.round(effH)}px（建议至少 ${TOUCH_TARGET_MIN}×${TOUCH_TARGET_MIN}px），移动端易误触。`,
                suggestion: "适当扩大按钮组件透明点击热区至 >= 44×44px，保持视觉图标居中。",
              })
            }
            const instanceIcon = node.kind === "component"
              && node.instanceProperties
              && "icon" in node.instanceProperties
              ? node.instanceProperties.icon
              : undefined
            if (
              node.kind === "component"
              && refComp?.component.displayList.some((child) => child.name === "icon")
              && !instanceIcon
            ) {
              iconCapableEmptyButtons.push({
                id: node.id,
                name: nodeLabel,
                x: node.position.x,
                y: node.position.y,
                w: effW,
                h: effH,
              })
            }
          }
        }

        // 6. Reusable component full-bleed skin missing Size relation
        const coversWidth = nodeW >= compW * 0.85
        const coversHeight = nodeH >= compH * 0.85
        if (isReusableControl && (node.kind === "image" || node.kind === "graph") && coversWidth && coversHeight) {
          hasFullBleedSkin = true
          if (!hasParentWidthStretch(node.relations) || !hasParentHeightStretch(node.relations)) {
            pushIssue({
              ruleId: "reusable-skin-missing-size-relation",
              severity: "warning",
              category: "relations",
              packageId: pkg.id,
              packageName: pkg.name,
              componentId: res.id,
              componentName: res.name,
              nodeId: node.id,
              nodeName: nodeLabel,
              message: `可复用控件「${res.name}」的铺满底板「${nodeLabel}」缺少对父容器的 Size(24)（或 Width+Height）关联，外部拉伸实例时底图不会跟随缩放。`,
              suggestion: "为该底板添加 { targetNodeId: \"\", type: 24, usePercent: false }（Size 关联）。",
            })
          }
        }

        // 7. Full-screen modal dimmer click-through / missing Size relation
        if (isScreenOrPanel && node.kind === "graph" && node.graphType === 1 && coversWidth && coversHeight) {
          const fill = parseColorAlpha(node.fillColor)
          const looksLikeModalDimmer = Boolean(fill && fill.luminance < 0.25 && ((fill.alpha > 0.15 && fill.alpha < 0.95) || (node.alpha > 0.15 && node.alpha < 0.95)))
            || /mask|dimmer|overlay|backdrop|shade/i.test(nodeLabel)
          if (looksLikeModalDimmer) {
            if (!node.touchable) {
              pushIssue({
                ruleId: "modal-dimmer-click-through",
                severity: "warning",
                category: "interaction",
                packageId: pkg.id,
                packageName: pkg.name,
                componentId: res.id,
                componentName: res.name,
                nodeId: node.id,
                nodeName: nodeLabel,
                message: `全屏弹窗遮罩「${nodeLabel}」当前 touchable=false，可能无法拦截穿透点击。`,
                suggestion: "将遮罩节点设为 touchable: true（并确保容器 opaque 策略正确）以阻断底层界面误点。",
              })
            }
            if (!hasParentWidthStretch(node.relations) || !hasParentHeightStretch(node.relations)) {
              pushIssue({
                ruleId: "modal-dimmer-missing-size-relation",
                severity: "warning",
                category: "relations",
                packageId: pkg.id,
                packageName: pkg.name,
                componentId: res.id,
                componentName: res.name,
                nodeId: node.id,
                nodeName: nodeLabel,
                message: `全屏遮罩「${nodeLabel}」缺少 Size(24) 全屏拉伸关联，在全面屏/宽屏上四周会露边。`,
                suggestion: "为遮罩添加 { targetNodeId: \"\", type: 24, usePercent: false }。",
              })
            }
          }
        }

        // 8. Non-uniform image stretch without 9-slice & full-bleed key-art stretch risk
        if (node.kind === "image" && nodeW >= 48 && nodeH >= 48) {
          const imgRes = findImageResource(packagesById, pkg.id, node.resource.packageId, node.resource.resourceId)
          const natW = imgRes?.dimensions?.width ?? 0
          const natH = imgRes?.dimensions?.height ?? 0
          if (imgRes && natW > 0 && natH > 0 && !imgRes.image.scale9Grid && imgRes.image.scaleOption !== 2) {
            const aspectRatioDiff = Math.abs((nodeW / nodeH) / (natW / natH) - 1)
            const scaledUp = nodeW > natW * 1.15 || nodeH > natH * 1.15
            if (aspectRatioDiff > 0.28 && scaledUp) {
              pushIssue({
                ruleId: "non-uniform-stretch-without-scale9",
                severity: "warning",
                category: "media",
                packageId: pkg.id,
                packageName: pkg.name,
                componentId: res.id,
                componentName: res.name,
                nodeId: node.id,
                nodeName: nodeLabel,
                message: `图片「${nodeLabel}」原尺寸 ${natW}×${natH} 被非等比拉伸至 ${Math.round(nodeW)}×${Math.round(nodeH)}，但未开启九宫格（scale9Grid），圆角与边框会出现明显变形。`,
                suggestion: "在源图片资源上配置合适的 scale9Grid（或保持原宽高比缩放）。",
              })
            } else if (
              isScreenOrPanel
              && natW >= 800
              && natH >= 450
              && nodeW >= compW * 0.9
              && nodeH >= compH * 0.9
              && hasParentWidthStretch(node.relations)
              && hasParentHeightStretch(node.relations)
            ) {
              pushIssue({
                ruleId: "keyart-background-non-uniform-stretch",
                severity: "warning",
                category: "relations",
                packageId: pkg.id,
                packageName: pkg.name,
                componentId: res.id,
                componentName: res.name,
                nodeId: node.id,
                nodeName: nodeLabel,
                message: `全屏无九宫格场景/主视觉背景「${nodeLabel}」（${natW}×${natH}）绑定了宽高双向拉伸（Size / Width+Height），切换到 21:9 全面屏或 4:3 平板时人物与建筑会明显拉胖或压扁。`,
                suggestion: "场景背景图请改用 Center_Center(3) + Middle_Middle(10) 居中裁切（或适当扩大留边），严禁非等比硬拉全屏插画。",
              })
            }
          }
        }

        // 9. Text overflow / localization risk, space-padded columns & BitmapFont trim/overscale safety
        if (node.kind === "text" || node.kind === "richText" || node.kind === "textInput") {
          const refFont = findFontResourceByUrl(packagesById, packagesByName, node.font)
          if (refFont) {
            checkFontAtlasDisableTrim(refFont.pkg, refFont.font, { pkg, comp: res, node })
            const baseFontSize = refFont.font.font?.fontSize ?? 0
            if (baseFontSize > 0 && node.fontSize > baseFontSize * 1.3) {
              pushIssue({
                ruleId: "bitmap-font-overscale",
                severity: "warning",
                category: "typography",
                packageId: pkg.id,
                packageName: pkg.name,
                componentId: res.id,
                componentName: res.name,
                nodeId: node.id,
                nodeName: nodeLabel,
                message: `文本「${nodeLabel}」将位图字体「${refFont.font.name}」（原始字号 ${baseFontSize}px）放大至 ${node.fontSize}px（${(node.fontSize / baseFontSize).toFixed(2)}×），渲染边缘会出现明显模糊。`,
                suggestion: "将 build_bitmap_font 的 glyphSize / fontSize 提高至目标显示尺寸附近（控制放大倍率 <= 1.25×），或适当减小该节点 fontSize。",
              })
            }
          }
          if (/\s{3,}/.test(node.text || "")) {
            spacePaddedTextNodes.push(nodeLabel)
          }
        }
        if (node.kind === "list" && node.listItems.some((item) => /\s{3,}/.test(item.title || ""))) {
          spacePaddedTextNodes.push(nodeLabel)
        }
        if ((node.kind === "text" || node.kind === "richText") && node.text.trim().length > 0 && nodeW > 0) {
          const estW = estimateTextPixelWidth(node.text, node.fontSize)
          if (node.singleLine && node.autoSize === 0 && estW > nodeW * 0.98) {
            pushIssue({
              ruleId: "text-narrow-single-line-risk",
              severity: "warning",
              category: "typography",
              packageId: pkg.id,
              packageName: pkg.name,
              componentId: res.id,
              componentName: res.name,
              nodeId: node.id,
              nodeName: nodeLabel,
              message: `单行固定框文本「${nodeLabel}」文案「${node.text.slice(0, 18)}」估算宽度 ~${Math.round(estW)}px 接近或超出文本框宽度 ${Math.round(nodeW)}px，切多语言或大数值极易裁切。`,
              suggestion: "放宽文本框宽度、减小字号，或开启 autoSize: 3（Shrink 自动缩小字号）保留安全留白。",
            })
          }
        }
      }

      // 10. Screen/panel completely missing Relations OR trivial Left_Left+Top_Top only
      if (isScreenOrPanel && comp.displayList.length >= 3 && totalNodeRelations === 0) {
        pushIssue({
          ruleId: "screen-missing-relations",
          severity: "warning",
          category: "relations",
          packageId: pkg.id,
          packageName: pkg.name,
          componentId: res.id,
          componentName: res.name,
          message: `页面/大面板「${res.name}」（${compW}×${compH}，含 ${comp.displayList.length} 个元素）未配置任何关联布局（Relations），切换到全面屏或 4:3 设备时元素会全部锁死在左上角。`,
          suggestion: "按区域补齐 Relations：背景/遮罩用 Size(24) 或居中，弹窗主体用 Center_Center(3)+Middle_Middle(10)，四角 HUD 与关闭按钮锚定对应边缘。",
        })
      } else if (
        isScreenOrPanel
        && comp.displayList.length >= 6
        && totalNodeRelations > 0
        && nonTrivialScreenRelations === 0
        && hasRightOrBottomContent
      ) {
        pushIssue({
          ruleId: "screen-relations-trivial-top-left-only",
          severity: "warning",
          category: "relations",
          packageId: pkg.id,
          packageName: pkg.name,
          componentId: res.id,
          componentName: res.name,
          message: `页面/大面板「${res.name}」虽然配置了 Relations，但除铺满底板外全部为无意义的 Left_Left+Top_Top，右侧与底部内容在尺寸变化时不会跟随锚定或拉伸。`,
          suggestion: "为右侧/底部区域与居中弹窗主体补齐 Right_Right(6)、Bottom_Bottom(13)、Center_Center(3)+Middle_Middle(10) 或 Width(14)/Height(15)/Size(24) 关联。",
        })
      }

      // 10b. Floating sibling loaders covering icon-capable buttons with empty icon property
      if (iconCapableEmptyButtons.length > 0 && loaderNodesForPatternCheck.length > 0) {
        const floatingPairs: string[] = []
        for (const btn of iconCapableEmptyButtons) {
          const hit = loaderNodesForPatternCheck.find((l) => {
            const cx = l.x + l.w / 2
            const cy = l.y + l.h / 2
            return cx >= btn.x && cx <= btn.x + btn.w && cy >= btn.y && cy <= btn.y + btn.h
              && l.w <= btn.w + 12 && l.h <= btn.h + 12
          })
          if (hit) floatingPairs.push(`${btn.name}←${hit.name}`)
        }
        if (floatingPairs.length > 0) {
          pushIssue({
            ruleId: "button-floating-sibling-loader",
            severity: "warning",
            category: "layout",
            packageId: pkg.id,
            packageName: pkg.name,
            componentId: res.id,
            componentName: res.name,
            message: `检测到 ${floatingPairs.length} 处按钮实例未绑定 icon 属性却在同位置叠加了悬浮同级 Loader（${floatingPairs.slice(0, 4).join("、")}${floatingPairs.length > 4 ? " 等" : ""}）：按钮按下缩放时悬浮图标不会跟随缩放，且破坏组件封装。`,
            suggestion: "将独立图标 ImageResource 的 ui:// URL 直接写入按钮实例的 icon 属性（删除多余同级 Loader）。",
          })
        }
      }

      // 10c. Stacked mutually-exclusive gearDisplay loaders at the same slot (should use GearIcon)
      if (loaderNodesForPatternCheck.length >= 3) {
        const slotBuckets = new Map<string, string[]>()
        for (const l of loaderNodesForPatternCheck) {
          if (l.displayControllers.length === 0) continue
          const key = `${l.displayControllers[0]}@${Math.round(l.x / 6)},${Math.round(l.y / 6)},${Math.round(l.w / 8)},${Math.round(l.h / 8)}`
          let bucket = slotBuckets.get(key)
          if (!bucket) {
            bucket = []
            slotBuckets.set(key, bucket)
          }
          bucket.push(l.name)
        }
        for (const [bucketKey, names] of slotBuckets.entries()) {
          if (names.length >= 3) {
            const ctrlName = bucketKey.split("@")[0]
            pushIssue({
              ruleId: "stacked-gear-display-loaders",
              severity: "warning",
              category: "layout",
              packageId: pkg.id,
              packageName: pkg.name,
              componentId: res.id,
              componentName: res.name,
              message: `组件「${res.name}」在同一位置叠放了 ${names.length} 个仅靠控制器 "${ctrlName}" 的 gearDisplay 互斥切换的 Loader（${names.slice(0, 4).join("、")}…），大幅增加节点数与维护成本。`,
              suggestion: "合并为单个 GLoader 并使用 GearIcon（配合独立 ImageResource ui:// URL）按控制器页切换图标。",
            })
          }
        }
      }

      // 10d. Duplicate sibling node names break getChild(name) and code generation
      const dupNames = [...siblingNameCounts.entries()].filter(([, cnt]) => cnt >= 2)
      if (dupNames.length > 0) {
        const preview = dupNames.slice(0, 5).map(([name, cnt]) => `${name}×${cnt}`).join("、")
        pushIssue({
          ruleId: "duplicate-sibling-node-names",
          severity: "warning",
          category: "layout",
          packageId: pkg.id,
          packageName: pkg.name,
          componentId: res.id,
          componentName: res.name,
          message: `组件「${res.name}」存在 ${dupNames.length} 组重名同级子节点（${preview}${dupNames.length > 5 ? " 等" : ""}），会导致 getChild(name) 歧义和导出绑定代码重名冲突。`,
          suggestion: "为每个同级节点赋予唯一语义名称（如 rule_0 / slot_0 / card_detail），重复条目优先封装为 GList。",
        })
      }

      // 10e. Static-node pivot=(0.5,0.5) spam
      if (comp.displayList.length >= 6 && staticCenterPivotCount >= 5 && staticCenterPivotCount / comp.displayList.length >= 0.6) {
        pushIssue({
          ruleId: "static-node-pivot-spam",
          severity: "info",
          category: "pivot",
          packageId: pkg.id,
          packageName: pkg.name,
          componentId: res.id,
          componentName: res.name,
          message: `组件「${res.name}」有 ${staticCenterPivotCount}/${comp.displayList.length} 个无缩放/旋转的静态节点或按钮实例被批量设置了 pivot=(0.5, 0.5)，可能覆盖按钮定义自身轴心或增加维护噪音。`,
          suggestion: "仅对真正参与缩放/旋转的组件定义（如 downEffect=2 按钮自身）及动效目标节点设置 pivot=(0.5, 0.5)，普通静态节点与已放置的按钮实例保持默认 (0, 0)。",
        })
      }

      // 10f. Space-padded fake columns / tracking
      if (spacePaddedTextNodes.length > 0) {
        pushIssue({
          ruleId: "space-padded-column-text",
          severity: "info",
          category: "typography",
          packageId: pkg.id,
          packageName: pkg.name,
          componentId: res.id,
          componentName: res.name,
          message: `组件「${res.name}」有 ${spacePaddedTextNodes.length} 处文案（${spacePaddedTextNodes.slice(0, 4).join("、")}${spacePaddedTextNodes.length > 4 ? " 等" : ""}）包含连续 3 个以上空格用于模拟分列或字距，比例字体与多语言翻译下会严重错位。`,
          suggestion: "多列数据请拆分为独立 GTextField 列（如排名/名称/右对齐数值），字间距请使用 letterSpacing 属性而非手动插空格。",
        })
      }

      // 11. Reusable button missing title Size/Center relation when skin exists
      if (isButtonComp && hasFullBleedSkin) {
        const titleNode = comp.displayList.find((n) => n.name === "title")
        if (titleNode && titleNode.relations.length === 0) {
          pushIssue({
            ruleId: "button-title-missing-relation",
            severity: "info",
            category: "relations",
            packageId: pkg.id,
            packageName: pkg.name,
            componentId: res.id,
            componentName: res.name,
            nodeId: titleNode.id,
            nodeName: titleNode.name,
            message: `按钮「${res.name}」的标题节点 title 未绑定 Relations，外部加宽/加高按钮实例时文字会偏离按钮中心。`,
            suggestion: "为 title 添加 Size(24)（配合水平/垂直居中）或 Center_Center(3) + Middle_Middle(10) 关联。",
          })
        }
      }
    }
  }

  // Surface @openfairygui/core v0.17.0 high-confidence GearText/GearIcon missing-default craft warnings.
  const packageById = new Map<string, UamPackage>(project.packages.map((pkg) => [pkg.id, pkg]))
  for (const diag of lintUamProject(project, { rules: ["gear-text-icon-missing-default"] })) {
    const pkgId = diag.packageId ?? ""
    const compId = diag.resourceId ?? ""
    if (options.packageId && pkgId !== options.packageId) continue
    if (options.componentId && compId !== options.componentId) continue
    const pkg = packageById.get(pkgId)
    const compRes = pkg?.resources.find(
      (res): res is UamComponentResource => res.kind === "component" && res.id === compId,
    )
    const node = diag.nodeId
      ? compRes?.component.displayList.find((item) => item.id === diag.nodeId)
      : undefined
    issues.push({
      ruleId: "gear-text-icon-missing-default",
      severity: "warning",
      category: "interaction",
      packageId: pkgId,
      packageName: pkg?.name ?? pkgId,
      componentId: compId,
      componentName: compRes?.name ?? compId,
      ...(diag.nodeId ? { nodeId: diag.nodeId } : {}),
      ...(node?.name ? { nodeName: node.name } : {}),
      message: diag.message,
      suggestion: "为该 GearText / GearIcon 显式设置 defaultValue（或覆盖控制器全部页面），避免导出至官方 FairyGUI 运行时后在未配置页面丢失初始文字或图标。",
    })
  }

  // Sort by severity: error -> warning -> info
  const severityRank: Record<CraftLintSeverity, number> = { error: 0, warning: 1, info: 2 }
  issues.sort((a, b) => severityRank[a.severity] - severityRank[b.severity] || a.componentName.localeCompare(b.componentName))

  const byCategory: Record<CraftLintCategory, number> = {
    pivot: 0,
    relations: 0,
    interaction: 0,
    layout: 0,
    typography: 0,
    media: 0,
  }
  let errorCount = 0
  let warningCount = 0
  let infoCount = 0
  for (const issue of issues) {
    byCategory[issue.category] += 1
    if (issue.severity === "error") errorCount += 1
    else if (issue.severity === "warning") warningCount += 1
    else infoCount += 1
  }

  const penalty = Math.min(100, errorCount * 15 + warningCount * 6 + infoCount * 2)
  const score = Math.max(0, 100 - penalty)
  const truncated = issues.length > maxIssues
  const limited = truncated ? issues.slice(0, maxIssues) : issues
  const scopeLabel = options.componentId
    ? `${limited[0]?.packageName ?? options.packageId ?? ""}/${limited[0]?.componentName ?? options.componentId}`
    : (options.packageId ? `包 ${options.packageId}` : "当前工程")

  return {
    ok: true,
    scope: {
      ...(options.packageId ? { packageId: options.packageId } : {}),
      ...(options.componentId ? { componentId: options.componentId } : {}),
    },
    summary: {
      score,
      checkedComponents,
      checkedNodes,
      totalIssues: issues.length,
      errorCount,
      warningCount,
      infoCount,
      byCategory,
    },
    issues: limited,
    truncated,
    suggestedFixPrompt: buildCraftLintFixPrompt(limited, scopeLabel),
  }
}

export function lintSessionCraft(input: {
  runtime: OpenFairyGuiBackendRuntime
  sessionId: string
  packageId?: string
  componentId?: string
  maxIssues?: number
}): CraftLintResult {
  const state = input.runtime.readSessionState({ sessionId: input.sessionId })
  if (!state.ok) {
    return {
      ok: false,
      code: state.error.code ?? "session_unavailable",
      message: state.error.message ?? "无法读取当前 Backend 会话状态。",
    }
  }
  const report = lintUamProjectCraft(state.data.project, {
    packageId: input.packageId,
    componentId: input.componentId,
    maxIssues: input.maxIssues,
  })
  return {
    ...report,
    sessionId: input.sessionId,
    revision: state.data.revision,
  }
}

export type PackageFootprintSummary = {
  packageId: string
  packageName: string
  isSharedPackage: boolean
  componentCount: number
  exportedComponentCount: number
  imageCount: number
  soundCount: number
  fontCount: number
  movieClipCount: number
  spineCount: number
  maskedComponentCount: number
  estimatedRgbaBytes: number
  estimatedRgbaMB: number
  estimatedAtlasCount: number
  oversizedImages: Array<{ resourceId: string; name: string; width: number; height: number; rgbaMB: number }>
}

export type ProjectFootprintReport = {
  ok: true
  sessionId?: string
  revision?: number
  summary: {
    packageCount: number
    totalComponents: number
    totalImages: number
    totalSounds: number
    totalFonts: number
    totalMovieClips: number
    totalEstimatedRgbaMB: number
    totalMaskedComponents: number
    orphanExportedScreenCount: number
    hasEmptyPublishSettings: boolean
  }
  packages: PackageFootprintSummary[]
  orphanExportedScreens: Array<{ packageId: string; packageName: string; componentId: string; componentName: string; width: number; height: number }>
  warnings: string[]
  recommendations: string[]
}

export function auditUamProjectFootprint(project: UamProject): ProjectFootprintReport {
  const referencedKeys = new Set<string>()
  const markRef = (ownerPkgId: string, refPkgId: string | undefined, resourceId: string | undefined) => {
    if (!resourceId) return
    referencedKeys.add(`${refPkgId || ownerPkgId}/${resourceId}`)
  }
  const markUrl = (url: string | null | undefined) => {
    const parsed = url ? parseURL(url) : null
    if (parsed) referencedKeys.add(`${parsed.packageId}/${parsed.resourceId}`)
  }

  for (const pkg of project.packages) {
    for (const res of pkg.resources) {
      if (res.kind !== "component") continue
      for (const node of res.component.displayList) {
        if (node.kind === "component" || node.kind === "image") {
          markRef(pkg.id, node.resource.packageId, node.resource.resourceId)
        } else if (node.kind === "movieClip") {
          markRef(pkg.id, node.resource.packageId, node.resource.resourceId)
        } else if (node.kind === "loader" || node.kind === "loader3D") {
          markUrl(node.url)
        } else if (node.kind === "list" || node.kind === "tree") {
          markUrl(node.defaultItem)
          for (const item of node.listItems) {
            markUrl(item.url)
            markUrl(item.icon)
          }
        }
        if (node.kind === "component" && node.instanceProperties && "icon" in node.instanceProperties) {
          markUrl(node.instanceProperties.icon)
        }
        for (const gear of node.gears) {
          if (gear.kind === "icon") {
            if (gear.defaultValue?.icon) markUrl(gear.defaultValue.icon)
            for (const s of gear.states) if (s.value?.icon) markUrl(s.value.icon)
          }
        }
      }
    }
  }

  const packages: PackageFootprintSummary[] = []
  const orphanExportedScreens: ProjectFootprintReport["orphanExportedScreens"] = []
  let totalComponents = 0
  let totalImages = 0
  let totalSounds = 0
  let totalFonts = 0
  let totalMovieClips = 0
  let totalRgbaBytes = 0
  let totalMaskedComponents = 0

  for (const pkg of project.packages) {
    const isSharedPackage = SHARED_PACKAGE_NAME_RE.test(pkg.name.trim())
    let componentCount = 0
    let exportedComponentCount = 0
    let imageCount = 0
    let soundCount = 0
    let fontCount = 0
    let movieClipCount = 0
    let spineCount = 0
    let maskedComponentCount = 0
    let pkgRgbaBytes = 0
    const oversizedImages: PackageFootprintSummary["oversizedImages"] = []

    for (const res of pkg.resources) {
      if (res.kind === "component") {
        componentCount += 1
        totalComponents += 1
        if (res.exported) exportedComponentCount += 1
        if (res.component.properties.mask) {
          maskedComponentCount += 1
          totalMaskedComponents += 1
        }
        const compW = res.component.size.width
        const compH = res.component.size.height
        if (res.exported && compW >= 600 && compH >= 400 && !referencedKeys.has(`${pkg.id}/${res.id}`)) {
          orphanExportedScreens.push({
            packageId: pkg.id,
            packageName: pkg.name,
            componentId: res.id,
            componentName: res.name,
            width: compW,
            height: compH,
          })
        }
      } else if (res.kind === "image") {
        imageCount += 1
        totalImages += 1
        const w = res.dimensions?.width ?? 0
        const h = res.dimensions?.height ?? 0
        const rgbaBytes = w * h * 4
        pkgRgbaBytes += rgbaBytes
        totalRgbaBytes += rgbaBytes
        if (Math.max(w, h) >= 1024 || (isSharedPackage && Math.max(w, h) >= 768)) {
          oversizedImages.push({
            resourceId: res.id,
            name: res.name,
            width: w,
            height: h,
            rgbaMB: Number((rgbaBytes / (1024 * 1024)).toFixed(2)),
          })
        }
      } else if (res.kind === "sound") {
        soundCount += 1
        totalSounds += 1
      } else if (res.kind === "font") {
        fontCount += 1
        totalFonts += 1
      } else if (res.kind === "movieClip") {
        movieClipCount += 1
        totalMovieClips += 1
      } else if (res.kind === "spine" || res.kind === "dragonBones") {
        spineCount += 1
      }
    }

    // Lower-bound atlas page estimate (assuming 2048x2048 max atlas, ~75% packing efficiency)
    const maxAtlasArea = 2048 * 2048 * 0.75
    const pkgPixels = pkgRgbaBytes / 4
    const estimatedAtlasCount = imageCount === 0 ? 0 : Math.max(1, Math.ceil(pkgPixels / maxAtlasArea))

    packages.push({
      packageId: pkg.id,
      packageName: pkg.name,
      isSharedPackage,
      componentCount,
      exportedComponentCount,
      imageCount,
      soundCount,
      fontCount,
      movieClipCount,
      spineCount,
      maskedComponentCount,
      estimatedRgbaBytes: pkgRgbaBytes,
      estimatedRgbaMB: Number((pkgRgbaBytes / (1024 * 1024)).toFixed(2)),
      estimatedAtlasCount,
      oversizedImages,
    })
  }

  const rawSettings = (project as { settings?: Record<string, unknown> }).settings
  const publishSettings = rawSettings && typeof rawSettings === "object" ? rawSettings.publish : undefined
  const hasEmptyPublishSettings = !publishSettings
    || (typeof publishSettings === "object" && publishSettings !== null && Object.keys(publishSettings).length === 0)

  const warnings: string[] = []
  const recommendations: string[] = []
  const totalEstimatedRgbaMB = Number((totalRgbaBytes / (1024 * 1024)).toFixed(2))

  for (const p of packages) {
    if (p.isSharedPackage && (p.estimatedRgbaMB > 16 || p.oversizedImages.length >= 2)) {
      warnings.push(`常驻通用包「${p.packageName}」解码显存约 ${p.estimatedRgbaMB} MB RGBA（预估至少 ${p.estimatedAtlasCount} 张图集），含 ${p.oversizedImages.length} 张超大图片。`)
      recommendations.push(`使用 slice_sprite_sheet_assets 将「${p.packageName}」中的图标网格表切为独立小图，并将场景/角色大图迁出常驻包。`)
    }
    if (p.maskedComponentCount >= 6) {
      warnings.push(`包「${p.packageName}」包含 ${p.maskedComponentCount} 个带 mask 遮罩的组件，可能导致过多 Stencil 切换与 DrawCall 膨胀。`)
    }
  }
  if (orphanExportedScreens.length >= 5) {
    warnings.push(`工程中有 ${orphanExportedScreens.length} 个导出大面板未在任何组件中被引用（孤岛屏），请核实是否应在主界面按需挂载或拆分为独立业务分包。`)
  }
  if (totalComponents >= 5 && totalSounds === 0) {
    warnings.push("工程当前包含 0 个音效资源，按钮与弹窗交互缺乏听觉反馈。")
    recommendations.push("可调用零 API 依赖的 generate_sfx_asset（click/confirm/cancel/popup/reward）为核心交互挂上轻量 WAV 音效。")
  }
  if (hasEmptyPublishSettings) {
    warnings.push("工程 Publish 发布配置为空，发布时将回退为未压缩默认图集选项。")
    recommendations.push("按目标引擎在 settings/Publish.json 中配置压缩、图集上限与代码生成参数。")
  }

  return {
    ok: true,
    summary: {
      packageCount: packages.length,
      totalComponents,
      totalImages,
      totalSounds,
      totalFonts,
      totalMovieClips,
      totalEstimatedRgbaMB,
      totalMaskedComponents,
      orphanExportedScreenCount: orphanExportedScreens.length,
      hasEmptyPublishSettings,
    },
    packages,
    orphanExportedScreens: orphanExportedScreens.slice(0, 50),
    warnings,
    recommendations,
  }
}

export function auditSessionFootprint(input: {
  runtime: OpenFairyGuiBackendRuntime
  sessionId: string
}): ProjectFootprintReport | CraftLintError {
  const state = input.runtime.readSessionState({ sessionId: input.sessionId })
  if (!state.ok) {
    return {
      ok: false,
      code: state.error.code ?? "session_unavailable",
      message: state.error.message ?? "无法读取当前 Backend 会话状态。",
    }
  }
  return {
    ...auditUamProjectFootprint(state.data.project),
    sessionId: input.sessionId,
    revision: state.data.revision,
  }
}
