import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildPluginCatalog, filterPluginCatalog } from "./pluginCatalog.logic";

const skill = (
  name: string,
  overrides: Partial<ServerProviderSkill> = {},
): ServerProviderSkill => ({
  name,
  path: `/skills/${name}/SKILL.md`,
  enabled: true,
  ...overrides,
});

const provider = (
  instanceId: string,
  skills: ReadonlyArray<ServerProviderSkill>,
  overrides: Partial<Pick<ServerProvider, "enabled" | "installed" | "displayName">> = {},
) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(instanceId),
    enabled: true,
    installed: true,
    skills,
    ...overrides,
  }) as Pick<
    ServerProvider,
    "instanceId" | "driver" | "displayName" | "enabled" | "installed" | "skills"
  >;

describe("buildPluginCatalog", () => {
  it("lists skills of usable providers with their audience and enabled state", () => {
    const catalog = buildPluginCatalog([
      provider("claudeAgent", [
        skill("review", { scope: "user" }),
        skill("deploy", { scope: "project", enabled: false }),
      ]),
      provider("codex", [
        skill("figma", { path: "/home/u/.codex/plugins/figma/SKILL.md" }),
        skill("lint", { scope: "system" }),
      ]),
      provider("cursor", [skill("hidden")], { enabled: false }),
      provider("opencode", [skill("missing")], { installed: false }),
    ]);

    expect(
      catalog.map(({ instanceId, skill, audience }) => [
        instanceId,
        skill.name,
        audience,
        skill.enabled,
      ]),
    ).toEqual([
      ["claudeAgent", "deploy", "personal", false],
      ["claudeAgent", "review", "personal", true],
      ["codex", "figma", "public", true],
      ["codex", "lint", "public", true],
    ]);
  });
});

describe("filterPluginCatalog", () => {
  const catalog = buildPluginCatalog([
    provider("claudeAgent", [
      skill("review", { scope: "user", description: "Review a pull request" }),
      skill("deploy", { scope: "project" }),
    ]),
    provider("codex", [skill("lint", { scope: "system" })]),
  ]);

  it("keeps one audience, one provider and the query matches", () => {
    const names = (filter: Parameters<typeof filterPluginCatalog>[1]) =>
      filterPluginCatalog(catalog, filter).map((entry) => entry.skill.name);

    expect(names({ audience: "public", instanceId: null, query: "" })).toEqual(["lint"]);
    expect(names({ audience: "personal", instanceId: null, query: "" })).toEqual([
      "deploy",
      "review",
    ]);
    expect(names({ audience: "personal", instanceId: null, query: "pull" })).toEqual(["review"]);
    expect(
      names({ audience: "personal", instanceId: ProviderInstanceId.make("codex"), query: "" }),
    ).toEqual([]);
  });
});
