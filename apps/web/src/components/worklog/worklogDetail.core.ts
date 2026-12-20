import {
  getWorklogBlockEntries,
  type MergedWorklogCoreBlock,
  type WorklogCoreEntry,
} from "@t3tools/shared/worklogGrouping.core";

/** Start of the block's running run, so a merged block times that run rather than the block. */
export function resolveWorklogLiveRunStartedAtMs(
  block: MergedWorklogCoreBlock,
  entries: ReadonlyArray<WorklogCoreEntry>,
): number | null {
  if (block.status !== "running") return null;
  let latestMs: number | null = null;
  for (const entry of getWorklogBlockEntries(entries, block)) {
    if (entry.status !== "running") continue;
    const startedAtMs = Date.parse(entry.startedAt);
    if (latestMs === null || startedAtMs > latestMs) latestMs = startedAtMs;
  }
  return latestMs;
}
