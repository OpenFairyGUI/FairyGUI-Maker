import { builtinModules } from "node:module"
import path from "node:path"
import { defineConfig } from "vite"

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((mod) => `node:${mod}`),
])
const DESKTOP_EXTERNAL_PACKAGES = [
  "electron",
  "sharp",
  "@resvg/resvg-js",
  "jiti",
  "playwright-core",
] as const

function isDesktopExternal(id: string): boolean {
  if (NODE_BUILTINS.has(id)) return true
  return DESKTOP_EXTERNAL_PACKAGES.some((pkg) => id === pkg || id.startsWith(`${pkg}/`))
}

export default defineConfig(({ mode }) => {
  if (mode === "preload") {
    return {
      publicDir: false,
      build: {
        outDir: "dist-desktop",
        emptyOutDir: false,
        target: "node22",
        lib: {
          entry: path.resolve(import.meta.dirname, "src/desktop/preload.ts"),
          formats: ["cjs"],
          fileName: () => "preload.cjs",
        },
        rollupOptions: {
          external: ["electron"],
        },
      },
    }
  }

  return {
    publicDir: false,
    ssr: {
      // Bundle pure-JS dependencies into dist-desktop so packaged app.asar only needs native addons + jiti.
      noExternal: /^(?!(?:electron|sharp|@resvg\/resvg-js|jiti|playwright-core)(?:\/|$))/,
      external: [...DESKTOP_EXTERNAL_PACKAGES],
    },
    build: {
      ssr: "src/desktop/main.ts",
      target: "node22",
      minify: true,
      outDir: "dist-desktop",
      emptyOutDir: true,
      rollupOptions: {
        external: isDesktopExternal,
        output: {
          entryFileNames: "main.mjs",
        },
      },
    },
  }
})
