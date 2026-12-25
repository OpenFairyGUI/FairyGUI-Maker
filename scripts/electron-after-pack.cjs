const fs = require("node:fs/promises")
const path = require("node:path")

/**
 * Electron-builder afterPack hook:
 * Removes the unused Chromium Dawn/WebGPU DXIL shader compiler (`dxcompiler.dll`, ~24.6 MB raw / ~6.1 MB 7z)
 * from Windows builds. FairyGUI Maker uses WebGL 2D (ANGLE D3D11 / SwiftShader via `d3dcompiler_47.dll`
 * and `vk_swiftshader.dll`) and does not invoke WebGPU.
 */
module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== "win32") return
  const dxcompilerPath = path.join(context.appOutDir, "dxcompiler.dll")
  try {
    const stat = await fs.stat(dxcompilerPath)
    await fs.unlink(dxcompilerPath)
    console.log(`[afterPack] Removed unused dxcompiler.dll (${(stat.size / 1048576).toFixed(2)} MB)`)
  } catch (error) {
    if (error && error.code !== "ENOENT") throw error
  }
}
