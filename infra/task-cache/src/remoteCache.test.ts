// oxlint-disable effecttsgo/node-builtin-import -- exercise the repository settings against an isolated cache login.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it, vi } from "vite-plus/test";
import { remoteCacheUrl } from "./remoteCache.ts";
import startRunHook from "./runHook.ts";

it("does not select the upstream cache from a saved login in this fork", async () => {
  const root = NodePath.resolve(import.meta.dirname, "../../..");
  await using home = await NodeFSP.mkdtempDisposable(NodePath.join(NodeOS.tmpdir(), "cache-home-"));
  const config = NodePath.join(home.path, ".config/t3-task-cache");
  await NodeFSP.mkdir(config, { recursive: true });
  const upstream = "https://t3-task-cache.pinglabs.workers.dev/projects/t3code";
  await NodeFSP.writeFile(
    NodePath.join(config, "credentials.json"),
    JSON.stringify({ [upstream]: { name: "fixture", token: "synthetic" } }),
  );

  expect(remoteCacheUrl(root, {}, home.path)).toBeUndefined();
  const override = "https://cache.example.org/projects/fork";
  expect(remoteCacheUrl(root, { VP_REMOTE_CACHE_URL: override }, home.path)).toBe(override);

  try {
    vi.stubEnv("HOME", home.path);
    vi.stubEnv("USERPROFILE", home.path);
    vi.stubEnv("VP_REMOTE_CACHE_URL", "");
    vi.stubEnv("T3_TASK_CACHE_TELEMETRY", "off");
    expect(startRunHook({ root })).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});
