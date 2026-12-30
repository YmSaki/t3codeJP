import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { startFanoutThread } from "./chatViewSend";

const success = AsyncResult.success(undefined);
const failure = AsyncResult.failure(Cause.fail(new Error("role refused")));

describe("startFanoutThread", () => {
  it.each([
    ["prepares the thread it starts", success, true, ["prepare", "start"]],
    ["leaves a model retryable when preparing it fails", failure, false, ["prepare"]],
  ])("%s", async (_name, prepared, started, steps) => {
    const calls: Array<{ readonly step: string; readonly threadId: ThreadId }> = [];
    const uncertainSubmissions = new Map<string, ThreadId>();
    const result = await startFanoutThread({
      retryKey: "model-a",
      model: "Model A",
      uncertainSubmissions,
      prepare: async (threadId) => {
        calls.push({ step: "prepare", threadId });
        return prepared;
      },
      start: async (threadId) => {
        calls.push({ step: "start", threadId });
        return success;
      },
      openThread: () => undefined,
    });
    expect(result).toBe(started);
    expect(calls.map((call) => call.step)).toEqual(steps);
    expect(new Set(calls.map((call) => call.threadId)).size).toBe(1);
    // A failed prepare launched nothing, so sending again must not be blocked as a duplicate.
    expect(uncertainSubmissions.has("model-a")).toBe(false);
  });
});
