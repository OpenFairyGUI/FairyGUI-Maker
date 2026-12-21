import { createCanvas } from "@napi-rs/canvas"

import { runDesignPluginWorker } from "../worker-runtime"
import { extractOfflineFigFile, inspectOfflineFigFile } from "./fig-offline"
import { extractFigmaRestUrl, inspectFigmaRestUrl } from "./figma-rest"

const PLUGIN_ID = "maker.builtin.figma"
const PLUGIN_VERSION = "1.1.0"

runDesignPluginWorker({
  health() {
    const probe = createCanvas(2, 2)
    const ctx = probe.getContext("2d")
    ctx.fillStyle = "#ffffff"
    ctx.fillRect(0, 0, 2, 2)
    return {
      id: PLUGIN_ID,
      version: PLUGIN_VERSION,
      ready: true,
      details: "openfig-core + @napi-rs/canvas (Skia) + @resvg/resvg-js + Figma REST API (dual-mode)",
    }
  },

  async inspect({ source, previewDir, secrets }, ctx) {
    if (source.kind === "url") {
      return inspectFigmaRestUrl(
        {
          url: source.url,
          previewDir,
          pat: secrets["plugin.figma.pat"] ?? "",
        },
        ctx.signal,
        (phase, completed, total, message) => ctx.reportProgress({ phase, completed, total, message }),
      )
    }
    return inspectOfflineFigFile(
      source.path,
      previewDir,
      ctx.signal,
      (phase, completed, total, message) => ctx.reportProgress({ phase, completed, total, message }),
    )
  },

  async extract({ handoffId, source, outDir, selection, options, secrets }, ctx) {
    if (source.kind === "url") {
      return extractFigmaRestUrl(
        {
          handoffId,
          url: source.url,
          outDir,
          selection,
          options,
          pat: secrets["plugin.figma.pat"] ?? "",
          pluginId: PLUGIN_ID,
          pluginVersion: PLUGIN_VERSION,
        },
        ctx.signal,
        (phase, completed, total, message) => ctx.reportProgress({ phase, completed, total, message }),
      )
    }
    return extractOfflineFigFile(
      {
        handoffId,
        filePath: source.path,
        outDir,
        selection,
        options,
        pluginId: PLUGIN_ID,
        pluginVersion: PLUGIN_VERSION,
      },
      ctx.signal,
      (phase, completed, total, message) => ctx.reportProgress({ phase, completed, total, message }),
    )
  },
})
