import { minuteTick } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PmBoardWorkerSummary } from "@t3tools/contracts/pm";
import { describe, expect, it, vi } from "vite-plus/test";

import { getNowMinuteMs } from "./hooks/useNowMinute";
import {
  buildPmPendingInbox,
  classifyPmWorkerBucket,
  formatPmWorkerElapsed,
  groupPmWorkers,
  resolvePmDraftSession,
  resolvePmRecordCopySource,
} from "./pmBoard.logic.ts";

const envId = EnvironmentId.make("env-1");
const projId = ProjectId.make("proj-1");

const worker = (
  id: string,
  status: PmBoardWorkerSummary["status"],
  startedAt: string | null = "2026-11-22T10:00:00.000Z",
): PmBoardWorkerSummary => ({
  threadId: ThreadId.make(id),
  environmentId: envId,
  projectId: projId,
  title: `Task ${id}`,
  status,
  targetRepoRole: "frontend",
  providerInstanceId: null,
  turnCount: 1,
  lastMessagePreview: null,
  startedAt,
  updatedAt: "2026-11-22T10:05:00.000Z",
});

const policy = {
  maxConcurrentWorkers: 4,
  requireWorktreeIsolation: true,
  allowNestedDelegation: false,
  allowedTargets: [],
  maxDelegatedTurns: 32,
  directEditSuppressedProviders: [],
};
const draftRecord = scopeThreadRef(envId, ThreadId.make("draft-thread"));

describe("resolvePmDraftSession", () => {
  it.each([
    ["a PM record", { role: "pm", metaProjectId: "meta-1", policy }, "meta-1"],
    ["a PM record with no workspace", { role: "pm", metaProjectId: null, policy }, null],
    ["a standard record", { role: "standard", metaProjectId: "meta-1", policy }, undefined],
    ["a worker record", { role: "worker", metaProjectId: "meta-1", policy }, undefined],
    ["a board not read yet", undefined, undefined],
  ] as const)("%s", (_name, board, metaProjectId) => {
    expect(resolvePmDraftSession({ record: draftRecord, board })).toEqual(
      metaProjectId === undefined ? null : { record: draftRecord, metaProjectId, policy },
    );
  });
});

describe("resolvePmRecordCopySource", () => {
  it.each([
    ["the record's own thread", draftRecord, draftRecord, true],
    ["a draft without a PM record", null, scopeThreadRef(envId, ThreadId.make("other")), false],
    [
      "the same thread on another machine",
      draftRecord,
      scopeThreadRef(EnvironmentId.make("env-2"), draftRecord.threadId),
      false,
    ],
    [
      "a new thread id after a failed send",
      draftRecord,
      scopeThreadRef(envId, ThreadId.make("restored")),
      false,
    ],
  ] as const)("%s", (_name, record, target, sameThread) => {
    expect(resolvePmRecordCopySource(record, target)).toBe(
      record === null || sameThread ? null : record,
    );
  });
});

describe("classifyPmWorkerBucket and groupPmWorkers", () => {
  it("groups workers into running, waiting, completed, and failed buckets", () => {
    expect(classifyPmWorkerBucket("queued")).toBe("running");
    expect(classifyPmWorkerBucket("waiting_approval")).toBe("waiting");
    expect(classifyPmWorkerBucket("completed")).toBe("completed");
    expect(classifyPmWorkerBucket("interrupted")).toBe("failed");

    const grouped = groupPmWorkers([
      worker("a", "running"),
      worker("b", "waiting_input"),
      worker("c", "completed"),
      worker("d", "cancelled"),
    ]);
    expect(grouped.running.map((item) => item.threadId)).toEqual(["a"]);
    expect(grouped.waiting.map((item) => item.threadId)).toEqual(["b"]);
    expect(grouped.completed.map((item) => item.threadId)).toEqual(["c"]);
    expect(grouped.failed.map((item) => item.threadId)).toEqual(["d"]);
  });
});

describe("formatPmWorkerElapsed", () => {
  it("formats deterministic elapsed durations without wall-clock access", () => {
    const baseMs = Date.parse("2026-11-22T10:00:00.000Z");
    expect(formatPmWorkerElapsed(null, baseMs)).toBeNull();
    expect(formatPmWorkerElapsed("invalid", baseMs)).toBeNull();
    expect(formatPmWorkerElapsed("2026-11-22T10:00:00.000Z", baseMs + 42_000)).toBe("42s");
    expect(formatPmWorkerElapsed("2026-11-22T10:00:00.000Z", baseMs + 195_000)).toBe("3m 15s");
    expect(formatPmWorkerElapsed("2026-11-22T10:00:00.000Z", baseMs + 5_400_000)).toBe("1h 30m");
  });

  it("keeps worker elapsed time when the client is in Japan", () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    try {
      using _minute = vi.spyOn(minuteTick, "getSnapshot").mockReturnValue("2026-12-03T13:42");
      expect(formatPmWorkerElapsed("2026-12-03T13:40:30Z", getNowMinuteMs())).toBe("1m 30s");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("buildPmPendingInbox", () => {
  it("does not send a question to a worker picked by an ambiguous thread id", () => {
    const local = worker("child", "waiting_input");
    const remote = { ...local, environmentId: EnvironmentId.make("env-2") };
    const question = {
      workerThreadId: local.threadId,
      title: local.title,
      status: "waiting_input",
      questions: ["Which branch?"],
    } as const;
    expect(buildPmPendingInbox([local, remote], [question])[0]?.worker).toBeNull();
    expect(buildPmPendingInbox([remote], [question])[0]?.worker).toEqual(remote);
  });

  it("prioritizes waiting_approval over waiting_input and merges workers missing question text", () => {
    const wInput = worker("w-input", "waiting_input");
    const wApproval = worker("w-approval", "waiting_approval");
    const wSilentApproval = worker("w-silent", "waiting_approval");

    const inbox = buildPmPendingInbox(
      [wInput, wApproval, wSilentApproval],
      [
        {
          workerThreadId: wInput.threadId,
          title: wInput.title,
          status: "waiting_input",
          questions: ["Which port?"],
        },
        {
          workerThreadId: wApproval.threadId,
          title: wApproval.title,
          status: "waiting_approval",
          questions: ["Run migration?"],
        },
      ],
    );

    expect(inbox.map((item) => [item.workerThreadId, item.priority])).toEqual([
      ["w-approval", 0],
      ["w-silent", 0],
      ["w-input", 1],
    ]);
    expect(inbox[0]?.questions).toEqual(["Run migration?"]);
    expect(inbox[1]?.questions).toEqual([]);
  });
});
