import { copyFile, mkdir } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "vite"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const plugins = ["psd", "figma"]

for (const name of plugins) {
  const srcDir = path.join(root, "src", "design-plugins", name)
  const outDir = path.join(root, "dist", "design-plugins", name)
  await mkdir(outDir, { recursive: true })
  await build({
    configFile: false,
    logLevel: "warn",
    build: {
      ssr: path.join(srcDir, "worker.ts"),
      target: "node22",
      outDir,
      emptyOutDir: true,
      rollupOptions: {
        output: {
          entryFileNames: "worker.mjs",
        },
      },
    },
  })
  await copyFile(path.join(srcDir, "plugin.json"), path.join(outDir, "plugin.json"))
}
