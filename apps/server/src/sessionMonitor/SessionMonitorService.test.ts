import { assert, describe, it } from "@effect/vitest";
import { MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2RunStatus,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import type { SessionMonitorClassificationResult } from "@t3tools/provider-core/server/textGeneration";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import Migration0116 from "../persistence/Migrations/116_SessionMonitors.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as SessionMonitorService from "./SessionMonitorService.ts";
import * as SessionMonitorStore from "./SessionMonitorStore.ts";

type Observations = SessionMonitorClassificationResult["observations"];

const threadId = ThreadId.make("thread:main");
const projectId = ProjectId.make("project:app");
const HEAD = "4a598fab18";

const message = (
  id: string,
  at: string,
  role: "user" | "assistant",
  text: string,
): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(id),
  threadId,
  runId: null,
  nodeId: null,
  role,
  text,
  attachments: [],
  streaming: false,
  createdAt: DateTime.makeUnsafe(at),
  updatedAt: DateTime.makeUnsafe(at),
  createdBy: role === "user" ? "user" : "agent",
  creationSource: "web",
});

const makeHarness = (options: {
  readonly failFirstDelivery?: boolean;
  /** When set, classification signals `started` and waits for `release`. */
  readonly gate?: {
    readonly started: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  };
}) => {
  const messages: Array<OrchestrationV2ConversationMessage> = [
    message(
      "m-concern",
      "2026-12-01T10:00:00.000Z",
      "assistant",
      `Review of acme/app#182 at ${HEAD}: blocking concern, the migration drops data.`,
    ),
  ];
  const classified: Array<ReadonlyArray<string>> = [];
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const state = { runStatus: "running" as OrchestrationV2RunStatus, steerable: true };
  let deliveries = 0;

  const layer = SessionMonitorService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        SessionMonitorStore.layer,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          findThread: () =>
            Effect.succeed({
              id: threadId,
              projectId,
              deletedAt: null,
              worktreePath: null,
              pullRequests: [],
            } as unknown as OrchestrationV2AppThread),
          getThreadRecords: () =>
            Effect.sync(() => ({
              messages: [...messages],
              turnItems: [],
              subagents: [],
              runs: [{ status: state.runStatus }],
            })) as never,
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({ get: () => Effect.succeedNone }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          dispatch: (command) =>
            Effect.suspend(() => {
              deliveries += 1;
              if (options.failFirstDelivery && deliveries === 1) return Effect.die("offline");
              if (!state.steerable) {
                return Effect.fail(
                  new Orchestrator.OrchestratorNoticeNotSteerableError({
                    commandId: command.commandId,
                    threadId,
                  }),
                );
              }
              dispatched.push(command);
              return Effect.succeed({ sequence: dispatched.length, storedEvents: [] });
            }),
          streamDomainEvents: Stream.empty,
        }),
        Layer.mock(TextGeneration.TextGeneration)({
          classifySessionMonitorRecords: ({ records }) =>
            (options.gate === undefined
              ? Effect.void
              : Deferred.succeed(options.gate.started, undefined).pipe(
                  Effect.andThen(Deferred.await(options.gate.release)),
                )
            ).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  classified.push(records.map((record) => record.id));
                  return {
                    observations: records.flatMap((record): Observations => {
                      if (record.id === "message:m-concern") {
                        return [
                          {
                            record: record.id,
                            kind: "concern",
                            targets: [
                              { type: "pull_request", repository: "acme/app", number: 182 },
                            ],
                            headSha: HEAD,
                          },
                        ];
                      }
                      if (record.id !== "message:m-review") return [];
                      return [
                        {
                          record: record.id,
                          kind: "review_launch",
                          targets: [{ type: "pull_request", repository: null, number: 182 }],
                          headSha: null,
                        },
                      ];
                    }),
                  };
                }),
              ),
            ),
        }),
        Layer.mock(PullRequestService.PullRequestService)({
          pollsChecks: () => false,
          summary: () => Effect.succeed({ headSha: HEAD } as never),
        }),
        ServerSettings.layerTest(),
      ),
    ),
    Layer.provideMerge(SessionMonitorStore.layer),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

  const addReview = () =>
    messages.push(
      message(
        "m-review",
        "2026-12-01T10:05:00.000Z",
        "user",
        "Start another review of PR 182 now.",
      ),
    );

  return { layer, classified, dispatched, addReview, state };
};

describe("SessionMonitorService", () => {
  it.effect("classifies each record once and delivers a finding to the thread exactly once", () => {
    const harness = makeHarness({ failFirstDelivery: false });
    return Effect.gen(function* () {
      yield* Migration0116;
      const monitor = yield* SessionMonitorService.SessionMonitorService;
      const store = yield* SessionMonitorStore.SessionMonitorStore;

      yield* monitor.set({ threadId, active: true });
      yield* monitor.drain;
      assert.deepStrictEqual(harness.classified, [["message:m-concern"]]);
      assert.deepStrictEqual((yield* store.get(threadId))?.findings, []);

      harness.addReview();
      yield* monitor.evaluate(threadId);
      yield* monitor.evaluate(threadId);

      assert.deepStrictEqual(harness.classified, [["message:m-concern"], ["message:m-review"]]);
      const key = `review_at_concern_head:pull_request:acme/app#182:${HEAD}`;
      const record = yield* store.get(threadId);
      assert.deepStrictEqual(
        record?.findings.map((finding) => [finding.key, finding.status, finding.verification]),
        [[key, "open", "verified"]],
      );
      assert.deepStrictEqual(record?.deliveredKeys, [key]);
      assert.strictEqual(harness.dispatched.length, 1);
      const command = harness.dispatched[0];
      assert(command?.type === "message.dispatch");
      assert.strictEqual(command.commandId, `server:session-monitor:${threadId}:${key}`);
      assert.deepStrictEqual(command.notification?.source, {
        kind: "session_monitor",
        findingKey: key,
      });
      assert.deepStrictEqual(command.dispatchMode, { type: "queue_after_active" });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("sends an undelivered finding again on the next evaluation", () => {
    const harness = makeHarness({ failFirstDelivery: true });
    return Effect.gen(function* () {
      yield* Migration0116;
      const monitor = yield* SessionMonitorService.SessionMonitorService;
      const store = yield* SessionMonitorStore.SessionMonitorStore;

      harness.addReview();
      yield* monitor.set({ threadId, active: true });
      yield* monitor.drain;
      assert.strictEqual(harness.dispatched.length, 0);
      assert.deepStrictEqual((yield* store.get(threadId))?.deliveredKeys, []);

      yield* monitor.evaluate(threadId);
      assert.strictEqual(harness.dispatched.length, 1);
      assert.strictEqual(harness.classified.length, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("holds a finding while the thread is idle and delivers it once a run is active", () => {
    const harness = makeHarness({});
    return Effect.gen(function* () {
      yield* Migration0116;
      const monitor = yield* SessionMonitorService.SessionMonitorService;
      const store = yield* SessionMonitorStore.SessionMonitorStore;

      harness.state.runStatus = "completed";
      harness.addReview();
      yield* monitor.set({ threadId, active: true });
      yield* monitor.drain;
      assert.strictEqual((yield* store.get(threadId))?.findings.length, 1);
      assert.strictEqual(harness.dispatched.length, 0);

      // A run whose turn cannot take the note refuses it; the finding stays owed.
      harness.state.runStatus = "running";
      harness.state.steerable = false;
      yield* monitor.evaluate(threadId);
      assert.strictEqual(harness.dispatched.length, 0);
      assert.deepStrictEqual((yield* store.get(threadId))?.deliveredKeys, []);

      harness.state.steerable = true;
      yield* monitor.evaluate(threadId);
      assert.strictEqual(harness.dispatched.length, 1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("an evaluation that finishes after a stop neither restores nor delivers", () =>
    Effect.gen(function* () {
      const gate = {
        started: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const harness = makeHarness({ gate });
      harness.addReview();
      yield* Effect.gen(function* () {
        yield* Migration0116;
        const monitor = yield* SessionMonitorService.SessionMonitorService;
        const store = yield* SessionMonitorStore.SessionMonitorStore;

        yield* monitor.set({ threadId, active: true });
        yield* Deferred.await(gate.started);
        yield* monitor.set({ threadId, active: false });
        yield* Deferred.succeed(gate.release, undefined);
        yield* monitor.drain;

        assert.strictEqual(yield* store.get(threadId), null);
        assert.strictEqual(harness.dispatched.length, 0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("stopping removes the monitor and reports no monitor", () => {
    const harness = makeHarness({ failFirstDelivery: false });
    return Effect.gen(function* () {
      yield* Migration0116;
      const monitor = yield* SessionMonitorService.SessionMonitorService;
      const store = yield* SessionMonitorStore.SessionMonitorStore;

      yield* monitor.set({ threadId, active: true });
      yield* monitor.drain;
      const stopped = yield* monitor.set({ threadId, active: false });
      assert.deepStrictEqual(stopped, { threadId, monitor: null });
      assert.strictEqual(yield* store.get(threadId), null);
      assert.deepStrictEqual(yield* store.listThreadIds, []);
    }).pipe(Effect.provide(harness.layer));
  });
});
