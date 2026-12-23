import { createHash } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import {
  generateId,
  type UamGenericAssetResource,
  type UamTransactionOperation,
} from "@openfairygui/core"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import { z } from "zod"

import { assertNotPrivateMakerPath } from "./backend-files"

export const MAX_SOUND_BYTES = 8 * 1024 * 1024
export const MAX_SOUND_IMPORT_BATCH = 20
export const SUPPORTED_SOUND_EXTS = new Set([".wav", ".mp3", ".ogg"])

export const soundConflictPolicySchema = z.enum(["replace", "reuse-exact", "rename"])
export type SoundConflictPolicy = z.infer<typeof soundConflictPolicySchema>

export const sfxPresetSchema = z.enum([
  "click",
  "confirm",
  "cancel",
  "toggle",
  "popup",
  "reward",
  "error",
])
export type SfxPreset = z.infer<typeof sfxPresetSchema>

export type SoundFormat = "wav" | "mp3" | "ogg"

export type ProbedSoundInfo = {
  format: SoundFormat
  byteLength: number
  sampleRate: number | null
  channels: number | null
  bitsPerSample: number | null
  durationMs: number | null
}

function normalizeFolderPath(folderPath?: string, fallback = "/audio/"): string {
  const cleaned = (folderPath ?? fallback).trim().replaceAll("\\", "/")
  if (!cleaned || cleaned === "/") return "/"
  const segments = cleaned.split("/").filter((part) => part && part !== "." && part !== "..")
  return segments.length ? `/${segments.join("/")}/` : "/"
}

function sanitizeFileName(rawName: string): string | null {
  const base = path.posix.basename(rawName.replaceAll("\\", "/")).trim()
  if (!base || base === "." || base === ".." || base.includes("/") || base.includes("\\") || base.includes(":")) return null
  return base
}

function stripExt(fileName: string): string {
  const ext = path.posix.extname(fileName)
  return ext ? fileName.slice(0, -ext.length) : fileName
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function isMp3FrameSync(bytes: Uint8Array, offset: number): boolean {
  if (offset + 2 >= bytes.byteLength) return false
  if (bytes[offset] !== 0xff || (bytes[offset + 1]! & 0xe0) !== 0xe0) return false
  const versionBits = (bytes[offset + 1]! >> 3) & 0x03
  const layerBits = (bytes[offset + 1]! >> 1) & 0x03
  const bitrateBits = (bytes[offset + 2]! >> 4) & 0x0f
  const sampleRateBits = (bytes[offset + 2]! >> 2) & 0x03
  return versionBits !== 0x01 && layerBits !== 0x00 && bitrateBits !== 0x0f && sampleRateBits !== 0x03
}

/**
 * Probes WAV / MP3 / OGG bytes by header magic and extracts audio metadata when available.
 */
export function probeSoundBytes(bytes: Uint8Array, expectedExt?: string): ProbedSoundInfo | null {
  if (bytes.byteLength < 12) return null

  // WAV: "RIFF" .... "WAVE"
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let offset = 12
    let channels: number | null = null
    let sampleRate: number | null = null
    let byteRate: number | null = null
    let bitsPerSample: number | null = null
    let dataSize: number | null = null

    while (offset + 8 <= bytes.byteLength) {
      const chunkId = String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!)
      const chunkSize = view.getUint32(offset + 4, true)
      const dataStart = offset + 8
      if (chunkId === "fmt " && chunkSize >= 16 && dataStart + 16 <= bytes.byteLength) {
        channels = view.getUint16(dataStart + 2, true)
        sampleRate = view.getUint32(dataStart + 4, true)
        byteRate = view.getUint32(dataStart + 8, true)
        bitsPerSample = view.getUint16(dataStart + 14, true)
      } else if (chunkId === "data") {
        dataSize = Math.min(chunkSize, Math.max(0, bytes.byteLength - dataStart))
      }
      const next = dataStart + chunkSize + (chunkSize % 2)
      if (next <= offset) break
      offset = next
    }

    const durationMs = byteRate && byteRate > 0 && dataSize !== null
      ? Math.round((dataSize / byteRate) * 1000)
      : null
    return { format: "wav", byteLength: bytes.byteLength, sampleRate, channels, bitsPerSample, durationMs }
  }

  // OGG: "OggS"
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return { format: "ogg", byteLength: bytes.byteLength, sampleRate: null, channels: null, bitsPerSample: null, durationMs: null }
  }

  // MP3: "ID3" tag or MPEG frame sync
  const hasId3 = bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33
  if (hasId3 || isMp3FrameSync(bytes, 0)) {
    return { format: "mp3", byteLength: bytes.byteLength, sampleRate: null, channels: null, bitsPerSample: null, durationMs: null }
  }

  // Some MP3 files have leading zero padding before first sync frame.
  if (expectedExt === ".mp3") {
    const scanLimit = Math.min(bytes.byteLength - 3, 2048)
    for (let i = 1; i < scanLimit; i += 1) {
      if (isMp3FrameSync(bytes, i)) {
        return { format: "mp3", byteLength: bytes.byteLength, sampleRate: null, channels: null, bitsPerSample: null, durationMs: null }
      }
    }
  }

  return null
}

function encodePcm16MonoWav(samples: Float32Array, sampleRate: number): Uint8Array<ArrayBuffer> {
  const numSamples = samples.length
  const dataBytes = numSamples * 2
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  const bytes = new Uint8Array(buffer)

  const writeStr = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) bytes[offset + i] = value.charCodeAt(i)
  }

  writeStr(0, "RIFF")
  view.setUint32(4, 36 + dataBytes, true)
  writeStr(8, "WAVE")
  writeStr(12, "fmt ")
  view.setUint32(16, 16, true) // PCM fmt chunk size
  view.setUint16(20, 1, true) // PCM format
  view.setUint16(22, 1, true) // Mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // byte rate
  view.setUint16(32, 2, true) // block align
  view.setUint16(34, 16, true) // bits per sample
  writeStr(36, "data")
  view.setUint32(40, dataBytes, true)

  let offset = 44
  for (let i = 0; i < numSamples; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!))
    const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767)
    view.setInt16(offset, int16, true)
    offset += 2
  }
  return bytes
}

type ToneSegment = {
  startSec: number
  durationSec: number
  freqStart: number
  freqEnd: number
  wave: "sine" | "triangle" | "square" | "noise"
  gain: number
  attackSec?: number
  decayExp?: number
}

function presetSegments(preset: SfxPreset, pitch: number, durationScale: number): { totalSec: number; segments: ToneSegment[] } {
  const p = Math.max(0.5, Math.min(2.0, pitch))
  const d = Math.max(0.5, Math.min(2.0, durationScale))

  switch (preset) {
    case "click":
      return {
        totalSec: 0.085 * d,
        segments: [
          { startSec: 0, durationSec: 0.045 * d, freqStart: 1320 * p, freqEnd: 620 * p, wave: "triangle", gain: 0.72, attackSec: 0.002, decayExp: 3.2 },
          { startSec: 0, durationSec: 0.02 * d, freqStart: 2400 * p, freqEnd: 1600 * p, wave: "sine", gain: 0.28, attackSec: 0.001, decayExp: 4.5 },
        ],
      }
    case "confirm":
      return {
        totalSec: 0.24 * d,
        segments: [
          { startSec: 0, durationSec: 0.11 * d, freqStart: 587.33 * p, freqEnd: 587.33 * p, wave: "triangle", gain: 0.55, attackSec: 0.004, decayExp: 2.0 },
          { startSec: 0.075 * d, durationSec: 0.16 * d, freqStart: 880 * p, freqEnd: 880 * p, wave: "sine", gain: 0.72, attackSec: 0.005, decayExp: 1.8 },
          { startSec: 0.075 * d, durationSec: 0.14 * d, freqStart: 1760 * p, freqEnd: 1760 * p, wave: "sine", gain: 0.2, attackSec: 0.005, decayExp: 2.8 },
        ],
      }
    case "cancel":
      return {
        totalSec: 0.22 * d,
        segments: [
          { startSec: 0, durationSec: 0.1 * d, freqStart: 480 * p, freqEnd: 390 * p, wave: "triangle", gain: 0.55, attackSec: 0.004, decayExp: 2.0 },
          { startSec: 0.08 * d, durationSec: 0.14 * d, freqStart: 360 * p, freqEnd: 240 * p, wave: "triangle", gain: 0.62, attackSec: 0.004, decayExp: 2.2 },
        ],
      }
    case "toggle":
      return {
        totalSec: 0.13 * d,
        segments: [
          { startSec: 0, durationSec: 0.055 * d, freqStart: 520 * p, freqEnd: 780 * p, wave: "sine", gain: 0.52, attackSec: 0.003, decayExp: 2.4 },
          { startSec: 0.045 * d, durationSec: 0.08 * d, freqStart: 980 * p, freqEnd: 1120 * p, wave: "triangle", gain: 0.45, attackSec: 0.003, decayExp: 2.8 },
        ],
      }
    case "popup":
      return {
        totalSec: 0.26 * d,
        segments: [
          { startSec: 0, durationSec: 0.16 * d, freqStart: 330 * p, freqEnd: 740 * p, wave: "sine", gain: 0.55, attackSec: 0.01, decayExp: 1.6 },
          { startSec: 0.06 * d, durationSec: 0.19 * d, freqStart: 660 * p, freqEnd: 990 * p, wave: "triangle", gain: 0.35, attackSec: 0.01, decayExp: 2.0 },
        ],
      }
    case "reward":
      return {
        totalSec: 0.48 * d,
        segments: [
          { startSec: 0, durationSec: 0.14 * d, freqStart: 523.25 * p, freqEnd: 523.25 * p, wave: "triangle", gain: 0.48, attackSec: 0.004, decayExp: 1.8 },
          { startSec: 0.075 * d, durationSec: 0.15 * d, freqStart: 659.25 * p, freqEnd: 659.25 * p, wave: "triangle", gain: 0.52, attackSec: 0.004, decayExp: 1.8 },
          { startSec: 0.15 * d, durationSec: 0.18 * d, freqStart: 783.99 * p, freqEnd: 783.99 * p, wave: "sine", gain: 0.58, attackSec: 0.004, decayExp: 1.6 },
          { startSec: 0.22 * d, durationSec: 0.26 * d, freqStart: 1046.5 * p, freqEnd: 1046.5 * p, wave: "sine", gain: 0.65, attackSec: 0.005, decayExp: 1.5 },
          { startSec: 0.22 * d, durationSec: 0.22 * d, freqStart: 2093.0 * p, freqEnd: 2093.0 * p, wave: "sine", gain: 0.2, attackSec: 0.005, decayExp: 2.4 },
        ],
      }
    case "error":
      return {
        totalSec: 0.28 * d,
        segments: [
          { startSec: 0, durationSec: 0.11 * d, freqStart: 220 * p, freqEnd: 195 * p, wave: "square", gain: 0.32, attackSec: 0.003, decayExp: 1.8 },
          { startSec: 0.12 * d, durationSec: 0.15 * d, freqStart: 185 * p, freqEnd: 150 * p, wave: "square", gain: 0.35, attackSec: 0.003, decayExp: 1.8 },
        ],
      }
  }
}

/**
 * Synthesizes a compact, deterministic 16-bit PCM mono WAV (22050 Hz) for common UI feedback SFX.
 */
export function synthesizeSfxWav(options: {
  preset: SfxPreset
  pitch?: number
  durationScale?: number
  volume?: number
}): { wavBytes: Uint8Array<ArrayBuffer>; durationMs: number; sampleRate: number } {
  const sampleRate = 22_050
  const pitch = options.pitch ?? 1.0
  const durationScale = options.durationScale ?? 1.0
  const volume = Math.max(0.1, Math.min(1.0, options.volume ?? 0.85))
  const { totalSec, segments } = presetSegments(options.preset, pitch, durationScale)
  const totalSamples = Math.max(64, Math.ceil(totalSec * sampleRate))
  const buffer = new Float32Array(totalSamples)

  // Deterministic PRNG for noise waveform.
  let seed = 0x51a7b3c9
  const nextNoise = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return (seed / 0xffffffff) * 2 - 1
  }

  for (const seg of segments) {
    const startIdx = Math.max(0, Math.floor(seg.startSec * sampleRate))
    const lenSamples = Math.max(1, Math.floor(seg.durationSec * sampleRate))
    const endIdx = Math.min(totalSamples, startIdx + lenSamples)
    const attackSamples = Math.max(1, Math.floor((seg.attackSec ?? 0.004) * sampleRate))
    const decayExp = seg.decayExp ?? 2.0
    let phase = 0

    for (let i = startIdx; i < endIdx; i += 1) {
      const local = i - startIdx
      const t = local / lenSamples
      const freq = seg.freqStart + (seg.freqEnd - seg.freqStart) * t
      phase += (2 * Math.PI * freq) / sampleRate
      let raw = 0
      if (seg.wave === "sine") {
        raw = Math.sin(phase)
      } else if (seg.wave === "triangle") {
        const norm = ((phase / (2 * Math.PI)) % 1 + 1) % 1
        raw = 4 * Math.abs(norm - 0.5) - 1
      } else if (seg.wave === "square") {
        raw = Math.sin(phase) >= 0 ? 0.8 : -0.8
      } else {
        raw = nextNoise()
      }

      const attackEnv = local < attackSamples ? local / attackSamples : 1
      const decayEnv = Math.pow(Math.max(0, 1 - t), decayExp)
      buffer[i] = buffer[i]! + raw * seg.gain * attackEnv * decayEnv
    }
  }

  // Soft limiter + master volume.
  let peak = 0
  for (let i = 0; i < totalSamples; i += 1) {
    const abs = Math.abs(buffer[i]!)
    if (abs > peak) peak = abs
  }
  const scale = peak > 0.95 ? (0.95 / peak) * volume : volume
  for (let i = 0; i < totalSamples; i += 1) {
    buffer[i] = buffer[i]! * scale
  }

  const wavBytes = encodePcm16MonoWav(buffer, sampleRate)
  return {
    wavBytes,
    durationMs: Math.round((totalSamples / sampleRate) * 1000),
    sampleRate,
  }
}

export type SoundInputItem = {
  filePath?: string
  bytes?: Uint8Array
  name?: string
  folderPath?: string
  conflictPolicy?: SoundConflictPolicy
}

export type SoundImportEntryResult = {
  action: "added" | "replaced" | "reused"
  resourceId: string
  uiUrl: string
  name: string
  file: string
  path: string
  format: SoundFormat
  byteLength: number
  sha256: string
  durationMs: number | null
  sampleRate: number | null
  channels: number | null
}

export type SoundImportResult =
  | {
    ok: true
    packageId: string
    revision: number
    results: SoundImportEntryResult[]
  }
  | { ok: false; error: { code: string; message: string } }

function nextUniqueResourceId(usedIds: Set<string>): string {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const candidate = generateId()
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate)
      return candidate
    }
  }
  throw new Error("sound_id_generation_exhausted")
}

function allocateRenamedFile(desiredFile: string, folderPath: string, takenSlots: Set<string>): string {
  const ext = path.posix.extname(desiredFile)
  const stem = stripExt(desiredFile)
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${stem}_${suffix}${ext}`
    const slotKey = `${folderPath}::${candidate.toLowerCase()}`
    if (!takenSlots.has(slotKey)) return candidate
  }
  return `${stem}_${Date.now()}${ext}`
}

export async function importSoundAssets(input: {
  runtime: OpenFairyGuiBackendRuntime
  sessionId: string
  expectedRevision: number
  packageId: string
  folderPath?: string
  items: SoundInputItem[]
  dataDir?: string
}): Promise<SoundImportResult> {
  if (input.items.length === 0 || input.items.length > MAX_SOUND_IMPORT_BATCH) {
    return { ok: false, error: { code: "sound_batch_invalid", message: `单次批量导入支持 1–${MAX_SOUND_IMPORT_BATCH} 个音频文件。` } }
  }

  const stateResult = input.runtime.readSessionState({
    sessionId: input.sessionId,
    expectedRevision: input.expectedRevision,
  })
  if (!stateResult.ok) return { ok: false, error: stateResult.error }
  const { project, revision } = stateResult.data
  const targetPkg = project.packages.find((pkg) => pkg.id === input.packageId)
  if (!targetPkg) {
    return { ok: false, error: { code: "sound_package_not_found", message: `目标包不存在：${input.packageId}` } }
  }

  const defaultFolder = normalizeFolderPath(input.folderPath, "/audio/")
  const usedIds = new Set(targetPkg.resources.map((res) => res.id))
  const existingBySlot = new Map<string, UamGenericAssetResource>()
  const takenSlots = new Set<string>()
  const existingByHash = new Map<string, { packageId: string; resource: UamGenericAssetResource }>()

  for (const pkg of project.packages) {
    for (const resource of pkg.resources) {
      if (resource.kind !== "sound") continue
      const resFile = resource.file || resource.fileName || resource.name
      if (pkg.id === targetPkg.id) {
        const slotKey = `${normalizeFolderPath(resource.path, "/")}::${resFile.toLowerCase()}`
        existingBySlot.set(slotKey, resource)
        takenSlots.add(slotKey)
      }
      const read = input.runtime.readResourceBytes({
        sessionId: input.sessionId,
        expectedRevision: revision,
        selector: { packageId: pkg.id, resourceId: resource.id },
      })
      if (read.ok) {
        const hash = sha256Hex(read.data.sourceBytes)
        if (!existingByHash.has(hash)) {
          existingByHash.set(hash, { packageId: pkg.id, resource })
        }
      }
    }
  }

  const operations: UamTransactionOperation[] = []
  const results: SoundImportEntryResult[] = []

  for (const [index, item] of input.items.entries()) {
    let rawBytes: Uint8Array
    let sourceFileName: string

    if (item.bytes instanceof Uint8Array) {
      rawBytes = Uint8Array.from(item.bytes)
      sourceFileName = item.name ?? `sound_${index + 1}.wav`
    } else if (item.filePath) {
      const resolvedPath = path.resolve(item.filePath)
      if (input.dataDir) {
        try {
          await assertNotPrivateMakerPath(resolvedPath, input.dataDir)
        } catch (error) {
          return {
            ok: false,
            error: { code: "sound_path_forbidden", message: error instanceof Error ? error.message : String(error) },
          }
        }
      }
      let fileStat
      try {
        fileStat = await stat(resolvedPath)
      } catch {
        return { ok: false, error: { code: "sound_file_not_found", message: `音频文件不存在：${item.filePath}` } }
      }
      if (!fileStat.isFile() || fileStat.size === 0 || fileStat.size > MAX_SOUND_BYTES) {
        return {
          ok: false,
          error: { code: "sound_file_size_invalid", message: `音频文件为空或超过 8 MiB 上限：${item.filePath}` },
        }
      }
      rawBytes = Uint8Array.from(await readFile(resolvedPath))
      sourceFileName = item.name?.trim() || path.basename(resolvedPath)
    } else {
      return { ok: false, error: { code: "sound_source_missing", message: `第 ${index + 1} 项缺少 filePath 或音频字节数据。` } }
    }

    if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_SOUND_BYTES) {
      return {
        ok: false,
        error: { code: "sound_file_size_invalid", message: `音频 ${sourceFileName} 为空或超过 8 MiB 上限。` },
      }
    }

    let cleanFile = sanitizeFileName(sourceFileName)
    if (!cleanFile) {
      return { ok: false, error: { code: "sound_invalid_name", message: `音频文件名非法：${sourceFileName}` } }
    }
    const declaredExt = path.posix.extname(cleanFile).toLowerCase()
    const probed = probeSoundBytes(rawBytes, declaredExt || undefined)
    if (!probed) {
      return {
        ok: false,
        error: {
          code: "sound_format_unsupported",
          message: `无法识别音频格式（仅支持标准 WAV / MP3 / OGG）：${cleanFile}`,
        },
      }
    }
    const expectedExt = `.${probed.format}`
    if (!declaredExt) {
      cleanFile = `${cleanFile}${expectedExt}`
    } else if (!SUPPORTED_SOUND_EXTS.has(declaredExt)) {
      return {
        ok: false,
        error: { code: "sound_format_unsupported", message: `不支持的音频扩展名 ${declaredExt}（支持 .wav / .mp3 / .ogg）。` },
      }
    } else if (declaredExt !== expectedExt) {
      cleanFile = `${stripExt(cleanFile)}${expectedExt}`
    }

    const folderPath = normalizeFolderPath(item.folderPath, defaultFolder)
    const policy: SoundConflictPolicy = item.conflictPolicy ?? "replace"
    const hash = sha256Hex(rawBytes)

    if (policy === "reuse-exact") {
      const exact = existingByHash.get(hash)
      if (exact) {
        const resFile = exact.resource.file || exact.resource.fileName || exact.resource.name
        results.push({
          action: "reused",
          resourceId: exact.resource.id,
          uiUrl: `ui://${exact.packageId}${exact.resource.id}`,
          name: exact.resource.name,
          file: resFile,
          path: exact.resource.path,
          format: probed.format,
          byteLength: rawBytes.byteLength,
          sha256: hash,
          durationMs: probed.durationMs,
          sampleRate: probed.sampleRate,
          channels: probed.channels,
        })
        continue
      }
    }

    let slotKey = `${folderPath}::${cleanFile.toLowerCase()}`
    const existing = existingBySlot.get(slotKey)
    if (existing && policy === "replace") {
      operations.push({
        kind: "replaceResourceBytes",
        selector: { packageId: input.packageId, resourceId: existing.id },
        sourceBytes: Uint8Array.from(rawBytes),
      })
      results.push({
        action: "replaced",
        resourceId: existing.id,
        uiUrl: `ui://${input.packageId}${existing.id}`,
        name: existing.name,
        file: existing.file || cleanFile,
        path: existing.path,
        format: probed.format,
        byteLength: rawBytes.byteLength,
        sha256: hash,
        durationMs: probed.durationMs,
        sampleRate: probed.sampleRate,
        channels: probed.channels,
      })
      continue
    }

    if (takenSlots.has(slotKey)) {
      cleanFile = allocateRenamedFile(cleanFile, folderPath, takenSlots)
      slotKey = `${folderPath}::${cleanFile.toLowerCase()}`
    }

    const resourceId = nextUniqueResourceId(usedIds)
    const displayName = stripExt(cleanFile)
    const resource: UamGenericAssetResource = {
      kind: "sound",
      id: resourceId,
      name: displayName,
      path: folderPath,
      exported: true,
      favorite: false,
      branch: "",
      branchItemIds: [],
      file: cleanFile,
      sourceBytes: Uint8Array.from(rawBytes),
    }
    operations.push({
      kind: "addResource",
      selector: { packageId: input.packageId },
      resource,
    })
    takenSlots.add(slotKey)
    existingBySlot.set(slotKey, resource)
    if (!existingByHash.has(hash)) {
      existingByHash.set(hash, { packageId: input.packageId, resource })
    }
    results.push({
      action: "added",
      resourceId,
      uiUrl: `ui://${input.packageId}${resourceId}`,
      name: displayName,
      file: cleanFile,
      path: folderPath,
      format: probed.format,
      byteLength: rawBytes.byteLength,
      sha256: hash,
      durationMs: probed.durationMs,
      sampleRate: probed.sampleRate,
      channels: probed.channels,
    })
  }

  if (operations.length === 0) {
    return { ok: true, packageId: input.packageId, revision, results }
  }

  const applied = await input.runtime.applyTransaction({
    sessionId: input.sessionId,
    expectedRevision: revision,
    operations,
  })
  if (!applied.ok) return { ok: false, error: applied.error }
  return { ok: true, packageId: input.packageId, revision: applied.data.revision, results }
}

export async function generateSfxAsset(input: {
  runtime: OpenFairyGuiBackendRuntime
  sessionId: string
  expectedRevision: number
  packageId: string
  preset: SfxPreset
  name?: string
  folderPath?: string
  pitch?: number
  durationScale?: number
  volume?: number
  conflictPolicy?: SoundConflictPolicy
}): Promise<
  | {
    ok: true
    packageId: string
    revision: number
    preset: SfxPreset
    result: SoundImportEntryResult
  }
  | { ok: false; error: { code: string; message: string } }
> {
  const { wavBytes } = synthesizeSfxWav({
    preset: input.preset,
    pitch: input.pitch,
    durationScale: input.durationScale,
    volume: input.volume,
  })
  const rawName = input.name?.trim() || `sfx_${input.preset}.wav`
  const fileName = rawName.toLowerCase().endsWith(".wav") ? rawName : `${stripExt(rawName)}.wav`
  const imported = await importSoundAssets({
    runtime: input.runtime,
    sessionId: input.sessionId,
    expectedRevision: input.expectedRevision,
    packageId: input.packageId,
    folderPath: input.folderPath ?? "/ai_generated/audio/",
    items: [
      {
        bytes: wavBytes,
        name: fileName,
        conflictPolicy: input.conflictPolicy ?? "replace",
      },
    ],
  })
  if (!imported.ok) return imported
  return {
    ok: true,
    packageId: imported.packageId,
    revision: imported.revision,
    preset: input.preset,
    result: imported.results[0]!,
  }
}
