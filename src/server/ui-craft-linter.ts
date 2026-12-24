import {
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
      for (const res of pkg.resources) {
        if (res.kind === "font") checkFontAtlasDisableTrim(pkg, res)
      }
    }
    for (const res of pkg.resources) {
      if (res.kind !== "component") continue
      if (options.componentId && res.id !== options.componentId) continue
      checkedComponents += 1
      const comp = res.component
      const compW = Math.max(1, comp.size.width)
      const compH = Math.max(1, comp.size.height)
      const extType = (comp.properties.extensionType || "").trim()
      const isButtonComp = extType.toLowerCase() === "button"
      const isReusableControl = ["button", "label", "progressbar", "slider", "combobox"].includes(extType.toLowerCase())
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

      // 1. Button component-level pivot & downEffect craft checks
      if (isButtonComp) {
        const downEffect = comp.properties.downEffect ?? 0
        const downEffectValue = comp.properties.downEffectValue ?? 0.8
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
          const hasButtonCtrl = comp.controllers.some((c) => c.name === "button")
          const hasButtonGear = comp.displayList.some((n) => n.gears.some((g) => g.controllerName === "button"))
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

      for (const node of comp.displayList) {
        checkedNodes += 1
        totalNodeRelations += node.relations.length
        const nodeLabel = node.name || node.id
        const nodeW = Math.max(0, node.size.width)
        const nodeH = Math.max(0, node.size.height)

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

        // 8. Non-uniform image stretch without 9-slice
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
            }
          }
        }

        // 9. Text overflow / localization risk & referenced BitmapFont atlas trim safety
        if (node.kind === "text" || node.kind === "richText" || node.kind === "textInput") {
          const refFont = findFontResourceByUrl(packagesById, packagesByName, node.font)
          if (refFont) {
            checkFontAtlasDisableTrim(refFont.pkg, refFont.font, { pkg, comp: res, node })
          }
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

      // 10. Screen/panel completely missing Relations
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
