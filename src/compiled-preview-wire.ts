import type {
  ViewerCompiledPreviewFile,
  ViewerCompiledPreviewPackage,
  ViewerCompiledPreviewSource,
  ViewerDiagnostic,
} from "./viewer-protocol"

const WIRE_MAGIC = 0x46474350 // "FGCP"
const MAX_WIRE_HEADER_BYTES = 4 * 1024 * 1024

type CompiledPreviewWireHeader = {
  schemaVersion: 1
  sourceRevision: string
  projectId: string
  target: ViewerCompiledPreviewSource["target"]
  branches?: string[]
  diagnostics: ViewerDiagnostic[]
  packages: Array<{
    packageId: string
    packageName: string
    publishName: string
    fileName: string
    dependencyPackageIds: string[]
    fuiOffset: number
    fuiLength: number
  }>
  files: Array<{
    path: string
    mimeType: string
    offset: number
    length: number
  }>
}

export function encodeCompiledPreviewEnvelope(source: ViewerCompiledPreviewSource): Uint8Array<ArrayBuffer> {
  const chunks: Uint8Array[] = []
  let payloadOffset = 0

  const packageEntries: CompiledPreviewWireHeader["packages"] = source.packages.map((pkg) => {
    const view = new Uint8Array(pkg.fuiData)
    const entry = {
      packageId: pkg.packageId,
      packageName: pkg.packageName,
      publishName: pkg.publishName,
      fileName: pkg.fileName,
      dependencyPackageIds: [...pkg.dependencyPackageIds],
      fuiOffset: payloadOffset,
      fuiLength: view.byteLength,
    }
    chunks.push(view)
    payloadOffset += view.byteLength
    return entry
  })

  const fileEntries: CompiledPreviewWireHeader["files"] = source.files.map((file) => {
    const view = new Uint8Array(file.data)
    const entry = {
      path: file.path,
      mimeType: file.mimeType,
      offset: payloadOffset,
      length: view.byteLength,
    }
    chunks.push(view)
    payloadOffset += view.byteLength
    return entry
  })

  const header: CompiledPreviewWireHeader = {
    schemaVersion: 1,
    sourceRevision: source.sourceRevision,
    projectId: source.projectId,
    target: source.target,
    ...(source.branches?.length ? { branches: [...source.branches] } : {}),
    diagnostics: source.diagnostics,
    packages: packageEntries,
    files: fileEntries,
  }
  const headerBytes = new TextEncoder().encode(JSON.stringify(header))
  if (headerBytes.byteLength > MAX_WIRE_HEADER_BYTES) {
    throw new Error(`compiled_preview_header_too_large:${headerBytes.byteLength}`)
  }

  const totalBytes = 8 + headerBytes.byteLength + payloadOffset
  const out = new Uint8Array(new ArrayBuffer(totalBytes))
  const view = new DataView(out.buffer)
  view.setUint32(0, WIRE_MAGIC, false)
  view.setUint32(4, headerBytes.byteLength, false)
  out.set(headerBytes, 8)
  let writeCursor = 8 + headerBytes.byteLength
  for (const chunk of chunks) {
    out.set(chunk, writeCursor)
    writeCursor += chunk.byteLength
  }
  return out
}

export function decodeCompiledPreviewEnvelope(buffer: ArrayBuffer): ViewerCompiledPreviewSource {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 8) {
    throw new Error("compiled_preview_wire_invalid: buffer too short")
  }
  const view = new DataView(buffer)
  if (view.getUint32(0, false) !== WIRE_MAGIC) {
    throw new Error("compiled_preview_wire_invalid: bad magic")
  }
  const headerLength = view.getUint32(4, false)
  if (headerLength === 0 || headerLength > MAX_WIRE_HEADER_BYTES || 8 + headerLength > buffer.byteLength) {
    throw new Error("compiled_preview_wire_invalid: invalid header length")
  }
  const headerText = new TextDecoder().decode(new Uint8Array(buffer, 8, headerLength))
  const header = JSON.parse(headerText) as CompiledPreviewWireHeader
  if (header?.schemaVersion !== 1 || !Array.isArray(header.packages) || !Array.isArray(header.files) || !header.target) {
    throw new Error("compiled_preview_wire_invalid: malformed header schema")
  }
  const payloadStart = 8 + headerLength
  const payloadTotal = buffer.byteLength - payloadStart

  const sliceRange = (offset: number, length: number, label: string): ArrayBuffer => {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > payloadTotal) {
      throw new Error(`compiled_preview_wire_invalid: out-of-bounds slice for ${label}`)
    }
    return buffer.slice(payloadStart + offset, payloadStart + offset + length)
  }

  const packages: ViewerCompiledPreviewPackage[] = header.packages.map((pkg) => ({
    packageId: pkg.packageId,
    packageName: pkg.packageName,
    publishName: pkg.publishName,
    fileName: pkg.fileName,
    dependencyPackageIds: pkg.dependencyPackageIds,
    fuiData: sliceRange(pkg.fuiOffset, pkg.fuiLength, `package:${pkg.packageId}`),
  }))

  const files: ViewerCompiledPreviewFile[] = header.files.map((file) => {
    const data = sliceRange(file.offset, file.length, `file:${file.path}`)
    return {
      path: file.path,
      mimeType: file.mimeType,
      size: data.byteLength,
      data,
    }
  })

  return {
    schemaVersion: 1,
    sourceRevision: header.sourceRevision,
    projectId: header.projectId,
    target: header.target,
    packages,
    files,
    diagnostics: Array.isArray(header.diagnostics) ? header.diagnostics : [],
    ...(Array.isArray(header.branches) && header.branches.length > 0 ? { branches: header.branches } : {}),
  }
}
