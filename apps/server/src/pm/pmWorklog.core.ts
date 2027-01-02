import type { AgentWorklogEntry } from "@t3tools/contracts/worklog";
import { calculateMergedIntervalDurationMs } from "@t3tools/shared/worklogGrouping.core";

export function compareWorkPackageTime(
  runs: ReadonlyArray<Pick<AgentWorklogEntry, "startedAt" | "endedAt" | "status">>,
  plannedMinutes: number | null,
  nowMs: number,
) {
  const actualMs = calculateMergedIntervalDurationMs(
    runs.map((run) => ({
      startMs: Date.parse(run.startedAt),
      endMs: run.status === "running" ? nowMs : Date.parse(run.endedAt),
    })),
  );
  return {
    actualMs,
    differenceMs: plannedMinutes === null ? null : actualMs - plannedMinutes * 60_000,
    running: runs.some((run) => run.status === "running"),
  };
}
