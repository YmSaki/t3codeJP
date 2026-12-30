import { describe, expect, it } from "vite-plus/test";
import { recordServerClock, toServerClock } from "@t3tools/client-runtime/clock";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createLocalDispatchSnapshot } from "../ChatView.logic";
import { formatWorkingTimerNow } from "./TimelineWorkGroupRows.logic";

describe("server-adjusted timer and dispatch timestamps", () => {
  it.each([undefined, 30_000])("uses the supplied server timestamp with offset %s", (offset) => {
    const environmentId = EnvironmentId.make(`pure-clock-${offset}`);
    const start = "2026-12-01T00:00:00.000Z";
    const clientNow = Date.parse(start) + 10_000;
    recordServerClock(environmentId, {
      requestedAtMs: clientNow,
      receivedAtMs: clientNow,
      serverTimeMs: offset === undefined ? undefined : clientNow + offset,
    });
    try {
      const serverNow = toServerClock(environmentId, clientNow);
      const snapshot = createLocalDispatchSnapshot(undefined, serverNow);
      expect(snapshot.startedAt).toBe(
        offset === undefined ? "2026-12-01T00:00:10.000Z" : "2026-12-01T00:00:40.000Z",
      );
      const timer = formatWorkingTimerNow(start, serverNow);
      expect(timer).toBe(offset === undefined ? "10s" : "40s");
      recordServerClock(environmentId, {
        requestedAtMs: clientNow,
        receivedAtMs: clientNow,
        serverTimeMs: clientNow + 90_000,
      });
      expect(formatWorkingTimerNow(start, serverNow)).toBe(timer);
      expect(createLocalDispatchSnapshot(undefined, serverNow)).toEqual(snapshot);
    } finally {
      recordServerClock(environmentId, {
        requestedAtMs: clientNow,
        receivedAtMs: clientNow,
        serverTimeMs: undefined,
      });
    }
  });
});
