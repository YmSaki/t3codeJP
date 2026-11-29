// @effect-diagnostics nodeBuiltinImport:off - The one-shot catalog checker uses synchronous Node subprocess APIs.
import * as NodeChildProcess from "node:child_process";

// Invoke the JS entry directly: Windows .cmd shims require shell quoting of TEMP paths.
export const generateCatalog = (
  appDir: string,
  entry: string,
  args: readonly string[],
  config: string,
) =>
  NodeChildProcess.spawnSync(process.execPath, [entry, ...args, "--config", config], {
    cwd: appDir,
    encoding: "utf8",
  });
