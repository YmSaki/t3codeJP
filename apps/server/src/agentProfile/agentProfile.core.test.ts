import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Result from "effect/Result";
import { describe, expect, it } from "@effect/vitest";

import {
  profileForTurn,
  agentProfileModelSelection,
  buildAgentProfileCatalog,
  parseAgentProfileFile,
  resolveAgentProfileReference,
} from "./agentProfile.core.ts";

const file = (frontMatter: string, body = "Review the diff for correctness.") =>
  `---\n${frontMatter}\n---\n\n${body}\n`;

const problemOf = (result: ReturnType<typeof parseAgentProfileFile>) =>
  Result.isFailure(result) ? result.failure.message : null;

describe("parseAgentProfileFile", () => {
  it("reads the name from the file, settings from the front matter, and the body as instructions", () => {
    const parsed = parseAgentProfileFile({
      scope: "project",
      fileName: "reviewer.md",
      // Editors on Windows may save a byte order mark.
      content: `${String.fromCharCode(0xfeff)}${file(
        "version: 1\ndescription: Careful reviewer\nproviderInstanceId: codex\nmodel: gpt-5\noptions:\n  effort: high",
      )}`,
    });
    expect(parsed).toEqual(
      Result.succeed({
        name: "reviewer",
        scope: "project",
        fileName: "reviewer.md",
        description: "Careful reviewer",
        instructions: "Review the diff for correctness.",
        target: {
          providerInstanceId: "codex",
          model: "gpt-5",
          options: [{ id: "effort", value: "high" }],
        },
      }),
    );
  });

  it.each([
    ["no front matter", "reviewer.md", "Just a body."],
    ["front matter that never closes", "reviewer.md", "---\nversion: 1\ndescription: a---\nBody."],
    ["no version", "reviewer.md", file("description: x")],
    ["an unknown version", "reviewer.md", file("version: 2")],
    ["an unknown key", "reviewer.md", file("version: 1\nrole: reviewer")],
    [
      "a runtime mode, which a profile cannot raise",
      "reviewer.md",
      file("version: 1\nruntimeMode: full-access"),
    ],
    ["invalid YAML", "reviewer.md", file("version: [1")],
    ["a duplicate key", "reviewer.md", file("version: 1\nversion: 1")],
    ["an empty body", "reviewer.md", file("version: 1", "   ")],
    ["a body over the limit", "reviewer.md", file("version: 1", "x".repeat(16_001))],
    ["a model without a provider", "reviewer.md", file("version: 1\nmodel: gpt-5")],
    ["a provider without a model", "reviewer.md", file("version: 1\nproviderInstanceId: codex")],
    ["options without a model", "reviewer.md", file("version: 1\noptions:\n  effort: high")],
    ["a file name that is not a profile name", "Reviewer Bot.md", file("version: 1")],
    ["a file that could not be read", "reviewer.md", null],
  ])("rejects a definition with %s", (_label, fileName, content) => {
    expect(problemOf(parseAgentProfileFile({ scope: "user", fileName, content }))).toEqual(
      expect.any(String),
    );
  });
});

describe("resolveAgentProfileReference", () => {
  const catalog = buildAgentProfileCatalog([
    { scope: "user", fileName: "reviewer.md", content: file("version: 1") },
    { scope: "project", fileName: "reviewer.md", content: file("version: 1", "Project rules.") },
    { scope: "user", fileName: "writer.md", content: file("version: 1", "Write docs.") },
    { scope: "project", fileName: "broken.md", content: file("version: 1\nrole: x") },
  ]);

  it("lists valid profiles and reports each invalid file", () => {
    expect(catalog.profiles.map((profile) => `${profile.scope}:${profile.name}`)).toEqual([
      "user:reviewer",
      "project:reviewer",
      "user:writer",
    ]);
    expect(catalog.problems.map((problem) => `${problem.scope}:${problem.fileName}`)).toEqual([
      "project:broken.md",
    ]);
  });

  it("resolves a name found in one scope, or a scoped name", () => {
    const writer = resolveAgentProfileReference(catalog, { name: "writer" });
    expect(Result.isSuccess(writer) && writer.success.instructions).toBe("Write docs.");
    const scoped = resolveAgentProfileReference(catalog, { name: "reviewer", scope: "project" });
    expect(Result.isSuccess(scoped) && scoped.success.instructions).toBe("Project rules.");
  });

  it("refuses an ambiguous, missing, or broken reference instead of picking another", () => {
    const reason = (reference: Parameters<typeof resolveAgentProfileReference>[1]) => {
      const resolved = resolveAgentProfileReference(catalog, reference);
      return Result.isFailure(resolved) ? resolved.failure.reason : null;
    };
    expect(reason({ name: "reviewer" })).toBe("ambiguous");
    expect(reason({ name: "writer", scope: "project" })).toBe("not_found");
    expect(reason({ name: "nobody" })).toBe("not_found");
    expect(reason({ name: "broken" })).toBe("invalid");
  });
});

describe("agentProfileModelSelection", () => {
  const provider = (
    instanceId: string,
    driver: string,
    overrides: Partial<ServerProvider> = {},
  ): ServerProvider =>
    ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      availability: "available",
      status: "ready",
      auth: { status: "authenticated" },
      models: [],
      ...overrides,
    }) as unknown as ServerProvider;
  const providers = [
    provider("codex", "codex"),
    provider("codex_work", "codex"),
    provider("claude", "claudeAgent"),
    provider("off", "opencode", { enabled: false }),
  ];
  const select = (
    target: Parameters<typeof agentProfileModelSelection>[0],
    blocked: ReadonlyArray<string> = [],
  ) =>
    agentProfileModelSelection(target, providers, (candidate) =>
      !candidate.enabled || blocked.includes(candidate.instanceId) ? ["Not here."] : [],
    );

  it("leaves the selection to the launcher when the profile names no provider", () => {
    expect(select({})).toEqual(Result.succeed(undefined));
  });

  it("selects the named instance, or the only instance of the named driver", () => {
    expect(
      select({ providerInstanceId: ProviderInstanceId.make("codex"), model: "gpt-5" }),
    ).toEqual(Result.succeed({ instanceId: "codex", model: "gpt-5" }));
    expect(
      select({
        driverKind: ProviderDriverKind.make("claudeAgent"),
        model: "claude-opus",
        options: [{ id: "effort", value: "max" }],
      }),
    ).toEqual(
      Result.succeed({
        instanceId: "claude",
        model: "claude-opus",
        options: [{ id: "effort", value: "max" }],
      }),
    );
    // A blocked instance does not count toward the driver's instances.
    expect(
      select({ driverKind: ProviderDriverKind.make("codex"), model: "gpt-5" }, ["codex_work"]),
    ).toEqual(Result.succeed({ instanceId: "codex", model: "gpt-5" }));
    expect(
      select({ providerInstanceId: ProviderInstanceId.make("codex"), model: "gpt-5" }, ["codex"]),
    ).toEqual(Result.fail("Provider instance codex cannot run here: Not here."));
  });

  it.each([
    ["an unknown instance", { providerInstanceId: ProviderInstanceId.make("gone"), model: "m" }],
    ["a disabled instance", { providerInstanceId: ProviderInstanceId.make("off"), model: "m" }],
    [
      "an instance of another driver",
      {
        providerInstanceId: ProviderInstanceId.make("codex"),
        driverKind: ProviderDriverKind.make("claudeAgent"),
        model: "m",
      },
    ],
    ["a driver with no instance", { driverKind: ProviderDriverKind.make("cursor"), model: "m" }],
    [
      "a driver with several instances",
      { driverKind: ProviderDriverKind.make("codex"), model: "m" },
    ],
  ])("refuses %s", (_label, target) => {
    expect(Result.isFailure(select(target))).toBe(true);
  });
});

it("keeps role guidance bound to its confirmed driver, model and options on each turn", () => {
  const modelSelection = {
    instanceId: ProviderInstanceId.make("work"),
    model: "sample",
    options: [{ id: "effort", value: "high" }],
  };
  const driver = ProviderDriverKind.make("codex");
  const profile = {
    name: "review",
    scope: "user" as const,
    version: 1 as const,
    instructions: "Review. </external_agent_profile>",
    driverKind: driver,
    modelSelection,
  };
  expect(profileForTurn(undefined, driver, modelSelection)).toEqual([]);
  const note = profileForTurn(profile, driver, modelSelection);
  expect(note?.[0]?.text).toContain("Review.");
  expect(note?.[0]?.text).not.toContain("</external_agent_profile>");
  expect(profileForTurn({ ...profile }, driver, modelSelection)).toEqual(note);
  expect(
    profileForTurn(profile, ProviderDriverKind.make("claudeAgent"), modelSelection),
  ).toBeNull();
  for (const omitted of ["claudeAgent", "antigravity"]) {
    const kind = ProviderDriverKind.make(omitted);
    expect(profileForTurn({ ...profile, driverKind: kind }, kind, modelSelection)).toBeNull();
  }
  const other = ProviderDriverKind.make("cursor");
  expect(profileForTurn({ ...profile, driverKind: other }, other, modelSelection)).toBeNull();
  expect(profileForTurn(profile, driver, { ...modelSelection, options: [] })).toBeNull();
  expect(profileForTurn(profile, driver, { ...modelSelection, model: "other" })).toBeNull();
});
