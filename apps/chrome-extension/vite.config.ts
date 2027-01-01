import { defineConfig } from "vite-plus";

import manifest from "./manifest.json" with { type: "json" };
import packageJson from "./package.json" with { type: "json" };

// The manifest names fixed file paths, so entries keep their names and nothing is hashed.
export default defineConfig({
  plugins: [
    {
      name: "t3-chrome-extension-manifest-version",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "manifest.json",
          source: JSON.stringify({ ...manifest, version: packageJson.version }, null, 2),
        });
      },
    },
  ],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    modulePreload: false,
    rollupOptions: {
      input: { background: "src/background.ts", popup: "popup.html" },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "[name].js",
        assetFileNames: "[name][extname]",
      },
    },
  },
});
