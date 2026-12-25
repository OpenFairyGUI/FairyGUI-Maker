import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import {
  DEFAULT_SPINE_VERSION,
  detectSpineVersionFromBytes,
  normalizeSpineVersion,
  parseSpineAtlasPages,
  parseSpineSkeletonPayload,
  SUPPORTED_SPINE_VERSIONS,
} from "../src/runtime/spine-runtime"

test("spine-runtime: normalizes exact and fallback Spine versions across 3.7–4.2", () => {
  assert.deepEqual(normalizeSpineVersion("3.7.94"), { version: "3.7", exact: true, detected: "3.7.94" })
  assert.deepEqual(normalizeSpineVersion("3.8.99"), { version: "3.8", exact: true, detected: "3.8.99" })
  assert.deepEqual(normalizeSpineVersion("4.0.64"), { version: "4.0", exact: true, detected: "4.0.64" })
  assert.deepEqual(normalizeSpineVersion("4.1.24"), { version: "4.1", exact: true, detected: "4.1.24" })
  assert.deepEqual(normalizeSpineVersion("4.2.33"), { version: "4.2", exact: true, detected: "4.2.33" })

  assert.deepEqual(normalizeSpineVersion("3.6.53"), { version: "3.7", exact: false, detected: "3.6.53" })
  assert.deepEqual(normalizeSpineVersion("4.3.0-beta"), { version: "4.2", exact: false, detected: "4.3.0-beta" })
  assert.deepEqual(normalizeSpineVersion(null), { version: DEFAULT_SPINE_VERSION, exact: false, detected: null })
})

test("spine-runtime: parses atlas texture pages and pma flags safely", () => {
  const atlas = [
    "hero.png",
    "size: 512, 512",
    "format: RGBA8888",
    "filter: Linear, Linear",
    "repeat: none",
    "pma: true",
    "body",
    "  bounds: 0, 0, 100, 100",
    "",
    "hero2.png",
    "size: 256, 256",
    "pma: false",
    "hat",
    "  bounds: 0, 0, 64, 64",
    "",
    "hero3.webp",
    "size: 128, 128",
    "fx",
    "  bounds: 0, 0, 32, 32",
  ].join("\n")

  assert.deepEqual(parseSpineAtlasPages(atlas), [
    { name: "hero.png", pma: true },
    { name: "hero2.png", pma: false },
    { name: "hero3.webp", pma: null },
  ])

  assert.throws(
    () => parseSpineAtlasPages("../escape.png\nsize: 64,64\n"),
    /不安全的纹理路径/,
  )
})

test("spine-runtime: detects Spine versions from JSON and 3.x/4.x binary .skel headers", () => {
  const jsonBytes = new TextEncoder().encode(JSON.stringify({ skeleton: { spine: "4.1.24" }, bones: [{ name: "root" }] }))
  assert.equal(detectSpineVersionFromBytes("mascot.json", jsonBytes), "4.1.24")
  const parsedJson = parseSpineSkeletonPayload("mascot.json", jsonBytes.buffer.slice(0))
  assert.equal(parsedJson.isBinary, false)
  assert.equal(parsedJson.spineVersion, "4.1.24")

  // Spine 4.x .skel: 8-byte int64 hash + varint-prefixed version string.
  const v4Str = "4.2.33"
  const v4Buf = Buffer.alloc(8 + 1 + v4Str.length + 16)
  v4Buf.writeUInt8(v4Str.length + 1, 8)
  v4Buf.write(v4Str, 9, "utf8")
  assert.equal(detectSpineVersionFromBytes("boss.skel", Uint8Array.from(v4Buf)), "4.2.33")

  // Spine 3.x .skel: varint hash string + varint version string.
  const hashStr = "abc123"
  const v3Str = "3.8.99"
  const v3Buf = Buffer.alloc(1 + hashStr.length + 1 + v3Str.length + 16)
  v3Buf.writeUInt8(hashStr.length + 1, 0)
  v3Buf.write(hashStr, 1, "utf8")
  v3Buf.writeUInt8(v3Str.length + 1, 1 + hashStr.length)
  v3Buf.write(v3Str, 2 + hashStr.length, "utf8")
  assert.equal(detectSpineVersionFromBytes("knight.skel", Uint8Array.from(v3Buf)), "3.8.99")
})

test("spine-runtime: vendored LayaAir 3.4.4 laya.spine.js and spine-core-3.7..4.2.js expose expected globals and licenses", async () => {
  const layaSpine = await readFile(path.resolve("public/viewer-runtime/laya.spine.js"), "utf8")
  assert.match(layaSpine, /LayaAir 3\.4\.4 \| MIT License/)
  assert.match(layaSpine, /SpineSkeleton/)
  assert.match(layaSpine, /WebSpineTempletParser/)

  for (const version of SUPPORTED_SPINE_VERSIONS) {
    const core = await readFile(path.resolve(`public/viewer-runtime/spine-core-${version}.js`), "utf8")
    assert.match(core, /Spine Runtimes License Agreement/, `spine-core-${version}.js must preserve Esoteric license header`)
    assert.match(core, /var spine;/, `spine-core-${version}.js must declare top-level var spine`)
    assert.match(core, /window\.spine=spine/, `spine-core-${version}.js must assign window.spine`)
  }
})
