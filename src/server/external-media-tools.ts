import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { OpenFairyGuiBackendRuntime } from "@openfairygui/mcp"
import { z } from "zod"

import {
  bitmapFontConflictPolicySchema,
  buildBitmapFont,
  importBitmapFont,
} from "./bitmap-font-assets"
import {
  buildMovieClipAsset,
  importMovieClipAsset,
  movieClipConflictPolicySchema,
} from "./movieclip-assets"
import {
  generateSfxAsset,
  importSoundAssets,
  MAX_SOUND_IMPORT_BATCH,
  sfxPresetSchema,
  soundConflictPolicySchema,
} from "./sound-assets"
import {
  importSpineBundle,
  spineConflictPolicySchema,
} from "./spine-assets"

function jsonToolResponse(payload: Record<string, unknown>, isError = false, previewPngBytes?: Uint8Array) {
  const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
    { type: "text", text: JSON.stringify(payload) },
  ]
  if (!isError && previewPngBytes && previewPngBytes.byteLength > 0) {
    content.push({
      type: "image",
      data: Buffer.from(previewPngBytes).toString("base64"),
      mimeType: "image/png",
    })
  }
  return {
    content,
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  }
}

export function registerExternalMediaTools(
  server: McpServer,
  runtime: OpenFairyGuiBackendRuntime,
  viewOnly: boolean,
  options?: { dataDir?: string },
): void {
  if (viewOnly) return
  const dataDir = options?.dataDir

  server.registerTool("import_sound_assets", {
    title: "Import WAV/MP3/OGG audio files into an unsaved FairyGUI session",
    description: "Import 1–20 local .wav, .mp3, or .ogg audio files into an unsaved FairyGUI Backend session as SoundResource items (default folder /audio/; never writes directly to disk). Validates audio magic bytes, probes WAV duration/sample-rate, and returns ui:// URLs ready for GButton.sound, component showSound/hideSound, or Transition sound items.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      expectedRevision: z.number().int().nonnegative(),
      packageId: z.string().min(1).max(128),
      folderPath: z.string().max(256).optional().describe("Target package folder, defaults to /audio/"),
      items: z.array(z.object({
        filePath: z.string().min(1).max(4_096).describe("Absolute local path to a .wav, .mp3, or .ogg file"),
        name: z.string().min(1).max(200).optional().describe("Optional target filename (extension normalized to detected format)"),
        folderPath: z.string().max(256).optional(),
        conflictPolicy: soundConflictPolicySchema.optional(),
      })).min(1).max(MAX_SOUND_IMPORT_BATCH),
    },
  }, async (input) => {
    const result = await importSoundAssets({ runtime, dataDir, ...input })
    return jsonToolResponse(result as unknown as Record<string, unknown>, !result.ok)
  })

  server.registerTool("generate_sfx_asset", {
    title: "Synthesize a crisp UI interaction SFX WAV and import into session",
    description: "Deterministically synthesize a lightweight game UI interaction sound effect WAV (presets: click, confirm, cancel, toggle, popup, reward, error) with zero external API dependencies and import it into /ai_generated/audio/ of an unsaved Backend session. Ideal for wiring immediate interactive button, tab, popup, and reward audio feedback.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      expectedRevision: z.number().int().nonnegative(),
      packageId: z.string().min(1).max(128),
      preset: sfxPresetSchema.describe("Sound preset: click | confirm | cancel | toggle | popup | reward | error"),
      name: z.string().min(1).max(160).optional().describe("Optional target filename (auto .wav), e.g. sfx_btn_click.wav"),
      folderPath: z.string().max(256).optional().describe("Target folder, defaults to /ai_generated/audio/"),
      pitch: z.number().min(0.5).max(2.0).optional().describe("Pitch multiplier (0.5–2.0, default 1.0)"),
      durationScale: z.number().min(0.5).max(2.0).optional().describe("Duration multiplier (0.5–2.0, default 1.0)"),
      volume: z.number().min(0.1).max(1.0).optional().describe("Output gain (0.1–1.0, default 0.85)"),
      conflictPolicy: soundConflictPolicySchema.optional(),
    },
  }, async (input) => {
    const result = await generateSfxAsset({ runtime, ...input })
    return jsonToolResponse(result as unknown as Record<string, unknown>, !result.ok)
  })

  server.registerTool("import_bitmap_font", {
    title: "Import an existing BMFont or FairyGUI .fnt bitmap font into session",
    description: "Import an existing AngelCode BMFont (.fnt + atlas .png) or FairyGUI loose-glyph .fnt (+ character PNGs) into an unsaved Backend session as FontResource + texture ImageResource(s). Automatically marks the atlas ImageResource with disableTrim=true so Publish.json trimImage=true never shifts or clips glyphs in FairyGUI runtimes. Returns ui:// font URL ready for GTextField.font / GLabel / GButton title styling.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      expectedRevision: z.number().int().nonnegative(),
      packageId: z.string().min(1).max(128),
      fntPath: z.string().min(1).max(4_096).describe("Absolute local path to the .fnt file"),
      atlasPath: z.string().min(1).max(4_096).optional().describe("Optional explicit path to the atlas PNG if not alongside .fnt"),
      name: z.string().min(1).max(160).optional().describe("Optional resource name override"),
      folderPath: z.string().max(256).optional().describe("Target folder, defaults to /fonts/"),
      tint: z.boolean().optional().describe("Whether GTextField.color tints glyphs (default derived from .fnt)"),
      autoScale: z.boolean().optional().describe("Whether font auto-scales with GTextField.fontSize (default derived from .fnt)"),
      conflictPolicy: bitmapFontConflictPolicySchema.optional(),
    },
  }, async (input) => {
    const result = await importBitmapFont({ runtime, dataDir, ...input })
    if (!result.ok) return jsonToolResponse(result as unknown as Record<string, unknown>, true)
    const { previewPngBytes, ...payload } = result
    return jsonToolResponse(payload as unknown as Record<string, unknown>, false, previewPngBytes)
  })

  server.registerTool("build_bitmap_font", {
    title: "Pack character PNGs, SVGs, or a sprite sheet into a FairyGUI BitmapFont",
    description: "Build a FairyGUI BitmapFont (.fnt + flush-packed RGBA atlas PNG with zero outer transparent margin and disableTrim=true) from loose character PNG files (e.g. 0.png..9.png), per-character SVG markup (supports SVG <text> with system fonts and stylized vector strokes), or an equal-cell Sprite Sheet grid (e.g. an AI-generated 0–9 digit sheet with optional solid-background removal). Automatically baseline-aligns punctuation (comma, period, quotes) and includes xoffset in default xadvance. Imports both atlas and FontResource into the unsaved Backend session and returns ui:// font URL immediately previewable in Viewer and published Player.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      expectedRevision: z.number().int().nonnegative(),
      packageId: z.string().min(1).max(128),
      name: z.string().min(1).max(160).describe("Target bitmap font name, e.g. num_gold or dmg_crit"),
      folderPath: z.string().max(256).optional().describe("Target folder, defaults to /ai_generated/fonts/"),
      glyphs: z.array(z.object({
        char: z.string().min(1).max(4).describe("Single Unicode character, e.g. '0', '9', '+', '万'"),
        filePath: z.string().min(1).max(4_096).optional(),
        svg: z.string().min(1).max(128 * 1024).optional(),
        xoffset: z.number().int().optional(),
        yoffset: z.number().int().optional().describe("Optional explicit vertical offset override (e.g. to fine-tune lowercase 'x' or custom symbols)"),
        xadvance: z.number().int().optional(),
      })).max(256).optional().describe("Explicit character-to-SVG or character-to-PNG mappings"),
      filePaths: z.array(z.string().min(1).max(4_096)).max(256).optional().describe("Loose character PNG paths whose filenames encode characters (e.g. 0.png..9.png, plus.png)"),
      spriteSheet: z.object({
        filePath: z.string().min(1).max(4_096),
        characters: z.string().min(1).max(256).describe("Ordered string of characters matching cells left-to-right, top-to-bottom (e.g. '0123456789+-')"),
        columns: z.number().int().min(1).max(32),
        rows: z.number().int().min(1).max(32),
        removeBackground: z.boolean().optional().describe("Enable flood-fill solid-background removal per cell (recommended for opaque AI sprite sheets)"),
      }).optional(),
      glyphSize: z.number().int().min(16).max(256).optional().describe("Target glyph raster height in pixels (default 64)"),
      fontSize: z.number().int().min(8).max(256).optional(),
      lineHeight: z.number().int().min(8).max(256).optional(),
      letterSpacing: z.number().int().min(-32).max(64).optional().describe("Extra advance spacing between glyphs in px (default 2)"),
      verticalAlign: z.enum(["bottom", "middle", "top"]).optional(),
      trimTransparent: z.boolean().optional(),
      tint: z.boolean().optional().describe("Default false so multi-color art digits keep their painted colors; set true for monochrome tintable fonts"),
      autoScale: z.boolean().optional().describe("Allow GTextField.fontSize to scale this bitmap font (default true)"),
      conflictPolicy: bitmapFontConflictPolicySchema.optional(),
    },
  }, async (input) => {
    const result = await buildBitmapFont({ runtime, dataDir, ...input })
    if (!result.ok) return jsonToolResponse(result as unknown as Record<string, unknown>, true)
    const { previewPngBytes, ...payload } = result
    return jsonToolResponse(payload as unknown as Record<string, unknown>, false, previewPngBytes)
  })

  server.registerTool("import_movieclip_asset", {
    title: "Import a .jta MovieClip or pack sequence PNGs / Sprite Sheet into .jta",
    description: "Import an existing FairyGUI .jta animation, a sequence of local frame PNG/JPG/WebP files (e.g. fx_01..08.png), or a grid Sprite Sheet into an unsaved Backend session as a MovieClipResource. Automatically trims transparent borders with exact frame offsets, deduplicates identical frames, encodes valid JTA v102 binary, and returns resourceId + ui:// URL for GMovieClip or GLoader.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      expectedRevision: z.number().int().nonnegative(),
      packageId: z.string().min(1).max(128),
      name: z.string().min(1).max(160).optional().describe("Target MovieClip name (auto .jta), e.g. fx_coin_spin"),
      folderPath: z.string().max(256).optional().describe("Target folder, defaults to /fx/"),
      jtaPath: z.string().min(1).max(4_096).optional().describe("Absolute local path to an existing .jta file"),
      framePaths: z.array(z.string().min(1).max(4_096)).min(1).max(64).optional().describe("Local image paths for sequence frames (naturally sorted by filename unless sortByName is false)"),
      spriteSheet: z.object({
        filePath: z.string().min(1).max(4_096),
        columns: z.number().int().min(1).max(32),
        rows: z.number().int().min(1).max(32),
        frameCount: z.number().int().min(1).max(64).optional(),
        removeBackground: z.boolean().optional(),
      }).optional(),
      width: z.number().int().min(8).max(1024).optional(),
      height: z.number().int().min(8).max(1024).optional(),
      fps: z.number().int().min(1).max(60).optional().describe("Playback FPS when packing frames (default 12)"),
      swing: z.boolean().optional().describe("Ping-pong playback"),
      repeatDelayMs: z.number().int().min(0).max(60_000).optional(),
      frameDelaysMs: z.array(z.number().int().min(0).max(60_000)).max(64).optional(),
      trimTransparent: z.boolean().optional(),
      smoothing: z.boolean().optional(),
      sortByName: z.boolean().optional(),
      conflictPolicy: movieClipConflictPolicySchema.optional(),
    },
  }, async (input) => {
    const result = await importMovieClipAsset({ runtime, dataDir, ...input })
    if (!result.ok) return jsonToolResponse(result as unknown as Record<string, unknown>, true)
    const { previewPngBytes, ...payload } = result
    return jsonToolResponse(payload as unknown as Record<string, unknown>, false, previewPngBytes)
  })

  server.registerTool("build_movieclip_asset", {
    title: "Generate a FairyGUI .jta MovieClip from multi-frame SVG artwork",
    description: "Rasterize 1–64 self-contained SVG frames into a compact FairyGUI .jta v102 MovieClipResource and import it into /ai_generated/fx/ of an unsaved Backend session. Ideal for crisp lightweight UI effects: button sheen sweeps, pulsing aura rings, twinkling sparkles, loading spinners, and rotating coins.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      expectedRevision: z.number().int().nonnegative(),
      packageId: z.string().min(1).max(128),
      name: z.string().min(1).max(160).describe("Target MovieClip name (auto .jta), e.g. fx_btn_sheen"),
      folderPath: z.string().max(256).optional().describe("Target folder, defaults to /ai_generated/fx/"),
      svgFrames: z.array(z.string().min(1).max(128 * 1024)).min(1).max(64).describe("Ordered array of self-contained SVG frames"),
      width: z.number().int().min(8).max(1024),
      height: z.number().int().min(8).max(1024),
      fps: z.number().int().min(1).max(60).optional().describe("Frames per second (default 12)"),
      swing: z.boolean().optional().describe("Ping-pong loop playback"),
      repeatDelayMs: z.number().int().min(0).max(60_000).optional(),
      frameDelaysMs: z.array(z.number().int().min(0).max(60_000)).max(64).optional(),
      trimTransparent: z.boolean().optional(),
      smoothing: z.boolean().optional(),
      conflictPolicy: movieClipConflictPolicySchema.optional(),
    },
  }, async (input) => {
    const result = await buildMovieClipAsset({ runtime, ...input })
    if (!result.ok) return jsonToolResponse(result as unknown as Record<string, unknown>, true)
    const { previewPngBytes, ...payload } = result
    return jsonToolResponse(payload as unknown as Record<string, unknown>, false, previewPngBytes)
  })

  server.registerTool("import_spine_bundle", {
    title: "Validate and import a Spine skeleton bundle (.json/.skel + .atlas + .png) into session",
    description: "Import a complete Spine character/FX asset bundle (.json or .skel + companion .atlas/.atlas.txt + all referenced .png texture pages) into an unsaved FairyGUI Backend session (default folder /spine/; never writes directly to disk). Validates every texture page declared by .atlas, extracts real spineVersion, dimensions, anchor, animations[], and skins[], and writes standard SpineResource + MiscResource + ImageResource entries with requireIds/atlasNames so published .fui packages work directly in target game engines while Viewer renders an accurate bounding-box + animation/skin placeholder.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      expectedRevision: z.number().int().nonnegative(),
      packageId: z.string().min(1).max(128),
      skeletonPath: z.string().min(1).max(4_096).describe("Absolute local path to the Spine .json or .skel file"),
      atlasPath: z.string().min(1).max(4_096).optional().describe("Optional explicit path to .atlas/.atlas.txt (auto-discovered alongside skeletonPath when omitted)"),
      texturePaths: z.array(z.string().min(1).max(4_096)).max(16).optional().describe("Optional explicit texture .png paths (auto-discovered from .atlas directory when omitted)"),
      name: z.string().min(1).max(160).optional().describe("Optional resource name override"),
      folderPath: z.string().max(256).optional().describe("Target folder, defaults to /spine/"),
      width: z.number().int().min(1).max(16_384).optional().describe("Optional skeleton bounding width override"),
      height: z.number().int().min(1).max(16_384).optional().describe("Optional skeleton bounding height override"),
      anchorX: z.number().int().optional(),
      anchorY: z.number().int().optional(),
      conflictPolicy: spineConflictPolicySchema.optional(),
    },
  }, async (input) => {
    const result = await importSpineBundle({ runtime, dataDir, ...input })
    return jsonToolResponse(result as unknown as Record<string, unknown>, !result.ok)
  })
}
