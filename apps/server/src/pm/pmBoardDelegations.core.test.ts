import { EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";

import type { DirectAppOwnedTaskSummary } from "../orchestration-v2/ProjectionStore.ts";
import { boardDelegatedTasks, stoppableDelegatedTaskIds } from "./pmBoardDelegations.core.ts";

const here = EnvironmentId.make("env-here");
const there = EnvironmentId.make("env-there");

const task = (
  id: string,
  status: DirectAppOwnedTaskSummary["status"],
  overrides: Partial<DirectAppOwnedTaskSummary> = {},
): DirectAppOwnedTaskSummary => ({
  id: NodeId.make(id),
  status,
  title: null,
  childThreadId: ThreadId.make(`child-${id}`),
  childThreadLive: true,
  remoteChild: null,
  startedAt: null,
  updatedAt: "2026-11-30T00:00:00.000Z",
  ...overrides,
});

const remote = (threadId: string) => ({
  childThreadId: null,
  remoteChild: { environmentId: there, threadId: ThreadId.make(threadId), label: "There" },
});

describe("boardDelegatedTasks", () => {
  it.each([
    ["running local task", task("a", "running"), [here, "child-a", true]],
    ["queued local task", task("a", "pending"), [here, "child-a", true]],
    ["held queue", task("a", "idle"), [here, "child-a", false]],
    ["finished task", task("a", "interrupted"), [here, "child-a", false]],
    ["deleted child", task("a", "running", { childThreadLive: false }), [here, null, false]],
    ["no target", task("a", "running", { childThreadId: null }), [here, null, false]],
    ["remote task", task("a", "waiting", remote("thread-x")), [there, "thread-x", true]],
  ] as const)("%s", (_name, summary, [environmentId, threadId, stoppable]) => {
    const { rows } = boardDelegatedTasks({
      tasks: [summary],
      total: 1,
      hereEnvironmentId: here,
      workers: [],
    });
    expect(rows.map((row) => [row.environmentId, row.threadId, row.stoppable])).toEqual([
      [environmentId, threadId, stoppable],
    ]);
  });

  it("keeps an open decision on its own live local task and preserves answered history", () => {
    const question = { question: "Which scope?", resumed: false };
    const { rows } = boardDelegatedTasks({
      tasks: [
        task("local", "waiting", { question }),
        task("remote", "waiting", { ...remote("child-local"), question }),
        task("cancelled", "cancelled", { question }),
        task("answered", "completed", {
          question: { ...question, resumed: true, answeredBy: { type: "user" } },
        }),
      ],
      total: 4,
      hereEnvironmentId: here,
      workers: [],
    });
    expect(rows.filter((row) => row.question).map((row) => row.taskId)).toEqual([
      "local",
      "answered",
    ]);
  });

  it("leaves a linked-environment PM worker to its worker row, in rows, count and stop", () => {
    const { rows, count, workerActivity } = boardDelegatedTasks({
      tasks: [task("worker", "running", remote("thread-worker")), task("plain", "running")],
      pendingWorkerStops: [{ environmentId: there, threadId: ThreadId.make("thread-worker") }],
      preparingThreadIds: [ThreadId.make("thread-worker"), ThreadId.make("child-plain")],
      total: 12,
      hereEnvironmentId: here,
      workers: [
        { environmentId: there, workerThreadId: ThreadId.make("thread-worker") },
        { environmentId: here, workerThreadId: ThreadId.make("thread-local-worker") },
      ],
    });
    expect(
      workerActivity({ environmentId: there, workerThreadId: ThreadId.make("thread-worker") }),
    ).toEqual({ stopPending: true });
    expect(
      workerActivity({ environmentId: here, workerThreadId: ThreadId.make("thread-worker") }),
    ).toEqual({ preparing: true });
    expect(rows[0]?.preparing).toBe(true);
    expect(rows.map((row) => row.taskId)).toEqual(["plain"]);
    expect(stoppableDelegatedTaskIds(rows)).toEqual(["plain"]);
    expect(count).toBe(11);
  });
});
