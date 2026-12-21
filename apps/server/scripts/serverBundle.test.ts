// @effect-diagnostics nodeBuiltinImport:off
import * as NodeURL from "node:url";
import { Rolldown } from "vite-plus/pack";
import { expect, it } from "vite-plus/test";
import config from "../vite.config.ts";

it("reserves the desktop compile cache server entry for the CLI's server import", async () => {
  const server = NodeURL.fileURLToPath(new URL("../src/server.ts", import.meta.url));
  const provider = NodeURL.fileURLToPath(
    new URL("../../../packages/provider-opencode/src/server.ts", import.meta.url),
  );
  const { output } = await Rolldown.build({
    input: "cli",
    write: false,
    plugins: [
      {
        name: "fixture",
        resolveId: (id) => id,
        load: (id) =>
          id === "cli"
            ? `export const open = () => import(${JSON.stringify(provider)});
               export const start = () => import(${JSON.stringify(server)});`
            : "export const run = () => {};",
      },
    ],
    output: { chunkFileNames: "[name]-[hash].mjs", ...config.pack?.outputOptions },
  });
  const candidates = output.filter((file) => /^server-.*\.mjs$/.test(file.fileName));
  expect(candidates).toMatchObject([{ facadeModuleId: server }]);
});
