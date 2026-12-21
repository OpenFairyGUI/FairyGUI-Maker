import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { Document } from "@openfairygui/core"
import { NodeIO } from "@openfairygui/core/node"
import { MockLanguageModelV4, simulateReadableStream } from "ai/test"
import sharp from "sharp"

import {
  buildDesktopSystemPrompt,
  type AgentStreamEvent,
  type PendingGeneratedAssetItem,
} from "../src/server/agent-runner"
import { buildExternalCliPrompt, parseExternalCliLine } from "../src/server/external-cli-engine"
import {
  generateImageViaProvider,
  postProcessGeneratedBitmap,
  removeSolidBackgroundFloodFill,
  testImageProviderConnection,
  type ImageGeneratorFn,
  type ImageGenRuntimeConfig,
} from "../src/server/image-providers"
import { startMakerHost } from "../src/server/index"

const ZERO_USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
} as const

async function createSolidBgIconPng(color: [number, number, number]): Promise<Uint8Array<ArrayBuffer>> {
  // 64x64 pure white background with a colored circle in the center and an enclosed white highlight dot inside.
  const w = 64
  const h = 64
  const rgba = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const off = (y * w + x) * 4
      const dx = x - 31.5
      const dy = y - 31.5
      const distSq = dx * dx + dy * dy
      const inSubject = distSq <= 18 * 18
      const inHighlight = distSq <= 4 * 4
      if (inSubject && !inHighlight) {
        rgba[off] = color[0]
        rgba[off + 1] = color[1]
        rgba[off + 2] = color[2]
        rgba[off + 3] = 255
      } else {
        rgba[off] = 255
        rgba[off + 1] = 255
        rgba[off + 2] = 255
        rgba[off + 3] = 255
      }
    }
  }
  const buf = await sharp(rgba, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer()
  return Uint8Array.from(buf)
}

async function createColorfulBannerPng(r: number, g: number, b: number): Promise<Uint8Array<ArrayBuffer>> {
  const buf = await sharp({
    create: { width: 128, height: 64, channels: 4, background: { r, g, b, alpha: 1 } },
  }).png().toBuffer()
  return Uint8Array.from(buf)
}

async function createSampleProject(projectDir: string) {
  const document = new Document()
  document.getRoot().setProjectId("phase-b-test-proj")
  const pkg = document.createPackage("Activity").setId("ACTV0001")
  pkg.addResource(document.createComponent("EventPopup").setId("POP00001").setExported(true).setSize(960, 640))
  await mkdir(projectDir, { recursive: true })
  await new NodeIO().writeProject(document, path.join(projectDir, "PhaseBGame.fairy"))
}

test("removeSolidBackgroundFloodFill removes border-connected white background while preserving enclosed interior white highlights", async () => {
  const iconPng = await createSolidBgIconPng([220, 48, 48])
  const decoded = await sharp(iconPng).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const cleaned = removeSolidBackgroundFloodFill(decoded.data, decoded.info.width, decoded.info.height)
  assert.equal(cleaned.removed, true)

  // Outer corner (0,0) must become transparent.
  assert.equal(cleaned.rgba[3], 0)
  // Subject body (20,20) must remain opaque.
  assert.equal(cleaned.rgba[(20 * 64 + 20) * 4 + 3], 255)
  // Enclosed interior white highlight (32,32) must remain opaque (flood-fill does not pierce closed subject).
  assert.equal(cleaned.rgba[(32 * 64 + 32) * 4 + 3], 255)

  // Non-uniform colorful corners should NOT be removed.
  const multiCorner = new Uint8Array(32 * 32 * 4).fill(255)
  // Paint 4 distinct corner colors.
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      const setPx = (px: number, py: number, r: number, g: number, b: number) => {
        const off = (py * 32 + px) * 4
        multiCorner[off] = r; multiCorner[off + 1] = g; multiCorner[off + 2] = b; multiCorner[off + 3] = 255
      }
      setPx(x, y, 255, 0, 0)
      setPx(28 + x, y, 0, 255, 0)
      setPx(x, 28 + y, 0, 0, 255)
      setPx(28 + x, 28 + y, 255, 255, 0)
    }
  }
  const untouched = removeSolidBackgroundFloodFill(multiCorner, 32, 32)
  assert.equal(untouched.removed, false)
})

test("generateImageViaProvider supports OpenAI transparent PNG, Google Gemini fallback retry, and OpenAI-Compatible URL download", async () => {
  const samplePng = await createColorfulBannerPng(40, 120, 220)
  const sampleBase64 = Buffer.from(samplePng).toString("base64")

  // 1. OpenAI gpt-image-1 native transparent
  let openAiBody: Record<string, unknown> | null = null
  const openAiRes = await generateImageViaProvider(
    { prompt: "golden treasure chest", category: "icon", width: 256, height: 128, transparent: true },
    { enabled: true, provider: "openai", model: "gpt-image-1", apiKey: "sk-test" },
    undefined,
    (async (_url, init) => {
      openAiBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      return new Response(JSON.stringify({ data: [{ b64_json: sampleBase64 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch,
  )
  assert.equal(openAiRes.nativeTransparent, true)
  assert.equal(openAiBody!["background"], "transparent")
  assert.equal(openAiBody!["output_format"], "png")
  assert.equal(openAiBody!["size"], "1536x1024")
  assert.ok(openAiRes.bytes.byteLength > 0)

  // 2. Google Gemini native image generation with automatic 400 retry without imageConfig
  let geminiCalls = 0
  const geminiRes = await generateImageViaProvider(
    { prompt: "fantasy summer beach banner", category: "banner", width: 640, height: 240, transparent: false },
    { enabled: true, provider: "google", model: "gemini-2.5-flash-image", apiKey: "AIza-test" },
    undefined,
    (async (_url, init) => {
      geminiCalls += 1
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { generationConfig?: { imageConfig?: unknown } }
      if (geminiCalls === 1) {
        assert.ok(parsed.generationConfig?.imageConfig, "First call should include aspectRatio imageConfig")
        return new Response(JSON.stringify({ error: { message: "Unknown field imageConfig" } }), { status: 400 })
      }
      assert.equal(parsed.generationConfig?.imageConfig, undefined, "Retry should omit imageConfig")
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: sampleBase64 } }] } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as typeof fetch,
  )
  assert.equal(geminiCalls, 2)
  assert.equal(geminiRes.provider, "google")
  assert.ok(geminiRes.bytes.byteLength > 0)

  // 3. OpenAI-Compatible returning remote image URL
  const compatRes = await generateImageViaProvider(
    { prompt: "silver coin icon", category: "icon", width: 128, height: 128, transparent: true },
    { enabled: true, provider: "openai-compatible", model: "flux-schnell", apiKey: "gw-key", baseUrl: "https://gw.example/v1" },
    undefined,
    (async (url) => {
      const str = String(url)
      if (str.endsWith("/images/generations")) {
        return new Response(JSON.stringify({ data: [{ url: "https://cdn.example/out.png" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (str === "https://cdn.example/out.png") {
        return new Response(samplePng, { status: 200, headers: { "content-type": "image/png" } })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch,
  )
  assert.equal(compatRes.provider, "openai-compatible")
  assert.equal(compatRes.bytes.byteLength, samplePng.byteLength)
})

test("testImageProviderConnection validates auth without burning generation credits", async () => {
  const okCompat404 = await testImageProviderConnection(
    { enabled: true, provider: "openai-compatible", model: "seedream-3", apiKey: "k", baseUrl: "https://gw.example/v1" },
    (async () => new Response("Not Found", { status: 404 })) as typeof fetch,
  )
  assert.equal(okCompat404.ok, true)

  const failAuth = await testImageProviderConnection(
    { enabled: true, provider: "openai", model: "gpt-image-1", apiKey: "bad-key" },
    (async () => new Response(JSON.stringify({ error: { message: "Invalid API key" } }), { status: 401 })) as typeof fetch,
  )
  assert.equal(failAuth.ok, false)

  const okGoogle = await testImageProviderConnection(
    { enabled: true, provider: "google", model: "gemini-2.5-flash-image", apiKey: "ok-key" },
    (async () => new Response(JSON.stringify({ name: "models/gemini-2.5-flash-image" }), { status: 200 })) as typeof fetch,
  )
  assert.equal(okGoogle.ok, true)
})

test("Phase B E2E (Auto Mode + Turn Quota): auto-imports banner and flood-fill transparent icon, enforces per-turn quota, and hides tool when disabled", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-phaseb-auto-"))
  const dataDir = path.join(tempRoot, "maker-data")
  const projectDir = path.join(tempRoot, "PhaseBGame")
  await createSampleProject(projectDir)

  const diskBefore = await readdir(path.join(projectDir, "assets", "Activity"))
  const iconPng = await createSolidBgIconPng([245, 158, 11])
  const bannerPng = await createColorfulBannerPng(30, 58, 138)

  const mockGenerator: ImageGeneratorFn = async (req) => ({
    bytes: req.category === "banner" ? bannerPng : iconPng,
    mimeType: "image/png",
    provider: "google",
    model: "gemini-2.5-flash-image",
    nativeTransparent: false,
  })

  // Prompt mentions generate_image_asset only when enabled.
  const disabledPrompt = buildDesktopSystemPrompt({
    projectPath: projectDir,
    projectId: "p1",
    sessionId: "s1",
    revision: 0,
    packages: [{ id: "ACTV0001", name: "Activity", componentCount: 1 }],
    contextRef: null,
    handoffRef: null,
    modelConfig: { provider: "openai", model: "gpt-5", apiKey: "k", visionEnabled: true },
    imageGenConfig: null,
  })
  assert.doesNotMatch(disabledPrompt, /generate_image_asset/)

  let stepIndex = 0
  let quotaErrorSeen = false

  const mockModel = new MockLanguageModelV4({
    doStream: async (options) => {
      stepIndex += 1
      if (stepIndex === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: "tc-auto-batch",
                toolName: "generate_image_asset",
                input: JSON.stringify({
                  packageId: "ACTV0001",
                  items: [
                    { name: "event_banner.png", prompt: "Fantasy summer ocean celebration banner", category: "banner", width: 256, height: 128, transparent: false },
                    { name: "reward_chest.png", prompt: "Golden fantasy reward chest icon", category: "icon", width: 96, height: 96, transparent: true },
                  ],
                }),
              },
              { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: ZERO_USAGE },
            ],
          }),
        }
      }
      if (stepIndex === 2) {
        // Attempt a 3rd image that exceeds maxImagesPerTurn=2.
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: "tc-over-quota",
                toolName: "generate_image_asset",
                input: JSON.stringify({
                  packageId: "ACTV0001",
                  items: [
                    { name: "extra_coin.png", prompt: "Shiny coin", category: "icon", width: 64, height: 64, transparent: true },
                  ],
                }),
              },
              { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: ZERO_USAGE },
            ],
          }),
        }
      }
      const lastToolMsg = [...options.prompt].reverse().find((m) => m.role === "tool")
      if (JSON.stringify(lastToolMsg ?? {}).includes("ai_image_turn_quota_exceeded")) {
        quotaErrorSeen = true
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "已完成自动入包。" },
            { type: "text-end", id: "t1" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: ZERO_USAGE },
          ],
        }),
      }
    },
  })

  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    headless: false,
    createAgentModel: () => mockModel,
    generateImage: mockGenerator,
  })
  try {
    await host.desktop.authorizeProjectRoot(projectDir)
    const opened = await host.desktop.openProject(projectDir)
    const baseCount = opened.packages.find((p) => p.id === "ACTV0001")!.resourceCount
    const events: AgentStreamEvent[] = []
    const imgConfig: ImageGenRuntimeConfig = {
      enabled: true,
      provider: "google",
      model: "gemini-2.5-flash-image",
      apiKey: "test-key",
      maxImagesPerTurn: 2,
    }

    await host.desktop.agent.runTurn(
      {
        projectPath: projectDir,
        projectId: opened.project.projectId,
        sessionId: opened.session.sessionId,
        revision: opened.session.revision,
        packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: "生成活动头图和宝箱图标并自动入包",
        modelConfig: { provider: "openai", model: "gpt-5", apiKey: "k", visionEnabled: true },
        imageGenConfig: imgConfig,
        assetInsertMode: "auto",
      },
      (event) => events.push(event),
    )

    assert.equal(quotaErrorSeen, true, "Per-turn AI image quota guard must reject calls beyond maxImagesPerTurn")
    assert.equal(events.some((e) => e.type === "asset-approval-required"), false, "Auto mode must not pause for approval")
    assert.equal(events.some((e) => e.type === "canvas-sync" && e.sync.kind === "session-updated"), true)

    const afterSummary = await host.desktop.getProjectSummary(opened.project.projectId)
    assert.equal(afterSummary?.packages.find((p) => p.id === "ACTV0001")?.resourceCount, baseCount + 2)

    // Verify the icon got flood-fill transparency in stored PNG bytes.
    const storedAssets = host.desktop.listGeneratedAssets(10)
    const chestMeta = storedAssets.find((a) => a.name === "reward_chest.png")
    assert.ok(chestMeta)
    assert.equal(chestMeta.hasAlpha, true)
    assert.equal(chestMeta.folderPath, "/ai_generated/")

    // Disk must remain completely untouched before explicit save.
    const diskAfter = await readdir(path.join(projectDir, "assets", "Activity"))
    assert.deepEqual(diskAfter, diskBefore)
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("Phase B E2E (Confirm Mode + Single-Card Regenerate + Micro-Inspector In-Place Replace)", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-phaseb-confirm-"))
  const dataDir = path.join(tempRoot, "maker-data")
  const projectDir = path.join(tempRoot, "PhaseBGame")
  await createSampleProject(projectDir)

  const redIcon = await createSolidBgIconPng([220, 38, 38])
  const blueIcon = await createSolidBgIconPng([37, 99, 235])
  const greenIcon = await createSolidBgIconPng([22, 163, 74])

  let genCallCount = 0
  const mockGenerator: ImageGeneratorFn = async (req) => {
    genCallCount += 1
    const bytes = req.prompt.includes("emerald")
      ? greenIcon
      : req.prompt.includes("sapphire")
        ? blueIcon
        : redIcon
    return {
      bytes,
      mimeType: "image/png",
      provider: "openai",
      model: "gpt-image-1",
      nativeTransparent: false,
    }
  }

  let stepIndex = 0
  let adoptedResourceId = ""
  const mockModel = new MockLanguageModelV4({
    doStream: async (options) => {
      stepIndex += 1
      if (stepIndex === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: "tool-call",
                toolCallId: "tc-confirm-batch",
                toolName: "generate_image_asset",
                input: JSON.stringify({
                  packageId: "ACTV0001",
                  items: [
                    { name: "gem_icon.png", prompt: "ruby gem game icon", category: "icon", width: 96, height: 96, transparent: true },
                    { name: "unused_badge.png", prompt: "bronze badge icon", category: "icon", width: 96, height: 96, transparent: true },
                  ],
                }),
              },
              { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage: ZERO_USAGE },
            ],
          }),
        }
      }
      const toolMsg = [...options.prompt].reverse().find((m) => m.role === "tool")
      const rawParts = Array.isArray(toolMsg?.content) ? toolMsg.content : []
      for (const part of rawParts) {
        if (part.type !== "tool-result") continue
        const output = part.output as
          | { type: "text"; value: string }
          | { type: "content"; value: Array<{ type: string; text?: string }> }
        const text = output.type === "text"
          ? output.value
          : output.value.find((x) => x.type === "text" && typeof x.text === "string")?.text
        if (!text) continue
        const parsed = JSON.parse(text) as { results?: Array<{ resourceId?: string }> }
        adoptedResourceId = parsed.results?.[0]?.resourceId ?? ""
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "t2" },
            { type: "text-delta", id: "t2", delta: "已仅采用你选中的重抽素材。" },
            { type: "text-end", id: "t2" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: ZERO_USAGE },
          ],
        }),
      }
    },
  })

  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    headless: false,
    createAgentModel: () => mockModel,
    generateImage: mockGenerator,
  })
  try {
    await host.desktop.authorizeProjectRoot(projectDir)
    const opened = await host.desktop.openProject(projectDir)
    const baseCount = opened.packages.find((p) => p.id === "ACTV0001")!.resourceCount
    const imgConfig: ImageGenRuntimeConfig = {
      enabled: true,
      provider: "openai",
      model: "gpt-image-1",
      apiKey: "sk-test",
      maxImagesPerTurn: 6,
    }

    let updatedEventItems: PendingGeneratedAssetItem[] | null = null
    let discardedAssetId = ""

    const turnPromise = host.desktop.agent.runTurn(
      {
        projectPath: projectDir,
        projectId: opened.project.projectId,
        sessionId: opened.session.sessionId,
        revision: opened.session.revision,
        packages: opened.packages.map(({ id, name, componentCount }) => ({ id, name, componentCount })),
        prompt: "生成宝石和徽章图标让我挑选",
        modelConfig: { provider: "openai", model: "gpt-5", apiKey: "k", visionEnabled: true },
        imageGenConfig: imgConfig,
        assetInsertMode: "confirm",
      },
      (event) => {
        if (event.type === "asset-approval-required") {
          const gemItem = event.items.find((i) => i.name === "gem_icon.png")!
          const badgeItem = event.items.find((i) => i.name === "unused_badge.png")!
          discardedAssetId = badgeItem.assetId
          // Simulate user clicking "Regenerate" on gem_icon with a refined prompt, then approving ONLY gem_icon.
          void (async () => {
            const regen = await host.desktop.agent.regeneratePendingAsset({
              approvalRequestId: event.approvalRequestId,
              assetId: gemItem.assetId,
              prompt: "sapphire gem game icon",
            })
            assert.equal(regen.ok, true)
            if (regen.ok) {
              assert.notEqual(regen.item.assetId, gemItem.assetId)
              host.desktop.agent.resolveAssetApproval(event.approvalRequestId, {
                action: "approve",
                selectedAssetIds: [regen.item.assetId],
              })
            }
          })()
        } else if (event.type === "asset-approval-updated") {
          updatedEventItems = event.items
        }
      },
    )

    await turnPromise
    assert.ok(updatedEventItems, "Regenerating inside approval card should emit asset-approval-updated")
    assert.ok(adoptedResourceId, "Agent should receive adopted resourceId after user confirms selection")

    // Only 1 of the 2 generated assets should have entered the package; the unselected one must be discarded.
    const afterConfirm = await host.desktop.getProjectSummary(opened.project.projectId)
    assert.equal(afterConfirm?.packages.find((p) => p.id === "ACTV0001")?.resourceCount, baseCount + 1)
    assert.equal(host.desktop.getGeneratedAsset(discardedAssetId)?.status, "discarded")

    // Micro-inspector in-place regeneration preserves original resourceId and updates prompt provenance!
    const preRev = afterConfirm!.session.revision
    const inPlace = await host.desktop.regenerateGeneratedResource({
      projectId: opened.project.projectId,
      sessionId: opened.session.sessionId,
      expectedRevision: preRev,
      packageId: "ACTV0001",
      resourceId: adoptedResourceId,
      prompt: "emerald glowing gem icon",
      transparent: true,
      config: imgConfig,
    })
    assert.equal(inPlace.ok, true)
    if (inPlace.ok) {
      assert.equal(inPlace.resourceId, adoptedResourceId, "In-place regeneration must preserve original resourceId")
      assert.ok(inPlace.revision > preRev)
      assert.equal(inPlace.asset.prompt, "emerald glowing gem icon")
      assert.equal(inPlace.summary?.packages.find((p) => p.id === "ACTV0001")?.resourceCount, baseCount + 1)
    }

    const latestMeta = host.desktop.findGeneratedAssetByResource("ACTV0001", adoptedResourceId)
    assert.equal(latestMeta?.prompt, "emerald glowing gem icon")
    assert.ok(genCallCount >= 4)
  } finally {
    await host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("postProcessGeneratedBitmap covers banner to exact target dimensions without forcing transparency", async () => {
  const banner = await createColorfulBannerPng(55, 80, 140)
  const res = await postProcessGeneratedBitmap({
    rawBytes: banner,
    width: 300,
    height: 100,
    category: "banner",
    transparent: false,
  })
  assert.equal(res.ok, true)
  if (res.ok) {
    assert.equal(res.result.width, 300)
    assert.equal(res.result.height, 100)
    assert.equal(res.result.backgroundRemoved, false)
    assert.equal(res.result.appliedScale9Grid, null)
  }
})

test("External MCP import_image_assets imports local host-generated PNGs with flood-fill transparency, provenance, and security guards", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-import-local-"))
  const dataDir = path.join(tempRoot, "maker-data")
  const projectDir = path.join(tempRoot, "PhaseBGame")
  const externalOutDir = path.join(tempRoot, "agy-generated")
  await createSampleProject(projectDir)
  await mkdir(externalOutDir, { recursive: true })
  await mkdir(dataDir, { recursive: true })

  const iconFile = path.join(externalOutDir, "hero_chest_raw.png")
  const bannerFile = path.join(externalOutDir, "lobby_bg_raw.png")
  const textFile = path.join(externalOutDir, "not_an_image.txt")
  const privateFile = path.join(dataDir, "secret.png")
  await writeFile(iconFile, await createSolidBgIconPng([234, 179, 8]))
  await writeFile(bannerFile, await createColorfulBannerPng(20, 40, 90))
  await writeFile(textFile, "plain-text", "utf-8")
  await writeFile(privateFile, await createColorfulBannerPng(10, 10, 10))

  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    headless: false,
  })
  const client = new Client({ name: "agy-external-test", version: "1.0.0" })
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", host.origin), {
    requestInit: { headers: { authorization: `Bearer ${host.token}` } },
  })
  await client.connect(transport)

  try {
    await host.desktop.authorizeProjectRoot(projectDir)
    const opened = await host.desktop.openProject(projectDir)
    const baseCount = opened.packages.find((p) => p.id === "ACTV0001")!.resourceCount

    // 1. Valid local icon (white bg -> flood-fill alpha) + banner (cover crop) import
    const imported = await client.callTool({
      name: "import_image_assets",
      arguments: {
        sessionId: opened.session.sessionId,
        expectedRevision: opened.session.revision,
        packageId: "ACTV0001",
        items: [
          {
            filePath: iconFile,
            name: "icon_chest.png",
            category: "icon",
            width: 96,
            height: 96,
            transparent: true,
            prompt: "ornate golden game chest icon",
          },
          {
            filePath: bannerFile,
            name: "bg_lobby.png",
            category: "background",
            width: 320,
            height: 180,
            transparent: false,
            prompt: "fantasy sky castle lobby background",
          },
        ],
      },
    })
    assert.equal(imported.isError, undefined)
    const payload = imported.structuredContent as {
      ok: boolean
      revision: number
      summary: { added: number; replaced: number; reused: number; skipped: number }
      results: Array<{ status: string; resourceId?: string; name?: string; path?: string }>
    }
    assert.equal(payload.ok, true)
    assert.equal(payload.summary.added, 2)
    const chestResId = payload.results.find((r) => r.name === "icon_chest.png")?.resourceId
    assert.ok(chestResId)

    // Verify provenance is queryable by Micro-Inspector and transparency succeeded.
    const meta = host.desktop.findGeneratedAssetByResource("ACTV0001", chestResId)
    assert.ok(meta)
    assert.equal(meta.prompt, "ornate golden game chest icon")
    assert.equal(meta.provider, "external-agent")
    assert.equal(meta.hasAlpha, true)
    assert.equal(meta.folderPath, "/ai_generated/")

    const summary = await host.desktop.getProjectSummary(opened.project.projectId)
    assert.equal(summary?.packages.find((p) => p.id === "ACTV0001")?.resourceCount, baseCount + 2)

    // 2. Security: reject non-image file and files inside Maker private dataDir
    const rejected = await client.callTool({
      name: "import_image_assets",
      arguments: {
        sessionId: opened.session.sessionId,
        expectedRevision: payload.revision,
        packageId: "ACTV0001",
        items: [
          { filePath: textFile, name: "bad.png" },
          { filePath: privateFile, name: "private.png" },
        ],
      },
    })
    assert.equal(rejected.isError, true)
  } finally {
    await client.close()
    await transport.close()
    await host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("External MCP generate_image_asset hot-syncs with desktop Host imageGenConfig without reconnecting", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "fairygui-ext-imggen-"))
  const dataDir = path.join(tempRoot, "maker-data")
  const projectDir = path.join(tempRoot, "PhaseBGame")
  await createSampleProject(projectDir)

  const bannerBytes = await createColorfulBannerPng(90, 45, 160)
  const mockGenerator: ImageGeneratorFn = async () => ({
    bytes: bannerBytes,
    mimeType: "image/png",
    provider: "openai",
    model: "gpt-image-1",
    nativeTransparent: false,
  })

  const host = await startMakerHost({
    port: 0,
    dataDir,
    desktopMode: true,
    headless: false,
    generateImage: mockGenerator,
  })
  const client = new Client({ name: "claude-external-test", version: "1.0.0" })
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", host.origin), {
    requestInit: { headers: { authorization: `Bearer ${host.token}` } },
  })
  await client.connect(transport)

  try {
    await host.desktop.authorizeProjectRoot(projectDir)
    const opened = await host.desktop.openProject(projectDir)

    // 1. Before configuring image gen in desktop Settings -> returns helpful guidance error
    const unconfigured = await client.callTool({
      name: "generate_image_asset",
      arguments: {
        sessionId: opened.session.sessionId,
        expectedRevision: opened.session.revision,
        packageId: "ACTV0001",
        items: [{ name: "banner.png", prompt: "epic lobby banner", category: "banner", width: 256, height: 128 }],
      },
    })
    assert.equal(unconfigured.isError, true)
    const uncfgPayload = unconfigured.structuredContent as { error?: { code?: string; message?: string } }
    assert.equal(uncfgPayload.error?.code, "image_gen_not_configured")
    assert.match(uncfgPayload.error?.message ?? "", /import_image_assets/)

    // 2. Hot-sync desktop Settings image-gen config -> same MCP session immediately succeeds!
    assert.equal(
      host.desktop.setHostImageGenConfig({
        enabled: true,
        provider: "openai",
        model: "gpt-image-1",
        apiKey: "sk-test",
        maxImagesPerTurn: 6,
      }),
      true,
    )
    const generated = await client.callTool({
      name: "generate_image_asset",
      arguments: {
        sessionId: opened.session.sessionId,
        expectedRevision: opened.session.revision,
        packageId: "ACTV0001",
        items: [{ name: "banner.png", prompt: "epic lobby banner", category: "banner", width: 256, height: 128, transparent: false }],
      },
    })
    assert.equal(generated.isError, undefined)
    const genPayload = generated.structuredContent as { ok: boolean; summary: { added: number }; results: Array<{ resourceId?: string }> }
    assert.equal(genPayload.ok, true)
    assert.equal(genPayload.summary.added, 1)
    assert.ok(genPayload.results[0]?.resourceId)
  } finally {
    await client.close()
    await transport.close()
    await host.close()
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test("buildExternalCliPrompt unblocks host image generation with pacing guidance and parseExternalCliLine syncs canvas on asset tools", () => {
  const prompt = buildExternalCliPrompt(
    {
      projectPath: "D:/Game/UI",
      projectId: "p1",
      sessionId: "s1",
      revision: 0,
      packages: [{ id: "ACTV0001", name: "Main", componentCount: 1 }],
      prompt: "生成一个二次元奇幻游戏首页",
      modelConfig: { provider: "openai", model: "gpt-5", apiKey: "", visionEnabled: true },
      imageGenConfig: { enabled: true, provider: "openai", model: "gpt-image-1", apiKey: "" },
    },
    { hasNativeResume: false, priorMessages: [], attachmentPaths: [] },
  )
  assert.match(prompt, /image-generator/)
  assert.match(prompt, /import_image_assets/)
  assert.match(prompt, /generate_image_asset/)
  assert.match(prompt, /1 张全屏氛围背景/)

  for (const toolName of [
    "mcp__fairygui-maker__import_image_assets",
    "mcp__fairygui-maker__generate_svg_asset",
    "mcp__fairygui-maker__generate_image_asset",
  ]) {
    const parsed = parseExternalCliLine(
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "t1", name: toolName, input: {} }] },
      }),
    )
    assert.equal(parsed.canvasSyncKind, "session-updated", `Expected canvasSyncKind=session-updated for ${toolName}`)
    assert.equal(parsed.mutatedSession, true)
  }
})
