import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";

import type {
  RepoMonitorEventKindValue,
  RepoMonitorFilterCriteria,
} from "./repoMonitorEval.core.ts";

export type RepoMonitorPresetId =
  | "pr_review_comment_autofix"
  | "new_issue_notify_pm"
  | "main_merge_verification"
  | "branch_push_review";

export type RepoMonitorActionKindValue = "notify_pm" | "launch_thread" | "send_to_thread";

export interface RepoMonitorPreset {
  readonly id: RepoMonitorPresetId;
  readonly name: string;
  readonly description: string;
  readonly eventKinds: ReadonlyArray<RepoMonitorEventKindValue>;
  readonly defaultFilter: RepoMonitorFilterCriteria;
  readonly actionKind: RepoMonitorActionKindValue;
  readonly defaultRuntimeMode: RuntimeMode;
  readonly promptTemplate: string;
  readonly defaultCooldownSec: number;
  readonly defaultMaxTriggersPerHour: number;
}

export interface RepoMonitorRuleOverrides {
  readonly name?: string;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly environmentId?: EnvironmentId;
  readonly filter?: Partial<RepoMonitorFilterCriteria>;
  readonly actionKind?: RepoMonitorActionKindValue;
  readonly targetThreadId?: ThreadId | null;
  readonly runtimeMode?: RuntimeMode;
  readonly promptTemplate?: string;
  readonly cooldownSec?: number;
  readonly maxTriggersPerHour?: number;
}

export interface CreateRepoMonitorRuleFromPresetInput {
  readonly presetId: RepoMonitorPresetId;
  readonly id: string;
  readonly projectId: ProjectId;
  readonly createdAt: string;
  readonly updatedAt?: string;
  readonly overrides?: RepoMonitorRuleOverrides;
}

export interface RepoMonitorGeneratedRule {
  readonly id: string;
  readonly projectId: ProjectId;
  readonly environmentId?: EnvironmentId;
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly eventKinds: ReadonlyArray<RepoMonitorEventKindValue>;
  readonly filter: RepoMonitorFilterCriteria;
  readonly actionKind: RepoMonitorActionKindValue;
  readonly targetThreadId: ThreadId | null;
  readonly runtimeMode: RuntimeMode;
  readonly promptTemplate: string;
  readonly cooldownSec: number;
  readonly maxTriggersPerHour: number;
  readonly presetId: RepoMonitorPresetId;
  readonly createdAt: string;
  readonly updatedAt: string;
}

// Names and descriptions are the English source; clients show them through repoMonitorPresetsCopy.
// Prompt templates are sent to the agent as written and are not translated.
const REPO_MONITOR_PRESETS: ReadonlyArray<RepoMonitorPreset> = [
  {
    id: "pr_review_comment_autofix",
    name: "Respond to pull request comments",
    description:
      "Launches a thread in the workspace folder to review each new pull request comment and make the fix.",
    eventKinds: ["pr_comment"],
    defaultFilter: {
      excludeBots: true,
    },
    actionKind: "launch_thread",
    defaultRuntimeMode: "auto-accept-edits",
    promptTemplate: [
      "{{author}} posted a new comment on PR #{{pr.number}} ({{title}}).",
      "URL: {{url}}",
      "",
      "Comment:",
      "{{body}}",
      "",
      "Review the comment, make the code changes it calls for, and run the relevant tests.",
    ].join("\n"),
    defaultCooldownSec: 60,
    defaultMaxTriggersPerHour: 20,
  },
  {
    id: "new_issue_notify_pm",
    name: "Notify the PM thread of new issues",
    description:
      "Queues each new issue to the project's PM thread for triage and sends a push notification. Without a PM thread, only the push notification goes out.",
    eventKinds: ["issue_opened"],
    defaultFilter: {
      excludeBots: true,
    },
    actionKind: "notify_pm",
    defaultRuntimeMode: "approval-required",
    promptTemplate: [
      "{{author}} opened issue #{{issue.key}}.",
      "Title: {{title}}",
      "Labels: {{labels[]}}",
      "URL: {{url}}",
      "",
      "Body:",
      "{{body}}",
      "",
      "Triage its severity and impact, then propose how to handle it and who should take which task.",
    ].join("\n"),
    defaultCooldownSec: 0,
    defaultMaxTriggersPerHour: 30,
  },
  {
    id: "main_merge_verification",
    name: "Verify merges into main",
    description:
      "Launches a thread to run the build and regression tests after a pull request merges into main.",
    eventKinds: ["pr_merged"],
    defaultFilter: {
      branchGlobs: ["main"],
      excludeBots: false,
    },
    actionKind: "launch_thread",
    defaultRuntimeMode: "auto",
    promptTemplate: [
      "PR #{{pr.number}} ({{title}}) was merged into {{baseBranch}}.",
      "URL: {{url}}",
      "",
      "Run the integration build and the main test suites on the merged result, and report any regression.",
    ].join("\n"),
    defaultCooldownSec: 120,
    defaultMaxTriggersPerHour: 15,
  },
  {
    id: "branch_push_review",
    name: "Review pushes to feature branches",
    description:
      "Launches a thread to review the diff of each new push to branches matching feature/** or fix/**.",
    eventKinds: ["branch_push"],
    defaultFilter: {
      branchGlobs: ["feature/**", "fix/**"],
      excludeBots: true,
    },
    actionKind: "launch_thread",
    defaultRuntimeMode: "approval-required",
    promptTemplate: [
      "A new commit {{commitSha}} was pushed to branch {{branch}} (author: {{author}}).",
      "Commit summary: {{title}}",
      "URL: {{url}}",
      "",
      "Review the latest diff and report any likely bugs, type mismatches, or missing tests.",
    ].join("\n"),
    defaultCooldownSec: 120,
    defaultMaxTriggersPerHour: 20,
  },
];

export function listRepoMonitorPresets(): ReadonlyArray<RepoMonitorPreset> {
  return REPO_MONITOR_PRESETS;
}

export function getRepoMonitorPreset(presetId: string): RepoMonitorPreset | undefined {
  return REPO_MONITOR_PRESETS.find((preset) => preset.id === presetId);
}

function cloneFilter(
  base: RepoMonitorFilterCriteria,
  override?: Partial<RepoMonitorFilterCriteria>,
): RepoMonitorFilterCriteria {
  const merged: RepoMonitorFilterCriteria = {
    ...base,
    ...override,
  };
  return {
    ...(merged.branchGlobs ? { branchGlobs: [...merged.branchGlobs] } : {}),
    ...(merged.requiredLabels ? { requiredLabels: [...merged.requiredLabels] } : {}),
    ...(merged.excludedLabels ? { excludedLabels: [...merged.excludedLabels] } : {}),
    ...(merged.allowedAuthors ? { allowedAuthors: [...merged.allowedAuthors] } : {}),
    ...(merged.excludedAuthors ? { excludedAuthors: [...merged.excludedAuthors] } : {}),
    ...(merged.excludeBots !== undefined ? { excludeBots: merged.excludeBots } : {}),
    ...(merged.keywords ? { keywords: [...merged.keywords] } : {}),
  };
}

export function createRepoMonitorRuleFromPreset(
  input: CreateRepoMonitorRuleFromPresetInput,
): RepoMonitorGeneratedRule {
  const preset = getRepoMonitorPreset(input.presetId);
  if (!preset) {
    throw new Error(`Unknown RepoMonitorPresetId: ${input.presetId}`);
  }

  const overrides = input.overrides;
  const updatedAt = input.updatedAt ?? input.createdAt;

  return {
    id: input.id,
    projectId: input.projectId,
    ...(overrides?.environmentId !== undefined ? { environmentId: overrides.environmentId } : {}),
    name: overrides?.name?.trim() || preset.name,
    description: overrides?.description ?? preset.description,
    enabled: overrides?.enabled ?? true,
    eventKinds: [...preset.eventKinds],
    filter: cloneFilter(preset.defaultFilter, overrides?.filter),
    actionKind: overrides?.actionKind ?? preset.actionKind,
    targetThreadId: overrides?.targetThreadId ?? null,
    runtimeMode: overrides?.runtimeMode ?? preset.defaultRuntimeMode,
    promptTemplate: overrides?.promptTemplate?.trim() || preset.promptTemplate,
    cooldownSec: overrides?.cooldownSec ?? preset.defaultCooldownSec,
    maxTriggersPerHour: overrides?.maxTriggersPerHour ?? preset.defaultMaxTriggersPerHour,
    presetId: preset.id,
    createdAt: input.createdAt,
    updatedAt,
  };
}
