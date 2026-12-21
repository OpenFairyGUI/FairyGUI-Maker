import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import readline from "node:readline"
import { crc32, deflateSync } from "node:zlib"

const PLUGIN_ID = "example.thirdparty.uidesign"
const PLUGIN_VERSION = "1.0.0"

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, canonicalJson(v)]),
  )
}

function canonicalJsonBytes(value) {
  return Buffer.from(`${JSON.stringify(canonicalJson(value), null, 2)}\n`, "utf-8")
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

function pngChunk(type, data = Buffer.alloc(0)) {
  const name = Buffer.from(type, "ascii")
  const chunk = Buffer.allocUnsafe(data.length + 12)
  chunk.writeUInt32BE(data.length, 0)
  name.copy(chunk, 4)
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(Buffer.concat([name, data])) >>> 0, data.length + 8)
  return chunk
}

function encodeSolidPng(width, height, hexColor = "#3b82f6") {
  const w = Math.max(1, Math.min(1024, Math.round(width)))
  const h = Math.max(1, Math.min(1024, Math.round(height)))
  const cleaned = hexColor.replace(/^#/, "")
  const r = Number.parseInt(cleaned.slice(0, 2) || "3b", 16) || 0
  const g = Number.parseInt(cleaned.slice(2, 4) || "82", 16) || 0
  const b = Number.parseInt(cleaned.slice(4, 6) || "f6", 16) || 0
  const stride = w * 4
  const scanlines = Buffer.allocUnsafe(h * (stride + 1))
  for (let y = 0; y < h; y += 1) {
    const off = y * (stride + 1)
    scanlines[off] = 0
    for (let x = 0; x < w; x += 1) {
      const p = off + 1 + x * 4
      scanlines[p] = r
      scanlines[p + 1] = g
      scanlines[p + 2] = b
      scanlines[p + 3] = 255
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr.set([8, 6, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(scanlines)),
    pngChunk("IEND"),
  ])
}

async function readDesignFile(filePath) {
  const rawBytes = await readFile(filePath)
  const parsed = JSON.parse(rawBytes.toString("utf-8"))
  if (!parsed || !Array.isArray(parsed.boards) || parsed.boards.length === 0) {
    throw new Error("Invalid .uidesign file: boards array is required")
  }
  return { rawBytes, sourceSha256: sha256(rawBytes), fileName: path.basename(filePath), parsed }
}

function writeResponse(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let stdinClosed = false
let inFlight = 0
const maybeExit = () => {
  if (stdinClosed && inFlight === 0) process.exit(0)
}

rl.on("line", (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let req
  try {
    req = JSON.parse(trimmed)
  } catch {
    return
  }
  const requestId = req.requestId || "unknown"
  if (req.method === "plugin.cancel") {
    writeResponse({ requestId, ok: true, result: { cancelled: true } })
    return
  }

  inFlight += 1
  void (async () => {
    try {
      if (req.method === "plugin.health") {
        writeResponse({
          requestId,
          ok: true,
          result: { id: PLUGIN_ID, version: PLUGIN_VERSION, ready: true, details: "Zero-dependency Node example plugin" },
        })
        return
      }

      if (req.method === "plugin.inspect") {
        const { sourceSha256, fileName, parsed } = await readDesignFile(req.params.source.path)
        const previewDir = path.join(req.params.previewDir, "previews")
        await mkdir(previewDir, { recursive: true })

        const boards = []
        const treeSummary = []
        for (const board of parsed.boards) {
          const previewFile = `${board.id.replace(/[^a-zA-Z0-9._-]+/g, "_")}.png`
          await writeFile(path.join(previewDir, previewFile), encodeSolidPng(board.width, board.height, board.backgroundColor || "#1f2937"))
          const children = (board.children || []).map((child) => ({
            id: child.id,
            name: child.name,
            kind: child.kind === "text" ? "text" : "image",
            bounds: { x: child.x, y: child.y, width: child.width, height: child.height },
            visible: true,
            fidelity: "exact",
            fidelityReasons: [],
            suggestedAction: "keep",
            children: [],
          }))
          boards.push({
            boardId: board.id,
            name: board.name,
            width: board.width,
            height: board.height,
            previewPath: `previews/${previewFile}`,
            previewSource: "offline-rendered",
            nodeCount: 1 + children.length,
            textCount: children.filter((c) => c.kind === "text").length,
            estimatedSliceCount: children.filter((c) => c.kind === "image").length,
            warningsCount: 0,
          })
          treeSummary.push({
            id: board.id,
            name: board.name,
            kind: "frame",
            bounds: { x: 0, y: 0, width: board.width, height: board.height },
            visible: true,
            fidelity: "exact",
            fidelityReasons: [],
            suggestedAction: "keep",
            children,
          })
        }

        writeResponse({
          requestId,
          ok: true,
          result: {
            documentName: parsed.name || fileName.replace(/\.uidesign$/i, ""),
            sourceKind: "raster",
            sourceSha256,
            boards,
            treeSummary,
            diagnostics: [],
          },
        })
        return
      }

      if (req.method === "plugin.extract") {
        const { sourceSha256, fileName, parsed } = await readDesignFile(req.params.source.path)
        const handoffId = req.params.handoffId
        const outDir = req.params.outDir
        const selectedIds = new Set(req.params.selection.boardIds)
        const ignoreIds = new Set(req.params.selection.ignoreNodeIds || [])
        const selectedBoards = parsed.boards.filter((b) => selectedIds.has(b.id))
        if (selectedBoards.length === 0) {
          throw new Error("No matching boardIds found in .uidesign file")
        }

        const bundleDir = path.join(outDir, "bundle")
        const assetsDir = path.join(bundleDir, "assets")
        const refsDir = path.join(outDir, "references")
        await mkdir(assetsDir, { recursive: true })
        await mkdir(refsDir, { recursive: true })

        const assetsByHash = new Map()
        const manifestAssets = []
        const bindings = []
        const assetsMeta = {}
        const nodesMeta = {}
        const boardsMeta = []
        let textCount = 0

        const roots = []
        for (const board of selectedBoards) {
          const refName = `${board.id.replace(/[^a-zA-Z0-9._-]+/g, "_")}.png`
          await writeFile(path.join(refsDir, refName), encodeSolidPng(board.width, board.height, board.backgroundColor || "#1f2937"))
          boardsMeta.push({
            boardId: board.id,
            name: board.name,
            width: board.width,
            height: board.height,
            referencePath: `references/${refName}`,
            referenceSource: "offline-rendered",
          })
          nodesMeta[board.id] = {
            sourceLayerName: board.name,
            fidelity: "exact",
            fidelityReasons: [],
            componentHint: null,
          }

          const children = []
          for (const child of board.children || []) {
            if (ignoreIds.has(child.id)) continue
            if (child.kind === "text") {
              textCount += 1
              children.push({
                kind: "text",
                id: child.id,
                name: child.name,
                x: child.x,
                y: child.y,
                width: child.width,
                height: child.height,
                visible: true,
                opacity: 1,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                mask: false,
                constraints: null,
                layoutChild: true,
                text: child.text || "",
                fontFamily: child.fontFamily || "Arial",
                fontSize: child.fontSize || 20,
                color: child.color || "#ffffff",
                align: child.align || "left",
                verticalAlign: "top",
                lineHeight: null,
                letterSpacing: 0,
                autoSize: "none",
                singleLine: false,
                bold: false,
                italic: false,
                underline: false,
                strikethrough: false,
                runs: [],
                shadow: null,
              })
              nodesMeta[child.id] = {
                sourceLayerName: child.name,
                fidelity: "exact",
                fidelityReasons: [],
                textMode: "editable",
                originalText: child.text || "",
                componentHint: null,
              }
            } else {
              const pngBytes = encodeSolidPng(child.width, child.height, child.fillColor || "#f59e0b")
              const hash = sha256(pngBytes)
              let assetEntry = assetsByHash.get(hash)
              if (!assetEntry) {
                const idx = manifestAssets.length + 1
                const relPath = `assets/${String(idx).padStart(6, "0")}.png`
                await writeFile(path.join(bundleDir, relPath), pngBytes)
                assetEntry = {
                  path: relPath,
                  format: "png",
                  sha256: hash,
                  byteLength: pngBytes.byteLength,
                }
                assetsByHash.set(hash, assetEntry)
                manifestAssets.push(assetEntry)
                assetsMeta[relPath] = {
                  assetId: `a_${String(idx).padStart(6, "0")}`,
                  assetPath: relPath,
                  suggestedName: `${child.name.replace(/[^a-zA-Z0-9._-]+/g, "_") || "slice"}.png`,
                  width: Math.round(child.width),
                  height: Math.round(child.height),
                  byteLength: pngBytes.byteLength,
                  sha256: hash,
                  hasAlpha: true,
                  suggestedScale9Grid: null,
                  usageCountInHandoff: 1,
                }
              } else {
                assetsMeta[assetEntry.path].usageCountInHandoff += 1
              }

              bindings.push({
                sourceNodeId: child.id,
                assetPath: assetEntry.path,
                pixelRatio: 1,
                trimOffset: { x: 0, y: 0 },
                scale9Grid: null,
              })
              children.push({
                kind: "image",
                id: child.id,
                name: child.name,
                x: child.x,
                y: child.y,
                width: child.width,
                height: child.height,
                visible: true,
                opacity: 1,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                mask: false,
                constraints: null,
                layoutChild: true,
                format: "png",
                asset: assetEntry.path,
              })
              nodesMeta[child.id] = {
                sourceLayerName: child.name,
                fidelity: "exact",
                fidelityReasons: [],
                componentHint: child.componentHint || null,
              }
            }
          }

          roots.push({
            kind: "frame",
            id: board.id,
            name: board.name,
            x: 0,
            y: 0,
            width: board.width,
            height: board.height,
            visible: true,
            opacity: 1,
            rotation: 0,
            scaleX: 1,
            scaleY: 1,
            mask: false,
            constraints: null,
            layoutChild: true,
            sourceType: "frame",
            variantProperties: {},
            layout: null,
            clipContent: true,
            backgroundColor: board.backgroundColor || null,
            children,
          })
        }

        manifestAssets.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
        bindings.sort((a, b) => (a.sourceNodeId < b.sourceNodeId ? -1 : a.sourceNodeId > b.sourceNodeId ? 1 : 0))

        const fixtureDoc = {
          name: parsed.name || fileName.replace(/\.uidesign$/i, ""),
          pages: [{ id: "page-1", name: "Main", roots }],
          diagnostics: [],
        }
        const fixtureBytes = canonicalJsonBytes(fixtureDoc)
        await writeFile(path.join(bundleDir, "fixture.json"), fixtureBytes)

        const manifest = {
          schemaVersion: 1,
          source: { kind: "raster", name: fileName, sha256: sourceSha256 },
          document: { path: "fixture.json", sha256: sha256(fixtureBytes), byteLength: fixtureBytes.byteLength },
          assets: manifestAssets,
          bindings,
        }
        await writeFile(path.join(bundleDir, "maker-import.json"), canonicalJsonBytes(manifest))

        const handoffMeta = {
          schemaVersion: 1,
          handoffId,
          plugin: { id: PLUGIN_ID, version: PLUGIN_VERSION },
          createdAt: new Date().toISOString(),
          source: { kind: "raster", name: fileName, sha256: sourceSha256 },
          boards: boardsMeta,
          assetsMeta,
          nodesMeta,
          diagnostics: [],
        }
        await writeFile(path.join(outDir, "handoff-meta.json"), `${JSON.stringify(handoffMeta, null, 2)}\n`, "utf-8")

        writeResponse({
          requestId,
          ok: true,
          result: {
            handoffId,
            bundleDir: "bundle",
            bundleManifestPath: "bundle/maker-import.json",
            handoffMetaPath: "handoff-meta.json",
            summary: {
              boardCount: boardsMeta.length,
              assetCount: manifestAssets.length,
              textCount,
              warningCount: 0,
            },
          },
        })
        return
      }

      writeResponse({ requestId, ok: false, error: { code: "INVALID_REQUEST", message: `Unknown method: ${req.method}` } })
    } catch (error) {
      writeResponse({
        requestId,
        ok: false,
        error: { code: "DECODE_FAILED", message: error instanceof Error ? error.message : String(error) },
      })
    } finally {
      inFlight -= 1
      maybeExit()
    }
  })()
})

rl.on("close", () => {
  stdinClosed = true
  maybeExit()
})
