import { describe, expect, it } from "vite-plus/test";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { renderRepoMonitorPrompt } from "./repoMonitorPrompt.core.ts";
import {
  createRepoMonitorRuleFromPreset,
  getRepoMonitorPreset,
  listRepoMonitorPresets,
} from "./repoMonitorPresets.core.ts";
import { repoMonitorPresetDescription, repoMonitorPresetName } from "./repoMonitorPresetsCopy.ts";

const PROJECT_ID = "proj-1" as ProjectId;
const THREAD_ID = "thread-pm-1" as ThreadId;

describe("repoMonitorPresets", () => {
  it("exposes all four built-in presets with expected eventKinds and actionKinds", () => {
    const presets = listRepoMonitorPresets();
    expect(presets.map((p) => p.id)).toEqual([
      "pr_review_comment_autofix",
      "new_issue_notify_pm",
      "main_merge_verification",
      "branch_push_review",
    ]);

    expect(getRepoMonitorPreset("pr_review_comment_autofix")?.eventKinds).toEqual(["pr_comment"]);
    expect(getRepoMonitorPreset("new_issue_notify_pm")?.actionKind).toBe("notify_pm");
    expect(getRepoMonitorPreset("main_merge_verification")?.defaultFilter.branchGlobs).toEqual([
      "main",
    ]);
    expect(getRepoMonitorPreset("branch_push_review")?.defaultFilter.branchGlobs).toEqual([
      "feature/**",
      "fix/**",
    ]);
    expect(getRepoMonitorPreset("non_existent")).toBeUndefined();

    // Keep the server's stored rule description compatible with older clients.
    for (const preset of presets) {
      expect(repoMonitorPresetName(preset)).toBe(preset.name);
      if (preset.id === "pr_review_comment_autofix") {
        expect(preset.description).toContain("the project folder");
        expect(repoMonitorPresetDescription(preset)).toBe(
          preset.description.replace("the project folder", "the workspace folder"),
        );
      } else {
        expect(repoMonitorPresetDescription(preset)).toBe(preset.description);
      }
    }
    const unknown = { id: "from_a_newer_server", name: "Newer", description: "Newer preset" };
    expect(repoMonitorPresetName(unknown)).toBe("Newer");
    expect(repoMonitorPresetDescription(unknown)).toBe("Newer preset");
  });

  it("creates rules from presets, applies overrides, and isolates filter arrays", () => {
    const rule = createRepoMonitorRuleFromPreset({
      presetId: "new_issue_notify_pm",
      id: "rule-issue-1",
      projectId: PROJECT_ID,
      createdAt: "2026-11-22T10:00:00Z",
      overrides: {
        targetThreadId: THREAD_ID,
        filter: {
          requiredLabels: ["bug"],
        },
        cooldownSec: 30,
      },
    });

    expect(rule).toMatchObject({
      id: "rule-issue-1",
      projectId: PROJECT_ID,
      name: "Notify the PM thread of new issues",
      enabled: true,
      eventKinds: ["issue_opened"],
      actionKind: "notify_pm",
      targetThreadId: THREAD_ID,
      cooldownSec: 30,
      maxTriggersPerHour: 30,
      presetId: "new_issue_notify_pm",
      filter: {
        excludeBots: true,
        requiredLabels: ["bug"],
      },
    });

    const rendered = renderRepoMonitorPrompt(
      rule.promptTemplate,
      {
        kind: "issue_opened",
        issueKey: "123",
        title: "Login button broken",
        authorLogin: "alice",
        labels: ["bug"],
        url: "https://github.com/org/repo/issues/123",
        body: "Clicking login throws error",
      },
      "f1",
    );
    expect(rendered.missing).toEqual([]);
    expect(rendered.prompt).toContain("<monitor-data-f1>123</monitor-data-f1>");
  });
});
