import { assert, it } from "@effect/vitest";
import { compareWorkPackageTime } from "./pmWorklog.core.ts";

it("counts overlapping attempts once, including failed and cancelled work across days", () => {
  const runs = [
    { startedAt: "2027-01-01T23:50:00Z", endedAt: "2027-01-02T00:00:00Z", status: "failed" },
    { startedAt: "2027-01-02T00:03:00Z", endedAt: "2027-01-02T00:04:00Z", status: "running" },
    { startedAt: "2027-01-02T00:05:00Z", endedAt: "2027-01-02T00:13:00Z", status: "cancelled" },
  ] as const;
  const now = Date.parse("2027-01-02T00:15:00Z");
  assert.deepStrictEqual(compareWorkPackageTime(runs, 20, now), {
    actualMs: 22 * 60_000,
    differenceMs: 2 * 60_000,
    running: true,
  });
  assert.deepStrictEqual(compareWorkPackageTime(runs, null, now), {
    actualMs: 22 * 60_000,
    differenceMs: null,
    running: true,
  });
  assert.deepStrictEqual(compareWorkPackageTime([runs[0], runs[2]], 20, now), {
    actualMs: 18 * 60_000,
    differenceMs: -2 * 60_000,
    running: false,
  });
});
