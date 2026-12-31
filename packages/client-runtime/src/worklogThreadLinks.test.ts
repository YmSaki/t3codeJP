import type { ThreadIssueLink } from "@t3tools/contracts/issue";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "vite-plus/test";

import { partitionWorklogThreadLinks } from "./worklogThreadLinks.ts";

const pullRequest = (
  repository: string,
  number: number,
  source: ThreadPullRequestLink["source"],
  linkedAt: string,
) =>
  ({
    host: "github.com",
    repository,
    number,
    url: `https://github.com/${repository}/pull/${number}`,
    source,
    linkedAt,
    snapshot: null,
    stack: null,
  }) as ThreadPullRequestLink;

const issue = {
  tracker: "github",
  host: "github.com",
  scope: "acme/api",
  key: "7",
  url: "https://github.com/acme/api/issues/7",
  source: "agent",
  linkedAt: "2026-12-08T10:30:00.000Z",
  displayKey: "#7",
  title: "Fix login",
} as ThreadIssueLink;

const window = {
  startMs: Date.parse("2026-12-08T10:00:00.000Z"),
  endMs: Date.parse("2026-12-08T11:00:00.000Z"),
};

describe("partitionWorklogThreadLinks", () => {
  it("separates pull requests the agent linked during the run from the rest of the thread", () => {
    const createdInRun = pullRequest("acme/api", 12, "created", "2026-12-08T10:15:00.000Z");
    const agentAtEnd = pullRequest("acme/web", 12, "agent", "2026-12-08T11:00:00.000Z");
    const agentAtStart = pullRequest("acme/api", 13, "agent", "2026-12-08T10:00:00.000Z");
    const createdEarlier = pullRequest("acme/api", 3, "created", "2026-12-07T09:00:00.000Z");
    const createdLater = pullRequest("acme/api", 14, "created", "2026-12-08T11:00:00.001Z");
    const manualInRun = pullRequest("acme/api", 4, "manual", "2026-12-08T10:20:00.000Z");
    const stackInRun = pullRequest("acme/api", 5, "stack", "2026-12-08T10:25:00.000Z");
    const dismissed = pullRequest("acme/api", 6, "stack-dismissed", "2026-12-08T10:26:00.000Z");

    const links = partitionWorklogThreadLinks(
      {
        pullRequests: [
          createdInRun,
          agentAtEnd,
          agentAtStart,
          createdEarlier,
          createdLater,
          manualInRun,
          stackInRun,
          dismissed,
        ],
        issues: [issue],
      },
      window,
    );

    expect(links).toEqual({
      runPullRequests: [createdInRun, agentAtEnd, agentAtStart],
      threadPullRequests: [createdEarlier, createdLater, manualInRun, stackInRun],
      issues: [issue],
    });
    // Same number in two repositories keeps each link's own destination.
    expect(links.runPullRequests.map((link) => link.url).slice(0, 2)).toEqual([
      "https://github.com/acme/api/pull/12",
      "https://github.com/acme/web/pull/12",
    ]);
  });

  it("has nothing to show when the thread is not loaded", () => {
    expect(partitionWorklogThreadLinks(null, window)).toEqual({
      runPullRequests: [],
      threadPullRequests: [],
      issues: [],
    });
  });
});
