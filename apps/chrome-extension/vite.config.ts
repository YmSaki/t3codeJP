// @effect-diagnostics nodeBuiltinImport:off -- Vite build config runs outside an Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { defineConfig } from "vite-plus";

import packageJson from "./package.json" with { type: "json" };

/** Chrome MV3 manifest.version only accepts 1-4 dot-separated integers (0-65535). */
function toChromeManifestVersion(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[^.]+(?:\.\d+)?\.(\d+))?/.exec(version.trim());
  if (!match) return "0.1.0";
  const parts = [match[1], match[2], match[3]];
  if (match[4] !== undefined) {
    const build = Number(match[4]);
    if (Number.isInteger(build) && build >= 0 && build <= 65535) {
      parts.push(String(build));
    }
  }
  return parts.join(".");
}

// The manifest names fixed file paths, so entries keep their names and nothing is hashed.
export default defineConfig({
  plugins: [
    {
      name: "t3-chrome-extension-manifest-version",
      closeBundle() {
        const manifestPath = NodePath.resolve(import.meta.dirname, "dist/manifest.json");
        const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as Record<
          string,
          unknown
        >;
        manifest.version = toChromeManifestVersion(packageJson.version);
        manifest.version_name = packageJson.version;
        NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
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
