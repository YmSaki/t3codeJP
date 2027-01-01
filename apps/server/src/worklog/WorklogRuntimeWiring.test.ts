import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  WorklogEntryId,
  WorklogError,
  type AgentWorklogEntry,
  type WorklogChangeCursor,
} from "@t3tools/contracts/worklog";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import Migration110Worklog from "../persistence/Migrations/110_Worklog.ts";
import WorklogPeerSync from "../persistence/Migrations/206_WorklogPeerSync.ts";
import { WORKLOG_SYNC_PAGE_LIMIT } from "./worklogPeerSync.core.ts";
import * as WorklogRuntimeWiring from "./WorklogRuntimeWiring.ts";
import { WorklogService, layer as worklogServiceLayer } from "./WorklogService.ts";
import {
  layer as worklogStoreLayer,
  type StoredWorklogEntryInput,
  WorklogStore,
} from "./WorklogStore.ts";

const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });

function eventSinkLayer(input: {
  readonly streamDomainEvents: Stream.Stream<OrchestrationV2DomainEvent>;
  readonly replayGap?: boolean;
}) {
  return Layer.mock(EventSink.EventSinkV2)({
    latestSequence: () => Effect.succeed(42),
    stream: (cursor) => {
      return input.streamDomainEvents.pipe(
        Stream.concat(
          // These completions precede subscription; only replay from the saved cursor sees them.
          input.replayGap && cursor?.afterSequence === 42
            ? Stream.make(
                runUpdated("run-gap", "2026-11-22T09:20:00.000Z"),
                runUpdated("run-late", "2026-11-22T09:20:00.000Z"),
              )
            : Stream.empty,
        ),
        Stream.map((event) => ({ sequence: NonNegativeInt.make(43), commandId: null, event })),
      );
    },
  });
}

function runUpdated(
  runId: string,
  completedAt: string | null,
  type: "run.created" | "run.updated" = "run.updated",
  started = true,
): OrchestrationV2DomainEvent {
  const instanceId = ProviderInstanceId.make("codex");
  const requestedAt = DateTime.makeUnsafe("2026-11-22T08:00:00.000Z");
  return {
    id: EventId.make(`event-${runId}-${type}-${completedAt ?? (started ? "running" : "queued")}`),
    type,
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
      status: completedAt !== null ? "completed" : started ? "running" : "queued",
      requestedAt,
      startedAt: started ? requestedAt : null,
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

function peerEntry(id: string, startedAt: string, endedAt: string): AgentWorklogEntry {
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
    startedAt,
    endedAt,
    durationMs: NonNegativeInt.make(3_600_000),
    turnCount: PositiveInt.make(1),
    stats: zeroStats,
  };
}

describe("WorklogRuntimeWiring", () => {
  it.effect("retries a running record after its first write fails", () =>
    Effect.gen(function* () {
      let attempts = 0;
      yield* WorklogRuntimeWiring.runWorklogEventSubscription().pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(WorklogService)({
              reconcileRunningEntries: () => Effect.void,
              recordRuns: () =>
                Effect.suspend(() => {
                  attempts++;
                  return attempts === 1
                    ? Effect.fail(
                        new WorklogError({
                          reason: "queryFailed",
                          message: "Transient write failure",
                        }),
                      )
                    : Effect.succeed({
                        backfilledCount: 1,
                        entries: [
                          peerEntry(
                            "retry",
                            "2026-11-22T08:00:00.000Z",
                            "2026-11-22T08:00:00.000Z",
                          ),
                        ],
                      });
                }),
            }),
            eventSinkLayer({
              streamDomainEvents: Stream.make(
                runUpdated("run-retry", null),
                runUpdated("run-retry", null),
                runUpdated("run-retry", null),
              ),
            }),
          ),
        ),
      );
      assert.strictEqual(attempts, 2);
    }),
  );

  it.effect("records runs when created and when completed, matching backfill's entry", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* WorklogPeerSync;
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
           '2026-11-22T08:21:00.000Z', NULL, '{"startedAt":"2026-11-22T08:25:00.000Z"}'),
          ('run-queued', 'thread-live', 3, 'codex', NULL, 'queued',
           '2026-11-22T08:22:00.000Z', NULL, '{}')
      `;

      // Startup must discover an executing run even without a stored Worklog row.
      yield* WorklogRuntimeWiring.runWorklogEventSubscription({ environmentId: "env-local" }).pipe(
        Effect.provide(
          eventSinkLayer({
            streamDomainEvents: Stream.fromIterable([
              runUpdated("run-busy", null, "run.created", false),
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
        [`run-done|env-local|${20 * 60_000}`, "run-busy|env-local|300000"],
      );

      // Once it starts executing it is recorded as running, timed from its actual start.
      yield* WorklogRuntimeWiring.runWorklogEventSubscription({ environmentId: "env-local" }).pipe(
        Effect.provide(
          eventSinkLayer({
            streamDomainEvents: Stream.make(runUpdated("run-busy", null)),
          }),
        ),
      );
      assert.deepStrictEqual(
        (yield* store.queryEntries())
          .map((entry) => `${entry.runId}|${entry.status}|${entry.startedAt}`)
          .toSorted(),
        [
          "run-busy|running|2026-11-22T08:25:00.000Z",
          "run-done|completed|2026-11-22T08:00:00.000Z",
        ],
      );

      const service = yield* WorklogService;
      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET status = 'failed', completed_at = '2026-11-22T08:29:00.000Z',
            payload_json = '{"startedAt":null}'
        WHERE run_id = 'run-queued'
      `;
      const failedStart = yield* service.recordRuns([RunId.make("run-queued")], {
        environmentId: "env-local",
      });
      assert.deepStrictEqual(failedStart.entries, []);
      yield* service.createIcalFeed({
        name: "Live history",
        rawToken: "live-history",
        gapToleranceMinutes: 0,
      });
      const liveIdentity = (ics: string) => {
        const event = ics
          .replace(/\r\n[ \t]/g, "")
          .split("BEGIN:VEVENT\r\n")
          .find((event) => event.includes("DTEND:20261122T082000Z"))!;
        return {
          summary: event.match(/^SUMMARY:(.*)\r$/m)![1],
          uid: event.match(/^UID:(.*)\r$/m)![1],
        };
      };
      const before = liveIdentity((yield* service.renderIcalFeedByToken("live-history")).icsText);
      assert.strictEqual(before.uid, "wl-run-run-done@t3.codes");
      // A client backfill may name this environment differently; it must update, not collide.
      yield* service.backfillFromOrchestrationV2({ environmentId: "env-real" });
      const after = liveIdentity((yield* service.renderIcalFeedByToken("live-history")).icsText);
      assert.deepStrictEqual(after, before);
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

  it.effect("deleting a thread records only started runs and excludes cancelled queued runs", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES ('thread-delete', 'proj-1', 'Delete with queue', 'codex', 'agent', 'interactive',
          NULL, '2026-11-22T09:00:00.000Z', '2026-11-22T09:05:00.000Z', NULL, NULL, '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES
          ('run-started', 'thread-delete', 1, 'codex', NULL, 'running',
           '2026-11-22T09:00:00.000Z', NULL, '{"startedAt":"2026-11-22T09:05:00.000Z"}'),
          ('run-queued', 'thread-delete', 2, 'codex', NULL, 'queued',
           '2026-11-22T09:01:00.000Z', NULL, '{"startedAt":null}')
      `;
      yield* WorklogRuntimeWiring.runWorklogEventSubscription().pipe(
        Effect.provide(
          eventSinkLayer({
            streamDomainEvents: Stream.unwrap(
              Effect.gen(function* () {
                yield* sql`
                  UPDATE orchestration_v2_projection_threads
                  SET deleted_at = '2026-11-22T09:10:00.000Z', updated_at = '2026-11-22T09:10:00.000Z'
                  WHERE thread_id = 'thread-delete'
                `;
                yield* sql`
                  UPDATE orchestration_v2_projection_runs SET status = 'cancelled'
                  WHERE thread_id = 'thread-delete'
                `;
                return Stream.make({
                  id: EventId.make("deleted"),
                  type: "thread.deleted" as const,
                  threadId: ThreadId.make("thread-delete"),
                  occurredAt: DateTime.makeUnsafe("2026-11-22T09:10:00.000Z"),
                  payload: {
                    id: ThreadId.make("thread-delete"),
                    projectId: ProjectId.make("proj-1"),
                    title: TrimmedNonEmptyString.make("Delete with queue"),
                    createdBy: "user" as const,
                    creationSource: "web" as const,
                    providerInstanceId: ProviderInstanceId.make("codex"),
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-5-codex",
                    },
                    runtimeMode: "full-access" as const,
                    interactionMode: "default" as const,
                    branch: null,
                    worktreePath: null,
                    activeProviderThreadId: null,
                    lineage: {
                      rootThreadId: ThreadId.make("thread-delete"),
                      parentThreadId: null,
                      relationshipToParent: null,
                    },
                    forkedFrom: null,
                    createdAt: DateTime.makeUnsafe("2026-11-22T09:00:00.000Z"),
                    updatedAt: DateTime.makeUnsafe("2026-11-22T09:10:00.000Z"),
                    archivedAt: null,
                    settledOverride: null,
                    settledAt: null,
                    lastVisitedAt: null,
                    deletedAt: DateTime.makeUnsafe("2026-11-22T09:10:00.000Z"),
                  },
                });
              }).pipe(Effect.orDie),
            ),
          }),
        ),
      );
      const store = yield* WorklogStore;
      assert.deepStrictEqual(
        (yield* store.queryEntries()).map((entry) => ({
          runId: entry.runId,
          status: entry.status,
          startedAt: entry.startedAt,
          endedAt: entry.endedAt,
          durationMs: entry.durationMs,
        })),
        [
          {
            runId: RunId.make("run-started"),
            status: "cancelled",
            startedAt: "2026-11-22T09:05:00.000Z",
            endedAt: "2026-11-22T09:10:00.000Z",
            durationMs: 5 * 60_000,
          },
        ],
      );
    }).pipe(
      Effect.provide(
        worklogServiceLayer.pipe(
          Layer.provideMerge(worklogStoreLayer),
          Layer.provideMerge(sqliteLayer),
        ),
      ),
    ),
  );

  it.effect("replays runs completed between startup reconciliation and subscription", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES
          ('thread-deleted', 'proj-1', 'Deleted', 'codex', 'agent', 'interactive',
           NULL, '2026-11-22T09:00:00.000Z', '2026-11-22T09:10:00.000Z', NULL,
           '2026-11-22T09:10:00.000Z', '{}'),
          ('thread-finished', 'proj-1', 'Finished', 'codex', 'agent', 'interactive',
           NULL, '2026-11-22T09:00:00.000Z', '2026-11-22T09:30:00.000Z', NULL, NULL, '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES
          ('run-deleted', 'thread-deleted', 1, 'codex', NULL, 'running',
           '2026-11-22T09:00:00.000Z', NULL, '{"startedAt":"2026-11-22T09:00:00.000Z"}'),
          ('run-finished', 'thread-finished', 1, 'codex', NULL, 'completed',
           '2026-11-22T09:00:00.000Z', '2026-11-22T09:30:00.000Z', '{}'),
          ('run-late', 'thread-finished', 2, 'codex', NULL, 'running',
           '2026-11-22T09:00:00.000Z', NULL, '{"startedAt":"2026-11-22T09:00:00.000Z"}')
      `;
      const store = yield* WorklogStore;
      yield* store.upsertEntries(
        ["deleted", "finished", "purged"].map((id) => ({
          ...peerEntry(id, "2026-11-22T09:00:00.000Z", "2026-11-22T09:00:00.000Z"),
          id: `wl-run-run-${id}`,
          source: "t3_run" as const,
          sourceKey: `t3_run:run-${id}`,
          status: "running" as const,
        })),
      );

      yield* WorklogRuntimeWiring.runWorklogEventSubscription({ environmentId: "env-local" }).pipe(
        Effect.provide(
          eventSinkLayer({
            replayGap: true,
            // run-late completes after the startup reconcile but before the stream subscribes.
            streamDomainEvents: Stream.unwrap(
              Effect.gen(function* () {
                yield* sql`
                  INSERT INTO orchestration_v2_projection_runs (
                    run_id, thread_id, ordinal, provider, provider_thread_id, status,
                    requested_at, completed_at, payload_json
                  ) VALUES ('run-gap', 'thread-finished', 3, 'codex', NULL, 'completed',
                    '2026-11-22T09:00:00.000Z', '2026-11-22T09:20:00.000Z', '{"startedAt":"2026-11-22T09:00:00.000Z"}')
                `;
                yield* sql`
                UPDATE orchestration_v2_projection_runs
                SET status = 'completed', completed_at = '2026-11-22T09:20:00.000Z'
                WHERE run_id = 'run-late'
                `;
                return Stream.make(runUpdated("run-other", null, "run.created", false));
              }).pipe(Effect.orDie),
            ),
          }),
        ),
      );

      assert.strictEqual(
        (yield* store.queryEntries()).find((entry) => entry.runId === "run-gap")?.status,
        "completed",
      );
      assert.deepStrictEqual(
        (yield* store.queryEntries())
          .map((entry) => `${entry.runId}|${entry.status}|${entry.endedAt}`)
          .toSorted(),
        [
          "run-deleted|cancelled|2026-11-22T09:10:00.000Z",
          "run-finished|completed|2026-11-22T09:30:00.000Z",
          "run-gap|completed|2026-11-22T09:20:00.000Z",
          "run-late|completed|2026-11-22T09:20:00.000Z",
          "run-purged|cancelled|2026-11-22T09:00:00.000Z",
        ],
      );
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
    const originLayer = WorklogRuntimeWiring.layer().pipe(
      Layer.provide(
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-mac-self")),
        }),
      ),
      // Fresh, or the build reuses the test's memoized store and both sides share one database.
      Layer.provideMerge(Layer.fresh(worklogStoreLayer)),
      Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    );
    let linked = [
      { environmentId: envMac, label: "Mac" },
      { environmentId: envOld, label: "Old" },
    ];
    let failNextSecondPage = false;
    let repeatCursor = false;
    let listingFailed = false;
    let calls = 0;

    return Effect.gen(function* () {
      yield* Migration110Worklog;
      yield* WorklogPeerSync;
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
      yield* onOrigin(Migration110Worklog);

      const store = yield* WorklogStore;
      let stateBetweenPages: string | undefined;
      let oldPeerRejection: string | undefined;
      let callsThisSync = 0;
      const call: PeerMcpClient.PeerMcpClient["Service"]["call"] = (input) => {
        assert.strictEqual(input.tool, WorklogRuntimeWiring.WORKLOG_PEER_TOOL);
        calls++;
        if (input.environmentId === envOld) {
          if (oldPeerRejection !== undefined) {
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "invalid_request", message: oldPeerRejection }),
            );
          }
          // A peer from before the change feed ignores `changes` and answers a plain query.
          return Effect.succeed({
            entries: [peerEntry("old-1", "2026-12-06T09:00:00.000Z", "2026-12-06T10:00:00.000Z")],
          });
        }
        callsThisSync += 1;
        if (failNextSecondPage && callsThisSync === 2) {
          failNextSecondPage = false;
          return Effect.gen(function* () {
            const states = yield* store.listPeerSyncStates.pipe(Effect.orDie);
            stateBetweenPages = states.find((state) => state.environmentId === envMac)?.state;
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "connection dropped: private-peer-detail",
            });
          });
        }
        const changes = (
          input.arguments as { changes: { after?: WorklogChangeCursor; limit: number } }
        ).changes;
        if (repeatCursor && callsThisSync === 1) {
          return Effect.succeed({
            entries: Array.from({ length: changes.limit }, (_, index) =>
              peerEntry(`invalid-${index}`, "2026-12-06T09:00:00.000Z", "2026-12-06T10:00:00.000Z"),
            ),
            nextCursor: { ...changes.after },
          });
        }
        return onOrigin(
          Effect.flatMap(WorklogService, (service) =>
            service.listLocalChanges(changes.after ?? null, changes.limit),
          ),
        ).pipe(Effect.orDie);
      };
      const peerLayer = (disabled?: string) =>
        Layer.mergeAll(
          Layer.mock(PeerLinks.PeerLinks)({
            disabled,
            names: Effect.suspend(() =>
              listingFailed
                ? Effect.fail(
                    new PeerLinkError({ reason: "storage", message: "Link listing failed" }),
                  )
                : Effect.succeed(linked),
            ),
          }),
          Layer.mock(PeerMcpClient.PeerMcpClient)({ call }),
        );
      const attempts = new Map<EnvironmentId, number>();
      const tick = (disabled?: string) => {
        callsThisSync = 0;
        return WorklogRuntimeWiring.runWorklogPeerSyncTick(attempts).pipe(
          Effect.provide(peerLayer(disabled)),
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
      for (let index = 0; index <= WORKLOG_SYNC_PAGE_LIMIT; index += 1) {
        yield* record(`run-${String(index).padStart(4, "0")}`, "2026-12-06T10:00:00.000Z");
      }
      failNextSecondPage = true;
      yield* tick();
      assert.strictEqual(stateBetweenPages, "pending");
      const afterDrop = yield* cached();
      assert.strictEqual(afterDrop.entries.length, WORKLOG_SYNC_PAGE_LIMIT);
      assert.deepStrictEqual(afterDrop.peerSync, ["env-mac|failed", "env-old|unsupported"]);
      const macState = store.listPeerSyncStates.pipe(
        Effect.map((states) => states.find((peer) => peer.environmentId === envMac)),
      );
      const storedFailure = yield* macState;
      assert.strictEqual(storedFailure?.lastSyncedAt, null);
      const reportedFailure = (yield* service.queryWorklog()).peerSync?.find(
        (p) => p.environmentId === envMac,
      );
      assert.isFalse(storedFailure?.error?.includes("private-peer-detail"));
      assert.isFalse(reportedFailure?.error?.includes("private-peer-detail"));

      // The retry finishes the copy and picks up the update; rereading the window adds no copies.
      yield* TestClock.adjust(Duration.seconds(1));
      yield* record("run-0000", "2026-12-06T11:00:00.000Z");
      yield* tick();
      assert.deepStrictEqual(yield* cached(), afterDrop);
      oldPeerRejection =
        "Invalid parameters for tool 'worklog_query_local': Unknown argument \"changes\". Accepted arguments: filter.";
      yield* TestClock.adjust(Duration.seconds(299));
      yield* tick();
      const resumed = yield* cached();
      assert.isString((yield* macState)?.lastSyncedAt);
      assert.strictEqual(resumed.entries.length, WORKLOG_SYNC_PAGE_LIMIT + 1);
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

      listingFailed = true;
      assert.strictEqual((yield* Effect.flip(tick()))._tag, "PeerLinkError");
      assert.deepStrictEqual(yield* cached(), resumed);
      listingFailed = false;

      oldPeerRejection = "Tool 'worklog_query_local' not found";
      // A full lookback page can advance past the request while still behind the saved cursor.
      yield* TestClock.adjust(Duration.minutes(5));
      yield* tick();
      assert.strictEqual(callsThisSync, 2);
      assert.deepStrictEqual(yield* cached(), resumed);

      oldPeerRejection = "Invalid parameters for tool 'worklog_query_local': Invalid cursor.";
      yield* TestClock.adjust(Duration.minutes(5));
      yield* tick();
      assert.deepStrictEqual((yield* cached()).peerSync, ["env-mac|synced", "env-old|failed"]);
      oldPeerRejection = undefined;

      const beforeInvalidPage = yield* macState;
      repeatCursor = true;
      yield* TestClock.adjust(Duration.minutes(5));
      yield* tick();
      assert.strictEqual(callsThisSync, 1);
      assert.deepStrictEqual(yield* cached(), { ...resumed, peerSync: afterDrop.peerSync });
      const afterInvalidPage = yield* macState;
      assert.deepStrictEqual(afterInvalidPage?.cursor, beforeInvalidPage?.cursor);
      assert.strictEqual(afterInvalidPage?.lastSyncedAt, beforeInvalidPage?.lastSyncedAt);
      repeatCursor = false;

      // Unlinking drops the copy, even before the next sync is due.
      const previousLinks = linked;
      linked = [];
      yield* tick();
      assert.deepStrictEqual(yield* cached(), { entries: [], peerSync: [] });
      linked = previousLinks;
      yield* tick();
      assert.deepStrictEqual(yield* cached(), resumed);

      yield* TestClock.adjust(Duration.minutes(5));
      const beforeDisabled = calls;
      yield* tick("Disabled by policy");
      assert.strictEqual(calls, beforeDisabled);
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

  it.effect.each([
    "query",
    "subscription",
    "subscription with local",
    "subscription with backfilled peer environment",
    "merged subscription with backfilled peer environment",
    "raw query with backfilled peer environment",
    "merged query with backfilled peer environment",
  ] as const)("keeps distinct cached identities for %s", (operation) => {
    let linuxUnavailable = false;
    const call: PeerMcpClient.PeerMcpClient["Service"]["call"] = (input) => {
      assert.strictEqual(input.tool, WorklogRuntimeWiring.WORKLOG_PEER_TOOL);
      return input.environmentId !== "env-down" &&
        !(linuxUnavailable && input.environmentId === "env-linux")
        ? Effect.succeed({
            nextCursor: {
              updatedAt: "2026-11-22T10:00:00.000Z",
              id: WorklogEntryId.make("shared-1"),
            },
            entries: [
              {
                ...peerEntry("shared-1", "2026-11-22T09:00:00.000Z", "2026-11-22T10:00:00.000Z"),
                title: TrimmedNonEmptyString.make(input.environmentId),
              },
            ],
          })
        : Effect.fail(
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "peer unreachable",
            }),
          );
    };
    return Effect.gen(function* () {
      yield* Migration110Worklog;
      yield* WorklogPeerSync;
      const sync = () =>
        WorklogRuntimeWiring.runWorklogPeerSyncTick(new Map()).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(PeerLinks.PeerLinks)({
                disabled: undefined,
                names: Effect.succeed(
                  ["env-mac", "env-linux", "env-down", "env-filtered"].map((label) => ({
                    environmentId: EnvironmentId.make(label),
                    label,
                  })),
                ),
              }),
              Layer.mock(PeerMcpClient.PeerMcpClient)({ call }),
            ),
          ),
        );
      yield* sync();
      const service = yield* WorklogService;

      if (operation !== "query") {
        const hasLocal = operation !== "subscription";
        if (hasLocal) {
          const store = yield* WorklogStore;
          yield* store.upsertEntries([
            {
              ...peerEntry("shared-1", "2026-11-22T09:00:00.000Z", "2026-11-22T10:00:00.000Z"),
              environmentId: EnvironmentId.make(
                operation.includes("backfilled peer environment") ? "env-linux" : "env-local",
              ),
              sourceKey: "local",
              title: "Local run",
            },
          ]);
        }
        if (operation.includes("query")) {
          const queried = yield* service.queryWorklog({
            mode: operation.startsWith("raw") ? "raw" : "merged",
            filter: {
              environmentIds: [EnvironmentId.make("env-local"), EnvironmentId.make("env-linux")],
            },
          });
          assert.deepStrictEqual(
            queried.entries.map((entry) => String(entry.environmentId)).toSorted(),
            ["env-linux", "env-local"],
          );
          assert.strictEqual(queried.blocks.length, 2);
          assert.strictEqual(new Set(queried.blocks.map((block) => block.id)).size, 2);
          assert.strictEqual(
            new Set(
              queried.dailySummaries.flatMap((day) => day.slices.map((slice) => slice.sliceId)),
            ).size,
            2,
          );
          return;
        }
        yield* service.createIcalFeed({
          name: "Peers",
          rawToken: "peers",
          gapToleranceMinutes: operation.startsWith("merged") ? 5 : 0,
          filter: {
            environmentIds: [
              EnvironmentId.make("env-local"),
              EnvironmentId.make("env-mac"),
              EnvironmentId.make("env-linux"),
              EnvironmentId.make("env-down"),
            ],
          },
        });
        const identities = (ics: string) =>
          Object.fromEntries(
            ics
              .replace(/\r\n[ \t]/g, "")
              .split("BEGIN:VEVENT\r\n")
              .slice(1)
              .map((event) => [
                event.match(/^SUMMARY:(.*)\r$/m)![1],
                event.match(/^UID:(.*)\r$/m)![1],
              ]),
          );
        const initial = identities((yield* service.renderIcalFeedByToken("peers")).icsText);
        assert.strictEqual(Object.keys(initial).length, hasLocal ? 3 : 2);
        assert.strictEqual(new Set(Object.values(initial)).size, hasLocal ? 3 : 2);
        // Captured by running the actual WorklogService, grouping, and iCal generator
        // from 5a129039b31ca077724688ee9cb03f4607f39fa3 against this same saved
        // feed (token `peers`, filter, mode, local DB rows, and peer responses).
        // Base deduplicated by entry ID: it emitted ONE event, not all three.
        const baseOutputs: Record<string, Record<string, string>> = {
          subscription: { "[cl] env-mac": "shared-1@t3.codes" },
          "subscription with local": { "[cl] Local run": "shared-1@t3.codes" },
          "subscription with backfilled peer environment": {
            "[cl] env-linux": "shared-1@t3.codes",
          },
          "merged subscription with backfilled peer environment": {
            "[cl] env-linux": "shared-1@t3.codes",
          },
        };
        const baseOutput = baseOutputs[operation]!;
        for (const [summary, uid] of Object.entries(initial)) {
          const previousOwner = Object.entries(baseOutput).find(([, oldUid]) => oldUid === uid);
          if (previousOwner) assert.strictEqual(summary, previousOwner[0]);
        }
        for (const summary of ["[cl] env-linux", "[cl] env-mac"]) {
          assert.match(initial[summary]!, /@env\.t3\.codes$/);
        }
        if (hasLocal) {
          assert.match(
            initial["[cl] Local run"]!,
            operation.includes("backfilled peer environment")
              ? /@local\.t3\.codes$/
              : /^shared-1@t3\.codes$/,
          );
        }

        linuxUnavailable = true;
        yield* sync();
        const unavailable = identities((yield* service.renderIcalFeedByToken("peers")).icsText);
        assert.deepStrictEqual(unavailable, initial);
        linuxUnavailable = false;
        yield* sync();
        const recovered = identities((yield* service.renderIcalFeedByToken("peers")).icsText);
        assert.deepStrictEqual(recovered, initial);
        return;
      }

      const queried = yield* service.queryWorklog({
        filter: {
          since: "2026-11-22T00:00:00.000Z",
          environmentIds: [
            EnvironmentId.make("env-mac"),
            EnvironmentId.make("env-linux"),
            EnvironmentId.make("env-down"),
          ],
        },
      });

      assert.deepStrictEqual(
        queried.entries.map((entry) => [entry.id, entry.environmentId, entry.endedAt]).toSorted(),
        [
          ["shared-1", "env-linux", "2026-11-22T10:00:00.000Z"],
          ["shared-1", "env-mac", "2026-11-22T10:00:00.000Z"],
        ],
      );
    }).pipe(
      Effect.provide(
        worklogServiceLayer.pipe(
          Layer.provideMerge(worklogStoreLayer),
          Layer.provideMerge(sqliteLayer),
        ),
      ),
    );
  });
});
