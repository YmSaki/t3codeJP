import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  WorklogEntryId,
  type AgentWorklogEntry,
  type OrchestrationV2DomainEvent,
  type WorklogChangeCursor,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import Migration110Worklog from "../persistence/Migrations/110_Worklog.ts";
import * as WorklogRuntimeWiring from "./WorklogRuntimeWiring.ts";
import {
  make as makeWorklogService,
  WorklogService,
  layer as worklogServiceLayer,
} from "./WorklogService.ts";
import {
  layer as worklogStoreLayer,
  type StoredWorklogEntryInput,
  WorklogStore,
} from "./WorklogStore.ts";

const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });

function runUpdated(runId: string, completedAt: string | null): OrchestrationV2DomainEvent {
  const instanceId = ProviderInstanceId.make("codex");
  const requestedAt = DateTime.makeUnsafe("2026-11-22T08:00:00.000Z");
  return {
    id: EventId.make(`event-${runId}-${completedAt ?? "running"}`),
    type: "run.updated",
    threadId: ThreadId.make("thread-live"),
    occurredAt: requestedAt,
    payload: {
      id: RunId.make(runId),
      threadId: ThreadId.make("thread-live"),
      ordinal: PositiveInt.make(1),
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "gpt-5-codex" },
      providerThreadId: null,
      userMessageId: MessageId.make(`message-${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status: completedAt === null ? "running" : "completed",
      requestedAt,
      startedAt: requestedAt,
      completedAt: completedAt === null ? null : DateTime.makeUnsafe(completedAt),
      checkpointId: null,
      contextHandoffId: null,
    },
  };
}

const zeroStats = {
  changedFilesCount: NonNegativeInt.make(0),
  commandsCount: NonNegativeInt.make(0),
  inputTokens: NonNegativeInt.make(0),
  outputTokens: NonNegativeInt.make(0),
  cachedTokens: NonNegativeInt.make(0),
  estimatedCostUsd: 0,
};

function originEntry(runId: string, endedAt: string): StoredWorklogEntryInput {
  return {
    id: `wl-run-${runId}`,
    sourceKey: `t3_run:${runId}`,
    source: "t3_run",
    environmentId: EnvironmentId.make("env-local"),
    provider: ProviderDriverKind.make("claudeAgent"),
    projectId: ProjectId.make("proj-remote"),
    threadId: ThreadId.make(`thread-${runId}`),
    runId: RunId.make(runId),
    title: "Remote run",
    threadRole: "standard",
    status: "completed",
    startedAt: "2026-12-06T09:00:00.000Z",
    endedAt,
    stats: zeroStats,
  };
}

function originEntryContract(id: string): AgentWorklogEntry {
  return {
    id: WorklogEntryId.make(id),
    source: "t3_run",
    environmentId: EnvironmentId.make("env-local"),
    projectId: ProjectId.make("proj-remote"),
    threadId: ThreadId.make(`thread-${id}`),
    runId: RunId.make(`run-${id}`),
    threadRole: "standard",
    provider: ProviderDriverKind.make("claudeAgent"),
    title: TrimmedNonEmptyString.make("Remote run"),
    status: "completed",
    startedAt: "2026-12-06T09:00:00.000Z",
    endedAt: "2026-12-06T10:00:00.000Z",
    durationMs: NonNegativeInt.make(3_600_000),
    turnCount: PositiveInt.make(1),
    stats: zeroStats,
  };
}

describe("WorklogRuntimeWiring", () => {
  it.effect("records runs from live completion events, matching backfill's entry", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* Migration110Worklog;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          'thread-live', 'proj-1', 'Live worklog thread', 'codex', 'agent', 'interactive',
          NULL, '2026-11-22T08:00:00.000Z', '2026-11-22T08:30:00.000Z', NULL, NULL, '{}'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES
          ('run-done', 'thread-live', 1, 'codex', NULL, 'completed',
           '2026-11-22T08:00:00.000Z', '2026-11-22T08:20:00.000Z', '{}'),
          ('run-busy', 'thread-live', 2, 'codex', NULL, 'running',
           '2026-11-22T08:21:00.000Z', NULL, '{}')
      `;

      yield* WorklogRuntimeWiring.runWorklogEventSubscription({ environmentId: "env-hub" }).pipe(
        Effect.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromIterable([
              runUpdated("run-busy", null),
              runUpdated("run-done", "2026-11-22T08:20:00.000Z"),
              runUpdated("run-done", "2026-11-22T08:20:00.000Z"),
            ]),
          }),
        ),
      );

      const store = yield* WorklogStore;
      const live = yield* store.queryEntries();
      assert.deepStrictEqual(
        live.map((entry) => `${entry.runId}|${entry.environmentId}|${entry.durationMs}`),
        [`run-done|env-hub|${20 * 60_000}`],
      );

      const service = yield* WorklogService;
      // A client backfill may name this environment differently; it must update, not collide.
      yield* service.backfillFromOrchestrationV2({ environmentId: "env-real" });
      const afterBackfill = yield* store.queryEntries();
      assert.deepStrictEqual(afterBackfill.map((entry) => String(entry.runId)).toSorted(), [
        "run-busy",
        "run-done",
      ]);
    }).pipe(
      Effect.provide(
        worklogServiceLayer.pipe(
          Layer.provideMerge(worklogStoreLayer),
          Layer.provideMerge(sqliteLayer),
        ),
      ),
    ),
  );

  it.effect("caches linked environments' worklogs and keeps them in step with links", () => {
    const envMac = EnvironmentId.make("env-mac");
    const envOld = EnvironmentId.make("env-old");
    const originLayer = Layer.effect(
      WorklogService,
      makeWorklogService({ defaultEnvironmentId: "env-mac-self" }),
    ).pipe(
      // Fresh, or the build reuses the test's memoized store and both sides share one database.
      Layer.provideMerge(Layer.fresh(worklogStoreLayer)),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );
    let linked = [
      { environmentId: envMac, label: "Mac" },
      { environmentId: envOld, label: "Old" },
    ];
    let failNextSecondPage = false;

    return Effect.gen(function* () {
      yield* runMigrations();
      const origin = yield* Layer.build(originLayer);
      const onOrigin = <A, E>(
        effect: Effect.Effect<A, E, WorklogService | WorklogStore | SqlClient.SqlClient>,
      ) => effect.pipe(Effect.provideContext(origin));
      const record = (runId: string, endedAt: string) =>
        onOrigin(
          Effect.gen(function* () {
            yield* (yield* WorklogStore).upsertEntry(originEntry(runId, endedAt));
          }),
        );
      yield* onOrigin(runMigrations());

      let callsThisSync = 0;
      const call: PeerMcpClient.PeerMcpClient["Service"]["call"] = (input) => {
        assert.strictEqual(input.tool, WorklogRuntimeWiring.WORKLOG_PEER_TOOL);
        if (input.environmentId === envOld) {
          // A peer from before the change feed ignores `changes` and answers a plain query.
          return Effect.succeed({ entries: [originEntryContract("old-1")] });
        }
        callsThisSync += 1;
        if (failNextSecondPage && callsThisSync === 2) {
          failNextSecondPage = false;
          return Effect.die(new Error("connection dropped"));
        }
        const changes = (
          input.arguments as { changes: { after?: WorklogChangeCursor; limit: number } }
        ).changes;
        return onOrigin(
          Effect.flatMap(WorklogService, (service) =>
            service.listLocalChanges(changes.after ?? null, changes.limit),
          ),
        ).pipe(Effect.orDie);
      };
      const peerLayer = Layer.mergeAll(
        Layer.mock(PeerLinks.PeerLinks)({
          enabled: Effect.succeed(true),
          names: Effect.sync(() => linked),
        }),
        Layer.mock(PeerMcpClient.PeerMcpClient)({ call }),
      );
      const tick = (attempts: Map<EnvironmentId, number>) => {
        callsThisSync = 0;
        return WorklogRuntimeWiring.runWorklogPeerSyncTick(attempts).pipe(
          Effect.provide(peerLayer),
        );
      };
      const service = yield* WorklogService;
      const cached = () =>
        service.queryWorklog().pipe(
          Effect.map((result) => ({
            entries: result.entries.map(
              (entry) => `${entry.environmentId}|${entry.id}|${entry.status}`,
            ),
            peerSync: result.peerSync?.map((peer) => `${peer.environmentId}|${peer.state}`),
          })),
        );

      // More than one page, and the connection drops before the second page arrives.
      for (let index = 0; index <= WorklogRuntimeWiring.WORKLOG_SYNC_PAGE_LIMIT; index += 1) {
        yield* record(`run-${String(index).padStart(4, "0")}`, "2026-12-06T10:00:00.000Z");
      }
      failNextSecondPage = true;
      yield* tick(new Map());
      const afterDrop = yield* cached();
      assert.strictEqual(afterDrop.entries.length, WorklogRuntimeWiring.WORKLOG_SYNC_PAGE_LIMIT);
      assert.deepStrictEqual(afterDrop.peerSync, ["env-mac|failed", "env-old|unsupported"]);

      // The retry finishes the copy and picks up the update; rereading the window adds no copies.
      yield* TestClock.adjust(Duration.seconds(1));
      yield* record("run-0000", "2026-12-06T11:00:00.000Z");
      yield* tick(new Map());
      const resumed = yield* cached();
      assert.strictEqual(resumed.entries.length, WorklogRuntimeWiring.WORKLOG_SYNC_PAGE_LIMIT + 1);
      assert.include(resumed.entries, "env-mac|wl-run-run-0000|completed");
      assert.notInclude(resumed.entries.join(","), "env-mac-self");
      assert.notInclude(resumed.entries.join(","), "old-1");
      assert.deepStrictEqual(resumed.peerSync, ["env-mac|synced", "env-old|unsupported"]);
      const updated = yield* service.queryWorklog({
        filter: { since: "2026-12-06T10:30:00.000Z" },
      });
      assert.deepStrictEqual(
        updated.entries.map((entry) => entry.id),
        [WorklogEntryId.make("wl-run-run-0000")],
      );

      // Unlinking drops the copy.
      linked = [];
      yield* tick(new Map());
      assert.deepStrictEqual(yield* cached(), { entries: [], peerSync: [] });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        worklogServiceLayer.pipe(
          Layer.provideMerge(worklogStoreLayer),
          Layer.provideMerge(sqliteLayer),
        ),
      ),
    );
  });
});
