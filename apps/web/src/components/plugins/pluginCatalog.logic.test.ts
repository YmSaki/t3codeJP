import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderPlugin,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPluginCatalog,
  filterPluginCatalog,
  listPluginMarketplaces,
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
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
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

const snapshot = (cwd: string, plugins?: ReadonlyArray<ServerProviderPlugin>) => ({
  cwd,
  checkedAt: "2026-01-01T00:01:00.000Z",
  slashCommands: [],
  skills: [],
  ...(plugins ? { plugins } : {}),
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
    expect(catalog.supported).toBe(true);
    expect(catalog.complete).toBe(true);
    expect(ids(catalog.entries)).toEqual(["drive", "figma", "notes"]);
    expect(catalog.entries[0]?.instanceId).toBe(codex.instanceId);

    expect(ids(buildPluginCatalog([codex], "/workspace/b").entries)).toEqual(["notes"]);
  });

  it("tells a workspace without a finished scan apart from one with no plugins", () => {
    const catalog = buildPluginCatalog([codex], "/workspace/new");
    expect(catalog).toMatchObject({ supported: true, complete: false, entries: [] });
  });

  it("is unsupported when no usable provider reports plugins", () => {
    const skillsOnly = provider("claudeAgent", [snapshot("/workspace/a")]);
    expect(buildPluginCatalog([skillsOnly], "/workspace/a")).toEqual({
      supported: false,
      complete: true,
      entries: [],
    });
    expect(buildPluginCatalog([{ ...codex, enabled: false }], "/workspace/a").supported).toBe(
      false,
    );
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
      ids(filterPluginCatalog(entries, filter));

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

  it("lists each marketplace once", () => {
    expect(listPluginMarketplaces(entries)).toEqual(["My plugins", "OpenAI Curated"]);
  });
});
