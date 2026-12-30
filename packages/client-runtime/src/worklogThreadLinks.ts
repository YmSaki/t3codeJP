import type { ThreadIssueLink } from "@t3tools/contracts/issue";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";

export interface WorklogThreadLinks {
  /** Pull requests the agent opened or took on while this run was active. */
  readonly runPullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly threadPullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly issues: ReadonlyArray<ThreadIssueLink>;
}

/**
 * Links carry no run id, and a relink keeps the first `linkedAt`, so a run's own output is the
 * agent's links made inside the run's time window; everything else belongs to the thread.
 * Issues are where the work started, so they always belong to the thread.
 */
export function partitionWorklogThreadLinks(
  thread: {
    readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
    readonly issues?: ReadonlyArray<ThreadIssueLink> | undefined;
  } | null,
  window: { readonly startMs: number; readonly endMs: number },
): WorklogThreadLinks {
  const runPullRequests: ThreadPullRequestLink[] = [];
  const threadPullRequests: ThreadPullRequestLink[] = [];
  for (const link of visibleThreadPullRequests(thread?.pullRequests ?? [])) {
    const linkedAtMs = Date.parse(link.linkedAt);
    const fromRun =
      (link.source === "created" || link.source === "agent") &&
      linkedAtMs >= window.startMs &&
      linkedAtMs <= window.endMs;
    (fromRun ? runPullRequests : threadPullRequests).push(link);
  }
  return { runPullRequests, threadPullRequests, issues: thread?.issues ?? [] };
}
