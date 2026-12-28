import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { chromium, type BrowserContext } from "playwright"
import { createNodeBackendRuntime } from "@openfairygui/backend/node"
import { startMakerHost } from "../src/server/index"

/** Builds a tiny valid 8-bit mono PCM WAV (~40ms silent/click pulse) so Viewer can preload and play GButton.sound. */
function buildTinyWavBytes(): number[] {
  const sampleRate = 8000
  const numSamples = 320
  const buf = new Uint8Array(44 + numSamples)
  const view = new DataView(buf.buffer)
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) buf[off + i] = s.charCodeAt(i)
  }
  writeStr(0, "RIFF")
  view.setUint32(4, 36 + numSamples, true)
  writeStr(8, "WAVE")
  writeStr(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate, true)
  view.setUint16(32, 1, true)
  view.setUint16(34, 8, true)
  writeStr(36, "data")
  view.setUint32(40, numSamples, true)
  for (let i = 0; i < numSamples; i += 1) {
    buf[44 + i] = 128 + Math.round(Math.sin(i * 0.4) * 20)
  }
  return Array.from(buf)
}

/** Verifies button center-pivot scaling (downEffect=scale), dark effect (no alpha fade), root-button zoom centering, component-level Relations, fullscreen fitMode, live strings.xml, ColorFilter, GButton.sound, and interactive GearTween in Viewer. */
export async function buttonPivotRelationsSmoke(
  context: BrowserContext,
  origin: string,
  call: (name: string, args: Record<string, unknown>) => Promise<any>,
) {
  const page = await context.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.message))

  const binaryFiles: Record<string, number[]> = {
    "assets/Main/click.wav": buildTinyWavBytes(),
  }

  const files: Record<string, string> = {
    "Demo.fairy": '<projectDescription id="verify-pivot-rel" type="Layabox" version="5.0" />',
    "assets/Main/package.xml": '<packageDescription id="MAINPKG1"><resources>'
      + '<sound id="SNDCLK01" name="click.wav" path="/" exported="true" />'
      + '<component id="BTNSCALE" name="ScaleButton.xml" path="/" exported="true" />'
      + '<component id="BTNDARK1" name="DarkButton.xml" path="/" exported="true" />'
      + '<component id="AUTOTAG1" name="AutoTag.xml" path="/" exported="true" />'
      + '<component id="MAINPNL1" name="MainPanel.xml" path="/" exported="true" />'
      + '</resources></packageDescription>',
    "assets/Main/ScaleButton.xml": '<component size="200,64" extention="Button">'
      + '<controller name="button" pages="0,up,1,down,2,over,3,selectedOver" selected="0"/>'
      + '<displayList>'
      + '<graph id="n0_bg" name="bg" xy="0,0" size="200,64" type="rect" fillColor="#ff3b82f6"><relation target="" sidePair="width-width,height-height"/></graph>'
      + '<text id="n1_title" name="title" xy="0,0" size="200,64" fontSize="22" color="#ffffff" align="center" vAlign="middle" autoSize="none" text="Play"><relation target="" sidePair="width-width,height-height"/></text>'
      + '</displayList>'
      + '<Button downEffect="scale" downEffectValue="0.9" sound="ui://MAINPKG1SNDCLK01" volume="0.8"/>'
      + '</component>',
    "assets/Main/DarkButton.xml": '<component size="160,56" extention="Button">'
      + '<controller name="button" pages="0,up,1,down,2,over,3,selectedOver" selected="0"/>'
      + '<displayList>'
      + '<graph id="n0_bg" name="bg" xy="0,0" size="160,56" type="rect" fillColor="#ff10b981"><relation target="" sidePair="width-width,height-height"/></graph>'
      + '<text id="n1_title" name="title" xy="0,0" size="160,56" fontSize="20" color="#ffffff" align="center" vAlign="middle" autoSize="none" text="Dark"><relation target="" sidePair="width-width,height-height"/></text>'
      + '</displayList>'
      + '<Button downEffect="dark" downEffectValue="0.7"/>'
      + '</component>',
    "assets/Main/AutoTag.xml": '<component size="100,36" extention="Label">'
      + '<displayList>'
      + '<graph id="n0_bg" name="bg" xy="0,0" size="100,36" type="rect" fillColor="#fff59e0b"><relation target="" sidePair="width-width,height-height"/></graph>'
      + '<text id="n1_title" name="title" xy="16,4" size="68,28" fontSize="18" color="#111827" autoSize="both" text="Tag"/>'
      + '</displayList>'
      + '<relation target="n1_title" sidePair="width-width"/>'
      + '</component>',
    "assets/Main/MainPanel.xml": '<component size="600,400">'
      + '<controller name="panelState" pages="0,idle,1,active" selected="0"/>'
      + '<displayList>'
      + '<graph id="n_bg" name="panelBg" xy="0,0" size="600,400" type="rect" fillColor="#ff1e293b"><relation target="" sidePair="width-width,height-height"/></graph>'
      + '<graph id="n_tr" name="topRightHud" xy="520,20" size="60,40" type="rect" fillColor="#ffef4444" filter="color" filterData="0.2,0.1,-0.6,0"><relation target="" sidePair="right-right,top-top"/></graph>'
      + '<graph id="n_slider" name="tweenBox" xy="40,330" size="60,30" type="rect" fillColor="#ff38bdf8"><gearXY controller="panelState" pages="1" values="360,330" default="40,330" tween="true" duration="0.16"/></graph>'
      + '<component id="n0_btn" name="playBtn" src="BTNSCALE" xy="150,140" size="280,80"><Button title="Start Game" controller="panelState" page="1"/></component>'
      + '<component id="n1_dark" name="darkBtn" src="BTNDARK1" xy="150,260" size="160,56"><Button title="Hold Dark"/></component>'
      + '<component id="n2_tag" name="autoTag" src="AUTOTAG1" xy="40,40"><Label title="Super Long Responsive Tag Label"/></component>'
      + '</displayList>'
      + '</component>',
  }

  try {
    await page.goto(origin)
    await page.evaluate(`(async () => {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("button-pivot-relations-smoke", {create:true});
      for (const [p, content] of Object.entries(${JSON.stringify(files)})) {
        const parts = p.split("/"); const name = parts.pop(); let dir = root;
        for (const part of parts) dir = await dir.getDirectoryHandle(part, {create:true});
        const w = await (await dir.getFileHandle(name, {create:true})).createWritable(); await w.write(content); await w.close();
      }
      for (const [p, bytes] of Object.entries(${JSON.stringify(binaryFiles)})) {
        const parts = p.split("/"); const name = parts.pop(); let dir = root;
        for (const part of parts) dir = await dir.getDirectoryHandle(part, {create:true});
        const w = await (await dir.getFileHandle(name, {create:true})).createWritable(); await w.write(new Uint8Array(bytes)); await w.close();
      }
      Object.defineProperty(window, "showDirectoryPicker", {configurable:true, value:async () => root});
    })()`)
    const creation = page.waitForResponse((r) => r.url() === `${origin}/api/projects` && r.request().method() === "POST")
    await page.getByRole("button", { name: "授权并创建项目", exact: true }).click()
    const created = await creation
    assert.equal(created.status(), 201, await created.text())
    const { project } = await created.json()

    const registration = page.waitForResponse((r) => r.url() === `${origin}/api/renderers` && r.request().method() === "POST" && r.status() === 201)
    await page.goto(project.viewerUrl)
    await registration
    await page.getByText("AGENT READY", { exact: true }).waitFor()

    const renderMain = (await call("render_component_preview", {
      projectId: project.projectId,
      packageId: "MAINPKG1",
      componentId: "MAINPNL1",
      requestId: randomUUID(),
    })).value
    assert.ok(renderMain.renderSessionId)

    const frame = page.frames().find((f) => f.url().includes("/viewer-runtime.html"))
    assert.ok(frame, "viewer-runtime iframe must exist")
    const iframeBox = await page.locator("iframe").boundingBox()
    assert.ok(iframeBox)

    const initialInfo = await frame.evaluate(() => {
      const fgui = (window as any).fgui
      const root = fgui.GRoot.inst.getChildAt(0)
      const btn = root.getChild("playBtn")
      const btnBg = btn.getChild("bg")
      const darkBtn = root.getChild("darkBtn")
      const autoTag = root.getChild("autoTag")
      const autoTagBg = autoTag.getChild("bg")
      const autoTagTitle = autoTag.getChild("title")
      const topRightHud = root.getChild("topRightHud")
      const tweenBox = root.getChild("tweenBox")
      const globalPt = btn.localToGlobal(btn.width / 2, btn.height / 2)
      const darkGlobalPt = darkBtn.localToGlobal(darkBtn.width / 2, darkBtn.height / 2)
      return {
        btn: {
          x: btn.x, y: btn.y, width: btn.width, height: btn.height,
          pivotX: btn.pivotX, pivotY: btn.pivotY, pivotAsAnchor: Boolean(btn.pivotAsAnchor),
          scaleX: btn.scaleX, scaleY: btn.scaleY,
          dispX: btn.displayObject.x, dispY: btn.displayObject.y,
          bgW: btnBg.width, bgH: btnBg.height,
          stageCenterX: globalPt.x, stageCenterY: globalPt.y,
        },
        darkBtn: {
          alpha: darkBtn.alpha,
          stageCenterX: darkGlobalPt.x, stageCenterY: darkGlobalPt.y,
        },
        autoTag: {
          width: autoTag.width,
          bgWidth: autoTagBg.width,
          titleWidth: autoTagTitle.width,
          titleText: autoTagTitle.text,
        },
        colorFilterCount: Array.isArray(topRightHud.displayObject?.filters) ? topRightHud.displayObject.filters.length : 0,
        tweenBoxInitialX: tweenBox.x,
        canvasRect: document.querySelector("canvas")!.getBoundingClientRect().toJSON(),
        stageW: (window as any).Laya.stage.width,
        stageH: (window as any).Laya.stage.height,
      }
    })

    assert.equal(initialInfo.btn.pivotX, 0.5, "Button with downEffect=scale must have pivotX=0.5")
    assert.equal(initialInfo.btn.pivotY, 0.5, "Button with downEffect=scale must have pivotY=0.5")
    assert.equal(initialInfo.btn.pivotAsAnchor, false)
    assert.equal(initialInfo.btn.bgW, 280, "Button bg must stretch to 280 via Size relation")
    assert.equal(initialInfo.btn.bgH, 80, "Button bg must stretch to 80 via Size relation")
    assert.ok(initialInfo.autoTag.width > 180, `AutoTag width (${initialInfo.autoTag.width}) must auto-expand via component-level relation`)
    assert.equal(Math.round(initialInfo.autoTag.bgWidth), Math.round(initialInfo.autoTag.width), "AutoTag bg must follow AutoTag width")
    assert.equal(initialInfo.colorFilterCount, 1, "ColorFilter node must attach a Laya.ColorFilter to displayObject.filters")
    assert.equal(initialInfo.tweenBoxInitialX, 40, "tweenBox must start at x=40 before controller transition")
    assert.equal(
      (renderMain.warnings ?? []).some((w: { code?: string }) => w.code === "filter_runtime_partial"),
      false,
      "color filter must not emit filter_runtime_partial warning",
    )

    const toClient = (sx: number, sy: number) => ({
      x: iframeBox.x + initialInfo.canvasRect.left + (sx / initialInfo.stageW) * initialInfo.canvasRect.width,
      y: iframeBox.y + initialInfo.canvasRect.top + (sy / initialInfo.stageH) * initialInfo.canvasRect.height,
    })
    const playPos = toClient(initialInfo.btn.stageCenterX, initialInfo.btn.stageCenterY)
    await page.mouse.move(playPos.x, playPos.y)
    await page.mouse.down()
    await page.waitForTimeout(80)

    const pressedBtn = await frame.evaluate(() => {
      const btn = (window as any).fgui.GRoot.inst.getChildAt(0).getChild("playBtn")
      return {
        scaleX: btn.scaleX, scaleY: btn.scaleY,
        dispX: btn.displayObject.x, dispY: btn.displayObject.y,
        width: btn.width, height: btn.height,
      }
    })
    assert.ok(Math.abs(pressedBtn.scaleX - 0.9) < 0.001, `expected scaleX=0.9, got ${pressedBtn.scaleX}`)
    assert.ok(Math.abs(pressedBtn.scaleY - 0.9) < 0.001, `expected scaleY=0.9, got ${pressedBtn.scaleY}`)
    const restCenterX = initialInfo.btn.dispX + (initialInfo.btn.width * initialInfo.btn.scaleX) / 2
    const restCenterY = initialInfo.btn.dispY + (initialInfo.btn.height * initialInfo.btn.scaleY) / 2
    const pressedCenterX = pressedBtn.dispX + (pressedBtn.width * pressedBtn.scaleX) / 2
    const pressedCenterY = pressedBtn.dispY + (pressedBtn.height * pressedBtn.scaleY) / 2
    assert.ok(Math.abs(pressedCenterX - restCenterX) < 0.5, `Button X center drifted: rest=${restCenterX}, pressed=${pressedCenterX}`)
    assert.ok(Math.abs(pressedCenterY - restCenterY) < 0.5, `Button Y center drifted: rest=${restCenterY}, pressed=${pressedCenterY}`)
    assert.ok(Math.abs((pressedBtn.dispX - initialInfo.btn.dispX) - 14) < 0.5, "dispX must shift right by +14px")
    assert.ok(Math.abs((pressedBtn.dispY - initialInfo.btn.dispY) - 4) < 0.5, "dispY must shift down by +4px")

    const waitInteractionSynced = () => page.waitForResponse(
      (r) => /\/api\/render-sessions\/[^/]+\/interactions$/.test(r.url()) && r.request().method() === "POST" && r.status() === 200,
    )

    const playClickSynced = waitInteractionSynced()
    await page.mouse.up()
    await playClickSynced
    await page.waitForTimeout(260)
    const releasedBtn = await frame.evaluate(() => {
      const root = (window as any).fgui.GRoot.inst.getChildAt(0)
      const btn = root.getChild("playBtn")
      const tweenBox = root.getChild("tweenBox")
      return { scaleX: btn.scaleX, scaleY: btn.scaleY, dispX: btn.displayObject.x, dispY: btn.displayObject.y, tweenBoxX: tweenBox.x }
    })
    assert.ok(Math.abs(releasedBtn.scaleX - 1) < 0.001)
    assert.ok(Math.abs(releasedBtn.dispX - initialInfo.btn.dispX) < 0.5)
    assert.ok(Math.abs(releasedBtn.tweenBoxX - 360) < 1, `human click GearXY tween must reach 360, got ${releasedBtn.tweenBoxX}`)

    // Programmatic controller change must remain instant & deterministic (no tween delay)
    const obsAfterClick = (await call("get_render_observation", {
      renderSessionId: renderMain.renderSessionId,
      requestId: randomUUID(),
      afterStateVersion: renderMain.stateVersion,
    })).value
    const obsPayload = obsAfterClick.value?.observation ?? obsAfterClick.value ?? obsAfterClick
    const panelTargetId: string =
      obsPayload.objectTree?.id
      ?? obsPayload.controllers?.find((c: { name?: string; targetId?: string }) => c.name === "panelState")?.targetId
    assert.ok(panelTargetId, `panelState targetId must be discoverable from observation: ${JSON.stringify(Object.keys(obsPayload))}`)
    await call("update_render_session", {
      renderSessionId: renderMain.renderSessionId,
      requestId: randomUUID(),
      expectedStateVersion: obsAfterClick.stateVersion,
      operations: [{ op: "set-controller-page", targetId: panelTargetId, controllerName: "panelState", pageId: "0" }],
    })
    const programmaticTweenBoxX = await frame.evaluate(() => (window as any).fgui.GRoot.inst.getChildAt(0).getChild("tweenBox").x)
    assert.equal(programmaticTweenBoxX, 40, "programmatic set-controller-page must snap tweenBox back to 40 instantaneously")

    const darkPos = toClient(initialInfo.darkBtn.stageCenterX, initialInfo.darkBtn.stageCenterY)
    await page.mouse.move(darkPos.x, darkPos.y)
    await page.mouse.down()
    await page.waitForTimeout(80)
    const pressedDark = await frame.evaluate(() => {
      const darkBtn = (window as any).fgui.GRoot.inst.getChildAt(0).getChild("darkBtn")
      return { alpha: darkBtn.alpha }
    })
    assert.equal(pressedDark.alpha, 1, "downEffect=dark must not fade alpha")
    const darkClickSynced = waitInteractionSynced()
    await page.mouse.up()
    await darkClickSynced

    // 1b. Verify true fullscreen fitMode triggers real FairyGUI Relations on MainPanel
    const fsView = (await call("set_render_view", {
      renderSessionId: renderMain.renderSessionId,
      requestId: randomUUID(),
      expectedViewStateVersion: renderMain.viewStateVersion,
      view: { width: 1000, height: 500, fitMode: "fullscreen" },
    })).value
    await page.waitForTimeout(80)
    const fullscreenInfo = await frame.evaluate(() => {
      const root = (window as any).fgui.GRoot.inst.getChildAt(0)
      const panelBg = root.getChild("panelBg")
      const topRightHud = root.getChild("topRightHud")
      return {
        rootW: root.width, rootH: root.height,
        bgW: panelBg.width, bgH: panelBg.height,
        hudX: topRightHud.x, hudY: topRightHud.y,
      }
    })
    assert.equal(fullscreenInfo.rootW, 1000, "fullscreen fitMode must resize root width to 1000")
    assert.equal(fullscreenInfo.rootH, 500, "fullscreen fitMode must resize root height to 500")
    assert.equal(fullscreenInfo.bgW, 1000, "panelBg must stretch to 1000 via Size relation")
    assert.equal(fullscreenInfo.bgH, 500, "panelBg must stretch to 500 via Size relation")
    assert.equal(fullscreenInfo.hudX, 920, "topRightHud must pin 20px from right edge (920)")
    assert.equal(fullscreenInfo.hudY, 20)

    // 1c. Verify live stringsXml localization updates button & AutoTag dynamically and restores cleanly
    const i18nXml = '<?xml version="1.0" encoding="utf-8"?><resources>'
      + '<string name="MAINPKG1MAINPNL1-n0_btn">Play Now!</string>'
      + '<string name="MAINPKG1MAINPNL1-n2_tag">EN Tag</string>'
      + '</resources>'
    const i18nView = (await call("set_render_view", {
      renderSessionId: renderMain.renderSessionId,
      requestId: randomUUID(),
      expectedViewStateVersion: fsView.viewStateVersion,
      view: { fitMode: "contain", locale: "en-US", stringsXml: i18nXml },
    })).value
    await page.waitForTimeout(80)
    const localizedInfo = await frame.evaluate(() => {
      const root = (window as any).fgui.GRoot.inst.getChildAt(0)
      const btn = root.getChild("playBtn")
      const tag = root.getChild("autoTag")
      return {
        rootW: root.width,
        rootH: root.height,
        btnTitle: btn.getChild("title").text,
        tagTitle: tag.getChild("title").text,
        tagWidth: tag.width,
      }
    })
    assert.equal(localizedInfo.rootW, 600, "contain fitMode must restore design width 600")
    assert.equal(localizedInfo.rootH, 400, "contain fitMode must restore design height 400")
    assert.equal(localizedInfo.btnTitle, "Play Now!", "live stringsXml must translate button title")
    assert.equal(localizedInfo.tagTitle, "EN Tag", "live stringsXml must translate label title")
    assert.ok(localizedInfo.tagWidth < initialInfo.autoTag.width, "AutoTag must shrink to match shorter English text")

    await call("set_render_view", {
      renderSessionId: renderMain.renderSessionId,
      requestId: randomUUID(),
      expectedViewStateVersion: i18nView.viewStateVersion,
      view: { locale: "", stringsXml: "" },
    })
    await page.waitForTimeout(60)
    const restoredTitle = await frame.evaluate(() => (window as any).fgui.GRoot.inst.getChildAt(0).getChild("playBtn").getChild("title").text)
    assert.equal(restoredTitle, "Start Game", "clearing locale/stringsXml must restore source language")

    const renderRootBtn = (await call("render_component_preview", {
      projectId: project.projectId,
      packageId: "MAINPKG1",
      componentId: "BTNSCALE",
      requestId: randomUUID(),
    })).value
    await call("set_render_view", {
      renderSessionId: renderRootBtn.renderSessionId,
      requestId: randomUUID(),
      expectedViewStateVersion: renderRootBtn.viewStateVersion,
      view: { zoom: 1.5 },
    })
    await page.waitForTimeout(80)
    const rootBefore = await frame.evaluate(() => {
      const cur = (window as any).fgui.GRoot.inst.getChildAt(0)
      const pt = cur.localToGlobal(cur.width / 2, cur.height / 2)
      return {
        scaleX: cur.scaleX, scaleY: cur.scaleY,
        dispX: cur.displayObject.x, dispY: cur.displayObject.y,
        width: cur.width, height: cur.height,
        stageCenterX: pt.x, stageCenterY: pt.y,
        stageW: (window as any).Laya.stage.width,
        stageH: (window as any).Laya.stage.height,
        canvasRect: document.querySelector("canvas")!.getBoundingClientRect().toJSON(),
      }
    })
    assert.ok(Math.abs(rootBefore.scaleX - 1.5) < 0.01)
    const rootClient = {
      x: iframeBox.x + rootBefore.canvasRect.left + (rootBefore.stageCenterX / rootBefore.stageW) * rootBefore.canvasRect.width,
      y: iframeBox.y + rootBefore.canvasRect.top + (rootBefore.stageCenterY / rootBefore.stageH) * rootBefore.canvasRect.height,
    }
    await page.mouse.move(rootClient.x, rootClient.y)
    await page.mouse.down()
    await page.waitForTimeout(80)
    const rootPressed = await frame.evaluate(() => {
      const cur = (window as any).fgui.GRoot.inst.getChildAt(0)
      return { scaleX: cur.scaleX, scaleY: cur.scaleY, dispX: cur.displayObject.x, dispY: cur.displayObject.y, width: cur.width, height: cur.height }
    })
    assert.ok(Math.abs(rootPressed.scaleX - 1.35) < 0.01, `expected 1.5*0.9=1.35, got ${rootPressed.scaleX}`)
    const rootRestCx = rootBefore.dispX + (rootBefore.width * rootBefore.scaleX) / 2
    const rootRestCy = rootBefore.dispY + (rootBefore.height * rootBefore.scaleY) / 2
    const rootPressCx = rootPressed.dispX + (rootPressed.width * rootPressed.scaleX) / 2
    const rootPressCy = rootPressed.dispY + (rootPressed.height * rootPressed.scaleY) / 2
    assert.ok(Math.abs(rootPressCx - rootRestCx) < 1, `Root button X center drifted: rest=${rootRestCx}, press=${rootPressCx}`)
    assert.ok(Math.abs(rootPressCy - rootRestCy) < 1, `Root button Y center drifted: rest=${rootRestCy}, press=${rootPressCy}`)
    const rootClickSynced = waitInteractionSynced()
    await page.mouse.up()
    await rootClickSynced

    assert.deepEqual(pageErrors, [])
    return {
      buttonCenterPivot: { pivotX: initialInfo.btn.pivotX, pivotY: initialInfo.btn.pivotY, restCenter: [restCenterX, restCenterY], pressedCenter: [pressedCenterX, pressedCenterY] },
      rootButtonZoomCenter: { restScale: rootBefore.scaleX, pressedScale: rootPressed.scaleX, restCenter: [rootRestCx, rootRestCy], pressedCenter: [rootPressCx, rootPressCy] },
      autoTagComponentRelation: initialInfo.autoTag,
      fullscreenResponsive: fullscreenInfo,
      liveLocalization: localizedInfo,
      colorFilterApplied: initialInfo.colorFilterCount === 1,
      gearTweenHumanAndProgrammatic: { afterHumanClickX: releasedBtn.tweenBoxX, afterProgrammaticSnapX: programmaticTweenBoxX },
      darkEffectAlphaPreserved: pressedDark.alpha === 1,
    }
  } finally {
    await page.close()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const token = "pivot-rel-verify-token-24chars"
  const dataDir = await mkdtemp(path.join(tmpdir(), "fgui-pivot-rel-"))
  let host: Awaited<ReturnType<typeof startMakerHost>> | undefined
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    host = await startMakerHost({ port: 0, token, dataDir, runtime: createNodeBackendRuntime({ allowedProjectRoots: [dataDir] }) })
    const initRes = await fetch(`${host.origin}/mcp`, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "verify", version: "1.0.0" } },
      }),
    })
    assert.equal(initRes.status, 200)
    const mcpSessionId = initRes.headers.get("mcp-session-id")!
    let callId = 2
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await fetch(`${host!.origin}/mcp`, {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Mcp-Session-Id": mcpSessionId,
          "MCP-Protocol-Version": "2025-11-25",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: callId++, method: "tools/call", params: { name, arguments: args } }),
      })
      const body = await response.json() as any
      if (!response.ok || body.error || body.result?.isError) throw new Error(`${name}: ${JSON.stringify(body)}`)
      const text = body.result.content.find((c: any) => c.type === "text")?.text
      return { body, value: text ? JSON.parse(text) : undefined }
    }
    for (const channel of ["chrome", "msedge", undefined] as const) {
      try {
        browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}) })
        break
      } catch {
        // Try next available browser channel.
      }
    }
    if (!browser) throw new Error("No local Chrome/Edge/Playwright Chromium executable available")
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
    const authPage = await context.newPage()
    await authPage.goto(`${host.origin}/?token=${token}`, { waitUntil: "domcontentloaded" })
    await authPage.close()
    const result = await buttonPivotRelationsSmoke(context, host.origin, call)
    console.log(JSON.stringify({ ok: true, ...result }, null, 2))
  } finally {
    await browser?.close()
    await host?.close()
    await rm(dataDir, { recursive: true, force: true })
  }
}
