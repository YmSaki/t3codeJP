import { defineConfig } from "vite-plus";

// The manifest names fixed file paths, so entries keep their names and nothing is hashed.
export default defineConfig({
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
