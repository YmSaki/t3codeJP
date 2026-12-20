import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

interface PresetCopy {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

/**
 * A built-in preset's name in the UI language. The server sends presets in English; one this
 * client does not know keeps the text it came with.
 */
export function repoMonitorPresetName(
  preset: PresetCopy,
  resolve: MFunctionType = mFallback,
): string {
  switch (preset.id) {
    case "pr_review_comment_autofix":
      return resolve(msg("Respond to pull request comments"));
    case "new_issue_notify_pm":
      return resolve(msg("Notify the PM thread of new issues"));
    case "main_merge_verification":
      return resolve(msg("Verify merges into main"));
    case "branch_push_review":
      return resolve(msg("Review pushes to feature branches"));
    default:
      return preset.name;
  }
}

export function repoMonitorPresetDescription(
  preset: PresetCopy,
  resolve: MFunctionType = mFallback,
): string {
  switch (preset.id) {
    case "pr_review_comment_autofix":
      return resolve(
        msg(
          "Launches a thread in the project folder to review each new pull request comment and make the fix.",
        ),
      );
    case "new_issue_notify_pm":
      return resolve(
        msg(
          "Queues each new issue to the project's PM thread for triage and sends a push notification. Without a PM thread, only the push notification goes out.",
        ),
      );
    case "main_merge_verification":
      return resolve(
        msg(
          "Launches a thread to run the build and regression tests after a pull request merges into main.",
        ),
      );
    case "branch_push_review":
      return resolve(
        msg(
          "Launches a thread to review the diff of each new push to branches matching feature/** or fix/**.",
        ),
      );
    default:
      return preset.description;
  }
}
