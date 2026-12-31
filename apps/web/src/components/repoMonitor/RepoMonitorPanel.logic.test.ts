import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RepoMonitorActionKind } from "@t3tools/contracts/repoMonitor";
import { describe, expect, it } from "vite-plus/test";

import {
  repoMonitorLaunchModel,
  repoMonitorRuleDraftProblem,
  repoMonitorRuleModelSelectionInput,
  repoMonitorTargetThreads,
} from "./RepoMonitorPanel.logic";

const here = EnvironmentId.make("env-here");
const projectId = ProjectId.make("proj-1");
const model = { instanceId: "codex", model: "gpt-5" } as ModelSelection;

const shell = (
  id: string,
  overrides: Partial<Record<keyof EnvironmentThreadShell, unknown>> = {},
) =>
  ({
    environmentId: here,
    projectId,
    id,
    title: id,
    archivedAt: null,
    updatedAt: "2026-11-22T00:00:00.000Z",
    lineage: { relationshipToParent: "none" },
    ...overrides,
  }) as unknown as EnvironmentThreadShell;

describe("RepoMonitorPanel.logic", () => {
  it("offers only listed, unarchived threads of the rule's project, newest first", () => {
    const threads = [
      shell("older"),
      shell("newer", { updatedAt: "2026-11-23T00:00:00.000Z" }),
      shell("archived", { archivedAt: "2026-11-22T00:00:00.000Z" }),
      shell("subagent", { lineage: { relationshipToParent: "subagent" } }),
      shell("side-chat", { lineage: { relationshipToParent: "none", sideChat: true } }),
      shell("other-project", { projectId: ProjectId.make("proj-2") }),
      shell("other-environment", { environmentId: EnvironmentId.make("env-there") }),
    ];
    expect(
      repoMonitorTargetThreads(threads, { environmentId: here, projectId }).map(
        (thread) => thread.id,
      ),
    ).toEqual(["newer", "older"]);
  });

  it("resolves the launch model as the server does and leaves it unknown until loaded", () => {
    const project = { id: projectId, defaultModelSelection: null, defaultThreadEnvMode: null };
    expect(repoMonitorLaunchModel(null, project)).toBeUndefined();
    expect(repoMonitorLaunchModel(DEFAULT_SERVER_SETTINGS, null)).toBeUndefined();
    expect(repoMonitorLaunchModel(DEFAULT_SERVER_SETTINGS, project)).toBeNull();
    // The environment default stands in for a project that sets none.
    expect(
      repoMonitorLaunchModel({ ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: model }, project),
    ).toEqual(model);
  });

  it("blocks a rule that would fail when it fires", () => {
    const draft = (
      actionKind: RepoMonitorActionKind,
      overrides: {
        readonly targetThreadId?: string;
        readonly name?: string;
        readonly enabled?: boolean;
      } = {},
    ) => ({
      name: "Rule",
      enabled: true,
      eventKinds: ["pr_opened" as const],
      promptTemplate: "Review {{title}}",
      actionKind,
      targetThreadId: "",
      ...overrides,
    });
    expect(repoMonitorRuleDraftProblem(draft("notify_pm"), null)).toBeNull();
    expect(repoMonitorRuleDraftProblem(draft("notify_pm", { name: "  " }), model)).toBe(
      "name_required",
    );
    expect(
      repoMonitorRuleDraftProblem(draft("send_to_thread", { targetThreadId: " " }), model),
    ).toBe("target_thread_required");
    expect(
      repoMonitorRuleDraftProblem(draft("send_to_thread", { targetThreadId: "thread-1" }), null),
    ).toBeNull();
    expect(repoMonitorRuleDraftProblem(draft("launch_thread"), null)).toBe(
      "default_model_required",
    );
    expect(repoMonitorRuleDraftProblem(draft("launch_thread"), model)).toBeNull();
    expect(
      repoMonitorRuleDraftProblem(draft("launch_thread", { enabled: false }), null),
    ).toBeNull();
    expect(
      repoMonitorRuleDraftProblem(draft("send_to_thread", { enabled: false }), null),
    ).toBeNull();
    // Settings that have not loaded do not block the save; the server still decides.
    expect(repoMonitorRuleDraftProblem(draft("launch_thread"), undefined)).toBeNull();
    // The rule's own model stands in for a missing project default.
    expect(
      repoMonitorRuleDraftProblem({ ...draft("launch_thread"), modelSelection: model }, null),
    ).toBeNull();
  });

  it("sends the rule's model only where the server stores it", () => {
    // An older server drops the key, so the client omits it and never claims to clear it.
    expect(repoMonitorRuleModelSelectionInput("launch_thread", model, false)).toEqual({});
    expect(repoMonitorRuleModelSelectionInput("launch_thread", model, true)).toEqual({
      modelSelection: model,
    });
    expect(repoMonitorRuleModelSelectionInput("launch_thread", null, true)).toEqual({
      modelSelection: null,
    });
    // Other actions never launch a thread, so a hidden model is not kept.
    expect(repoMonitorRuleModelSelectionInput("notify_pm", model, true)).toEqual({
      modelSelection: null,
    });
  });
});
