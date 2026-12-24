import { copyFile, mkdir } from "node:fs/promises"
import { builtinModules } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "vite"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const plugins = ["psd", "figma"]
const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((mod) => `node:${mod}`),
])
const PLUGIN_NATIVE_EXTERNALS = [
  "sharp",
  "@resvg/resvg-js",
]

function isPluginExternal(id) {
  if (NODE_BUILTINS.has(id)) return true
  return PLUGIN_NATIVE_EXTERNALS.some((pkg) => id === pkg || id.startsWith(`${pkg}/`))
}

for (const name of plugins) {
  const srcDir = path.join(root, "src", "design-plugins", name)
  const outDir = path.join(root, "dist", "design-plugins", name)
  await mkdir(outDir, { recursive: true })
  await build({
    configFile: false,
    publicDir: false,
    logLevel: "warn",
    ssr: {
      // Bundle pure-JS deps (zod, ag-psd, openfig-core, etc.) so ELECTRON_RUN_AS_NODE workers
      // running from app.asar.unpacked only resolve unpacked native addons at runtime.
      noExternal: /^(?!(?:sharp|@resvg\/resvg-js)(?:\/|$))/,
      external: [...PLUGIN_NATIVE_EXTERNALS],
    },
    build: {
      ssr: path.join(srcDir, "worker.ts"),
      target: "node22",
      minify: true,
      outDir,
      emptyOutDir: true,
      rollupOptions: {
        external: isPluginExternal,
        output: {
          entryFileNames: "worker.mjs",
        },
      },
    },
  })
  await copyFile(path.join(srcDir, "plugin.json"), path.join(outDir, "plugin.json"))
}
