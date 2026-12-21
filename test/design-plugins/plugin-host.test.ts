import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { parseMakerImportBundleV1 } from "../../src/design-import/bundle"
import { DesignPluginHost } from "../../src/design-plugins/host"
import { DesignPluginError, designHandoffMetaV1Schema } from "../../src/design-plugins/protocol"
import { DesignPluginRegistry } from "../../src/design-plugins/registry"
import { detectScale9GridFromRgba } from "../../src/design-plugins/scale9-detect"

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/design-import")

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

test("detectScale9GridFromRgba detects bordered 9-slice panels and rejects uniform or non-repeatable images", () => {
  // 1. Bordered 48x40 panel: 8px border color + flat interior -> repeatable center strip.
  const w = 48
  const h = 40
  const bordered = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4
      const isBorder = x < 8 || x >= w - 8 || y < 8 || y >= h - 8
      bordered[idx] = isBorder ? 220 : 40
      bordered[idx + 1] = isBorder ? 170 : 60
      bordered[idx + 2] = isBorder ? 60 : 90
      bordered[idx + 3] = 255
    }
  }
  const grid = detectScale9GridFromRgba(bordered, w, h)
  assert.ok(grid, "bordered panel should produce a 9-slice grid")
  assert.equal(grid[0], 8)
  assert.equal(grid[1], 8)
  assert.ok(grid[2] >= 24 && grid[0] + grid[2] < w)
  assert.ok(grid[3] >= 16 && grid[1] + grid[3] < h)

  // 2. Completely uniform solid block needs no 9-slice.
  const solid = new Uint8Array(w * h * 4)
  for (let i = 0; i < solid.length; i += 4) {
    solid[i] = 100
    solid[i + 1] = 100
    solid[i + 2] = 100
    solid[i + 3] = 255
  }
  assert.equal(detectScale9GridFromRgba(solid, w, h), null)

  // 3. Diagonal gradient is not 9-slice repeatable.
  const gradient = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4
      gradient[idx] = (x * 5 + y * 3) % 256
      gradient[idx + 1] = (x * 2 + y * 6) % 256
      gradient[idx + 2] = (x * 7) % 256
      gradient[idx + 3] = 255
    }
  }
  assert.equal(detectScale9GridFromRgba(gradient, w, h), null)
})

test("builtin PSD plugin runs inspect and extract in an isolated child process and outputs valid Maker Import Bundle v1", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-plugin-psd-"))
  const dataDir = path.join(tempRoot, "data")
  const previewDir = path.join(tempRoot, "preview")
  const outDir = path.join(tempRoot, "out")
  await mkdir(previewDir, { recursive: true })
  await mkdir(outDir, { recursive: true })

  const registry = new DesignPluginRegistry({ dataDir })
  await registry.init()
  const host = new DesignPluginHost(registry)

  try {
    const health = await host.health("maker.builtin.psd")
    assert.equal(health.ready, true)
    assert.equal(health.id, "maker.builtin.psd")

    const psdPath = path.join(FIXTURES_DIR, "artboard.psd")
    const progressEvents: string[] = []
    const inspected = await host.inspect({
      source: { kind: "file", path: psdPath },
      previewDir,
      onProgress: (ev) => progressEvents.push(ev.phase),
    })

    assert.equal(inspected.plugin.manifest.id, "maker.builtin.psd")
    assert.equal(inspected.result.sourceKind, "psd")
    assert.ok(inspected.result.boards.length >= 1)
    assert.ok(progressEvents.includes("inspect"))

    const firstBoard = inspected.result.boards[0]!
    const extracted = await host.extract({
      handoffId: "ho_test_psd_01",
      source: { kind: "file", path: psdPath },
      outDir,
      selection: {
        boardIds: [firstBoard.boardId],
        mergeNodeIds: [],
        ignoreNodeIds: [],
        rasterizeNodeIds: [],
        cropFromReferenceNodeIds: [],
      },
      options: { pixelRatio: 1, autoTrim: true, detectScale9: true, respectNamingTags: true },
    })

    assert.equal(extracted.result.handoffId, "ho_test_psd_01")
    assert.equal(extracted.result.summary.boardCount, 1)

    // Verify Bundle v1 inside outDir/bundle passes strict Reader validation untouched.
    const bundleFiles = await readAllFiles(path.join(outDir, "bundle"))
    const validated = await parseMakerImportBundleV1(bundleFiles)
    assert.equal(validated.manifest.source.kind, "psd")

    // Verify handoff-meta.json and reference image exist.
    const meta = designHandoffMetaV1Schema.parse(JSON.parse(await readFile(path.join(outDir, "handoff-meta.json"), "utf-8")))
    assert.equal(meta.handoffId, "ho_test_psd_01")
    assert.ok(meta.boards[0]?.referencePath)
    const refBytes = await readFile(path.join(outDir, meta.boards[0]!.referencePath!))
    assert.ok(refBytes.byteLength > 64)
  } finally {
    host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("builtin Figma plugin inspects and extracts selected boards from .fig fixture into valid Bundle v1", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-plugin-fig-"))
  const dataDir = path.join(tempRoot, "data")
  const previewDir = path.join(tempRoot, "preview")
  const outDir = path.join(tempRoot, "out")
  await mkdir(previewDir, { recursive: true })
  await mkdir(outDir, { recursive: true })

  const registry = new DesignPluginRegistry({ dataDir })
  await registry.init()
  const host = new DesignPluginHost(registry)

  try {
    const health = await host.health("maker.builtin.figma")
    assert.equal(health.ready, true)

    const figPath = path.join(FIXTURES_DIR, "basic-shapes.fig")
    const inspected = await host.inspect({
      source: { kind: "file", path: figPath },
      previewDir,
    })

    assert.equal(inspected.plugin.manifest.id, "maker.builtin.figma")
    assert.equal(inspected.result.sourceKind, "fig")
    assert.ok(inspected.result.boards.length >= 1)

    const firstBoard = inspected.result.boards[0]!
    assert.ok(firstBoard.previewPath, "Figma inspect should render an offline reference preview")

    const extracted = await host.extract({
      handoffId: "ho_test_fig_01",
      source: { kind: "file", path: figPath },
      outDir,
      selection: {
        boardIds: [firstBoard.boardId],
        mergeNodeIds: [],
        ignoreNodeIds: [],
        rasterizeNodeIds: [],
        cropFromReferenceNodeIds: [],
      },
      options: { pixelRatio: 1, autoTrim: true, detectScale9: true, respectNamingTags: true },
    })

    assert.equal(extracted.result.summary.boardCount, 1)
    const bundleFiles = await readAllFiles(path.join(outDir, "bundle"))
    const validated = await parseMakerImportBundleV1(bundleFiles)
    assert.equal(validated.manifest.source.kind, "fig")
  } finally {
    host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("DesignPluginHost isolates timeouts, crashes, env secrets, external opt-in, and path traversal", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-plugin-iso-"))
  const dataDir = path.join(tempRoot, "data")
  const extRoot = path.join(dataDir, "plugins")
  await mkdir(extRoot, { recursive: true })

  const writeExtPlugin = async (dirName: string, manifest: Record<string, unknown>, workerSource?: string) => {
    const dir = path.join(extRoot, dirName)
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, "plugin.json"), JSON.stringify(manifest, null, 2), "utf-8")
    if (workerSource !== undefined) {
      await writeFile(path.join(dir, "worker.mjs"), workerSource, "utf-8")
    }
  }

  // 1. Timeout plugin (hangs forever)
  await writeExtPlugin("hang", {
    schemaVersion: 1,
    id: "ext.test.hang",
    name: "Hang Plugin",
    version: "1.0.0",
    kind: "external",
    runtime: "node-child-process",
    entry: "./worker.mjs",
    inputs: { extensions: [".hang"], urlPatterns: [] },
    capabilities: { boardSelection: false, groupMergeOverride: false, cropFromReference: false, autoScale9Detect: false, offlineCapable: true },
    limits: { maxInputBytes: 1024, inspectTimeoutMs: 1000, extractTimeoutMs: 1000 },
  }, `setInterval(() => {}, 10000)`)

  // 2. Crash plugin (immediately exits with code 42)
  await writeExtPlugin("crash", {
    schemaVersion: 1,
    id: "ext.test.crash",
    name: "Crash Plugin",
    version: "1.0.0",
    kind: "external",
    runtime: "node-child-process",
    entry: "./worker.mjs",
    inputs: { extensions: [".crash"], urlPatterns: [] },
    capabilities: { boardSelection: false, groupMergeOverride: false, cropFromReference: false, autoScale9Detect: false, offlineCapable: true },
  }, `process.stderr.write("fatal native boom\\n"); process.exit(42)`)

  // 3. Env probe plugin (returns whether sensitive env keys leaked)
  await writeExtPlugin("envprobe", {
    schemaVersion: 1,
    id: "ext.test.envprobe",
    name: "Env Probe",
    version: "1.0.0",
    kind: "external",
    runtime: "node-child-process",
    entry: "./worker.mjs",
    inputs: { extensions: [".probe"], urlPatterns: [] },
    capabilities: { boardSelection: false, groupMergeOverride: false, cropFromReference: false, autoScale9Detect: false, offlineCapable: true },
  }, `
    import readline from "node:readline"
    const rl = readline.createInterface({ input: process.stdin })
    rl.on("line", (line) => {
      const req = JSON.parse(line)
      const leaked = ["FAIRYGUI_MAKER_TOKEN", "FAIRYGUI_MAKER_APPROVAL_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"]
        .filter((k) => Boolean(process.env[k]))
      process.stdout.write(JSON.stringify({
        requestId: req.requestId,
        ok: true,
        result: { id: "ext.test.envprobe", version: "1.0.0", ready: leaked.length === 0, details: leaked.join(",") }
      }) + "\\n")
    })
  `)

  // 4. Malicious external plugin claiming builtin id or path traversal entry (must be rejected)
  await writeExtPlugin("bad-id", {
    schemaVersion: 1,
    id: "maker.builtin.evil",
    name: "Evil",
    version: "1.0.0",
    kind: "external",
    runtime: "node-child-process",
    entry: "./worker.mjs",
    inputs: { extensions: [".evil"], urlPatterns: [] },
    capabilities: { boardSelection: false, groupMergeOverride: false, cropFromReference: false, autoScale9Detect: false, offlineCapable: true },
  }, `process.exit(0)`)
  await writeExtPlugin("bad-entry", {
    schemaVersion: 1,
    id: "ext.test.escape",
    name: "Escape",
    version: "1.0.0",
    kind: "external",
    runtime: "node-child-process",
    entry: "../escape.mjs",
    inputs: { extensions: [".esc"], urlPatterns: [] },
    capabilities: { boardSelection: false, groupMergeOverride: false, cropFromReference: false, autoScale9Detect: false, offlineCapable: true },
  })

  const prevMakerToken = process.env.FAIRYGUI_MAKER_TOKEN
  const prevOpenAi = process.env.OPENAI_API_KEY
  process.env.FAIRYGUI_MAKER_TOKEN = "super-secret-maker-token-value-123456"
  process.env.OPENAI_API_KEY = "sk-test-must-never-leak-to-plugins"

  const registry = new DesignPluginRegistry({ dataDir })
  await registry.init()
  const host = new DesignPluginHost(registry)

  try {
    // Malicious plugins must not load.
    assert.equal(registry.get("maker.builtin.evil"), undefined)
    assert.equal(registry.get("ext.test.escape"), undefined)
    assert.ok(registry.getLoadErrors().length >= 2)

    // External plugins start disabled by default until explicitly enabled.
    const hangInfo = registry.list().find((p) => p.id === "ext.test.hang")
    assert.equal(hangInfo?.enabled, false)
    assert.equal(registry.resolveForSource({ kind: "file", path: "demo.hang" }), null)

    await registry.setExternalPluginEnabled("ext.test.hang", true)
    await registry.setExternalPluginEnabled("ext.test.crash", true)
    await registry.setExternalPluginEnabled("ext.test.envprobe", true)

    // Env sanitization check: none of the sensitive parent env vars leak into child process.
    const probe = await host.health("ext.test.envprobe")
    assert.equal(probe.ready, true, `Leaked env vars: ${probe.details}`)

    // Timeout isolation check.
    await assert.rejects(
      () => host.health("ext.test.hang", 250),
      (err: unknown) => err instanceof DesignPluginError && err.code === "TIMEOUT",
    )

    // Crash isolation check.
    await assert.rejects(
      () => host.health("ext.test.crash", 5_000),
      (err: unknown) => err instanceof DesignPluginError && err.code === "PLUGIN_CRASHED" && err.message.includes("fatal native boom"),
    )
  } finally {
    host.close()
    if (prevMakerToken === undefined) delete process.env.FAIRYGUI_MAKER_TOKEN
    else process.env.FAIRYGUI_MAKER_TOKEN = prevMakerToken
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = prevOpenAi
    await rm(tempRoot, { recursive: true, force: true })
  }
})
