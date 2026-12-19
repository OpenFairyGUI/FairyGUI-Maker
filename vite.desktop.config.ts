import path from "node:path"
import { defineConfig } from "vite"

export default defineConfig(({ mode }) => {
  if (mode === "preload") {
    return {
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
    build: {
      ssr: "src/desktop/main.ts",
      target: "node22",
      outDir: "dist-desktop",
      emptyOutDir: true,
      rollupOptions: {
        external: ["electron"],
        output: {
          entryFileNames: "main.mjs",
        },
      },
    },
  }
})
