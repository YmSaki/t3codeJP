import { describe, expect, it } from "@effect/vitest";
import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";

import { listedThreadRollupStatus } from "./threadListStatus.core.ts";

type Shell = Parameters<typeof listedThreadRollupStatus>[0];

const idle: Shell = {
  activityRunStatus: null,
  status: "idle",
  pendingBackgroundTasks: [],
  settledOverride: null,
  pendingRuntimeRequest: null,
};

const request = (kind: "command" | "user_input"): Shell["pendingRuntimeRequest"] => ({
  id: RuntimeRequestId.make("request-1"),
  kind,
  createdAt: DateTime.makeUnsafe(0),
});

describe("listedThreadRollupStatus", () => {
  it.each([
    ["idle", idle, undefined, "idle"],
    ["running", { ...idle, activityRunStatus: "running" }, undefined, "running"],
    [
      "awaiting approval",
      { ...idle, activityRunStatus: "waiting", pendingRuntimeRequest: request("command") },
      undefined,
      "waiting_approval",
    ],
    [
      "awaiting an answer",
      { ...idle, activityRunStatus: "waiting", pendingRuntimeRequest: request("user_input") },
      undefined,
      "waiting_input",
    ],
    [
      "holding on awaited background work",
      { ...idle, pendingBackgroundTasks: [{ taskId: "agent", kind: "subagent" }] },
      undefined,
      "running",
    ],
    ["a subagent awaiting approval", idle, "approval", "waiting_approval"],
    ["failed", { ...idle, status: "failed" }, undefined, "error"],
    ["settled", { ...idle, status: "failed", settledOverride: "settled" }, undefined, "settled"],
  ] as const)("reads a thread %s", (_, shell: Shell, descendantRequest, expected) => {
    expect(listedThreadRollupStatus(shell, descendantRequest)).toBe(expected);
  });
});
