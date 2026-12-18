import assert from "node:assert/strict"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import sharp from "sharp"

import { VisualBaselineStore, type VisualEnvironment } from "../src/server/visual-baselines"
import { startMakerHost } from "../src/server/index"

const environment: VisualEnvironment = {
  runtimeProfile: "layaair-3.3.10/fairygui",
  mode: "player",
  userAgent: "test-agent",
  view: { zoom: 1, background: "#202226", width: 320, height: 200 },
  image: { width: 4, height: 4 },
}
const png = (color: { r: number; g: number; b: number }) => sharp({ create: { width: 4, height: 4, channels: 4, background: { ...color, alpha: 1 } } }).png().toBuffer()

test("visual baselines are named safely, replaced only explicitly, keep bounded history and survive restarts", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "maker-visual-baselines-"))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const store = new VisualBaselineStore(dataDir)
  await store.init()
  const red = await png({ r: 255, g: 0, b: 0 })
  const save = (replace: boolean, reason: string | null, image = red) => store.save({ suite: "hud", key: "reward/claimable", png: image, environment, source: { artifactId: "artifact_x" }, replace, reason })

  const first = await save(false, null)
  assert.equal(first.ok, true)
  assert.equal(first.ok && first.baseline.revision, 1)
  const duplicate = await save(false, null)
  assert.equal(duplicate.ok, false)
  assert.equal(!duplicate.ok && duplicate.code, "visual_baseline_exists")
  assert.deepEqual(await store.readImage("hud", "reward/claimable"), red)

  for (let revision = 2; revision <= 8; revision += 1) {
    const replaced = await save(true, `accepted change ${revision}`, await png({ r: revision * 20, g: 0, b: 0 }))
    assert.equal(replaced.ok && replaced.baseline.revision, revision)
    assert.equal(replaced.ok && replaced.replaced, revision - 1)
  }
  const history = (await readdir(path.join(dataDir, "visual-baselines", "hud", "reward", "claimable", "history"))).filter((name) => name.endsWith(".json")).sort()
  assert.deepEqual(history, ["3.json", "4.json", "5.json", "6.json", "7.json"], "only the newest five superseded revisions are kept")

  await store.recordComparison("hud", "reward/claimable", {
    comparedAt: new Date().toISOString(), baselineRevision: 8, identical: false, withinTolerance: false, environmentDifferences: ["userAgent"],
    metrics: { width: 4, height: 4, totalPixels: 16, differentPixels: 16, meanAbsoluteError: 10, maxChannelDelta: 40 },
  }, red)
  await save(false, null).then((result) => assert.equal(result.ok, false))
  await store.save({ suite: "hud", key: "title", png: red, environment, source: {}, replace: false, reason: null })
  await store.save({ suite: "menu", key: "main", png: red, environment, source: {}, replace: false, reason: null })

  const reopened = new VisualBaselineStore(dataDir)
  await reopened.init()
  const all = await reopened.list()
  assert.deepEqual(all.map(({ suite, key }) => `${suite}/${key}`), ["hud/reward/claimable", "hud/title", "menu/main"])
  assert.equal(all[0].revision, 8)
  assert.equal(all[0].reason, "accepted change 8")
  assert.deepEqual(all[0].lastComparison?.environmentDifferences, ["userAgent"])
  assert.deepEqual((await reopened.list("menu")).map(({ key }) => key), ["main"])

  for (const [suite, key] of [["..", "x"], ["hud", "../escape"], ["hud", "a/b/c/d/e"], ["hud", ".hidden"], ["", "x"], ["hud", "a b"]]) {
    await assert.rejects(store.save({ suite, key, png: red, environment, source: {}, replace: false, reason: null }), /suite|key/)
  }

  const detail = await reopened.detail("hud", "reward/claimable")
  assert.ok(detail)
  assert.equal(detail.baseline.revision, 8)
  assert.equal(detail.hasLastDiff, true)
  assert.deepEqual(detail.history.map(({ revision }) => revision), [7, 6, 5, 4, 3])
  assert.deepEqual(await reopened.readLastDiff("hud", "reward/claimable"), red)
  assert.ok((await reopened.readHistoryImage("hud", "reward/claimable", 7))?.byteLength)
  assert.equal(await reopened.readHistoryImage("hud", "reward/claimable", 99), null)
})

test("Host exposes read-only visual baseline REST endpoints and Workbench route", async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "maker-visual-baselines-api-"))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const store = new VisualBaselineStore(dataDir)
  await store.init()
  const v1 = await png({ r: 20, g: 40, b: 200 })
  const v2 = await png({ r: 220, g: 40, b: 40 })
  const diff = await png({ r: 255, g: 0, b: 255 })
  await store.save({ suite: "card", key: "Card/default", png: v1, environment, source: { artifactId: "artifact_1" }, replace: false, reason: null })
  await store.save({ suite: "card", key: "Card/default", png: v2, environment, source: { artifactId: "artifact_2" }, replace: true, reason: "red badge" })
  await store.recordComparison("card", "Card/default", {
    comparedAt: new Date().toISOString(), baselineRevision: 2, identical: false, withinTolerance: false, environmentDifferences: [],
    metrics: { width: 4, height: 4, totalPixels: 16, differentPixels: 4, meanAbsoluteError: 12, maxChannelDelta: 200 },
  }, diff)

  const host = await startMakerHost({ port: 0, dataDir })
  const headers = { Authorization: `Bearer ${host.token}` }
  try {
    assert.equal((await fetch(`${host.origin}/api/visual-baselines`)).status, 401)
    assert.equal((await fetch(`${host.origin}/visual-baselines`, { headers })).status, 200)

    const listed = await fetch(`${host.origin}/api/visual-baselines`, { headers }).then((response) => response.json()) as { baselines: Array<{ suite: string; key: string; revision: number }> }
    assert.deepEqual(listed.baselines.map(({ suite, key, revision }) => `${suite}/${key}@${revision}`), ["card/Card/default@2"])

    const detailResponse = await fetch(`${host.origin}/api/visual-baselines/detail?suite=card&key=${encodeURIComponent("Card/default")}`, { headers })
    assert.equal(detailResponse.status, 200)
    const detail = await detailResponse.json() as { baseline: { revision: number }; hasLastDiff: boolean; history: Array<{ revision: number }> }
    assert.equal(detail.baseline.revision, 2)
    assert.equal(detail.hasLastDiff, true)
    assert.deepEqual(detail.history.map(({ revision }) => revision), [1])

    const currentImg = await fetch(`${host.origin}/api/visual-baselines/image?suite=card&key=${encodeURIComponent("Card/default")}&kind=baseline`, { headers })
    assert.equal(currentImg.status, 200)
    assert.equal(currentImg.headers.get("content-type"), "image/png")
    assert.equal(currentImg.headers.get("content-security-policy"), "default-src 'none'; sandbox")
    assert.deepEqual(Buffer.from(await currentImg.arrayBuffer()), v2)

    const diffImg = await fetch(`${host.origin}/api/visual-baselines/image?suite=card&key=${encodeURIComponent("Card/default")}&kind=diff`, { headers })
    assert.deepEqual(Buffer.from(await diffImg.arrayBuffer()), diff)

    const historyImg = await fetch(`${host.origin}/api/visual-baselines/image?suite=card&key=${encodeURIComponent("Card/default")}&kind=history&revision=1`, { headers })
    assert.deepEqual(Buffer.from(await historyImg.arrayBuffer()), v1)

    assert.equal((await fetch(`${host.origin}/api/visual-baselines/image?suite=card&key=${encodeURIComponent("Card/default")}&kind=history`, { headers })).status, 400)
    assert.equal((await fetch(`${host.origin}/api/visual-baselines/detail?suite=..&key=x`, { headers })).status, 400)
    assert.equal((await fetch(`${host.origin}/api/visual-baselines/detail?suite=card&key=missing`, { headers })).status, 404)
  } finally {
    await host.close()
  }
})
