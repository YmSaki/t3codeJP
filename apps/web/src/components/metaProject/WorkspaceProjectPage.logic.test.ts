import { expect, it } from "vite-plus/test";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isListedSettledThread,
  unloadedOlderSettledCount,
} from "@t3tools/client-runtime/state/threads";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";

import { makeThreadFixture } from "../../test-fixtures";
import { workspaceThreadHistory, workspaceThreadListState } from "./WorkspaceProjectPage.logic";

it("only reports an empty workspace after all conversation sources are exhausted", () => {
  const ready = { available: true, listedCount: 0, remaining: 0, loading: false, failed: false };
  const cases = [
    { input: { ...ready, remaining: 4 }, expected: "unloaded" },
    { input: { ...ready, loading: true }, expected: "loading" },
    { input: { ...ready, failed: true }, expected: "failed" },
    { input: { ...ready, available: false }, expected: "unavailable" },
    { input: { ...ready, listedCount: 1, remaining: 4 }, expected: "populated" },
    { input: ready, expected: "empty" },
  ];
  for (const { input, expected } of cases) {
    expect(workspaceThreadListState(input)).toBe(expected);
  }

  const environmentId = EnvironmentId.make("local");
  const projectId = ProjectId.make("workspace");
  const before = "2026-02-01T00:00:00.000Z";
  const held = ["one", "two"].map((id) =>
    makeThreadFixture({
      environmentId,
      projectId,
      id: ThreadId.make(id),
      settledOverride: "settled",
      settledAt: "2026-01-02T00:00:00.000Z",
    }),
  );
  const unloadedCount = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
    unloadedOlderSettledCount({
      olderSettled: () => ({
        before,
        beforeMs: DateTime.toEpochMillis(DateTime.makeUnsafe(before)),
        counts: new Map([[projectId, 2]]),
      }),
      scopes: [{ environmentId, projectIds: [projectId] }],
      threads,
    });
  expect(unloadedCount(held)).toBe(0);
  for (const frontier of [{ settledAt: before }, null]) {
    const history = workspaceThreadHistory(held, {
      isListed: (thread) => isListedSettledThread(thread.source, frontier),
      unloadedCount,
    });
    expect(history.listed).toHaveLength(frontier === null ? 2 : 0);
    expect(history.remaining).toBe(frontier === null ? 0 : 2);
    expect(
      workspaceThreadListState({
        ...ready,
        listedCount: history.listed.length,
        remaining: history.remaining,
      }),
    ).toBe(frontier === null ? "populated" : "unloaded");
  }
});
