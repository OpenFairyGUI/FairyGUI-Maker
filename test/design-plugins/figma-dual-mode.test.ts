import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import sharp from "sharp"

import { parseMakerImportBundleV1 } from "../../src/design-import/bundle"
import { DesignPluginHost } from "../../src/design-plugins/host"
import { DesignPluginError, designHandoffMetaV1Schema } from "../../src/design-plugins/protocol"
import { DesignPluginRegistry } from "../../src/design-plugins/registry"
import {
  extractFigmaRestUrl,
  inspectFigmaRestUrl,
  isAllowedFigmaImageUrl,
  parseFigmaShareUrl,
  type FetchLike,
} from "../../src/design-plugins/figma/figma-rest"

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/design-import")

async function makePngBytes(width: number, height: number, color: { r: number; g: number; b: number }) {
  const buf = await sharp({
    create: { width, height, channels: 4, background: { ...color, alpha: 1 } },
  }).png().toBuffer()
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

async function readAllFiles(dir: string): Promise<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {}
  const visit = async (current: string, prefix: string) => {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) await visit(full, rel)
      else if (entry.isFile()) {
        const buf = await readFile(full)
        out[rel] = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      }
    }
  }
  await visit(dir, "")
  return out
}

test("parseFigmaShareUrl parses design/file/proto/branch URLs and rejects non-official origins; isAllowedFigmaImageUrl guards SSRF", () => {
  const a = parseFigmaShareUrl("https://www.figma.com/design/AbCdEf12345678/SignIn-Popup?node-id=12-34&t=xyz")
  assert.equal(a.fileKey, "AbCdEf12345678")
  assert.equal(a.nodeId, "12:34")

  const b = parseFigmaShareUrl("https://figma.com/file/FileKey12345678/branch/BranchKey987654/Title?node-id=5%3A9")
  assert.equal(b.fileKey, "BranchKey987654")
  assert.equal(b.nodeId, "5:9")

  const c = parseFigmaShareUrl("https://www.figma.com/proto/ProtoKey12345678/Demo")
  assert.equal(c.fileKey, "ProtoKey12345678")
  assert.equal(c.nodeId, null)

  assert.throws(() => parseFigmaShareUrl("http://www.figma.com/design/AbCdEf12345678/Test"), DesignPluginError)
  assert.throws(() => parseFigmaShareUrl("https://evil.example.com/design/AbCdEf12345678/Test"), DesignPluginError)
  assert.throws(() => parseFigmaShareUrl("https://www.figma.com/community/file/12345"), DesignPluginError)

  assert.equal(isAllowedFigmaImageUrl("https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/abc.png"), true)
  assert.equal(isAllowedFigmaImageUrl("https://s3-alpha-sig.figma.com/img/abc/123"), true)
  assert.equal(isAllowedFigmaImageUrl("https://evil.attacker.com/images/abc.png"), false)
  assert.equal(isAllowedFigmaImageUrl("http://127.0.0.1:3847/api/status"), false)
  assert.equal(isAllowedFigmaImageUrl("http://figma-alpha-api.s3.us-west-2.amazonaws.com/images/abc.png"), false)
})

test("Mode A (offline .fig): two-stage inspect & selective extract with Skia reference rendering across real .fig fixtures", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-fig-offline-"))
  const dataDir = path.join(tempRoot, "data")
  const registry = new DesignPluginRegistry({ dataDir })
  await registry.init()
  const host = new DesignPluginHost(registry)

  try {
    const health = await host.health("maker.builtin.figma")
    assert.equal(health.ready, true)
    assert.match(health.details ?? "", /@napi-rs\/canvas/)
    assert.match(health.details ?? "", /dual-mode/)

    for (const fixtureName of ["basic-shapes.fig", "clip-test.fig", "medium-complex.fig"]) {
      const figPath = path.join(FIXTURES_DIR, fixtureName)
      const previewDir = path.join(tempRoot, `preview-${fixtureName}`)
      const outDir = path.join(tempRoot, `out-${fixtureName}`)
      await mkdir(previewDir, { recursive: true })
      await mkdir(outDir, { recursive: true })

      const inspected = await host.inspect({ source: { kind: "file", path: figPath }, previewDir })
      assert.equal(inspected.plugin.manifest.id, "maker.builtin.figma")
      assert.equal(inspected.result.sourceKind, "fig")
      assert.ok(inspected.result.boards.length >= 1)

      // Pick ONLY the first board to validate single-frame selective extraction.
      const board = inspected.result.boards[0]!
      assert.ok(board.previewPath, `${fixtureName} inspect should render a Skia preview PNG`)
      assert.equal(board.previewSource, "offline-rendered")

      const extracted = await host.extract({
        handoffId: `ho_${fixtureName.replace(/\W+/g, "_")}`,
        source: { kind: "file", path: figPath },
        outDir,
        selection: {
          boardIds: [board.boardId],
          mergeNodeIds: [],
          ignoreNodeIds: [],
          rasterizeNodeIds: [],
          cropFromReferenceNodeIds: [],
        },
        options: { pixelRatio: 1, autoTrim: true, detectScale9: true, respectNamingTags: true },
      })

      assert.equal(extracted.result.summary.boardCount, 1)
      const bundle = await parseMakerImportBundleV1(await readAllFiles(path.join(outDir, "bundle")))
      assert.equal(bundle.manifest.source.kind, "fig")
      const meta = designHandoffMetaV1Schema.parse(JSON.parse(await readFile(path.join(outDir, "handoff-meta.json"), "utf-8")))
      assert.equal(meta.boards.length, 1)
      assert.ok(meta.boards[0]?.referencePath)
      const refBytes = await readFile(path.join(outDir, meta.boards[0]!.referencePath!))
      assert.ok(refBytes.byteLength > 100)
    }

    // Verify URL routing via child process cleanly requests AUTH_REQUIRED when plugin.figma.pat is absent.
    const urlPreviewDir = path.join(tempRoot, "url-preview")
    await mkdir(urlPreviewDir, { recursive: true })
    await assert.rejects(
      () => host.inspect({
        source: { kind: "url", url: "https://www.figma.com/design/AbCdEfGh123456/Popup?node-id=1-2" },
        previewDir: urlPreviewDir,
      }),
      (err: unknown) => err instanceof DesignPluginError && err.code === "AUTH_REQUIRED",
    )
  } finally {
    host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("Mode B (Figma REST URL): fetches cloud-rendered PNGs, preserves Team Library componentHint, guards SSRF, and leaks zero PAT", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-fig-rest-"))
  const previewDir = path.join(tempRoot, "preview")
  const outDir = path.join(tempRoot, "out")
  await mkdir(previewDir, { recursive: true })
  await mkdir(outDir, { recursive: true })

  const SECRET_PAT = "figd_SUPER_SECRET_PAT_987654321_DO_NOT_LEAK"
  const boardPng = await makePngBytes(400, 300, { r: 28, g: 34, b: 56 })
  const bgPng = await makePngBytes(380, 260, { r: 60, g: 40, b: 120 })
  const iconPng = await makePngBytes(48, 48, { r: 255, g: 200, b: 40 })

  const seenRequests: Array<{ url: string; hasPatHeader: boolean }> = []
  let injectMaliciousCdn = false
  let injectErrorWithToken = false

  const mockFetch: FetchLike = async (input, init) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    const patHeader = headers.get("X-Figma-Token")
    seenRequests.push({ url, hasPatHeader: patHeader === SECRET_PAT })

    if (injectErrorWithToken) {
      throw new Error(`socket hang up while sending token ${SECRET_PAT}`)
    }

    if (url.includes("/v1/files/TestFileKey12345/nodes")) {
      assert.equal(patHeader, SECRET_PAT, "API call must send X-Figma-Token header")
      return new Response(JSON.stringify({
        name: "ActivitySignIn",
        nodes: {
          "10:2": {
            document: {
              id: "10:2",
              name: "七日签到弹窗",
              type: "FRAME",
              absoluteBoundingBox: { x: 100, y: 50, width: 400, height: 300 },
              backgroundColor: { r: 0.1, g: 0.12, b: 0.2, a: 1 },
              clipsContent: true,
              children: [
                {
                  id: "10:3",
                  name: "PopupBg",
                  type: "RECTANGLE",
                  absoluteBoundingBox: { x: 110, y: 70, width: 380, height: 260 },
                  fills: [{ type: "GRADIENT_LINEAR", visible: true }],
                },
                {
                  id: "10:4",
                  name: "RewardIcon",
                  type: "VECTOR",
                  absoluteBoundingBox: { x: 140, y: 120, width: 48, height: 48 },
                },
                {
                  id: "10:5",
                  name: "TitleText",
                  type: "TEXT",
                  absoluteBoundingBox: { x: 180, y: 80, width: 200, height: 32 },
                  characters: "七日登录豪礼",
                  fills: [{ type: "SOLID", color: { r: 1, g: 0.95, b: 0.8 } }],
                  style: { fontFamily: "Source Han Sans CN", fontSize: 24, fontWeight: 700, textAlignHorizontal: "CENTER" },
                  effects: [{ type: "DROP_SHADOW", visible: true, color: { r: 0, g: 0, b: 0 }, offset: { x: 0, y: 2 } }],
                },
                {
                  id: "10:6",
                  name: "ConfirmBtn",
                  type: "INSTANCE",
                  componentId: "99:1",
                  absoluteBoundingBox: { x: 200, y: 260, width: 160, height: 52 },
                  children: [],
                },
                {
                  id: "10:7",
                  name: "RedlineNote @ignore",
                  type: "TEXT",
                  absoluteBoundingBox: { x: 100, y: 50, width: 80, height: 20 },
                  characters: "策划备注",
                },
              ],
            },
            components: {
              "99:1": { key: "remote_btn_key", name: "State=Default", componentSetId: "99:0" },
            },
            componentSets: {
              "99:0": { name: "Common/BtnYellow" },
            },
          },
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } })
    }

    if (url.includes("/v1/images/TestFileKey12345")) {
      assert.equal(patHeader, SECRET_PAT)
      if (injectMaliciousCdn) {
        return new Response(JSON.stringify({
          err: null,
          images: { "10:2": "https://evil.attacker.example/steal.png" },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        err: null,
        images: {
          "10:2": "https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/board.png",
          "10:3": "https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/bg.png",
          "10:4": "https://s3-alpha-sig.figma.com/img/icon.png",
        },
      }), { status: 200 })
    }

    if (url.startsWith("https://figma-alpha-api.s3.us-west-2.amazonaws.com/") || url.startsWith("https://s3-alpha-sig.figma.com/")) {
      assert.equal(patHeader, null, "Cloud CDN image download must NEVER send X-Figma-Token header")
      const bytes = url.endsWith("board.png") ? boardPng : url.endsWith("bg.png") ? bgPng : iconPng
      return new Response(bytes, { status: 200, headers: { "Content-Type": "image/png" } })
    }

    throw new Error(`Unexpected fetch URL in test: ${url}`)
  }

  try {
    const controller = new AbortController()
    const shareUrl = "https://www.figma.com/design/TestFileKey12345/ActivitySignIn?node-id=10-2"

    // 1. Inspect via REST API
    const inspected = await inspectFigmaRestUrl(
      { url: shareUrl, previewDir, pat: SECRET_PAT, fetchImpl: mockFetch },
      controller.signal,
      () => undefined,
    )
    assert.equal(inspected.sourceKind, "figma-rest")
    assert.equal(inspected.boards.length, 1)
    assert.equal(inspected.boards[0]?.boardId, "10:2")
    assert.equal(inspected.boards[0]?.previewSource, "figma-cloud")

    // 2. Extract via REST API
    const extracted = await extractFigmaRestUrl(
      {
        handoffId: "ho_figma_rest_01",
        url: shareUrl,
        outDir,
        selection: {
          boardIds: ["10:2"],
          mergeNodeIds: [],
          ignoreNodeIds: [],
          rasterizeNodeIds: [],
          cropFromReferenceNodeIds: [],
        },
        options: { pixelRatio: 1, autoTrim: true, detectScale9: true, respectNamingTags: true },
        pat: SECRET_PAT,
        pluginId: "maker.builtin.figma",
        pluginVersion: "1.1.0",
        fetchImpl: mockFetch,
      },
      controller.signal,
      () => undefined,
    )

    assert.equal(extracted.summary.boardCount, 1)
    assert.equal(extracted.summary.assetCount, 2) // PopupBg + RewardIcon cloud-baked
    assert.equal(extracted.summary.textCount, 1)  // TitleText kept editable (@ignore omitted!)

    // Validate Bundle v1 strictly & check Team Library componentHint!
    const bundle = await parseMakerImportBundleV1(await readAllFiles(path.join(outDir, "bundle")))
    assert.equal(bundle.manifest.source.kind, "figma-rest")
    const meta = designHandoffMetaV1Schema.parse(JSON.parse(await readFile(path.join(outDir, "handoff-meta.json"), "utf-8")))
    assert.equal(meta.boards[0]?.referenceSource, "figma-cloud")
    assert.equal(meta.nodesMeta["10:6"]?.componentHint, "Common/BtnYellow/State=Default")
    assert.equal(meta.nodesMeta["10:7"], undefined, "@ignore node should be excluded")

    // 3. Zero PAT leakage audit across ALL persisted text/JSON files in outDir!
    const allPersisted = await readAllFiles(outDir)
    for (const [rel, bytes] of Object.entries(allPersisted)) {
      if (rel.endsWith(".json")) {
        const text = new TextDecoder().decode(bytes)
        assert.equal(text.includes(SECRET_PAT), false, `PAT leaked into persisted file ${rel}!`)
      }
    }

    // 4. SSRF guard: malicious CDN domain returned by API is blocked BEFORE any fetch!
    injectMaliciousCdn = true
    await assert.rejects(
      () => inspectFigmaRestUrl({ url: shareUrl, previewDir, pat: SECRET_PAT, fetchImpl: mockFetch }, controller.signal, () => undefined),
      (err: unknown) => err instanceof DesignPluginError && err.code === "NETWORK_UNAVAILABLE",
    )
    assert.equal(seenRequests.some((r) => r.url.includes("evil.attacker.example")), false)
    injectMaliciousCdn = false

    // 5. Redaction guard: even if underlying fetch throws with token in error string, error message redacts PAT!
    injectErrorWithToken = true
    await assert.rejects(
      () => inspectFigmaRestUrl({ url: shareUrl, previewDir, pat: SECRET_PAT, fetchImpl: mockFetch }, controller.signal, () => undefined),
      (err: unknown) => err instanceof DesignPluginError && !err.message.includes(SECRET_PAT) && err.message.includes("[REDACTED_FIGMA_PAT]"),
    )
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})
