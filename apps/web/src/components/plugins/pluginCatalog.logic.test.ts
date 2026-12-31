import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderPlugin } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPluginCatalog,
  filterPluginCatalog,
  listPluginMarketplaces,
  resolvePluginCatalogView,
  resolvePluginWorkspace,
} from "./pluginCatalog.logic";

const plugin = (id: string, marketplace: string, description?: string): ServerProviderPlugin => ({
  id,
  name: id,
  displayName: id.charAt(0).toUpperCase() + id.slice(1),
  marketplace,
  ...(description ? { description } : {}),
});

const provider = (
  driver: string,
  snapshots: ServerProvider["workspaceSnapshots"],
  instanceId = driver,
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [{ name: "review", path: "/skills/review/SKILL.md", enabled: true }],
  ...(snapshots ? { workspaceSnapshots: snapshots } : {}),
});

const snapshot = (
  cwd: string,
  plugins?: ReadonlyArray<ServerProviderPlugin>,
  pluginsStatus?: "ready" | "unsupported" | "failed",
) => ({
  cwd,
  checkedAt: "2026-01-01T00:01:00.000Z",
  slashCommands: [],
  skills: [],
  ...(plugins ? { plugins } : {}),
  ...(pluginsStatus ? { pluginsStatus } : {}),
});

const drive = plugin("drive", "OpenAI Curated", "Search Google Drive");
const figma = plugin("figma", "OpenAI Curated");
const notes = plugin("notes", "My plugins");
const codex = provider("codex", [
  snapshot("/workspace/a", [figma, drive, notes]),
  snapshot("/workspace/b", [notes]),
]);

const ids = (entries: ReadonlyArray<{ readonly plugin: ServerProviderPlugin }>) =>
  entries.map((entry) => entry.plugin.id);

describe("buildPluginCatalog", () => {
  it("lists the workspace's provider plugins, never skills or another cwd's plugins", () => {
    const catalog = buildPluginCatalog([codex, provider("claudeAgent", undefined)], "/workspace/a");
    expect(ids(catalog.entries)).toEqual(["drive", "figma", "notes"]);
    expect(catalog.entries[0]?.instanceId).toBe(codex.instanceId);

    expect(ids(buildPluginCatalog([codex], "/workspace/b").entries)).toEqual(["notes"]);
  });
});

describe("resolvePluginCatalogView", () => {
  const codexWith = (workspace: ReturnType<typeof snapshot>, instanceId = "codex") =>
    provider("codex", [workspace], instanceId);
  const list = (...missing: string[]) => ({ kind: "list", missing });
  const cases: ReadonlyArray<
    readonly [string, ReadonlyArray<ServerProvider> | null, boolean, object]
  > = [
    ["providers not loaded yet", null, false, { kind: "loading" }],
    [
      "no provider reports plugins",
      [provider("claudeAgent", [snapshot("/w", [])])],
      false,
      { kind: "unsupported" },
    ],
    [
      "Codex disabled",
      [{ ...codexWith(snapshot("/w", [drive])), enabled: false }],
      false,
      { kind: "unsupported" },
    ],
    [
      "Codex without plugin/installed",
      [codexWith(snapshot("/w", [], "unsupported"))],
      false,
      { kind: "unsupported" },
    ],
    [
      "an older server whose snapshot carries neither plugins nor a status",
      [codexWith(snapshot("/w"))],
      false,
      { kind: "unsupported" },
    ],
    [
      "plugin/installed failed or timed out",
      [codexWith(snapshot("/w", [], "failed"))],
      false,
      { kind: "failed" },
    ],
    ["scan still running", [codexWith(snapshot("/other", [drive]))], true, { kind: "loading" }],
    [
      "scan gave up without a snapshot",
      [codexWith(snapshot("/other", [drive]))],
      false,
      { kind: "failed" },
    ],
    [
      "an older server's empty list, which it also sent when the read failed",
      [codexWith(snapshot("/w", []))],
      false,
      { kind: "unsupported" },
    ],
    [
      "read succeeded with nothing enabled",
      [codexWith(snapshot("/w", [], "ready"))],
      false,
      { kind: "empty" },
    ],
    ["plugins enabled", [codexWith(snapshot("/w", [drive], "ready"))], false, list()],
    ["an older server that listed plugins", [codexWith(snapshot("/w", [drive]))], false, list()],
    [
      "on an older server, one Codex instance listed plugins and another sent an empty list",
      [codexWith(snapshot("/w", [drive])), codexWith(snapshot("/w", []), "codex-work")],
      false,
      list("codex-work"),
    ],
    [
      "one Codex instance listed plugins and another lacks plugin/installed",
      [
        codexWith(snapshot("/w", [drive], "ready")),
        codexWith(snapshot("/w", [], "unsupported"), "codex-work"),
      ],
      false,
      list(),
    ],
    [
      "one Codex instance listed plugins and another failed",
      [
        codexWith(snapshot("/w", [drive], "ready")),
        codexWith(snapshot("/w", [], "failed"), "codex-work"),
      ],
      false,
      list("codex-work"),
    ],
    [
      "one Codex instance listed plugins and another gave up scanning",
      [
        codexWith(snapshot("/w", [drive], "ready")),
        codexWith(snapshot("/other", []), "codex-work"),
      ],
      false,
      list("codex-work"),
    ],
    [
      "one Codex instance listed plugins and another is still scanning",
      [
        codexWith(snapshot("/w", [drive], "ready")),
        codexWith(snapshot("/other", []), "codex-work"),
      ],
      true,
      list(),
    ],
  ];

  it.each(cases)("%s", (_, providers, scanning, view) => {
    const catalog = buildPluginCatalog(providers ?? [], "/w");
    const resolved = resolvePluginCatalogView(catalog, {
      providersLoaded: providers !== null,
      scanning,
    });
    expect(
      resolved.kind === "list"
        ? { kind: "list", missing: resolved.missing.map((provider) => provider.instanceId) }
        : resolved,
    ).toEqual(view);
  });
});

describe("resolvePluginWorkspace", () => {
  const workspace = (environmentId: string, projectId: string) => ({
    environmentId: EnvironmentId.make(environmentId),
    projectId: ProjectId.make(projectId),
  });
  const recent = workspace("local", "recent");
  const older = workspace("remote", "older");

  it("defaults to the most recent workspace and follows the user's switch", () => {
    expect(resolvePluginWorkspace([recent, older], null)).toBe(recent);
    expect(resolvePluginWorkspace([recent, older], workspace("remote", "older"))).toBe(older);
  });

  it("falls back to the default when the chosen workspace is gone", () => {
    expect(resolvePluginWorkspace([recent], workspace("remote", "older"))).toBe(recent);
    expect(resolvePluginWorkspace([recent], workspace("remote", "recent"))).toBe(recent);
    expect(resolvePluginWorkspace([], null)).toBeNull();
  });
});

describe("filterPluginCatalog", () => {
  const { entries } = buildPluginCatalog([codex], "/workspace/a");

  it("narrows by query, marketplace and the installed plugin picked on the left", () => {
    const filtered = (filter: Parameters<typeof filterPluginCatalog>[1]) =>
      ids(filterPluginCatalog(entries, filter).entries);

    expect(filtered({ query: "", marketplace: null, pluginKey: null })).toEqual([
      "drive",
      "figma",
      "notes",
    ]);
    expect(filtered({ query: "google", marketplace: null, pluginKey: null })).toEqual(["drive"]);
    expect(filtered({ query: "FIG", marketplace: null, pluginKey: null })).toEqual(["figma"]);
    expect(filtered({ query: "", marketplace: "My plugins", pluginKey: null })).toEqual(["notes"]);
    expect(
      filtered({ query: "", marketplace: "OpenAI Curated", pluginKey: entries[1]!.key }),
    ).toEqual(["figma"]);
  });

  it("shows the remaining plugins when the selected marketplace disappears", () => {
    const filter = { query: "", marketplace: "My plugins", pluginKey: null };
    expect(ids(filterPluginCatalog(entries, filter).entries)).toEqual(["notes"]);
    const refreshed = entries.filter(({ plugin }) => plugin.marketplace === "OpenAI Curated");
    const result = filterPluginCatalog(refreshed, filter);
    expect(result.marketplace).toBeNull();
    expect(ids(result.entries)).toEqual(["drive", "figma"]);
  });

  it("lists each marketplace once", () => {
    expect(listPluginMarketplaces(entries)).toEqual(["My plugins", "OpenAI Curated"]);
  });
});
