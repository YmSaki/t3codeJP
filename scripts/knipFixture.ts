// oxlint-disable effecttsgo/node-builtin-import -- The Knip fixtures use real Node module resolution.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export function makeKnipProject() {
  // A concurrent check fingerprints the checkout's untracked files, including temporary fixtures.
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-knip-"));
  NodeFS.mkdirSync(NodePath.join(cwd, "node_modules"));
  NodeFS.symlinkSync(
    NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", "effect")),
    NodePath.join(cwd, "node_modules", "effect"),
    "junction",
  );
  return cwd;
}
