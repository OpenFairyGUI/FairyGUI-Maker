import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Resvg } from "@resvg/resvg-js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const sourceSvgPath = path.join(root, "website", "src", "assets", "logo.svg")
const outputDir = path.join(root, "build")

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]
const ICNS_ENTRIES = [
  { type: "icp4", size: 16 },
  { type: "icp5", size: 32 },
  { type: "icp6", size: 64 },
  { type: "ic07", size: 128 },
  { type: "ic08", size: 256 },
  { type: "ic09", size: 512 },
  { type: "ic10", size: 1024 },
  { type: "ic11", size: 32 },
  { type: "ic12", size: 64 },
  { type: "ic13", size: 256 },
  { type: "ic14", size: 512 },
]

function renderSvgToPng(svgText, size) {
  const resvg = new Resvg(svgText, {
    fitTo: { mode: "width", value: size },
    background: "rgba(0, 0, 0, 0)",
  })
  return Buffer.from(resvg.render().asPng())
}

function encodeIco(pngBySize) {
  const count = ICO_SIZES.length
  const headerSize = 6
  const dirEntrySize = 16
  let offset = headerSize + count * dirEntrySize

  const header = Buffer.alloc(headerSize)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // type: ICO
  header.writeUInt16LE(count, 4)

  const dirEntries = []
  const payloads = []
  for (const size of ICO_SIZES) {
    const png = pngBySize.get(size)
    if (!png) throw new Error(`Missing PNG buffer for ICO size ${size}`)
    const entry = Buffer.alloc(dirEntrySize)
    entry.writeUInt8(size >= 256 ? 0 : size, 0) // width (0 means 256)
    entry.writeUInt8(size >= 256 ? 0 : size, 1) // height (0 means 256)
    entry.writeUInt8(0, 2) // color count
    entry.writeUInt8(0, 3) // reserved
    entry.writeUInt16LE(1, 4) // color planes
    entry.writeUInt16LE(32, 6) // bits per pixel
    entry.writeUInt32LE(png.byteLength, 8)
    entry.writeUInt32LE(offset, 12)
    dirEntries.push(entry)
    payloads.push(png)
    offset += png.byteLength
  }

  return Buffer.concat([header, ...dirEntries, ...payloads])
}

function encodeIcns(pngBySize) {
  const chunks = []
  let totalSize = 8
  for (const { type, size } of ICNS_ENTRIES) {
    const png = pngBySize.get(size)
    if (!png) throw new Error(`Missing PNG buffer for ICNS chunk ${type} (${size})`)
    const chunkLen = 8 + png.byteLength
    const chunkHeader = Buffer.alloc(8)
    chunkHeader.write(type, 0, 4, "ascii")
    chunkHeader.writeUInt32BE(chunkLen, 4)
    chunks.push(chunkHeader, png)
    totalSize += chunkLen
  }

  const fileHeader = Buffer.alloc(8)
  fileHeader.write("icns", 0, 4, "ascii")
  fileHeader.writeUInt32BE(totalSize, 4)
  return Buffer.concat([fileHeader, ...chunks])
}

const svgText = await readFile(sourceSvgPath, "utf-8")
const neededSizes = Array.from(new Set([...ICO_SIZES, ...ICNS_ENTRIES.map((e) => e.size), 1024])).sort((a, b) => a - b)
const pngBySize = new Map()
for (const size of neededSizes) {
  pngBySize.set(size, renderSvgToPng(svgText, size))
}

await mkdir(outputDir, { recursive: true })
const iconPng = pngBySize.get(1024)
const iconIco = encodeIco(pngBySize)
const iconIcns = encodeIcns(pngBySize)

await Promise.all([
  writeFile(path.join(outputDir, "icon.png"), iconPng),
  writeFile(path.join(outputDir, "icon.ico"), iconIco),
  writeFile(path.join(outputDir, "icon.icns"), iconIcns),
])

console.log(
  `Generated desktop icons in ${outputDir}:\n`
  + `  - icon.png  (1024x1024, ${iconPng.byteLength} bytes)\n`
  + `  - icon.ico  (${ICO_SIZES.join(",")}px, ${iconIco.byteLength} bytes)\n`
  + `  - icon.icns (${ICNS_ENTRIES.length} chunks, ${iconIcns.byteLength} bytes)`,
)
