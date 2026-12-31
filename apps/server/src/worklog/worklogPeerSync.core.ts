import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorklogChangeCursor } from "@t3tools/contracts/worklog";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

/**
 * An origin stamps `updated_at` before its write commits, so a row can land just behind a cursor
 * that already passed it. Each sync rereads this window; caching a row twice is harmless.
 */
const WORKLOG_SYNC_LOOKBACK_MS = 60_000;

export const WORKLOG_SYNC_PAGE_LIMIT = 500;

/** Where a sync starts reading a peer's change feed, given the cursor it saved last time. */
export function worklogSyncStartCursor(
  saved: WorklogChangeCursor | null,
): WorklogChangeCursor | null {
  if (saved === null) return null;
  const savedAt = DateTime.make(saved.updatedAt);
  if (Option.isNone(savedAt)) return null;
  return {
    updatedAt: DateTime.formatIso(
      DateTime.subtract(savedAt.value, { milliseconds: WORKLOG_SYNC_LOOKBACK_MS }),
    ),
    id: saved.id,
  };
}

export function worklogCursorAdvances(
  after: WorklogChangeCursor | null,
  next: WorklogChangeCursor | null,
): boolean {
  if (next === null) return false;
  if (after === null) return true;
  return next.updatedAt === after.updatedAt ? next.id > after.id : next.updatedAt > after.updatedAt;
}

/** The cursor further along the feed; a reread of the lookback window must not move it back. */
export function laterWorklogCursor(
  a: WorklogChangeCursor | null,
  b: WorklogChangeCursor | null,
): WorklogChangeCursor | null {
  return worklogCursorAdvances(a, b) ? b : a;
}

export interface WorklogPeerSyncPlan {
  /** Linked peers to sync now: never attempted since start, or last attempted an interval ago. */
  readonly due: ReadonlyArray<EnvironmentId>;
  /** Cached peers that are no longer linked. */
  readonly stale: ReadonlyArray<EnvironmentId>;
}

export function planWorklogPeerSync(input: {
  readonly linked: ReadonlyArray<EnvironmentId>;
  readonly cached: ReadonlyArray<EnvironmentId>;
  readonly lastAttemptMs: ReadonlyMap<EnvironmentId, number>;
  readonly nowMs: number;
  readonly intervalMs: number;
}): WorklogPeerSyncPlan {
  const linked = new Set(input.linked);
  return {
    due: input.linked.filter((environmentId) => {
      const last = input.lastAttemptMs.get(environmentId);
      return last === undefined || input.nowMs - last >= input.intervalMs;
    }),
    stale: input.cached.filter((environmentId) => !linked.has(environmentId)),
  };
}
