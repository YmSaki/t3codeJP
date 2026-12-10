import type { RepoMonitorRule } from "@t3tools/contracts";
import {
  getRepoMonitorPreset,
  type RepoMonitorPresetId,
} from "@t3tools/shared/repoMonitorPresets.core";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const presetMessages: Partial<Record<string, { name: string; description: string }>> = {
  pr_review_comment_autofix: {
    name: msg("Respond to PR review comments"),
    description: msg("Start a thread to review and fix new PR comments in the target checkout."),
  },
  new_issue_notify_pm: {
    name: msg("Notify PM of new issues"),
    description: msg("Send new issues to the PM thread for triage and task breakdown."),
  },
  main_merge_verification: {
    name: msg("Verify merges to main"),
    description: msg("Start a build and regression test thread when a PR is merged into main."),
  },
  branch_push_review: {
    name: msg("Review pushes to selected branches"),
    description: msg("Start a diff review when commits are pushed to a matching branch."),
  },
} satisfies Record<RepoMonitorPresetId, { name: string; description: string }>;

export function repoMonitorPresetCopy(
  preset: { readonly id: string; readonly name: string; readonly description: string },
  resolve: MessageResolver,
) {
  const messages = Object.hasOwn(presetMessages, preset.id) ? presetMessages[preset.id] : undefined;
  return messages
    ? { name: resolve(messages.name), description: resolve(messages.description) }
    : { name: preset.name, description: preset.description };
}

export function repoMonitorRuleCopy(
  rule: Pick<RepoMonitorRule, "presetId" | "name" | "description">,
  resolve: MessageResolver,
) {
  const preset = rule.presetId === undefined ? undefined : getRepoMonitorPreset(rule.presetId);
  if (!preset) return { name: rule.name, description: rule.description };

  const copy = repoMonitorPresetCopy(preset, resolve);
  return {
    name: rule.name === preset.name ? copy.name : rule.name,
    description: rule.description === preset.description ? copy.description : rule.description,
  };
}
