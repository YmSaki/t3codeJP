import { groupWorklogEntries, type WorklogCoreEntry } from "@t3tools/shared/worklogGrouping.core";
import { describe, expect, it } from "vite-plus/test";

import { resolveWorklogLiveRunStartedAtMs } from "./worklogDetail.core";

function entry(
  id: string,
  status: WorklogCoreEntry["status"],
  startedAt: string,
  endedAt: string,
): WorklogCoreEntry {
  return {
    id,
    source: "t3_run",
    environmentId: "env-1",
    queriedEnvironmentId: "env-1",
    projectId: "proj-1",
    threadId: "thread-1",
    runId: `run-${id}`,
    threadRole: "standard",
    provider: "codex",
    title: "Task",
    status,
    startedAt,
    endedAt,
    turnCount: 1,
    stats: {
      changedFilesCount: 0,
      commandsCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      estimatedCostUsd: 0,
    },
  };
}

describe("resolveWorklogLiveRunStartedAtMs", () => {
  it("times a merged block from its running run, not the block start", () => {
    const entries = [
      entry("done", "completed", "2026-11-22T01:00:00.000Z", "2026-11-22T01:30:00.000Z"),
      entry("busy", "running", "2026-11-22T01:32:00.000Z", "2026-11-22T01:40:00.000Z"),
    ];
    const [block] = groupWorklogEntries(entries, { mode: "merged", gapToleranceMinutes: 5 });
    expect(block?.entryIds).toHaveLength(2);
    expect(resolveWorklogLiveRunStartedAtMs(block!, entries)).toBe(
      Date.parse("2026-11-22T01:32:00.000Z"),
    );
  });

  it("returns null once no run in the block is running", () => {
    const entries = [
      entry("done", "completed", "2026-11-22T01:00:00.000Z", "2026-11-22T01:30:00.000Z"),
    ];
    const [block] = groupWorklogEntries(entries, { mode: "raw" });
    expect(resolveWorklogLiveRunStartedAtMs(block!, entries)).toBeNull();
  });
});
