import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { createNodeBackendRuntime } from "@openfairygui/backend/node"
import { Resvg } from "@resvg/resvg-js"
import sharp from "sharp"
import { chromium, type BrowserContext } from "playwright"
import { startMakerHost } from "../src/server/index"

async function inspectPngColors(base64: string) {
  const { data, info } = await sharp(Buffer.from(base64, "base64")).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  let nonBg = 0
  let magenta = 0
  let cyan = 0
  let green = 0
  let yellow = 0
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!
    const g = data[i + 1]!
    const b = data[i + 2]!
    const a = data[i + 3]!
    if (a < 16) continue
    const isStageBg = Math.abs(r - 32) <= 4 && Math.abs(g - 34) <= 4 && Math.abs(b - 38) <= 4
    if (!isStageBg) nonBg += 1
    if (r > 220 && g < 35 && b > 220) magenta += 1
    if (r < 35 && g > 220 && b > 220) cyan += 1
    if (r < 35 && g > 220 && b < 35) green += 1
    if (r > 220 && g > 220 && b < 35) yellow += 1
  }
  return { width: info.width, height: info.height, nonBg, magenta, cyan, green, yellow }
}

async function diffPngPixels(aBase64: string, bBase64: string) {
  const [a, b] = await Promise.all([
    sharp(Buffer.from(aBase64, "base64")).ensureAlpha().raw().toBuffer(),
    sharp(Buffer.from(bBase64, "base64")).ensureAlpha().raw().toBuffer(),
  ])
  const len = Math.min(a.length, b.length)
  let diff = 0
  for (let i = 0; i < len; i += 4) {
    if (
      Math.abs(a[i]! - b[i]!) > 8
      || Math.abs(a[i + 1]! - b[i + 1]!) > 8
      || Math.abs(a[i + 2]! - b[i + 2]!) > 8
    ) {
      diff += 1
    }
  }
  return diff
}

function findNodeByName(node: any, name: string): any {
  if (!node || typeof node !== "object") return null
  if (node.name === name) return node
  for (const child of node.children ?? []) {
    const hit = findNodeByName(child, name)
    if (hit) return hit
  }
  return null
}

function makeSolidPng(color: string) {
  return new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect x="0" y="0" width="64" height="64" fill="${color}"/></svg>`).render().asPng()
}

function makeAtlas(pngName: string) {
  return [
    pngName,
    "size: 64,64",
    "format: RGBA8888",
    "filter: Linear,Linear",
    "repeat: none",
    "gem",
    "  rotate: false",
    "  xy: 0, 0",
    "  size: 64, 64",
    "  orig: 64, 64",
    "  offset: 0, 0",
    "  index: -1",
  ].join("\n")
}

function makeSimpleSpineJson(version: "3.7.94" | "3.8.99" | "4.0.64" | "4.2.33") {
  const is37 = version.startsWith("3.7")
  const skins = is37
    ? { default: { gem: { gem: { width: 80, height: 80 } } } }
    : [{ name: "default", attachments: { gem: { gem: { width: 80, height: 80 } } } }]
  return JSON.stringify({
    skeleton: { hash: `test_${version}`, spine: version, x: -50, y: 0, width: 100, height: 100 },
    bones: [{ name: "root" }, { name: "gem", parent: "root", y: 50 }],
    slots: [{ name: "gem", bone: "gem", attachment: "gem" }],
    skins,
    animations: {
      pulse: {
        bones: {
          gem: {
            scale: [
              { time: 0, x: 1, y: 1 },
              { time: 0.5, x: 1.04, y: 1.04 },
              { time: 1, x: 1, y: 1 },
            ],
          },
        },
      },
    },
  })
}

/**
 * End-to-end WebGL Spine verification across Viewer and Player covering all 5 bundled versions (3.7–4.2):
 * 1) Renders `examples/jelly-match-demo` `MascotPreview` (Spine 4.1.24 JSON) in Viewer as a real `GLoader3D`,
 *    switches the `mood` controller (`idle`/`default` -> `jump`/`summer`) via `gearAni` and verifies pixel change.
 * 2) Publishes `jelly-match-demo` (`.fui` + `.atlas.txt` + `.png`) and renders `MascotPreview` in Player.
 * 3) Renders Spine 3.7 + 3.8 + 4.0 + 4.2 skeletons simultaneously on a single stage in Viewer & Player,
 *    verifying dynamic multi-version `spine-core-*.js` loading and coexistence without errors.
 */
export async function spineRuntimeSmoke(
  context: BrowserContext,
  host: { origin: string; token: string; approvalToken: string },
  root: string,
  evidenceDir: string,
) {
  const jellyCopy = path.join(root, "jelly-spine-copy")
  await cp(path.resolve("examples", "jelly-match-demo"), jellyCopy, { recursive: true })

  const multiRoot = path.join(root, "spine-multiver-project")
  await mkdir(path.join(multiRoot, "assets", "Main", "spine"), { recursive: true })
  await writeFile(path.join(multiRoot, "SpineMultiDemo.fairy"), '<projectDescription id="spine-multi-smoke" type="Layabox" version="5.0" />')
  await writeFile(
    path.join(multiRoot, "assets", "Main", "package.xml"),
    [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<packageDescription id="SPMVPKG1">',
      "  <resources>",
      '    <image id="TEX37001" name="badge37.png" path="/spine/" width="64" height="64"/>',
      '    <misc id="ATL37001" name="badge37.atlas" path="/spine/"/>',
      '    <spine id="SPN37001" name="badge37.json" path="/spine/" exported="true" width="100" height="100" require="ATL37001,TEX37001" atlasNames="badge37" anchor="50,100"/>',
      '    <image id="TEX38001" name="badge38.png" path="/spine/" width="64" height="64"/>',
      '    <misc id="ATL38001" name="badge38.atlas" path="/spine/"/>',
      '    <spine id="SPN38001" name="badge38.json" path="/spine/" exported="true" width="100" height="100" require="ATL38001,TEX38001" atlasNames="badge38" anchor="50,100"/>',
      '    <image id="TEX40001" name="badge40.png" path="/spine/" width="64" height="64"/>',
      '    <misc id="ATL40001" name="badge40.atlas" path="/spine/"/>',
      '    <spine id="SPN40001" name="badge40.json" path="/spine/" exported="true" width="100" height="100" require="ATL40001,TEX40001" atlasNames="badge40" anchor="50,100"/>',
      '    <image id="TEX42001" name="badge42.png" path="/spine/" width="64" height="64"/>',
      '    <misc id="ATL42001" name="badge42.atlas" path="/spine/"/>',
      '    <spine id="SPN42001" name="badge42.json" path="/spine/" exported="true" width="100" height="100" require="ATL42001,TEX42001" atlasNames="badge42" anchor="50,100"/>',
      '    <component id="CMPMV001" name="Main.xml" path="/" exported="true"/>',
      "  </resources>",
      '  <publish name="Main"/>',
      "</packageDescription>",
    ].join("\n"),
  )
  await writeFile(
    path.join(multiRoot, "assets", "Main", "Main.xml"),
    [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<component size="460,140">',
      "  <displayList>",
      '    <loader3D id="n0" name="spine37Node" url="ui://SPMVPKG1SPN37001" xy="10,20" size="100,100" align="center" vAlign="middle" fill="scale" animation="pulse" skin="default" loop="true"/>',
      '    <loader3D id="n1" name="spine38Node" url="ui://SPMVPKG1SPN38001" xy="120,20" size="100,100" align="center" vAlign="middle" fill="scale" animation="pulse" skin="default" loop="true"/>',
      '    <loader3D id="n2" name="spine40Node" url="ui://SPMVPKG1SPN40001" xy="230,20" size="100,100" align="center" vAlign="middle" fill="scale" animation="pulse" skin="default" loop="true"/>',
      '    <loader3D id="n3" name="spine42Node" url="ui://SPMVPKG1SPN42001" xy="340,20" size="100,100" align="center" vAlign="middle" fill="scale" animation="pulse" skin="default" loop="true"/>',
      "  </displayList>",
      "</component>",
    ].join("\n"),
  )
  const variants = [
    { stem: "badge37", color: "#00ff00", version: "3.7.94" as const },
    { stem: "badge38", color: "#ff00ff", version: "3.8.99" as const },
    { stem: "badge40", color: "#ffff00", version: "4.0.64" as const },
    { stem: "badge42", color: "#00ffff", version: "4.2.33" as const },
  ]
  for (const v of variants) {
    await writeFile(path.join(multiRoot, "assets", "Main", "spine", `${v.stem}.png`), makeSolidPng(v.color))
    await writeFile(path.join(multiRoot, "assets", "Main", "spine", `${v.stem}.atlas`), makeAtlas(`${v.stem}.png`))
    await writeFile(path.join(multiRoot, "assets", "Main", "spine", `${v.stem}.json`), makeSimpleSpineJson(v.version))
  }

  const client = new Client({ name: "spine-runtime-smoke", version: "1" })
  const transport = new StreamableHTTPClientTransport(new URL(`${host.origin}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${host.token}` } },
  })
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`))
  page.on("response", (res) => {
    if (res.status() >= 400 && !res.url().endsWith("/favicon.svg") && !res.url().endsWith("/favicon.ico")) {
      errors.push(`http ${res.status()}: ${res.url()}`)
    }
  })
  page.on("console", (msg) => {
    if (msg.type() !== "error") return
    const text = msg.text()
    // Ignore top-level workbench favicon 404 noise while still catching every runtime/WebGL/Spine error.
    if (text.includes("status of 404") && msg.location().url?.endsWith("/favicon.svg")) return
    if (text === "Failed to load resource: the server responded with a status of 404 (Not Found)") return
    errors.push(`console.error: ${text}`)
  })

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }) as CallToolResult
    assert.equal(result.isError ?? false, false, `${name} failed: ${JSON.stringify(result)}`)
    const text = result.content.find((c) => c.type === "text")
    const image = result.content.find((c) => c.type === "image")
    return {
      result,
      value: (result.structuredContent ?? (text?.type === "text" ? JSON.parse(text.text) : undefined)) as any,
      imageBase64: image?.type === "image" ? image.data : undefined,
    }
  }
  const backend = async (name: string, args: Record<string, unknown>) =>
    (await call(`openfairygui_backend_${name}`, args)).value.backendResult

  const sessionIds: string[] = []
  try {
    await client.connect(transport)

    // --- 1. Spine 4.1.24 (jelly-match-demo MascotPreview) in Viewer ---
    const jellyOpen = await backend("open_session", { projectPath: jellyCopy })
    assert.equal(jellyOpen.ok, true)
    const jellySessionId = jellyOpen.data.sessionId as string
    sessionIds.push(jellySessionId)

    const preview = (await call("open_session_preview", { sessionId: jellySessionId, expectedRevision: jellyOpen.data.revision })).value.project
    await page.goto(`${preview.viewerUrl}?token=${host.token}`, { waitUntil: "domcontentloaded" })
    await page.getByText("AGENT READY", { exact: true }).waitFor()

    const viewer41 = await call("render_component_preview", {
      projectId: preview.projectId,
      packageId: "s4vx0zb0",
      componentId: "cmnc0010",
      requestId: randomUUID(),
      capture: true,
    })
    assert.ok(viewer41.imageBase64, "Viewer Spine 4.1 capture must return PNG")
    await writeFile(path.join(evidenceDir, "spine41-viewer-idle.png"), Buffer.from(viewer41.imageBase64, "base64"))

    const viewer41Obs = viewer41.value.value.observation
    const mascotNode = findNodeByName(viewer41Obs.objectTree, "spineMascot")
    assert.ok(mascotNode, "Viewer observation must contain spineMascot")
    assert.equal(mascotNode.type, "GLoader3D", `Expected live GLoader3D instead of placeholder, got ${mascotNode.type}`)
    assert.deepEqual(
      (viewer41.value.value.diagnostics ?? []).filter((d: any) => d.level === "error"),
      [],
      `Unexpected Viewer Spine 4.1 error diagnostics: ${JSON.stringify(viewer41.value.value.diagnostics)}`,
    )
    const viewer41Stats = await inspectPngColors(viewer41.imageBase64)
    assert.ok(viewer41Stats.nonBg > 4_000, `Expected visible Spine 4.1 pixels in Viewer, got ${JSON.stringify(viewer41Stats)}`)

    // Switch `mood` controller to page "2" (summer skin + jump animation via gearAni) and verify live visual change!
    const moodCtrl = (viewer41Obs.controllers ?? []).find((c: any) => c.name === "mood")
    assert.ok(moodCtrl, "MascotPreview mood controller must exist")
    const updatedMood = await call("update_render_session", {
      renderSessionId: viewer41.value.renderSessionId,
      requestId: randomUUID(),
      expectedStateVersion: viewer41.value.semanticStateVersion,
      operations: [{ op: "set-controller-page", targetId: viewer41Obs.objectTree.id, controllerName: "mood", pageId: "2" }],
    })
    const summerCapture = await call("capture_render_screenshot", {
      renderSessionId: viewer41.value.renderSessionId,
      requestId: randomUUID(),
      afterStateVersion: updatedMood.value.semanticStateVersion,
      afterViewStateVersion: updatedMood.value.viewStateVersion,
    })
    assert.ok(summerCapture.imageBase64, "Viewer Spine 4.1 summer skin capture must return PNG")
    await writeFile(path.join(evidenceDir, "spine41-viewer-summer.png"), Buffer.from(summerCapture.imageBase64, "base64"))
    const moodDiff = await diffPngPixels(viewer41.imageBase64, summerCapture.imageBase64)
    assert.ok(moodDiff > 150, `Expected gearAni skin/animation switch to change pixels, got diff=${moodDiff}`)

    // --- 2. Spine 4.1.24 (jelly-match-demo MascotPreview) in Player (published `.fui` + `.atlas` + `.png`) ---
    const pub41 = (await call("publish_artifact", { sessionId: jellySessionId, expectedRevision: jellyOpen.data.revision })).value
    await page.goto(`${pub41.artifact.playerUrl}?token=${host.token}`, { waitUntil: "domcontentloaded" })
    await page.getByText("AGENT READY", { exact: true }).waitFor()
    const player41 = await call("render_artifact_component", {
      artifactId: pub41.artifact.artifactId,
      packageId: "s4vx0zb0",
      componentId: "cmnc0010",
      requestId: randomUUID(),
      capture: true,
    })
    assert.ok(player41.imageBase64, "Player Spine 4.1 capture must return PNG")
    await writeFile(path.join(evidenceDir, "spine41-player.png"), Buffer.from(player41.imageBase64, "base64"))
    const playerMascot = findNodeByName(player41.value.value.observation.objectTree, "spineMascot")
    assert.ok(playerMascot, "Player observation must contain spineMascot")
    assert.equal(playerMascot.type, "GLoader3D", `Expected Player GLoader3D, got ${playerMascot.type}`)
    const player41Stats = await inspectPngColors(player41.imageBase64)
    assert.ok(player41Stats.nonBg > 4_000, `Expected visible Spine 4.1 pixels in Player, got ${JSON.stringify(player41Stats)}`)

    // --- 3. Multi-version Spine 3.7 + 3.8 + 4.0 + 4.2 coexisting on one stage in Viewer + Player ---
    const multiOpen = await backend("open_session", { projectPath: multiRoot })
    assert.equal(multiOpen.ok, true)
    const multiSessionId = multiOpen.data.sessionId as string
    sessionIds.push(multiSessionId)

    const previewMulti = (await call("open_session_preview", { sessionId: multiSessionId, expectedRevision: multiOpen.data.revision })).value.project
    await page.goto(`${previewMulti.viewerUrl}?token=${host.token}`, { waitUntil: "domcontentloaded" })
    await page.getByText("AGENT READY", { exact: true }).waitFor()
    const viewerMulti = await call("render_component_preview", {
      projectId: previewMulti.projectId,
      packageId: "SPMVPKG1",
      componentId: "CMPMV001",
      requestId: randomUUID(),
      capture: true,
    })
    assert.ok(viewerMulti.imageBase64, "Viewer multi-version Spine capture must return PNG")
    await writeFile(path.join(evidenceDir, "spine-multiver-viewer.png"), Buffer.from(viewerMulti.imageBase64, "base64"))
    for (const nodeName of ["spine37Node", "spine38Node", "spine40Node", "spine42Node"]) {
      const node = findNodeByName(viewerMulti.value.value.observation.objectTree, nodeName)
      assert.equal(node?.type, "GLoader3D", `${nodeName} must render as real GLoader3D in Viewer`)
    }
    const viewerMultiStats = await inspectPngColors(viewerMulti.imageBase64)
    assert.ok(viewerMultiStats.green >= 2_500, `Expected Spine 3.7 green pixels in Viewer, got ${JSON.stringify(viewerMultiStats)}`)
    assert.ok(viewerMultiStats.magenta >= 2_500, `Expected Spine 3.8 magenta pixels in Viewer, got ${JSON.stringify(viewerMultiStats)}`)
    assert.ok(viewerMultiStats.yellow >= 2_500, `Expected Spine 4.0 yellow pixels in Viewer, got ${JSON.stringify(viewerMultiStats)}`)
    assert.ok(viewerMultiStats.cyan >= 2_500, `Expected Spine 4.2 cyan pixels in Viewer, got ${JSON.stringify(viewerMultiStats)}`)

    const pubMulti = (await call("publish_artifact", { sessionId: multiSessionId, expectedRevision: multiOpen.data.revision })).value
    await page.goto(`${pubMulti.artifact.playerUrl}?token=${host.token}`, { waitUntil: "domcontentloaded" })
    await page.getByText("AGENT READY", { exact: true }).waitFor()
    const playerMulti = await call("render_artifact_component", {
      artifactId: pubMulti.artifact.artifactId,
      packageId: "SPMVPKG1",
      componentId: "CMPMV001",
      requestId: randomUUID(),
      capture: true,
    })
    assert.ok(playerMulti.imageBase64, "Player multi-version Spine capture must return PNG")
    await writeFile(path.join(evidenceDir, "spine-multiver-player.png"), Buffer.from(playerMulti.imageBase64, "base64"))
    const playerMultiStats = await inspectPngColors(playerMulti.imageBase64)
    assert.ok(playerMultiStats.green >= 2_500, `Expected Spine 3.7 green pixels in Player, got ${JSON.stringify(playerMultiStats)}`)
    assert.ok(playerMultiStats.magenta >= 2_500, `Expected Spine 3.8 magenta pixels in Player, got ${JSON.stringify(playerMultiStats)}`)
    assert.ok(playerMultiStats.yellow >= 2_500, `Expected Spine 4.0 yellow pixels in Player, got ${JSON.stringify(playerMultiStats)}`)
    assert.ok(playerMultiStats.cyan >= 2_500, `Expected Spine 4.2 cyan pixels in Player, got ${JSON.stringify(playerMultiStats)}`)

    assert.deepEqual(errors, [], `Spine smoke encountered runtime errors: ${errors.join(" | ")}`)
    return {
      versionsVerified: ["3.7", "3.8", "4.0", "4.1", "4.2"],
      spine41ViewerPixels: viewer41Stats.nonBg,
      spine41GearAniDiffPixels: moodDiff,
      spine41PlayerPixels: player41Stats.nonBg,
      multiVerViewer: {
        v37Green: viewerMultiStats.green,
        v38Magenta: viewerMultiStats.magenta,
        v40Yellow: viewerMultiStats.yellow,
        v42Cyan: viewerMultiStats.cyan,
      },
      multiVerPlayer: {
        v37Green: playerMultiStats.green,
        v38Magenta: playerMultiStats.magenta,
        v40Yellow: playerMultiStats.yellow,
        v42Cyan: playerMultiStats.cyan,
      },
    }
  } finally {
    for (const sid of sessionIds) {
      await backend("close_session", { sessionId: sid }).catch(() => undefined)
    }
    await transport.terminateSession().catch(() => undefined)
    await client.close()
    await page.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const root = await mkdtemp(path.join(tmpdir(), "maker-spine-smoke-"))
  const evidence = path.resolve("test-results", "spine-smoke")
  await mkdir(evidence, { recursive: true })
  const host = await startMakerHost({
    port: 0,
    dataDir: path.join(root, "host"),
    runtime: createNodeBackendRuntime({ allowedProjectRoots: [root] }),
  })
  const browser = await chromium.launch({
    headless: true,
    channel: process.env.FAIRYGUI_MAKER_BROWSER_CHANNEL ?? "chromium",
    args: ["--use-gl=angle", "--use-angle=swiftshader"],
  })
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
    const result = await spineRuntimeSmoke(context, host, root, evidence)
    console.log(JSON.stringify(result, null, 2))
  } finally {
    await browser.close()
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
}
