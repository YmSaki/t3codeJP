import tsgo from "@effect/tsgo/package.json" with { type: "json" };
import * as NodeURL from "node:url";

export function vitePlusCommand(
  args: ReadonlyArray<string>,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node tooling has no Effect runtime; tests pass the platform explicitly.
  platform: NodeJS.Platform = process.platform,
): [command: string, args: Array<string>] {
  // Windows cannot spawn the package manager's vp.cmd shim without a shell.
  // Use Vite+'s exported JS entry with this Node instead, keeping paths and
  // arguments literal. Resolve here, not from the patch check's temporary cwd.
  if (platform === "win32") {
    // vp exec uses a .cmd shim with an 8191-character limit and shell expansion.
    if (args[0] === "exec" && args[1] === "effect-tsgo") {
      const cli = new URL(
        tsgo.bin["effect-tsgo"],
        import.meta.resolve("@effect/tsgo/package.json"),
      );
      return [process.execPath, [NodeURL.fileURLToPath(cli), ...args.slice(2)]];
    }
    return [
      process.execPath,
      [NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin")), ...args],
    ];
  }
  return ["vp", [...args]];
}

export function fileBatches(files: ReadonlyArray<string>, platform: NodeJS.Platform) {
  if (platform !== "win32") return [files];
  // CreateProcess limits the entire command to 32,767 UTF-16 units, including the launcher.
  const batches: string[][] = [];
  let batch: string[] = [];
  let size = 0;
  for (const file of files) {
    const cost = file.length + 3;
    if (size + cost > 30_000 && batch.length > 0) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(file);
    size += cost;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}
