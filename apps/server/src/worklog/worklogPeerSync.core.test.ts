import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WorklogEntryId } from "@t3tools/contracts/worklog";
import { describe, expect, it } from "vite-plus/test";

import {
  laterWorklogCursor,
  planWorklogPeerSync,
  worklogCursorAdvances,
  worklogSyncStartCursor,
} from "./worklogPeerSync.core.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envGone = EnvironmentId.make("env-gone");

describe("worklogSyncStartCursor", () => {
  it("rereads the lookback window behind the saved cursor", () => {
    expect(
      worklogSyncStartCursor({
        updatedAt: "2026-12-06T10:00:00.000Z",
        id: WorklogEntryId.make("wl-b"),
      }),
    ).toEqual({ updatedAt: "2026-12-06T09:59:00.000Z", id: "wl-b" });
  });

  it("starts from the beginning without a usable cursor", () => {
    expect(worklogSyncStartCursor(null)).toBeNull();
    expect(
      worklogSyncStartCursor({ updatedAt: "not a date", id: WorklogEntryId.make("wl-b") }),
    ).toBeNull();
  });
});

describe("laterWorklogCursor", () => {
  it("keeps the saved cursor when a reread of the lookback window ends behind it", () => {
    const saved = { updatedAt: "2026-12-06T10:00:00.000Z", id: WorklogEntryId.make("wl-b") };
    const reread = { updatedAt: "2026-12-06T09:59:30.000Z", id: WorklogEntryId.make("wl-z") };
    const tie = { updatedAt: "2026-12-06T10:00:00.000Z", id: WorklogEntryId.make("wl-c") };
    expect(worklogCursorAdvances(worklogSyncStartCursor(saved), reread)).toBe(true);
    expect(worklogCursorAdvances(saved, reread)).toBe(false);
    expect(worklogCursorAdvances(saved, { ...saved })).toBe(false);
    expect(worklogCursorAdvances(saved, null)).toBe(false);
    expect(worklogCursorAdvances(tie, saved)).toBe(false);
    expect(worklogCursorAdvances(saved, tie)).toBe(true);
    expect(laterWorklogCursor(saved, reread)).toBe(saved);
    expect(laterWorklogCursor(saved, tie)).toBe(tie);
    expect(laterWorklogCursor(null, reread)).toBe(reread);
  });
});

describe("planWorklogPeerSync", () => {
  it("syncs new and overdue links and drops caches of unlinked peers", () => {
    expect(
      planWorklogPeerSync({
        linked: [envA, envB],
        cached: [envA, envGone],
        lastAttemptMs: new Map([[envA, 1_000]]),
        nowMs: 2_000,
        intervalMs: 5_000,
      }),
    ).toEqual({ due: [envB], stale: [envGone] });

    expect(
      planWorklogPeerSync({
        linked: [envA],
        cached: [],
        lastAttemptMs: new Map([[envA, 1_000]]),
        nowMs: 6_000,
        intervalMs: 5_000,
      }).due,
    ).toEqual([envA]);
  });
});
