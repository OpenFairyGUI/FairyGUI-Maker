import assert from "node:assert/strict"
import test from "node:test"

import { Document, liftDocumentToUamProject, normalizeUamProject, ProjectType, type UamComponentResource, type UamDisplayNode, type UamProject } from "@openfairygui/core"
import { BinaryReader } from "@openfairygui/core/project-io"
import { analyzeProjectAssets, assetResourceKey, collectUamResourceReferences, summarizeAssetAnalysis } from "../src/asset-analysis"
import { compileBrowserComponentPreview } from "../src/web/lib/browser-compiled-preview"

const ONE_PIXEL_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0,
  0x1f, 0x00, 0x05, 0x00, 0x01, 0xff, 0x89, 0x99,
  0x3d, 0x1d, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
  0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
])

test("Compiled Preview compiles the dependency closure with cross-package assets, bitmap fonts, cycles, and abort support", async () => {
  const packageA = "pkg00001"
  const packageB = "pkg00002"
  const rootId = "root0001"
  const childId = "child001"
  const fontId = "font0001"
  const glyphId = "glyph001"
  const imageId = "image001"
  const missingId = "missing1"

  const doc = new Document()
  doc.getRoot().setProjectId("project").setProjectType(ProjectType.LayaBox)
  const mainPkg = doc.createPackage("Main").setId(packageA)
  const sharedPkg = doc.createPackage("Shared").setId(packageB)

  const glyphRes = doc.createImageResource("Glyph").setId(glyphId).setFileName("Glyph.png").setPath("/").setWidth(1).setHeight(1)
  const missingRes = doc.createImageResource("Missing").setId(missingId).setFileName("Missing.png").setPath("/").setWidth(1).setHeight(1)
  const fontRes = doc.createFontResource("ScoreFont").setId(fontId).setFileName("ScoreFont.fnt").setPath("/").setFontSize(16).setLineHeight(16)
  const rootComp = doc.createComponent("Root").setId(rootId).setPath("/").setExported(true).setSize(120, 80)
  rootComp.addChild(doc.createGImage("image").setId("n0").setSrc(imageId).setPackageId(packageB).setSize(16, 16))
  rootComp.addChild(doc.createGImage("missing").setId("n1").setSrc(missingId).setSize(16, 16))
  rootComp.addChild(doc.createGComponent("child").setId("n2").setSrc(childId).setSize(40, 40))
  rootComp.addChild(doc.createGTextField("label").setId("n3").setFont(`ui://${packageA}${fontId}`).setText("A").setSize(40, 20))
  const childComp = doc.createComponent("Child").setId(childId).setPath("/").setSize(40, 40)
  childComp.addChild(doc.createGComponent("cycle").setId("n0").setSrc(rootId).setSize(40, 40))
  mainPkg.addResource(rootComp).addResource(childComp).addResource(fontRes).addResource(glyphRes).addResource(missingRes)

  const sharedImg = doc.createImageResource("Icon").setId(imageId).setFileName("Icon.png").setPath("/").setWidth(1).setHeight(1)
  sharedPkg.addResource(sharedImg)

  const fontBytes = new TextEncoder().encode(`info creator=UIBuilder\ncommon lineHeight=16\nchar id=65 img=${glyphId} xadvance=12`)
  const files = new Map<string, Uint8Array>([
    ["assets/Main/ScoreFont.fnt", fontBytes],
    ["assets/Main/Glyph.png", ONE_PIXEL_PNG],
    ["assets/Shared/Icon.png", ONE_PIXEL_PNG],
  ])
  const project = normalizeUamProject(liftDocumentToUamProject(doc))

  const compiled = await compileBrowserComponentPreview({
    document: doc,
    project,
    files,
    fairyPath: "Demo.fairy",
    projectId: "project",
    sourceRevision: "revision-1",
    packageId: packageA,
    componentId: rootId,
  })

  assert.deepEqual(compiled.packages.map((pkg) => pkg.packageId).sort(), [packageA, packageB])
  for (const pkg of compiled.packages) {
    const decoded = new BinaryReader().decode(new Uint8Array(pkg.fuiData))
    assert.equal(decoded.getRoot().listPackages()[0]?.getId(), pkg.packageId)
  }
  assert.ok(compiled.files.some((file) => file.mimeType === "image/png"), "expected compiled atlas PNG")
  assert.ok(compiled.diagnostics.length > 0, "expected warning diagnostic for missing image bytes")

  await assert.rejects(
    compileBrowserComponentPreview({
      document: doc,
      project,
      files,
      fairyPath: "Demo.fairy",
      projectId: "project",
      sourceRevision: "revision-1",
      packageId: packageA,
      componentId: rootId,
      signal: AbortSignal.abort(),
    }),
    /abort/i,
  )
})

test("Core 0.13.1 liftDocumentToUamProject + normalizeUamProject preserves cross-package GImage packageId natively", async () => {
  const doc = new Document()
  doc.getRoot().setProjectId("cross-pkg-img").setProjectType(ProjectType.LayaBox)
  const sharedPkg = doc.createPackage("Shared").setId("SHARED01")
  const iconRes = doc.createImageResource("Icon").setId("ICON0001").setFileName("Icon.png").setPath("/").setWidth(1).setHeight(1)
  sharedPkg.addResource(iconRes)

  const mainPkg = doc.createPackage("Main").setId("MAIN0001")
  const panel = doc.createComponent("Panel").setId("PANL0001").setPath("/").setSize(200, 100)
  const imgNode = doc.createGImage("icon").setId("n0").setSrc("ICON0001").setPackageId("SHARED01")
  panel.addChild(imgNode)
  mainPkg.addResource(panel)

  const uam = normalizeUamProject(liftDocumentToUamProject(doc))
  const mainComp = uam.packages.find((p) => p.id === "MAIN0001")?.resources.find((r) => r.kind === "component" && r.id === "PANL0001")
  assert.ok(mainComp && mainComp.kind === "component")
  const liftedImg = mainComp.component.displayList[0]
  assert.ok(liftedImg && liftedImg.kind === "image")
  assert.equal(liftedImg.resource.packageId, "SHARED01")
  assert.equal(liftedImg.resource.resourceId, "ICON0001")

  const compiled = await compileBrowserComponentPreview({
    document: doc,
    project: uam,
    files: new Map([["assets/Shared/Icon.png", ONE_PIXEL_PNG]]),
    fairyPath: "Demo.fairy",
    projectId: "cross-pkg-img",
    sourceRevision: "rev-cross-pkg",
    packageId: "MAIN0001",
    componentId: "PANL0001",
  })
  assert.deepEqual(compiled.packages.map((pkg) => pkg.packageId).sort(), ["MAIN0001", "SHARED01"])
  assert.ok(compiled.files.some((file) => file.path.startsWith("Shared_") && file.mimeType === "image/png"))
})

test("Asset Manager reports references, broken links, unused resources, exact duplicates, and path conflicts", async () => {
  const packageId = "pkg00001"
  const root = component("root0001", [
    node({ kind: "image", id: "used", resource: { resourceId: "used0001" } }),
    node({ kind: "image", id: "missing", resource: { resourceId: "missing1" } }),
  ])
  const conflictA = { ...asset("image", "same0001", new Uint8Array([1])), name: "Icon", path: "/same/" }
  root.exported = true
  const conflictB = { ...asset("image", "same0002", new Uint8Array([2])), name: "icon", path: "/same/" }
  const project = {
    projectId: "fairygui-project",
    settings: {},
    packages: [{
      id: packageId,
      name: "Main",
      resources: [
        root,
        asset("image", "used0001", new Uint8Array([3])),
        asset("image", "copy0001", new Uint8Array([8, 8])),
        asset("image", "copy0002", new Uint8Array([8, 8])),
        conflictA,
        conflictB,
      ],
    }],
  } as unknown as UamProject

  const analysis = await analyzeProjectAssets(project, { projectId: "project_1", sourceRevision: "a".repeat(64) })
  const summary = summarizeAssetAnalysis(analysis)
  const used = analysis.resources.find(({ resourceId }) => resourceId === "used0001")!
  const rootEntry = analysis.resources.find(({ resourceId }) => resourceId === "root0001")!

  assert.equal(used.incomingReferences, 1)
  assert.equal(rootEntry.outgoingReferences, 2)
  assert.equal(summary.missingReferences, 1)
  assert.equal(summary.duplicateGroups, 1)
  assert.equal(summary.conflictGroups, 1)
  assert.ok(summary.unusedResources >= 4)
  assert.deepEqual(new Set(analysis.issues.map(({ kind }) => kind)), new Set(["missing", "unused", "duplicate", "conflict"]))
})

test("Asset Manager diagnoses unparseable Fairy URLs without turning them into missing resources", async () => {
  const root = component("root0001", [node({ kind: "text", id: "text", font: "ui://abc", text: "A" })])
  root.exported = true
  Object.assign(root.component.properties, { icon: "ui://pkg00001bad/id", valid: "ui://pkg00001missing1" })
  const project = {
    settings: { defaultFont: "ui://", packageNameUrl: "ui://Main/Root" },
    packages: [{ id: "pkg00001", name: "Main", resources: [root] }],
  } as unknown as UamProject
  const analysis = await analyzeProjectAssets(project, { projectId: "project", sourceRevision: "revision" })
  assert.equal(analysis.analysisOwner, "browser")
  assert.equal(analysis.trust, "advisory")
  assert.equal(summarizeAssetAnalysis(analysis).invalidUrls, 4)
  assert.equal(summarizeAssetAnalysis(analysis).missingReferences, 1)
  assert.deepEqual(analysis.references.map(({ targetKey }) => targetKey), ["pkg00001/missing1"])
  const invalid = analysis.issues.filter(({ kind }) => kind === "invalid-url")
  assert.equal(invalid.filter(({ resourceKeys }) => resourceKeys.length === 0).length, 2)
  assert.ok(invalid.some(({ detail, resourceKeys }) => detail.includes("node:text/font") && resourceKeys[0] === "pkg00001/root0001"))
  assert.ok(invalid.some(({ detail }) => detail.includes("project:settings/defaultFont")))
  const viewerWarnings: string[] = []
  collectUamResourceReferences("pkg00001", root, (_path, url) => viewerWarnings.push(url))
  assert.deepEqual(viewerWarnings, ["ui://abc", "ui://pkg00001bad/id"])
})

test("private component reachability follows exported/settings roots, branches, cross-package links, and cycles", async () => {
  const ref = (resourceId: string, packageId?: string) => node({ kind: "component", id: resourceId, resource: { resourceId, packageId } })
  const root = component("root0001", [ref("live0001", "pkg00002")])
  root.exported = true
  root.branchItemIds = ["branch01"]
  Object.assign(root.component, {
    controllers: [{ actions: [{ icon: "ui://pkg00001control1" }] }],
    transitions: [{ items: [{ value: "ui://pkg00001trans001" }] }],
  })
  const project = {
    settings: { root: "ui://pkg00001setting1" },
    packages: [
      { id: "pkg00001", name: "Main", resources: [root, component("branch01", []), component("control1", []), component("trans001", []),
        component("setting1", [ref("setting2")]), component("setting2", [ref("setting1")]),
        component("dead0001", [ref("dead0002")]), component("dead0002", [ref("dead0001")]), component("alone001", [])] },
      { id: "pkg00002", name: "Shared", resources: [component("live0001", [ref("live0002")]), component("live0002", [ref("live0001")])] },
    ],
  } as unknown as UamProject
  const analysis = await analyzeProjectAssets(project, { projectId: "project", sourceRevision: "revision" })
  assert.equal(summarizeAssetAnalysis(analysis).unreachableComponents, 3)
  assert.deepEqual(analysis.issues.filter(({ kind }) => kind === "unreachable").flatMap(({ resourceKeys }) => resourceKeys).sort(),
    ["pkg00001/alone001", "pkg00001/dead0001", "pkg00001/dead0002"])
  assert.equal(analysis.resources.find(({ resourceId }) => resourceId === "dead0001")!.incomingReferences, 1)
  assert.equal(analysis.issues.some(({ kind }) => kind === "missing"), false)
})

test("Asset Manager rejects ambiguous or duplicate stable IDs", async () => {
  assert.equal(assetResourceKey("pkg_0001", "resource-1"), "pkg_0001/resource-1")
  for (const id of ["", "a/b", "a b", "a?b", "a".repeat(129)]) {
    assert.throws(() => assetResourceKey(id, "id"), /ID/)
    assert.throws(() => assetResourceKey("pkg00001", id), /ID/)
  }
  const project = { packages: [{ id: "pkg00001", name: "Main", resources: [component("same", []), component("same", [])] }] } as unknown as UamProject
  await assert.rejects(analyzeProjectAssets(project, { projectId: "project", sourceRevision: "revision" }), /ID 重复/)
})

test("Asset Manager bounds malformed URL diagnostics before hashing", async () => {
  const project = { packages: [], settings: { urls: Array(50_001).fill("ui://bad") } } as unknown as UamProject
  await assert.rejects(analyzeProjectAssets(project, { projectId: "project", sourceRevision: "revision" }), /最多记录 50000 个问题/)
})

function component(id: string, displayList: UamDisplayNode[]) {
  return {
    kind: "component",
    id,
    name: id,
    path: "/",
    exported: false,
    favorite: false,
    branch: "",
    branchItemIds: [],
    component: {
      size: { width: 100, height: 100 },
      properties: {},
      displayList,
      controllers: [],
      transitions: [],
    },
  } as unknown as UamComponentResource
}

function node(value: Record<string, unknown>) {
  return {
    name: String(value.id),
    position: { x: 0, y: 0 },
    size: { width: 10, height: 10 },
    minSize: { width: 0, height: 0 },
    maxSize: { width: 0, height: 0 },
    scale: { x: 1, y: 1 },
    skew: { x: 0, y: 0 },
    visible: true,
    touchable: true,
    grayed: false,
    alpha: 1,
    rotation: 0,
    tooltips: "",
    blendMode: "normal",
    filter: "",
    filterData: "",
    customData: "",
    relations: [],
    gears: [],
    ...value,
  } as unknown as UamDisplayNode
}

function asset(kind: "image" | "font", id: string, sourceBytes: Uint8Array | null, fontOverrides: Record<string, unknown> = {}) {
  return {
    kind,
    id,
    name: id,
    path: "/",
    exported: false,
    favorite: false,
    branch: "",
    branchItemIds: [],
    sourceBytes,
    ...(kind === "image"
      ? { dimensions: { width: 10, height: 10 }, image: { scaleOption: 0 } }
      : {
        font: {
          textureId: "",
          renderMode: "",
          samplePointSize: 0,
          ttf: false,
          tint: true,
          autoScale: false,
          hasChannel: false,
          fontSize: 16,
          xAdvance: 0,
          lineHeight: 16,
          ...fontOverrides,
        },
      }),
  }
}
