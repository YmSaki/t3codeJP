import type { RepoMonitorEventKindValue } from "./repoMonitorEval.core.ts";

/** GitHub deliveries for a project are POSTed to this prefix followed by the project id. */
export const REPO_MONITOR_WEBHOOK_PATH_PREFIX = "/api/repo-monitor/webhook";

/** Server environment variable holding the secret that signs those deliveries. */
export const REPO_MONITOR_WEBHOOK_SECRET_ENV = "T3CODE_REPO_MONITOR_WEBHOOK_SECRET";

// Polling lists pull requests and issues, never their comments: reading them costs one forge
// request per item on every poll.
const WEBHOOK_ONLY_EVENT_KINDS: ReadonlySet<RepoMonitorEventKindValue> = new Set([
  "pr_comment",
  "issue_comment",
]);

export function isRepoMonitorWebhookOnlyEventKind(kind: RepoMonitorEventKindValue): boolean {
  return WEBHOOK_ONLY_EVENT_KINDS.has(kind);
}

export function repoMonitorWebhookPath(projectId: string): string {
  return `${REPO_MONITOR_WEBHOOK_PATH_PREFIX}/${encodeURIComponent(projectId)}`;
}
