declare const Laya: any

export function disableRuntimeStorage() {
  // Laya's default PAL storage constructor reads window.localStorage during init.
  // Rendering needs no persistence; keep the real browser storage APIs inaccessible.
  Laya.PAL.register("storage", class {
    getItem() { return null }
    setItem() {}
    removeItem() {}
    clear() {}
    getCount() { return 0 }
  })
}

export function nextRuntimeFrame() {
  // Chromium pauses rAF in offscreen cross-origin frames. Commands must still finish;
  // capture uses drawToCanvas, not a promise that a hidden animation has settled.
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => { cancelAnimationFrame(frame); resolve() }, 50)
    const frame = requestAnimationFrame(() => { clearTimeout(timer); resolve() })
  })
}

export function flushRuntimeFrame() {
  // Offscreen capture alone can read stale/empty GPU buffers when the animation loop is paused.
  // Flush one native frame before taking the screenshot's observation/event watermark.
  const enabled = Laya.stage.renderingEnabled
  try {
    Laya.stage.renderingEnabled = true
    Laya.stage.render(performance.now())
  } finally { Laya.stage.renderingEnabled = enabled }
}

export async function captureStageToPngBlob(width: number, height: number): Promise<Blob> {
  if (typeof Laya.stage.drawToCanvas === "function") {
    const canvas = Laya.stage.drawToCanvas(width, height, 0, 0)?.source as HTMLCanvasElement | undefined
    if (!canvas) throw new Error("LayaAir Canvas 尚未创建。")
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((value) => value ? resolve(value) : reject(new Error("Canvas 截图失败。")), "image/png"),
    )
  }
  if (typeof Laya.stage.drawToRenderTexture2D !== "function") {
    throw new Error("当前 LayaAir 运行时不支持画布截图 API。")
  }
  // Match legacy drawToCanvas semantics: transparent stage background and top-down image orientation.
  const clearColor = typeof Laya.Color === "function" ? new Laya.Color(0, 0, 0, 0) : { r: 0, g: 0, b: 0, a: 0 }
  const renderTexture = Laya.stage.drawToRenderTexture2D(width, height, 0, 0, null, true, true, clearColor)
  if (!renderTexture) throw new Error("LayaAir RenderTexture2D 创建失败。")
  try {
    const rawPixels = renderTexture.getData(0, 0, width, height) as Uint8Array
    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext("2d")
    if (!ctx) throw new Error("无法创建 2D 离屏画布。")
    const imageData = ctx.createImageData(width, height)
    imageData.data.set(new Uint8ClampedArray(rawPixels.buffer, rawPixels.byteOffset, Math.min(rawPixels.byteLength, imageData.data.byteLength)))
    ctx.putImageData(imageData, 0, 0)
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((value) => value ? resolve(value) : reject(new Error("Canvas 截图失败。")), "image/png"),
    )
  } finally {
    renderTexture.destroy?.()
  }
}
