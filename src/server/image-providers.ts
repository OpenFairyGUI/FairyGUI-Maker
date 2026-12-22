import sharp from "sharp"

import {
  getImageGenProviderPreset,
  type ImageGenProviderId,
} from "../agent-catalog"
import { detectScale9GridFromRgba, type Scale9Rect } from "../design-plugins/scale9-detect"
import type { GeneratedAssetCategory, GeneratedAssetScale9Option } from "./generated-assets"

const MAX_REMOTE_IMAGE_BYTES = 20 * 1024 * 1024
const IMAGE_FETCH_TIMEOUT_MS = 90_000
const CONNECTION_TEST_TIMEOUT_MS = 15_000

export type ImageGenRuntimeConfig = {
  enabled: boolean
  provider: ImageGenProviderId
  model: string
  apiKey: string
  baseUrl?: string
  maxImagesPerTurn?: number
}

export type ImageProviderGenerateRequest = {
  prompt: string
  category: GeneratedAssetCategory
  width: number
  height: number
  transparent: boolean
}

export type ImageProviderRawResult = {
  bytes: Uint8Array<ArrayBuffer>
  mimeType: string
  provider: ImageGenProviderId
  model: string
  nativeTransparent: boolean
}

export type ImageGeneratorFn = (
  request: ImageProviderGenerateRequest,
  config: ImageGenRuntimeConfig,
  signal?: AbortSignal,
) => Promise<ImageProviderRawResult>

export type ImageConnectionTestResult =
  | { ok: true; latencyMs: number; message: string }
  | { ok: false; latencyMs: number; error: string }

export type PostProcessedBitmapResult = {
  pngBytes: Uint8Array<ArrayBuffer>
  width: number
  height: number
  hasAlpha: boolean
  backgroundRemoved: boolean
  suggestedScale9Grid: Scale9Rect | null
  appliedScale9Grid: Scale9Rect | null
}

function normalizeBaseUrl(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "").trim().replace(/\/+$/, "")
  return cleaned || fallback
}

function supportsOpenAiNativeTransparency(model: string): boolean {
  const lower = model.trim().toLowerCase()
  return lower.includes("gpt-image")
}

function pickOpenAiSize(width: number, height: number, model: string): string {
  const ratio = width / Math.max(1, height)
  const lower = model.trim().toLowerCase()
  if (lower.includes("dall-e-3")) {
    if (ratio >= 1.25) return "1792x1024"
    if (ratio <= 0.8) return "1024x1792"
    return "1024x1024"
  }
  if (ratio >= 1.2) return "1536x1024"
  if (ratio <= 0.83) return "1024x1536"
  return "1024x1024"
}

function pickStandardAspectRatio(width: number, height: number): string {
  const target = width / Math.max(1, height)
  const candidates: Array<{ label: string; ratio: number }> = [
    { label: "1:1", ratio: 1 },
    { label: "16:9", ratio: 16 / 9 },
    { label: "9:16", ratio: 9 / 16 },
    { label: "4:3", ratio: 4 / 3 },
    { label: "3:4", ratio: 3 / 4 },
    { label: "3:2", ratio: 3 / 2 },
    { label: "2:3", ratio: 2 / 3 },
  ]
  let best = candidates[0]!
  let bestDiff = Math.abs(target - best.ratio)
  for (const candidate of candidates.slice(1)) {
    const diff = Math.abs(target - candidate.ratio)
    if (diff < bestDiff) {
      best = candidate
      bestDiff = diff
    }
  }
  return best.label
}

export function buildGameUiImagePrompt(
  request: ImageProviderGenerateRequest,
  nativeTransparent: boolean,
): string {
  const base = request.prompt.trim()
  if (request.transparent) {
    if (nativeTransparent) {
      return `${base}. Game UI ${request.category} asset, crisp clean silhouette and edges, centered composition with clear margin, isolated on transparent background, no text, no watermark.`
    }
    return `${base}. Game UI ${request.category} asset, single centered subject with generous margin, isolated on a flat uniform solid pure white (#FFFFFF) background, no cast shadow on background, no checkerboard, no text, no watermark.`
  }
  if (request.category === "banner" || request.category === "background") {
    return `${base}. Full-bleed game UI ${request.category} illustration, cohesive lighting and rich focal composition, no text, no letters, no watermark.`
  }
  return `${base}. Clean game UI ${request.category} artwork, crisp detail, no text, no watermark.`
}

function isValidScale9ForDimensions(grid: Scale9Rect, width: number, height: number): boolean {
  const [x, y, w, h] = grid
  return (
    Number.isInteger(x)
    && Number.isInteger(y)
    && Number.isInteger(w)
    && Number.isInteger(h)
    && x >= 0
    && y >= 0
    && w >= 1
    && h >= 1
    && x + w <= width
    && y + h <= height
  )
}

function colorDistance(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  const dr = r1 - r2
  const dg = g1 - g2
  const db = b1 - b2
  return Math.sqrt(dr * dr + dg * dg + db * db)
}

function sampleCornerRgb(data: Uint8Array, width: number, height: number, startX: number, startY: number): [number, number, number, number] {
  let r = 0
  let g = 0
  let b = 0
  let a = 0
  let count = 0
  const maxX = Math.min(width, startX + 3)
  const maxY = Math.min(height, startY + 3)
  for (let y = startY; y < maxY; y += 1) {
    for (let x = startX; x < maxX; x += 1) {
      const idx = (y * width + x) * 4
      r += data[idx]!
      g += data[idx + 1]!
      b += data[idx + 2]!
      a += data[idx + 3]!
      count += 1
    }
  }
  if (count === 0) return [255, 255, 255, 255]
  return [r / count, g / count, b / count, a / count]
}

/**
 * Lightweight edge-connected flood-fill background remover for isolated game UI icons.
 * Preserves interior highlights that are not connected to the image border, and bails out
 * cleanly if the corners are already transparent or do not share a uniform background color.
 */
export function removeSolidBackgroundFloodFill(
  rgba: Uint8Array,
  width: number,
  height: number,
  options?: { tolerance?: number; featherSpan?: number },
): { rgba: Uint8Array<ArrayBuffer>; removed: boolean } {
  const out = Uint8Array.from(rgba)
  if (width < 4 || height < 4 || out.byteLength < width * height * 4) {
    return { rgba: out, removed: false }
  }

  const corners = [
    sampleCornerRgb(out, width, height, 0, 0),
    sampleCornerRgb(out, width, height, Math.max(0, width - 3), 0),
    sampleCornerRgb(out, width, height, 0, Math.max(0, height - 3)),
    sampleCornerRgb(out, width, height, Math.max(0, width - 3), Math.max(0, height - 3)),
  ]
  // Already transparent at the corners -> keep native alpha intact.
  const transparentCorners = corners.filter((c) => c[3] <= 16).length
  if (transparentCorners >= 2) {
    return { rgba: out, removed: false }
  }

  // Require at least 3 corners to agree on a uniform background color.
  let bestCluster: Array<[number, number, number, number]> = []
  for (const anchor of corners) {
    const cluster = corners.filter((c) => colorDistance(anchor[0], anchor[1], anchor[2], c[0], c[1], c[2]) <= 36)
    if (cluster.length > bestCluster.length) bestCluster = cluster
  }
  if (bestCluster.length < 3) {
    return { rgba: out, removed: false }
  }

  const bgR = bestCluster.reduce((sum, c) => sum + c[0], 0) / bestCluster.length
  const bgG = bestCluster.reduce((sum, c) => sum + c[1], 0) / bestCluster.length
  const bgB = bestCluster.reduce((sum, c) => sum + c[2], 0) / bestCluster.length

  const tolerance = options?.tolerance ?? 36
  const featherSpan = options?.featherSpan ?? 28
  const pixelCount = width * height
  const visited = new Uint8Array(pixelCount)
  const queue = new Int32Array(pixelCount)
  let head = 0
  let tail = 0

  const tryEnqueue = (x: number, y: number) => {
    const pos = y * width + x
    if (visited[pos]) return
    const off = pos * 4
    const alpha = out[off + 3]!
    if (alpha <= 10 || colorDistance(out[off]!, out[off + 1]!, out[off + 2]!, bgR, bgG, bgB) <= tolerance) {
      visited[pos] = 1
      queue[tail++] = pos
    }
  }

  for (let x = 0; x < width; x += 1) {
    tryEnqueue(x, 0)
    tryEnqueue(x, height - 1)
  }
  for (let y = 1; y < height - 1; y += 1) {
    tryEnqueue(0, y)
    tryEnqueue(width - 1, y)
  }

  while (head < tail) {
    const pos = queue[head++]!
    const x = pos % width
    const y = (pos - x) / width
    if (x > 0) tryEnqueue(x - 1, y)
    if (x + 1 < width) tryEnqueue(x + 1, y)
    if (y > 0) tryEnqueue(x, y - 1)
    if (y + 1 < height) tryEnqueue(x, y + 1)
  }

  const removedCount = tail
  // Safety guard: do not destroy the image if <3% foreground remains or almost nothing was removed.
  const remainingRatio = (pixelCount - removedCount) / pixelCount
  if (removedCount === 0 || remainingRatio < 0.03) {
    return { rgba: Uint8Array.from(rgba), removed: false }
  }

  for (let i = 0; i < tail; i += 1) {
    const pos = queue[i]!
    out[pos * 4 + 3] = 0
  }

  // 1px soft edge decontamination for immediate neighbors of removed background pixels.
  const featherMax = tolerance + featherSpan
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const pos = y * width + x
      if (visited[pos]) continue
      const touchesBg =
        (x > 0 && visited[pos - 1] === 1)
        || (x + 1 < width && visited[pos + 1] === 1)
        || (y > 0 && visited[pos - width] === 1)
        || (y + 1 < height && visited[pos + width] === 1)
      if (!touchesBg) continue
      const off = pos * 4
      const dist = colorDistance(out[off]!, out[off + 1]!, out[off + 2]!, bgR, bgG, bgB)
      if (dist < featherMax) {
        const factor = Math.max(0, Math.min(1, (dist - tolerance) / Math.max(1, featherSpan)))
        out[off + 3] = Math.round(out[off + 3]! * factor)
      }
    }
  }

  return { rgba: out, removed: true }
}

export async function postProcessGeneratedBitmap(input: {
  rawBytes: Uint8Array
  width: number
  height: number
  category: GeneratedAssetCategory
  transparent: boolean
  trimTransparent?: boolean
  scale9?: GeneratedAssetScale9Option
}): Promise<
  | { ok: true; result: PostProcessedBitmapResult }
  | { ok: false; error: { code: string; message: string } }
> {
  let workingPng: Buffer
  let backgroundRemoved = false

  try {
    const decoded = await sharp(input.rawBytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    let rgba: Uint8Array<ArrayBuffer> = Uint8Array.from(decoded.data)
    if (input.transparent) {
      const cleaned = removeSolidBackgroundFloodFill(rgba, decoded.info.width, decoded.info.height)
      rgba = cleaned.rgba
      backgroundRemoved = cleaned.removed
    }

    let pipeline = sharp(rgba, {
      raw: {
        width: decoded.info.width,
        height: decoded.info.height,
        channels: 4,
      },
    })

    if (input.transparent && input.trimTransparent !== false) {
      try {
        const trimmed = await pipeline.trim({ threshold: 4 }).png().toBuffer()
        pipeline = sharp(trimmed).ensureAlpha()
      } catch {
        // Keep untrimmed buffer if trim cannot find a bounding box.
      }
    }

    if (input.transparent) {
      // Fit subject cleanly inside requested dimensions with slight breathing room if trimmed.
      pipeline = pipeline.resize(input.width, input.height, {
        fit: "contain",
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
    } else {
      pipeline = pipeline.resize(input.width, input.height, {
        fit: "cover",
        position: "attention",
      })
    }

    workingPng = await pipeline.png({ compressionLevel: 9 }).toBuffer()
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "image_postprocess_failed",
        message: `生成图像后处理失败：${error instanceof Error ? error.message : String(error)}`,
      },
    }
  }

  const { data: finalRgba, info: finalInfo } = await sharp(workingPng)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  let hasAnyTransparent = false
  for (let off = 3; off < finalRgba.byteLength; off += 4) {
    if (finalRgba[off]! < 255) {
      hasAnyTransparent = true
      break
    }
  }

  const suggestedScale9Grid = detectScale9GridFromRgba(finalRgba, finalInfo.width, finalInfo.height)
  let appliedScale9Grid: Scale9Rect | null = null
  if (Array.isArray(input.scale9)) {
    if (!isValidScale9ForDimensions(input.scale9, finalInfo.width, finalInfo.height)) {
      return {
        ok: false,
        error: {
          code: "invalid_scale9_grid",
          message: `指定的 scale9Grid [${input.scale9.join(", ")}] 超出图像尺寸 ${finalInfo.width}×${finalInfo.height}。`,
        },
      }
    }
    appliedScale9Grid = input.scale9
  } else if (input.scale9 === "none" || input.scale9 === false || input.scale9 === null) {
    appliedScale9Grid = null
  } else if (
    input.scale9 === "auto"
    || input.scale9 === true
    || (input.scale9 === undefined && (input.category === "panel" || input.category === "button"))
  ) {
    appliedScale9Grid = suggestedScale9Grid
  }

  return {
    ok: true,
    result: {
      pngBytes: Uint8Array.from(workingPng),
      width: finalInfo.width,
      height: finalInfo.height,
      hasAlpha: hasAnyTransparent,
      backgroundRemoved,
      suggestedScale9Grid,
      appliedScale9Grid,
    },
  }
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error("request_timeout")), timeoutMs)
  const onExternalAbort = () => controller.abort(externalSignal?.reason)
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer)
      controller.abort(externalSignal.reason)
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true })
    }
  }
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener("abort", onExternalAbort)
  }
}

async function downloadRemoteImageBytes(
  fetchImpl: typeof fetch,
  url: string,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; mimeType: string }> {
  const parsed = new URL(url)
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("生图服务返回的图像 URL 仅支持 http/https 协议。")
  }
  const response = await fetchWithTimeout(fetchImpl, url, { method: "GET" }, IMAGE_FETCH_TIMEOUT_MS, signal)
  if (!response.ok) {
    throw new Error(`下载生成图像失败（HTTP ${response.status}）。`)
  }
  const contentLength = Number(response.headers.get("content-length") ?? "0")
  if (contentLength > MAX_REMOTE_IMAGE_BYTES) {
    throw new Error(`生成图像体积超过上限（${contentLength} bytes）。`)
  }
  const arrayBuf = await response.arrayBuffer()
  if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > MAX_REMOTE_IMAGE_BYTES) {
    throw new Error("生成图像为空或超过 20 MiB 限制。")
  }
  const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() || "image/png"
  return { bytes: Uint8Array.from(new Uint8Array(arrayBuf)), mimeType }
}

async function extractErrorText(response: Response): Promise<string> {
  try {
    const text = await response.text()
    try {
      const json = JSON.parse(text) as { error?: { message?: string } | string; message?: string }
      if (typeof json.error === "string" && json.error) return json.error
      if (json.error && typeof json.error === "object" && typeof json.error.message === "string") return json.error.message
      if (typeof json.message === "string" && json.message) return json.message
    } catch {
      // Plain text error body.
    }
    return text.slice(0, 300) || `HTTP ${response.status}`
  } catch {
    return `HTTP ${response.status}`
  }
}

export async function generateImageViaProvider(
  request: ImageProviderGenerateRequest,
  config: ImageGenRuntimeConfig,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<ImageProviderRawResult> {
  const preset = getImageGenProviderPreset(config.provider)
  const apiKey = config.apiKey.trim()
  if (preset.requiresApiKey && !apiKey) {
    throw new Error(`请先在「设置 → 图像生成」中配置 ${preset.name} 的 API Key。`)
  }
  const model = config.model.trim() || preset.defaultModel
  if (!model) {
    throw new Error("请先在「设置 → 图像生成」中填写图像模型 ID。")
  }

  if (config.provider === "openai" || config.provider === "openai-compatible") {
    const baseUrl = normalizeBaseUrl(
      config.baseUrl,
      config.provider === "openai" ? "https://api.openai.com/v1" : "",
    )
    if (!baseUrl) {
      throw new Error("使用 OpenAI 兼容生图网关时必须填写 Base URL。")
    }
    const nativeTransparent = config.provider === "openai"
      && request.transparent
      && supportsOpenAiNativeTransparency(model)
    const prompt = buildGameUiImagePrompt(request, nativeTransparent)
    const body: Record<string, unknown> = {
      model,
      prompt,
      n: 1,
      size: pickOpenAiSize(request.width, request.height, model),
    }
    if (supportsOpenAiNativeTransparency(model)) {
      body.output_format = "png"
      body.background = nativeTransparent ? "transparent" : "opaque"
    } else {
      body.response_format = "b64_json"
    }

    const headers: Record<string, string> = { "content-type": "application/json" }
    if (apiKey) headers.authorization = `Bearer ${apiKey}`

    const endpoint = `${baseUrl}/images/generations`
    const response = await fetchWithTimeout(
      fetchImpl,
      endpoint,
      { method: "POST", headers, body: JSON.stringify(body) },
      IMAGE_FETCH_TIMEOUT_MS,
      signal,
    )
    if (!response.ok) {
      throw new Error(`生图请求失败（HTTP ${response.status}）：${await extractErrorText(response)}`)
    }
    const payload = await response.json() as {
      data?: Array<{ b64_json?: string; url?: string }>
    }
    const first = payload.data?.[0]
    if (first?.b64_json) {
      const buf = Buffer.from(first.b64_json, "base64")
      return {
        bytes: Uint8Array.from(buf),
        mimeType: "image/png",
        provider: config.provider,
        model,
        nativeTransparent,
      }
    }
    if (first?.url) {
      const downloaded = await downloadRemoteImageBytes(fetchImpl, first.url, signal)
      return {
        bytes: downloaded.bytes,
        mimeType: downloaded.mimeType,
        provider: config.provider,
        model,
        nativeTransparent,
      }
    }
    throw new Error("生图服务响应中未包含 b64_json 或图片 URL。")
  }

  // Google Gemini native image generation & Imagen
  const baseUrl = normalizeBaseUrl(config.baseUrl, "https://generativelanguage.googleapis.com")
  const prompt = buildGameUiImagePrompt(request, false)
  const aspectRatio = pickStandardAspectRatio(request.width, request.height)
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-goog-api-key": apiKey,
  }

  if (model.toLowerCase().includes("imagen")) {
    const endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:predict`
    const response = await fetchWithTimeout(
      fetchImpl,
      endpoint,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          instances: [{ prompt }],
          parameters: {
            sampleCount: 1,
            aspectRatio,
            outputOptions: { mimeType: "image/png" },
          },
        }),
      },
      IMAGE_FETCH_TIMEOUT_MS,
      signal,
    )
    if (!response.ok) {
      throw new Error(`Google Imagen 请求失败（HTTP ${response.status}）：${await extractErrorText(response)}`)
    }
    const payload = await response.json() as {
      predictions?: Array<{ bytesBase64Encoded?: string; mimeType?: string }>
    }
    const b64 = payload.predictions?.[0]?.bytesBase64Encoded
    if (!b64) throw new Error("Google Imagen 响应中未包含图像数据。")
    return {
      bytes: Uint8Array.from(Buffer.from(b64, "base64")),
      mimeType: payload.predictions?.[0]?.mimeType || "image/png",
      provider: "google",
      model,
      nativeTransparent: false,
    }
  }

  // Gemini native image generation (`generateContent` with IMAGE modality)
  const endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`
  const makeRequestBody = (includeImageConfig: boolean) => ({
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      responseModalities: ["IMAGE", "TEXT"],
      ...(includeImageConfig ? { imageConfig: { aspectRatio } } : {}),
    },
  })

  let response = await fetchWithTimeout(
    fetchImpl,
    endpoint,
    { method: "POST", headers, body: JSON.stringify(makeRequestBody(true)) },
    IMAGE_FETCH_TIMEOUT_MS,
    signal,
  )
  // Some proxy/older Gemini endpoints reject imageConfig; retry once without imageConfig.
  if (response.status === 400) {
    response = await fetchWithTimeout(
      fetchImpl,
      endpoint,
      { method: "POST", headers, body: JSON.stringify(makeRequestBody(false)) },
      IMAGE_FETCH_TIMEOUT_MS,
      signal,
    )
  }
  if (!response.ok) {
    throw new Error(`Google Gemini 生图失败（HTTP ${response.status}）：${await extractErrorText(response)}`)
  }
  const payload = await response.json() as {
    candidates?: Array<{
      content?: {
        parts?: Array<{
          inlineData?: { mimeType?: string; data?: string }
          inline_data?: { mime_type?: string; data?: string }
        }>
      }
    }>
  }
  const parts = payload.candidates?.[0]?.content?.parts ?? []
  for (const part of parts) {
    const inline = part.inlineData ?? part.inline_data
    const data = inline?.data
    if (data) {
      const mimeType = ("mimeType" in inline! ? inline.mimeType : undefined)
        ?? ("mime_type" in inline! ? inline.mime_type : undefined)
        ?? "image/png"
      return {
        bytes: Uint8Array.from(Buffer.from(data, "base64")),
        mimeType,
        provider: "google",
        model,
        nativeTransparent: false,
      }
    }
  }
  throw new Error("Google Gemini 响应中未返回图像内容（请确认所选模型支持图像输出，如 gemini-2.5-flash-image）。")
}

export async function testImageProviderConnection(
  config: ImageGenRuntimeConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<ImageConnectionTestResult> {
  const startedAt = Date.now()
  try {
    const preset = getImageGenProviderPreset(config.provider)
    const apiKey = config.apiKey.trim()
    if (preset.requiresApiKey && !apiKey) {
      return { ok: false, latencyMs: Date.now() - startedAt, error: `请先填写 ${preset.name} 的 API Key。` }
    }
    const model = config.model.trim() || preset.defaultModel
    if (!model) {
      return { ok: false, latencyMs: Date.now() - startedAt, error: "请先填写图像模型 ID。" }
    }

    if (config.provider === "google") {
      const baseUrl = normalizeBaseUrl(config.baseUrl, "https://generativelanguage.googleapis.com")
      const response = await fetchWithTimeout(
        fetchImpl,
        `${baseUrl}/v1beta/models/${encodeURIComponent(model)}`,
        { method: "GET", headers: { "x-goog-api-key": apiKey } },
        CONNECTION_TEST_TIMEOUT_MS,
      )
      if (!response.ok) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: `Google 模型校验失败（HTTP ${response.status}）：${await extractErrorText(response)}`,
        }
      }
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        message: `Google 生图接口连通，模型 ${model} 可用（未消耗生图额度）`,
      }
    }

    const baseUrl = normalizeBaseUrl(
      config.baseUrl,
      config.provider === "openai" ? "https://api.openai.com/v1" : "",
    )
    if (!baseUrl) {
      return { ok: false, latencyMs: Date.now() - startedAt, error: "请先填写 OpenAI 兼容生图网关的 Base URL。" }
    }
    const headers: Record<string, string> = {}
    if (apiKey) headers.authorization = `Bearer ${apiKey}`
    const response = await fetchWithTimeout(
      fetchImpl,
      `${baseUrl}/models`,
      { method: "GET", headers },
      CONNECTION_TEST_TIMEOUT_MS,
    )
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: `鉴权失败（HTTP ${response.status}）：${await extractErrorText(response)}`,
      }
    }
    if (response.status === 404 || response.status === 405) {
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        message: `端点可达（未开放 /models 列表），出图时将直接请求 /images/generations（模型：${model}）`,
      }
    }
    if (!response.ok) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: `生图网关连接失败（HTTP ${response.status}）：${await extractErrorText(response)}`,
      }
    }
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      message: `生图接口鉴权通过，就绪模型：${model}（未消耗生图额度）`,
    }
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
