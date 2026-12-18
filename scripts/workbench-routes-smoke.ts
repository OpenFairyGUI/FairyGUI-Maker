import assert from "node:assert/strict"
import path from "node:path"
import type { BrowserContext } from "playwright"
import type { createBrowserEvidence } from "./browser-evidence"

export async function workbenchRoutesSmoke(context: BrowserContext, origin: string, evidence: Awaited<ReturnType<typeof createBrowserEvidence>>) {
  const page = await context.newPage()
  const scripts: string[] = [], errors: string[] = []
  page.on("request", (request) => { if (request.resourceType() === "script") scripts.push(request.url()) })
  page.on("pageerror", (error) => errors.push(error.message))
  const loaded = (chunk: string) => scripts.some((url) => new RegExp(`\\/${chunk}-[^/]+\\.js$`).test(url))
  const faultUrl = "**/api/import-drafts?limit=100"
  try {
    await page.goto(origin)
    await page.getByRole("button", { name: "授权并创建项目", exact: true }).waitFor()
    assert.ok(loaded("dashboard"), "Dashboard route chunk did not load")
    for (const [chunk, label] of [
      ["design-import", "Design Import"],
      ["project-viewer", "Viewer"],
      ["artifact-player", "Player"],
      ["asset-manager", "Asset Manager"],
      ["visual-baselines", "Visual Baselines"],
    ] as const) {
      assert.equal(loaded(chunk), false, `Dashboard eagerly loaded ${label} (${chunk})`)
    }
    // Deliberately malformed success data throws during rendering, not during fetch.
    await page.route(faultUrl, (route) => route.fulfill({ json: { drafts: [null] } }))
    evidence.phase("workbench-route-fault")
    await page.getByRole("link", { name: "Design Import", exact: true }).click()
    await page.getByRole("alert").filter({ hasText: "此功能页面发生错误" }).waitFor()
    await page.waitForURL(`${origin}/design-import`)
    assert.ok(loaded("design-import"), "Design Import did not load on navigation")
    await page.getByRole("navigation", { name: "Maker Workbench 模块" }).waitFor()
    await page.screenshot({ path: path.join(evidence.directory, "feature-route-error.png") })
    await page.getByRole("link", { name: "Viewer", exact: true }).click()
    await page.waitForURL(`${origin}/viewer`)
    await page.getByRole("heading", { name: "Viewer", exact: true }).waitFor()
    assert.ok(loaded("project-viewer"), "Viewer did not load on navigation")
    assert.equal(await page.getByRole("alert").count(), 0, "Feature error replaced the Workbench shell")
    await page.getByRole("link", { name: "Player", exact: true }).click()
    await page.waitForURL(`${origin}/player`)
    await page.getByRole("heading", { name: "Player", exact: true }).waitFor()
    assert.ok(loaded("artifact-player"), "Player did not load on navigation")
    await page.getByRole("link", { name: "Asset Manager", exact: true }).click()
    await page.waitForURL(`${origin}/asset-manager`)
    await page.getByRole("heading", { name: "Asset Manager", exact: true }).waitFor()
    assert.ok(loaded("asset-manager"), "Asset Manager did not load on navigation")
    await page.getByRole("link", { name: "Visual Baselines", exact: true }).click()
    await page.waitForURL(`${origin}/visual-baselines`)
    await page.getByRole("heading", { name: "Visual Baselines", exact: true }).waitFor()
    assert.ok(loaded("visual-baselines"), "Visual Baselines did not load on navigation")
    await page.goto(`${origin}/design-import`)
    await page.getByRole("alert").filter({ hasText: "此功能页面发生错误" }).waitFor()
    await page.unroute(faultUrl)
    await page.getByRole("button", { name: "重新加载页面", exact: true }).click()
    await page.getByRole("heading", { name: "设计稿导入", exact: true }).waitFor()
    await page.getByText("还没有 Import Draft。", { exact: true }).waitFor()
    assert.equal(await page.getByRole("alert").count(), 0)
    assert.deepEqual(errors, [], "Render exception escaped the route boundary")
    evidence.phase("workbench-route-recovered")
    return { lazyRoutes: ["dashboard", "design-import", "project-viewer", "artifact-player", "asset-manager", "visual-baselines"], renderErrorIsolated: true, navigation: true, reloadRecovery: true }
  } finally { await page.close() }
}
