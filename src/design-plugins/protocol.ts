import { z } from "zod"

export const DESIGN_SOURCE_PLUGIN_SCHEMA_VERSION = 1 as const
export const HANDOFF_META_SCHEMA_VERSION = 1 as const

export const designPluginErrorCodeSchema = z.enum([
  "UNSUPPORTED_SOURCE",
  "SOURCE_TOO_LARGE",
  "AUTH_REQUIRED",
  "NETWORK_UNAVAILABLE",
  "DECODE_FAILED",
  "BUDGET_EXCEEDED",
  "TIMEOUT",
  "CANCELLED",
  "PLUGIN_CRASHED",
  "INVALID_REQUEST",
  "INVALID_OUTPUT",
])

export type DesignPluginErrorCode = z.infer<typeof designPluginErrorCodeSchema>

export const designPluginFidelityLevelSchema = z.enum([
  "exact",
  "composited",
  "approximated",
  "degraded",
])

export type DesignPluginFidelityLevel = z.infer<typeof designPluginFidelityLevelSchema>

export const designPluginReferenceSourceSchema = z.enum([
  "psd-composite",
  "figma-cloud",
  "offline-rendered",
])

export type DesignPluginReferenceSource = z.infer<typeof designPluginReferenceSourceSchema>

export const designPluginDiagnosticSchema = z.object({
  code: z.string().min(1).max(128),
  message: z.string().min(1).max(4096),
  nodeId: z.string().min(1).max(512),
  severity: z.enum(["warning", "error"]),
  nodeName: z.string().max(512).optional(),
})

export type DesignPluginDiagnostic = z.infer<typeof designPluginDiagnosticSchema>

export const designPluginManifestSchema = z.object({
  schemaVersion: z.literal(DESIGN_SOURCE_PLUGIN_SCHEMA_VERSION),
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{2,63}$/),
  name: z.string().min(1).max(128),
  version: z.string().min(1).max(64),
  kind: z.enum(["builtin", "external"]),
  runtime: z.literal("node-child-process"),
  entry: z.string().min(1).max(256),
  inputs: z.object({
    extensions: z.array(z.string().regex(/^\.[a-z0-9]{1,16}$/)).max(16),
    urlPatterns: z.array(z.string().min(1).max(256)).max(16).default([]),
  }),
  capabilities: z.object({
    boardSelection: z.boolean(),
    groupMergeOverride: z.boolean(),
    cropFromReference: z.boolean(),
    autoScale9Detect: z.boolean(),
    offlineCapable: z.boolean(),
  }),
  requiredSecrets: z.array(z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/)).max(16).default([]),
  limits: z.object({
    maxInputBytes: z.number().int().positive().max(1024 * 1024 * 1024).default(512 * 1024 * 1024),
    inspectTimeoutMs: z.number().int().min(1_000).max(300_000).default(30_000),
    extractTimeoutMs: z.number().int().min(1_000).max(600_000).default(120_000),
  }).default({
    maxInputBytes: 512 * 1024 * 1024,
    inspectTimeoutMs: 30_000,
    extractTimeoutMs: 120_000,
  }),
})

export type DesignPluginManifest = z.infer<typeof designPluginManifestSchema>

export const designPluginSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file"), path: z.string().min(1).max(4096) }),
  z.object({ kind: z.literal("url"), url: z.string().url().max(2048) }),
])

export type DesignPluginSource = z.infer<typeof designPluginSourceSchema>

export const designPluginBoundsSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative(),
})

export type DesignPluginBounds = z.infer<typeof designPluginBoundsSchema>

export interface DesignPluginTreeNode {
  id: string
  name: string
  kind: "frame" | "instance" | "text" | "shape" | "image"
  bounds: DesignPluginBounds
  visible: boolean
  fidelity: DesignPluginFidelityLevel
  fidelityReasons: string[]
  suggestedAction: "keep" | "merge" | "ignore" | "crop"
  children: DesignPluginTreeNode[]
}

export const designPluginTreeNodeSchema: z.ZodType<DesignPluginTreeNode> = z.lazy(() =>
  z.object({
    id: z.string().min(1).max(512),
    name: z.string().max(512),
    kind: z.enum(["frame", "instance", "text", "shape", "image"]),
    bounds: designPluginBoundsSchema,
    visible: z.boolean(),
    fidelity: designPluginFidelityLevelSchema,
    fidelityReasons: z.array(z.string().max(256)).max(32),
    suggestedAction: z.enum(["keep", "merge", "ignore", "crop"]),
    children: z.array(designPluginTreeNodeSchema).max(2_000),
  }),
)

export const designPluginInspectBoardSchema = z.object({
  boardId: z.string().min(1).max(512),
  name: z.string().min(1).max(256),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative(),
  previewPath: z.string().min(1).max(512).nullable(),
  previewSource: designPluginReferenceSourceSchema.nullable(),
  nodeCount: z.number().int().nonnegative(),
  textCount: z.number().int().nonnegative(),
  estimatedSliceCount: z.number().int().nonnegative(),
  warningsCount: z.number().int().nonnegative(),
})

export type DesignPluginInspectBoard = z.infer<typeof designPluginInspectBoardSchema>

export const designPluginInspectResultSchema = z.object({
  documentName: z.string().min(1).max(256),
  sourceKind: z.enum(["fig", "psd", "figma-rest", "raster"]),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  boards: z.array(designPluginInspectBoardSchema).min(1).max(200),
  treeSummary: z.array(designPluginTreeNodeSchema).max(200),
  diagnostics: z.array(designPluginDiagnosticSchema).max(2_000),
})

export type DesignPluginInspectResult = z.infer<typeof designPluginInspectResultSchema>

export const designPluginExtractSelectionSchema = z.object({
  boardIds: z.array(z.string().min(1).max(512)).min(1).max(50),
  mergeNodeIds: z.array(z.string().min(1).max(512)).max(500).default([]),
  ignoreNodeIds: z.array(z.string().min(1).max(512)).max(2_000).default([]),
  rasterizeNodeIds: z.array(z.string().min(1).max(512)).max(500).default([]),
  cropFromReferenceNodeIds: z.array(z.string().min(1).max(512)).max(500).default([]),
})

export type DesignPluginExtractSelection = z.infer<typeof designPluginExtractSelectionSchema>

export const designPluginExtractOptionsSchema = z.object({
  pixelRatio: z.number().finite().positive().max(4).default(1),
  autoTrim: z.boolean().default(true),
  detectScale9: z.boolean().default(true),
  respectNamingTags: z.boolean().default(true),
})

export type DesignPluginExtractOptions = z.infer<typeof designPluginExtractOptionsSchema>

export const designPluginExtractResultSchema = z.object({
  handoffId: z.string().min(1).max(128),
  bundleDir: z.string().min(1).max(512),
  bundleManifestPath: z.string().min(1).max(512),
  handoffMetaPath: z.string().min(1).max(512),
  summary: z.object({
    boardCount: z.number().int().nonnegative(),
    assetCount: z.number().int().nonnegative(),
    textCount: z.number().int().nonnegative(),
    warningCount: z.number().int().nonnegative(),
  }),
})

export type DesignPluginExtractResult = z.infer<typeof designPluginExtractResultSchema>

export const designPluginHealthResultSchema = z.object({
  id: z.string().min(1),
  version: z.string().min(1),
  ready: z.boolean(),
  details: z.string().max(1024).optional(),
})

export type DesignPluginHealthResult = z.infer<typeof designPluginHealthResultSchema>

// Use a fixed-length array schema rather than `z.tuple(...)` so Draft-07 JSON Schema
// emits an object-valued `items` schema (not tuple-form `"items": [...]`), which strict
// MCP/OpenAPI tool parsers such as Antigravity and Gemini otherwise drop during discovery.
export const scale9TupleSchema = z
  .array(z.number().int().nonnegative())
  .length(4)
  .refine(
    (value): value is [number, number, number, number] => value[2]! > 0 && value[3]! > 0,
    { message: "scale9Grid width and height must be positive integers ([x, y, width, height])" },
  )

export const handoffBoardMetaSchema = z.object({
  boardId: z.string().min(1).max(512),
  name: z.string().min(1).max(256),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative(),
  referencePath: z.string().min(1).max(512).nullable(),
  referenceSource: designPluginReferenceSourceSchema.nullable(),
})

export type HandoffBoardMeta = z.infer<typeof handoffBoardMetaSchema>

export const handoffAssetMetaSchema = z.object({
  assetId: z.string().min(1).max(128),
  assetPath: z.string().regex(/^assets\/\d{6}\.(png|svg)$/),
  suggestedName: z.string().min(1).max(255),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  byteLength: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  hasAlpha: z.boolean(),
  suggestedScale9Grid: scale9TupleSchema.nullable(),
  usageCountInHandoff: z.number().int().positive(),
})

export type HandoffAssetMeta = z.infer<typeof handoffAssetMetaSchema>

export const handoffNodeMetaSchema = z.object({
  sourceLayerName: z.string().max(512),
  fidelity: designPluginFidelityLevelSchema,
  fidelityReasons: z.array(z.string().max(256)).max(32),
  textMode: z.enum(["editable", "rasterized-art-text"]).optional(),
  originalText: z.string().max(4096).optional(),
  blendMode: z.string().max(64).optional(),
  componentHint: z.string().max(256).nullable().optional(),
})

export type HandoffNodeMeta = z.infer<typeof handoffNodeMetaSchema>

export const designHandoffMetaV1Schema = z.object({
  schemaVersion: z.literal(HANDOFF_META_SCHEMA_VERSION),
  handoffId: z.string().min(1).max(128),
  plugin: z.object({
    id: z.string().min(1).max(64),
    version: z.string().min(1).max(64),
  }),
  createdAt: z.string().min(1).max(64),
  source: z.object({
    kind: z.enum(["fig", "psd", "figma-rest", "raster"]),
    name: z.string().min(1).max(256),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  boards: z.array(handoffBoardMetaSchema).min(1).max(50),
  assetsMeta: z.record(z.string(), handoffAssetMetaSchema),
  nodesMeta: z.record(z.string(), handoffNodeMetaSchema),
  diagnostics: z.array(designPluginDiagnosticSchema).max(2_000),
})

export type DesignHandoffMetaV1 = z.infer<typeof designHandoffMetaV1Schema>

export const designPluginProgressEventSchema = z.object({
  event: z.literal("plugin.progress"),
  requestId: z.string().min(1),
  phase: z.enum(["inspect", "decode", "composite", "encode"]),
  completed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  message: z.string().max(512),
})

export type DesignPluginProgressEvent = z.infer<typeof designPluginProgressEventSchema>

export type DesignPluginRequestMessage =
  | { requestId: string; method: "plugin.health"; params: Record<string, never> }
  | {
    requestId: string
    method: "plugin.inspect"
    params: {
      source: DesignPluginSource
      previewDir: string
      secrets: Record<string, string>
    }
  }
  | {
    requestId: string
    method: "plugin.extract"
    params: {
      handoffId: string
      source: DesignPluginSource
      outDir: string
      selection: DesignPluginExtractSelection
      options: DesignPluginExtractOptions
      secrets: Record<string, string>
    }
  }
  | { requestId: string; method: "plugin.cancel"; params: { targetRequestId: string } }

export type DesignPluginResponseMessage =
  | { requestId: string; ok: true; result: unknown }
  | { requestId: string; ok: false; error: { code: DesignPluginErrorCode; message: string } }

export class DesignPluginError extends Error {
  constructor(
    public readonly code: DesignPluginErrorCode,
    message: string,
  ) {
    super(message)
    this.name = "DesignPluginError"
  }
}
