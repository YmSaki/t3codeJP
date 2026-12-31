import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import {
  isWorklogHistoryEmpty,
  resolveWorklogEnvironmentSelection,
} from "./worklogSelection.core.ts";

describe("worklog environment selection", () => {
  const a = EnvironmentId.make("a");
  const b = EnvironmentId.make("b");
  const deleted = EnvironmentId.make("deleted");
  const statuses = [
    { environmentId: a, entries: [{}], error: null, isPending: false },
    { environmentId: b, entries: [], error: null, isPending: false },
  ];

  it("evaluates empty history only in displayed environments and excludes fetch failures", () => {
    expect(isWorklogHistoryEmpty(statuses, false)).toBe(false);
    const selected = resolveWorklogEnvironmentSelection(statuses, [b]).statuses;
    expect(isWorklogHistoryEmpty(selected, false)).toBe(true);
    expect(isWorklogHistoryEmpty([{ ...statuses[1]!, error: "fetch failed" }], false)).toBe(false);
    expect(isWorklogHistoryEmpty([{ ...statuses[1]!, error: "fetch failed" }], true)).toBe(false);
    expect(isWorklogHistoryEmpty([{ ...statuses[1]!, isPending: true }], false)).toBe(false);
    expect(isWorklogHistoryEmpty([{ ...statuses[1]!, isPending: true }], true)).toBe(true);
    expect(isWorklogHistoryEmpty([], false)).toBe(false);
  });

  it("drops deleted selections, retaining available choices or falling back to all environments", () => {
    expect(resolveWorklogEnvironmentSelection(statuses, [deleted, b])).toEqual({
      environmentIds: [b],
      statuses: [statuses[1]],
    });
    expect(resolveWorklogEnvironmentSelection(statuses, [deleted])).toEqual({
      environmentIds: [],
      statuses,
    });
    expect(resolveWorklogEnvironmentSelection([], [deleted])).toEqual({
      environmentIds: [],
      statuses: [],
    });
  });
});
