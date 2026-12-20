import { expect, it } from "@effect/vitest";

import { compareRepositoryThreadPriority } from "./repositoryThreadPriority.core.ts";

it("orders equal priorities by Unicode scalar values as SQLite BINARY does", () => {
  const row = (id: string) => ({ id, settledAt: null, updatedAt: "2026-11-22T00:00:00.000Z" });
  expect(
    ["😀", "é", "a", "A", "-", "\uE000", "aa", "a!"]
      .map(row)
      .sort(compareRepositoryThreadPriority)
      .map((r) => r.id),
  ).toEqual(["-", "A", "a", "a!", "aa", "é", "\uE000", "😀"]);
  expect(compareRepositoryThreadPriority(row("\uD800"), row("\uFFFD"))).toBe(0);
  expect(compareRepositoryThreadPriority(row("\uDC00"), row("\uFFFD"))).toBe(0);
  expect(
    compareRepositoryThreadPriority(
      { ...row("A"), settledAt: "2026-11-22T00:00:00.000Z" },
      row("z"),
    ),
  ).toBeGreaterThan(0);
  expect(
    compareRepositoryThreadPriority(
      { ...row("z"), updatedAt: "2026-11-23T00:00:00.000Z" },
      row("A"),
    ),
  ).toBeLessThan(0);
});
