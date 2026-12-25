import { Resvg } from "@resvg/resvg-js"

import { runDesignPluginWorker } from "../worker-runtime"
import { extractOfflineFigFile, inspectOfflineFigFile } from "./fig-offline"
import { extractFigmaRestUrl, inspectFigmaRestUrl } from "./figma-rest"

const PLUGIN_ID = "maker.builtin.figma"
const PLUGIN_VERSION = "1.1.0"

runDesignPluginWorker({
  health() {
    const probe = new Resvg(
      '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="#ffffff"/></svg>',
      { font: { loadSystemFonts: false } },
    ).render().asPng()
    if (probe.byteLength === 0) throw new Error("resvg probe returned empty PNG")
    return {
      id: PLUGIN_ID,
      version: PLUGIN_VERSION,
      ready: true,
      details: "openfig-core + @resvg/resvg-js (tiny-skia) + sharp + Figma REST API (dual-mode)",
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
