import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  NodeId,
  EventId,
  RuntimeRequestId,
  RunId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  type PmSaveWorkPlanInput,
  PmWorkPlanError,
  PmDispatchError,
  type PmWorkerPolicy,
  type WorkerContextBrief,
} from "@t3tools/contracts/pm";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { runPmWorkerStatusSync } from "./PmRuntimeWiring.ts";
import * as SqlClient from "effect/sql/SqlClient";

import type { DirectAppOwnedTaskSummary } from "../orchestration-v2/ProjectionStore.ts";
import migrate207 from "../persistence/Migrations/207_PmWorkPlans.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import migrate107 from "../persistence/Migrations/107_PmOrchestration.ts";
import migrate112 from "../persistence/Migrations/112_PmDispatchIdempotency.ts";
import * as PmService from "./PmService.ts";
import * as PmStore from "./PmStore.ts";
import { startPmWorkerStatusSync } from "./PmRuntimeWiring.ts";

const envLocal = EnvironmentId.make("env-local");
const projWeb = ProjectId.make("proj-web");
const projApi = ProjectId.make("proj-api");
const pmThreadId = ThreadId.make("thread-pm");
const standardThreadId = ThreadId.make("thread-std");
const otherPmThreadId = ThreadId.make("thread-pm-other");
const codexDriver = ProviderDriverKind.make("codex");

const brief: WorkerContextBrief = {
  objective: "Build the PM status drawer",
  background: "Shows running workers and pending questions.",
  constraints: ["Do not alter server persistence"],
  relatedFiles: [{ path: "apps/web/src/pm/StatusDrawer.tsx" }],
  completionCriteria: ["Drawer lists active workers"],
  verificationCommands: ["vp test run apps/web/src/pm/StatusDrawer.test.tsx"],
};

const policy: PmWorkerPolicy = {
  maxConcurrentWorkers: 2,
  requireWorktreeIsolation: true,
  allowNestedDelegation: false,
  allowedTargets: [],
  maxDelegatedTurns: 10,
  directEditSuppressedProviders: [codexDriver],
};

const members = [
  { environmentId: envLocal, projectId: projWeb, role: "frontend", name: "t3-web" },
  { environmentId: envLocal, projectId: projApi, role: "backend", name: "t3-api" },
];

const makeTestLayer = (options?: PmService.PmServiceOptions, filename = ":memory:") => {
  const sqliteLayer = NodeSqliteClient.layer({ filename });
  const storeLayer = PmStore.layer.pipe(Layer.provideMerge(sqliteLayer));
  return PmService.makeLayer(options).pipe(Layer.provideMerge(storeLayer));
};

it.layer(
  makeTestLayer({
    resolveMetaProject: (id) =>
      Effect.succeed({
        id,
        name: "T3 Monorepo",
        handbookMarkdown: "Verify with vp test run.",
        members,
      }),
  }),
)("PmService", (it) => {
  it.effect.each([
    { scenario: "completed-running", launchStatus: "running", terminalStatus: "completed" },
    { scenario: "completed-omitted", launchStatus: undefined, terminalStatus: "completed" },
    { scenario: "failed-held-queue", launchStatus: "running", terminalStatus: "failed" },
    { scenario: "cancelled-before-start", launchStatus: "running", terminalStatus: "cancelled" },
    {
      scenario: "older-held-queue-before-cancel",
      launchStatus: "running",
      terminalStatus: "cancelled",
    },
    {
      scenario: "older-held-queue-before-cancel-withdrawn",
      launchStatus: "running",
      terminalStatus: "cancelled",
    },
    {
      scenario: "cancelled-before-start-held-queue",
      launchStatus: "running",
      terminalStatus: "cancelled",
    },
    {
      scenario: "completed-then-unstarted-cancel",
      launchStatus: "running",
      terminalStatus: "completed",
    },
    {
      scenario: "newer-running-old-terminal",
      launchStatus: "running",
      terminalStatus: "completed",
    },
  ] as const)(
    "reconciles worker progress observed before registration: $scenario",
    ({ scenario, launchStatus, terminalStatus }) =>
      Effect.gen(function* () {
        yield* migrate107;
        yield* migrate112;
        const service = yield* PmService.make();
        const pmThreadId = ThreadId.make(`pm-finished-before-registration-${scenario}`);
        const worker = ThreadId.make(`worker-finished-before-registration-${scenario}`);
        const runId = RunId.make("run-finished-before-registration");
        const summary = "Finished before registration.";
        const laterRunId = RunId.make("run-later");
        const unstarted = terminalStatus === "cancelled";
        const olderHeld = scenario.startsWith("older-held-queue-before-cancel");
        const held = scenario === "cancelled-before-start-held-queue" || olderHeld;
        const olderRunId = RunId.make("run-older");
        const hasQuestions =
          scenario === "failed-held-queue" || scenario === "newer-running-old-terminal";
        const runs: Array<
          Pick<
            OrchestrationV2Run,
            "id" | "ordinal" | "status" | "startedAt" | "completedAt" | "queueHeld"
          >
        > = [
          {
            id: runId,
            ordinal: olderHeld ? 2 : 1,
            status: terminalStatus,
            startedAt: unstarted ? null : DateTime.makeUnsafe(0),
            completedAt: DateTime.makeUnsafe(1),
          },
        ];
        if (hasQuestions) {
          runs.push({
            id: olderRunId,
            ordinal: 0,
            status: "completed",
            startedAt: DateTime.makeUnsafe(0),
            completedAt: DateTime.makeUnsafe(0),
          });
        }
        if (scenario === "failed-held-queue" || held) {
          runs.push({
            id: laterRunId,
            ordinal: olderHeld ? 1 : 2,
            status: "queued",
            queueHeld: true,
            startedAt: null,
            completedAt: null,
          });
        }
        if (scenario === "completed-then-unstarted-cancel") {
          runs.push({
            id: laterRunId,
            ordinal: 2,
            status: "cancelled",
            startedAt: null,
            completedAt: DateTime.makeUnsafe(2),
          });
        }
        const turnItems = [
          ...(unstarted ? [] : [{ type: "assistant_message", runId, text: summary }]),
          ...(hasQuestions
            ? [runId, olderRunId].map((id, index) => ({
                type: "user_input_request",
                runId: id,
                status: "pending",
                responseMode: "message",
                questions: [{ question: index === 0 ? "Which database?" : "Which region?" }],
              }))
            : []),
        ];
        const event = {
          type: "run.updated",
          threadId: worker,
          payload: { id: runId, status: terminalStatus },
        } as OrchestrationV2DomainEvent;
        const reads: Array<string> = [];
        const layers = Layer.mergeAll(
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(envLocal),
            getDescriptor: Effect.die("unused"),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadRecords: ((
              ...[_id, kinds, filter]: Parameters<
                ThreadManagement.ThreadManagementServiceShape["getThreadRecords"]
              >
            ) =>
              Effect.sync(() => {
                reads.push(kinds.includes("runs") ? "run" : "questions");
                const ordered = runs.toSorted((left, right) => left.ordinal - right.ordinal);
                const latest =
                  filter?.latestRunLimit === undefined ? [] : ordered.slice(-filter.latestRunLimit);
                const executed = filter?.includeLatestExecutedRun
                  ? latestExecutedRun(runs as unknown as ReadonlyArray<OrchestrationV2Run>)
                  : null;
                return {
                  runs: ordered.filter(
                    (run) =>
                      (filter?.runIds === undefined || filter.runIds.includes(run.id)) &&
                      ((filter?.runStatuses === undefined &&
                        filter?.latestRunLimit === undefined) ||
                        filter?.runStatuses?.includes(run.status) ||
                        latest.includes(run) ||
                        executed?.id === run.id),
                  ),
                  turnItems: turnItems.filter(
                    (item) =>
                      (filter?.turnItemRunIds === undefined ||
                        filter.turnItemRunIds.includes(item.runId)) &&
                      (filter?.turnItemTypes === undefined ||
                        new Set<string>(filter.turnItemTypes).has(item.type)),
                  ),
                };
              })) as unknown as ThreadManagement.ThreadManagementServiceShape["getThreadRecords"],
          }),
        );
        const sync = (
          events: Stream.Stream<OrchestrationV2DomainEvent>,
          registrations: typeof service.workerRegistrations,
        ) =>
          runPmWorkerStatusSync().pipe(
            Effect.provide(
              Layer.mergeAll(
                layers,
                Layer.mock(Orchestrator.OrchestratorV2)({
                  streamDomainEvents: events,
                  getThreadShell: () => Effect.succeed(null),
                }),
                Layer.succeed(PmService.PmService, {
                  ...service,
                  workerRegistrations: registrations,
                }),
              ),
            ),
          );
        yield* service.setThreadRole({
          threadId: pmThreadId,
          role: "pm",
          policy: { ...policy, maxConcurrentWorkers: 1 },
        });
        yield* service.dispatchBatch(
          {
            pmThreadId,
            items: [{ clientKey: "fe", title: "Frontend", targetRepoRole: "frontend", brief }],
          },
          {
            members,
            launchWorker: (request) =>
              Effect.gen(function* () {
                yield* request.initializeWorker!(worker);
                yield* sync(Stream.make(event), Stream.empty);
                expect(reads).toContain("run");
                expect((yield* service.getBoardSnapshot(pmThreadId)).workers).toEqual([]);
                if (scenario === "newer-running-old-terminal") {
                  runs.push({
                    id: laterRunId,
                    ordinal: 2,
                    status: "running",
                    startedAt: DateTime.makeUnsafe(2),
                    completedAt: null,
                  });
                }
                return {
                  workerThreadId: worker,
                  ...(launchStatus === undefined ? {} : { status: launchStatus }),
                };
              }).pipe(Effect.orDie),
          },
        );
        yield* sync(Stream.empty, service.workerRegistrations.pipe(Stream.take(1)));
        const expectedStatus =
          scenario === "newer-running-old-terminal" || held ? "running" : terminalStatus;
        const questions = hasQuestions ? ["Which database?", "Which region?"] : [];
        const registeredBoard = yield* service.getBoardSnapshot(pmThreadId);
        expect(registeredBoard.workers[0]?.status).toBe(expectedStatus);
        if (scenario === "newer-running-old-terminal") {
          yield* service.recordWorkerUpdate({
            workerThreadId: worker,
            summary: "Current run progress.",
          });
          yield* sync(Stream.make(event), Stream.empty);
        }
        if (unstarted || scenario === "completed-then-unstarted-cancel") {
          yield* sync(
            Stream.make({
              ...event,
              payload: {
                id: scenario === "completed-then-unstarted-cancel" ? laterRunId : runId,
                status: "cancelled",
              },
            } as OrchestrationV2DomainEvent),
            Stream.empty,
          );
        }
        const board = yield* service.getBoardSnapshot(pmThreadId);
        const expectedSummary =
          scenario === "newer-running-old-terminal"
            ? "Current run progress."
            : unstarted
              ? null
              : summary;
        expect(board.workers[0]).toMatchObject({
          status: expectedStatus,
          lastMessagePreview: hasQuestions
            ? `${expectedSummary} (Questions: ${questions.join("; ")})`
            : expectedSummary,
        });
        expect(board.pendingQuestions.flatMap((entry) => entry.questions)).toEqual(questions);
        expect(board.delegatedTurnCount).toBe(1);
        if (unstarted || scenario === "completed-then-unstarted-cancel") {
          const nextBatch = {
            pmThreadId,
            items: [{ clientKey: "next", title: "Next worker", targetRepoRole: "frontend", brief }],
          };
          const nextOptions = {
            members,
            launchWorker: () =>
              Effect.succeed({
                workerThreadId: ThreadId.make(`next-${worker}`),
                status: "running" as const,
              }),
          };
          const next = yield* service.dispatchBatch(nextBatch, nextOptions);
          expect(next.dispatched).toHaveLength(held ? 0 : 1);
          expect(next.rejected.map((item) => item.reason)).toEqual(
            held ? ["concurrency_limit"] : [],
          );
          if (held) {
            const queuedIndex = runs.findIndex((run) => run.id === laterRunId);
            let queued = runs[queuedIndex]!;
            if (scenario !== "older-held-queue-before-cancel-withdrawn") {
              queued = {
                ...queued,
                status: "running",
                queueHeld: false,
                startedAt: DateTime.makeUnsafe(2),
              };
              runs[queuedIndex] = queued;
              yield* sync(
                Stream.make({
                  ...event,
                  payload: { id: queued.id, status: "running" },
                } as OrchestrationV2DomainEvent),
                Stream.empty,
              );
              const resumedBoard = yield* service.getBoardSnapshot(pmThreadId);
              expect(resumedBoard.workers.map((entry) => entry.status)).toEqual(["running"]);
              const resumed = yield* service.dispatchBatch(nextBatch, nextOptions);
              expect(resumed.dispatched).toHaveLength(0);
              expect(resumed.rejected.map((item) => item.reason)).toEqual(["concurrency_limit"]);
            }
            queued = { ...queued, status: "cancelled", completedAt: DateTime.makeUnsafe(3) };
            runs[queuedIndex] = queued;
            yield* sync(
              Stream.make({
                ...event,
                payload: { id: queued.id, status: "cancelled" },
              } as OrchestrationV2DomainEvent),
              Stream.empty,
            );
            const releasedBoard = yield* service.getBoardSnapshot(pmThreadId);
            expect(releasedBoard.workers.map((entry) => entry.status)).toEqual(["cancelled"]);
            const released = yield* service.dispatchBatch(nextBatch, nextOptions);
            expect(released.dispatched).toHaveLength(1);
            expect(released.rejected).toEqual([]);
          }
        }
      }),
  );
  it.effect.each([false, true])(
    "resyncs requests committed before worker registration (concurrent update: %s)",
    (concurrent) =>
      Effect.gen(function* () {
        yield* migrate107;
        yield* migrate112;
        const service = yield* PmService.PmService;
        const pmThreadId = ThreadId.make(`pm-registration-${concurrent}`);
        const worker = ThreadId.make(`registration-worker-${concurrent}`);
        const beforeRegistration = yield* Deferred.make<void>();
        const shellRead = yield* Deferred.make<void>();
        const releaseShell = yield* Deferred.make<void>();
        const updates = yield* Queue.unbounded<string>();
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const at = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
        let pending: OrchestrationV2ThreadShell["pendingRuntimeRequest"] = {
          id: RuntimeRequestId.make("registration-approval"),
          kind: "dynamic_tool_call",
          createdAt: at,
        };
        let holdFirstRead = true;
        const event = {
          id: EventId.make("registration-request"),
          threadId: worker,
          occurredAt: at,
          type: "runtime-request.updated",
          payload: {},
        } as OrchestrationV2DomainEvent;
        yield* startPmWorkerStatusSync().pipe(
          Effect.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: () =>
                Effect.succeed({ runs: [{ status: "running" }], turnItems: [] } as never),
            }),
          ),
          Effect.provideService(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(envLocal),
            getDescriptor: Effect.die("unused"),
          }),
          Effect.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events),
              getThreadShell: () =>
                Effect.gen(function* () {
                  const shell = {
                    status: "running",
                    activityRunStatus: "running",
                    pendingRuntimeRequest: pending,
                  } as OrchestrationV2ThreadShell;
                  if (holdFirstRead) {
                    holdFirstRead = false;
                    yield* Deferred.succeed(shellRead, undefined);
                    yield* Deferred.await(releaseShell);
                  }
                  return shell;
                }),
            }),
          ),
          Effect.provideService(PmService.PmService, {
            ...service,
            getConfig: (id) =>
              service
                .getConfig(id)
                .pipe(
                  Effect.tap((config) =>
                    config.role === "standard"
                      ? Deferred.succeed(beforeRegistration, undefined)
                      : Effect.void,
                  ),
                ),
            recordWorkerUpdate: (input) =>
              service
                .recordWorkerUpdate(input)
                .pipe(Effect.tap((record) => Queue.offer(updates, record.status))),
          }),
        );
        yield* service.setThreadRole({ threadId: pmThreadId, role: "pm", policy });
        yield* service.dispatchBatch(
          {
            pmThreadId,
            items: [{ clientKey: "fe", title: "Frontend", targetRepoRole: "frontend", brief }],
          },
          {
            members,
            launchWorker: () =>
              Effect.gen(function* () {
                yield* Queue.offer(events, event);
                yield* Deferred.await(beforeRegistration);
                return { workerThreadId: worker };
              }),
          },
        );
        yield* Deferred.await(shellRead);
        if (concurrent) {
          // The next committed state arrives while registration reconciliation holds an older shell.
          pending = null;
          yield* Queue.offer(events, event);
        }
        yield* Deferred.succeed(releaseShell, undefined);
        expect(yield* Queue.take(updates)).toBe("waiting_approval");
        if (concurrent) expect(yield* Queue.take(updates)).toBe("running");
        expect((yield* service.getBoardSnapshot(pmThreadId)).workers[0]?.status).toBe(
          concurrent ? "running" : "waiting_approval",
        );
      }).pipe(Effect.scoped),
  );
  it.effect(
    "resumes a partially failed batch without launching or counting successful workers again",
    () =>
      Effect.gen(function* () {
        yield* migrate107;
        yield* migrate112;
        const service = yield* PmService.PmService;
        const retryPm = ThreadId.make("pm-retry");
        yield* service.setThreadRole({
          threadId: retryPm,
          role: "pm",
          metaProjectId: "meta-t3",
          policy: { ...policy, maxDelegatedTurns: 2 },
        });
        const batch = {
          commandId: CommandId.make("batch-retry"),
          pmThreadId: retryPm,
          items: [
            {
              clientKey: "fe",
              title: "Frontend",
              targetRepoRole: "frontend",
              model: "gpt-5-mini",
              brief,
            },
            { clientKey: "be", title: "Backend", targetRepoRole: "backend", brief },
          ],
        };
        const attempts: string[] = [];
        const models: Array<string | null> = [];
        let failBackend = true;
        const options: PmService.PmDispatchBatchOptions = {
          members,
          launchWorker: (request) =>
            Effect.suspend(() => {
              attempts.push(request.clientKey);
              models.push(request.model);
              if (request.clientKey === "be" && failBackend) {
                failBackend = false;
                return Effect.fail(new PmDispatchError({ clientKey: "be", cause: "unavailable" }));
              }
              return Effect.succeed({
                workerThreadId: ThreadId.make(`retry-worker-${attempts.length}`),
              });
            }),
        };

        expect(yield* service.dispatchBatch(batch, options).pipe(Effect.flip)).toBeInstanceOf(
          PmDispatchError,
        );
        expect(models).toEqual(["gpt-5-mini", null]);
        const partial = yield* service.getBoardSnapshot(retryPm);
        expect(partial.workers).toHaveLength(1);
        expect(partial.delegatedTurnCount).toBe(1);
        yield* service.recordWorkerUpdate({
          workerThreadId: ThreadId.make("retry-worker-1"),
          status: "waiting_approval",
          pendingQuestions: ["Approve the change?"],
        });

        const resumedService = yield* PmService.make();
        const resumed = yield* resumedService.dispatchBatch(batch, options);
        expect(attempts).toEqual(["fe", "be", "be"]);
        expect(resumed.rejected).toEqual([]);
        expect(resumed.dispatched.map((item) => item.threadId)).toEqual([
          "retry-worker-1",
          "retry-worker-3",
        ]);
        expect(attempts).toEqual(["fe", "be", "be"]);
        const board = yield* service.getBoardSnapshot(retryPm);
        expect(board.workers).toHaveLength(2);
        expect(board.delegatedTurnCount).toBe(2);
        expect(board.pendingQuestions[0]?.questions).toEqual(["Approve the change?"]);

        yield* service.recordWorkerUpdate({
          workerThreadId: ThreadId.make("retry-worker-1"),
          status: "completed",
        });
        expect(yield* service.dispatchBatch(batch, options)).toEqual(resumed);
        expect(attempts).toEqual(["fe", "be", "be"]);
        expect((yield* service.getBoardSnapshot(retryPm)).delegatedTurnCount).toBe(2);
      }),
  );

  it.effect("holds a PM thread's delegate_task isolation to its own policy", () =>
    Effect.gen(function* () {
      yield* migrate107;
      yield* migrate112;
      const service = yield* PmService.PmService;
      const isolationPm = ThreadId.make("pm-isolation");
      const sharedPm = ThreadId.make("pm-isolation-shared");
      yield* service.setThreadRole({
        threadId: isolationPm,
        role: "pm",
        metaProjectId: "meta-t3",
        policy,
      });
      yield* service.setThreadRole({
        threadId: sharedPm,
        role: "pm",
        metaProjectId: "meta-t3",
        policy: { ...policy, requireWorktreeIsolation: false },
      });
      const resolve = (threadId: ThreadId, isolation: "shared" | "worktree" | undefined) =>
        service.resolveDelegationIsolation({ threadId, isolation });

      expect(yield* resolve(isolationPm, undefined)).toEqual({ ok: true, value: "worktree" });
      expect(yield* resolve(isolationPm, "shared")).toMatchObject({
        ok: false,
        reason: "worktree_required",
      });
      expect(yield* resolve(sharedPm, undefined)).toEqual({ ok: true, value: "shared" });
      expect(yield* resolve(standardThreadId, undefined)).toEqual({ ok: true, value: undefined });
      expect(yield* resolve(standardThreadId, "shared")).toEqual({ ok: true, value: "shared" });
    }),
  );

  it.effect(
    "serializes retries while allowing the same client key in a new batch or another PM",
    () =>
      Effect.gen(function* () {
        yield* migrate107;
        yield* migrate112;
        const service = yield* PmService.PmService;
        const firstPm = ThreadId.make("pm-concurrent-retry");
        const secondPm = ThreadId.make("pm-concurrent-other");
        for (const threadId of [firstPm, secondPm]) {
          yield* service.setThreadRole({ threadId, role: "pm", metaProjectId: "meta-t3", policy });
        }
        let launches = 0;
        const options: PmService.PmDispatchBatchOptions = {
          launchWorker: () =>
            Effect.sync(() => ({
              workerThreadId: ThreadId.make(`concurrent-worker-${++launches}`),
            })),
        };
        const batch = {
          commandId: CommandId.make("batch-concurrent"),
          pmThreadId: firstPm,
          items: [{ clientKey: "fe", title: "Frontend", targetRepoRole: "frontend", brief }],
        };
        const results = yield* Effect.all(
          [service.dispatchBatch(batch, options), service.dispatchBatch(batch, options)],
          { concurrency: "unbounded" },
        );
        expect(results[0]).toEqual(results[1]);
        expect(launches).toBe(1);
        expect((yield* service.getBoardSnapshot(firstPm)).delegatedTurnCount).toBe(1);

        const duplicate = yield* service.dispatchBatch(
          { ...batch, items: [...batch.items, ...batch.items] },
          options,
        );
        expect(duplicate.dispatched).toHaveLength(1);
        expect(duplicate.rejected.map((item) => item.reason)).toEqual(["duplicate_client_key"]);
        expect(launches).toBe(1);

        const nextBatch = yield* service.dispatchBatch(
          { ...batch, commandId: CommandId.make("batch-new") },
          options,
        );
        const otherPm = yield* service.dispatchBatch({ ...batch, pmThreadId: secondPm }, options);
        expect(nextBatch.dispatched[0]?.threadId).toBe("concurrent-worker-2");
        expect(otherPm.dispatched[0]?.threadId).toBe("concurrent-worker-3");
        expect(launches).toBe(3);

        const legacyPm = ThreadId.make("pm-legacy-retry");
        yield* service.setThreadRole({
          threadId: legacyPm,
          role: "pm",
          metaProjectId: "meta-t3",
          policy,
        });
        const legacy = { pmThreadId: legacyPm, items: batch.items };
        const firstLegacy = yield* service.dispatchBatch(legacy, options);
        const replayLegacy = yield* service.dispatchBatch(
          {
            pmThreadId: legacyPm,
            items: [{ brief, targetRepoRole: "frontend", title: "Frontend", clientKey: "fe" }],
          },
          options,
        );
        expect(replayLegacy).toEqual(firstLegacy);
        expect(launches).toBe(4);
      }),
  );

  it.effect.each([false, true])(
    "reuses the launch identity after a failed database commit (initialized role: %s)",
    (initializesRole) =>
      Effect.gen(function* () {
        yield* migrate107;
        yield* migrate112;
        const sql = yield* SqlClient.SqlClient;
        const service = yield* PmService.PmService;
        const savePm = ThreadId.make(`pm-save-retry-${initializesRole}`);
        yield* service.setThreadRole({
          threadId: savePm,
          role: "pm",
          metaProjectId: "meta-t3",
          policy,
        });
        const batch = {
          commandId: CommandId.make("batch-save-retry"),
          pmThreadId: savePm,
          items: [{ clientKey: "fe", title: "Frontend", targetRepoRole: "frontend", brief }],
        };
        const launchIds: CommandId[] = [];
        const launches = new Map<CommandId, ThreadId>();
        const options: PmService.PmDispatchBatchOptions = {
          launchWorker: (request) =>
            Effect.gen(function* () {
              launchIds.push(request.commandId);
              const workerThreadId =
                launches.get(request.commandId) ??
                ThreadId.make(`save-worker-${initializesRole}-${launches.size + 1}`);
              launches.set(request.commandId, workerThreadId);
              if (initializesRole) yield* request.initializeWorker!(workerThreadId);
              return { workerThreadId };
            }),
        };
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* sql`DROP TRIGGER IF EXISTS fail_pm_counter`;
            yield* sql`DROP TRIGGER IF EXISTS reject_worker_role_update`;
          }).pipe(Effect.orDie),
        );
        yield* sql`CREATE TRIGGER reject_worker_role_update BEFORE UPDATE ON pm_thread_configs
        WHEN OLD.role = 'worker' BEGIN SELECT RAISE(ABORT, 'worker role rewritten'); END`;
        yield* sql`CREATE TRIGGER fail_pm_counter BEFORE UPDATE OF delegated_turn_count ON pm_thread_configs
        WHEN NEW.thread_id LIKE 'pm-save-retry-%' BEGIN SELECT RAISE(ABORT, 'write failure'); END`;
        const failure = yield* service.dispatchBatch(batch, options).pipe(Effect.flip);
        expect(failure._tag).toBe("PmStoreError");
        expect((yield* service.getBoardSnapshot(savePm)).workers).toEqual([]);
        expect((yield* service.getBoardSnapshot(savePm)).delegatedTurnCount).toBe(0);
        const savedRole = yield* (yield* PmStore.PmStore).getConfig(
          ThreadId.make(`save-worker-${initializesRole}-1`),
        );
        expect(savedRole?.role ?? null).toBe(initializesRole ? "worker" : null);
        yield* sql`DROP TRIGGER fail_pm_counter`;

        const result = yield* service.dispatchBatch(batch, options);
        expect(result.dispatched[0]?.threadId).toBe(`save-worker-${initializesRole}-1`);
        expect(launchIds).toHaveLength(2);
        expect(launchIds[0]).toBe(launchIds[1]);
        expect(launches.size).toBe(1);
        const board = yield* service.getBoardSnapshot(savePm);
        expect(board.delegatedTurnCount).toBe(1);
        expect(board.workers).toHaveLength(1);
        yield* sql`DROP TRIGGER reject_worker_role_update`;
      }).pipe(Effect.scoped),
  );

  it.effect(
    "injects turn context only for PM threads, dispatches workers within limits, aggregates questions, and stops workers",
    () =>
      Effect.gen(function* () {
        yield* migrate107;
        yield* migrate112;
        const service = yield* PmService.PmService;

        expect(
          yield* service.buildTurnContextPrefix({
            threadId: standardThreadId,
            supportsSystemContext: true,
            userPrompt: "Hello",
          }),
        ).toBeNull();

        yield* service.setThreadRole({
          threadId: pmThreadId,
          role: "pm",
          metaProjectId: "meta-t3",
          policy,
        });
        yield* service.setThreadRole({
          threadId: otherPmThreadId,
          role: "pm",
          metaProjectId: "meta-t3",
          policy,
        });

        const launchedPrompts: Array<string> = [];
        const batchResult = yield* service.dispatchBatch(
          {
            pmThreadId,
            items: [
              { clientKey: "fe", title: "Frontend drawer", targetRepoRole: "frontend", brief },
              { clientKey: "be", title: "Backend endpoint", targetRepoRole: "backend", brief },
              {
                clientKey: "over",
                title: "Extra task",
                targetRepoRole: "frontend",
                brief,
              },
            ],
          },
          {
            launchWorker: (request) =>
              Effect.sync(() => {
                launchedPrompts.push(request.promptPack.prompt);
                return {
                  workerThreadId: ThreadId.make(`worker-${request.clientKey}`),
                  status: "running",
                };
              }),
          },
        );

        expect(batchResult.dispatched.map((item) => item.threadId)).toEqual([
          "worker-fe",
          "worker-be",
        ]);
        expect(batchResult.rejected).toEqual([
          {
            clientKey: "over",
            reason: "concurrency_limit",
            detail: "2 of 2 workers are already running.",
          },
        ]);
        expect(launchedPrompts[0]).toContain("Verify with vp test run.");

        // An accepted item with no launcher configured fails instead of reporting a fake worker.
        const unconfiguredLaunch = yield* service
          .dispatchBatch({
            pmThreadId: otherPmThreadId,
            items: [{ clientKey: "x", title: "Unlaunched", targetRepoRole: "frontend", brief }],
          })
          .pipe(Effect.flip);
        expect(unconfiguredLaunch).toBeInstanceOf(PmDispatchError);
        expect(String(unconfiguredLaunch.cause)).toContain("launcher is not configured");
        expect((yield* service.getBoardSnapshot(otherPmThreadId)).workers).toEqual([]);

        const nestedAttempt = yield* service.dispatchBatch({
          pmThreadId: ThreadId.make("worker-fe"),
          items: [{ clientKey: "sub", title: "Subworker", targetRepoRole: "frontend", brief }],
        });
        expect(nestedAttempt.dispatched).toEqual([]);
        expect(nestedAttempt.rejected[0]?.reason).toBe("nested_delegation_forbidden");

        yield* service.recordWorkerUpdate({
          workerThreadId: ThreadId.make("worker-fe"),
          status: "waiting_approval",
          turnCount: 3,
          summary: "Ready to migrate schema",
          pendingQuestions: ["Approve adding the drawer route?"],
        });

        const snapshot = yield* service.getBoardSnapshot(pmThreadId);
        expect(snapshot.role).toBe("pm");
        expect((yield* service.getBoardSnapshot(ThreadId.make("thread-unconfigured"))).role).toBe(
          "standard",
        );
        expect(snapshot.delegatedTurnCount).toBe(2);
        expect(snapshot.pendingQuestions).toEqual([
          {
            workerThreadId: ThreadId.make("worker-fe"),
            title: "Frontend drawer",
            status: "waiting_approval",
            questions: ["Approve adding the drawer route?"],
          },
        ]);

        const inlineContext = yield* service.buildTurnContextPrefix({
          threadId: pmThreadId,
          providerDriver: codexDriver,
          supportsSystemContext: false,
          userPrompt: "Continue coordinating",
        });
        expect(inlineContext?.mode).toBe("inline");
        expect(inlineContext?.directEditSuppressed).toBe(true);
        expect(inlineContext?.promptText).toContain("<t3_pm_context>");
        expect(inlineContext?.promptText).toContain("Approve adding the drawer route?");

        // With no stopper configured, nothing is marked stopped.
        const unconfiguredStop = yield* service
          .stopAllWorkers({ pmThreadId, activateKillSwitch: false })
          .pipe(Effect.flip);
        expect(unconfiguredStop).toBeInstanceOf(PmDispatchError);
        expect(String(unconfiguredStop.cause)).toContain("stopper is not configured");
        expect(
          (yield* service.getBoardSnapshot(pmThreadId)).workers.map((worker) => worker.status),
        ).toEqual(["waiting_approval", "running"]);

        // One unreachable worker still lets the others stop, and only they are marked cancelled.
        const attempted: Array<ThreadId> = [];
        const partial = yield* service
          .stopAllWorkers(
            { pmThreadId, activateKillSwitch: false, reason: "Emergency stop" },
            {
              stopWorker: ({ workerThreadId }) =>
                Effect.suspend(() => {
                  attempted.push(workerThreadId);
                  return workerThreadId === "worker-fe"
                    ? Effect.fail(new PmDispatchError({ cause: "unreachable" }))
                    : Effect.void;
                }),
            },
          )
          .pipe(Effect.flip);
        expect(String(partial.cause)).toContain("worker-fe");
        expect(attempted).toEqual(["worker-fe", "worker-be"]);
        expect(
          (yield* service.getBoardSnapshot(pmThreadId)).workers.map((worker) => worker.status),
        ).toEqual(["waiting_approval", "cancelled"]);

        const stoppedIds: Array<ThreadId> = [];
        const stopped = yield* service.stopAllWorkers(
          { pmThreadId, reason: "Emergency stop" },
          {
            stopWorker: ({ workerThreadId }) =>
              Effect.sync(() => {
                stoppedIds.push(workerThreadId);
              }),
          },
        );
        expect(stopped.killSwitchActive).toBe(true);
        expect(stopped.stoppedWorkerThreadIds).toEqual(["worker-fe"]);
        expect(stoppedIds).toEqual(["worker-fe"]);
        expect(
          (yield* service.getBoardSnapshot(pmThreadId)).workers.map((worker) => worker.status),
        ).toEqual(["cancelled", "cancelled"]);

        const afterStop = yield* service.dispatchBatch({
          pmThreadId,
          items: [{ clientKey: "blocked", title: "Blocked", targetRepoRole: "frontend", brief }],
        });
        expect(afterStop.dispatched).toEqual([]);
        expect(afterStop.rejected[0]?.reason).toBe("kill_switch_active");
      }),
  );
});

const delegatedTask = (
  id: string,
  status: DirectAppOwnedTaskSummary["status"],
  target: Partial<DirectAppOwnedTaskSummary> = {},
): DirectAppOwnedTaskSummary => ({
  id: NodeId.make(id),
  status,
  title: id,
  childThreadId: ThreadId.make(`child-${id}`),
  childThreadLive: true,
  remoteChild: null,
  startedAt: "2026-11-30T00:00:00.000Z",
  updatedAt: "2026-11-30T00:00:00.000Z",
  ...target,
});

const delegationState = () => {
  const tasks = [
    delegatedTask("task-running", "running", {
      question: { question: "Which scope?", escalation: null, resumed: false },
    }),
    delegatedTask("task-queued", "pending"),
    delegatedTask("task-remote", "waiting", {
      childThreadId: null,
      remoteChild: {
        environmentId: EnvironmentId.make("env-there"),
        threadId: ThreadId.make("thread-there"),
        label: "There",
      },
    }),
    delegatedTask("task-gone", "running", { childThreadLive: false }),
    delegatedTask("task-done", "completed"),
  ];
  const calls: Array<ReadonlyArray<NodeId>> = [];
  let failOnce: NodeId | null = NodeId.make("task-queued");
  return {
    calls,
    options: {
      localEnvironmentId: envLocal,
      listDelegatedTasks: () => Effect.sync(() => ({ tasks: [...tasks], total: tasks.length })),
      cancelDelegatedTasks: ({ taskIds }) =>
        Effect.sync(() => {
          calls.push(taskIds);
          const failed = taskIds.filter((id) => id === failOnce);
          failOnce = null;
          for (const [index, task] of tasks.entries()) {
            if (taskIds.includes(task.id) && !failed.includes(task.id)) {
              tasks[index] = { ...task, status: "cancelled" };
            }
          }
          return {
            cancelled: taskIds.filter((id) => !failed.includes(id)),
            failed: failed.map((taskId) => ({ taskId, cause: "unreachable" })),
          };
        }),
    } satisfies PmService.PmServiceOptions,
  };
};

it.effect("lists and stops the PM thread's delegated tasks only when asked", () => {
  const state = delegationState();
  return Effect.gen(function* () {
    yield* migrate107;
    yield* migrate112;
    const service = yield* PmService.PmService;
    yield* service.setThreadRole({ threadId: pmThreadId, role: "pm", policy });

    expect(yield* service.getBoardSnapshot(pmThreadId)).not.toHaveProperty("delegatedTasks");
    const board = yield* service.getBoardSnapshot(pmThreadId, { includeDelegatedTasks: true });
    expect(board.delegatedTaskCount).toBe(5);
    const context = yield* service.buildTurnContextPrefix({
      threadId: pmThreadId,
      providerDriver: codexDriver,
      supportsSystemContext: false,
      userPrompt: "Continue",
    });
    expect(context?.promptText).toContain("child-task-running): waiting for user");
    expect(
      board.delegatedTasks?.map((task) => [task.taskId, task.threadId, task.stoppable]),
    ).toEqual([
      ["task-running", "child-task-running", true],
      ["task-queued", "child-task-queued", true],
      ["task-remote", "thread-there", true],
      ["task-gone", null, false],
      ["task-done", "child-task-done", false],
    ]);

    // An older client never asks, so it never stops a task it does not show.
    const legacy = yield* service.stopAllWorkers(
      { pmThreadId, activateKillSwitch: false },
      { stopWorker: () => Effect.void },
    );
    expect(legacy).not.toHaveProperty("stoppedDelegatedTaskIds");
    expect(state.calls).toEqual([]);

    const partial = yield* service
      .stopAllWorkers(
        { pmThreadId, activateKillSwitch: false, includeDelegatedTasks: true },
        { stopWorker: () => Effect.void },
      )
      .pipe(Effect.flip);
    expect(String(partial.cause)).toContain("task-queued");
    expect(state.calls).toEqual([["task-running", "task-queued", "task-remote"]]);

    // A retry selects again and reaches only the task still running.
    const retried = yield* service.stopAllWorkers(
      { pmThreadId, activateKillSwitch: false, includeDelegatedTasks: true },
      { stopWorker: () => Effect.void },
    );
    expect(retried.stoppedDelegatedTaskIds).toEqual(["task-queued"]);
    expect(state.calls[1]).toEqual(["task-queued"]);
  }).pipe(Effect.provide(makeTestLayer(state.options)));
});
it.effect("keeps PM plan revisions atomic across retries, stale edits and changes of role", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* migrate107;
    yield* migrate112;
    const pm = yield* PmService.PmService;
    yield* pm.setThreadRole({ threadId: pmThreadId, role: "pm" });
    yield* migrate207;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)`;
    const references = [
      `https://github.com/${"owner".repeat(7)}/${"repository".repeat(9)}/issues/156`,
      `https://gitlab.com/${"group/".repeat(18)}project/-/merge_requests/163`,
    ];
    const request: PmSaveWorkPlanInput = {
      pmThreadId,
      commandId: CommandId.make("plan-create"),
      planId: null,
      expectedRevision: 0,
      title: "Release",
      packages: ["156", "157", "158", "159", "160", "161"].map((key, i) => ({
        wpId: null,
        key,
        title: key,
        path: ["Web"],
        requirement: "Accessible",
        specification: "Keyboard support",
        dependencies: i === 0 ? [] : ["156"],
        issues: i === 0 ? references : [i === 1 ? "#156" : "#" + key],
        stage: i === 0 ? "review" : i === 1 || i === 4 ? "implementing" : "preparing",
        waiting: i === 2 ? "Install" : null,
        withdrawn: false,
      })),
    };
    expect((yield* Effect.flip(pm.saveWorkPlan(request))).reason).toBe("unavailable");
    yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id) VALUES (${pmThreadId}), (${otherPmThreadId})`;
    expect(yield* pm.listWorkPlans(pmThreadId)).toEqual([]);
    const [first, retry] = yield* Effect.all([pm.saveWorkPlan(request), pm.saveWorkPlan(request)], {
      concurrency: "unbounded",
    });
    expect(retry).toEqual(first);
    expect(first.total).toBe(6);
    expect(first.counts).toEqual([
      { stage: "review", count: 1 },
      { stage: "implementing", count: 2 },
      { stage: "preparing", count: 3 },
    ]);
    expect(new Set(first.packages.map((wp) => wp.wpId)).size).toBe(6);
    expect((yield* Effect.flip(pm.saveWorkPlan({ ...request, title: "Different" }))).reason).toBe(
      "conflict",
    );
    const edit = {
      ...request,
      commandId: CommandId.make("edit"),
      planId: first.planId,
      expectedRevision: 1,
      packages: first.packages,
    };
    const changeFirst = (patch: Partial<(typeof first.packages)[number]>) => [
      { ...first.packages[0]!, ...patch },
      ...first.packages.slice(1),
    ];
    for (const dependencies of [["157"], ["156"], ["404"]]) {
      expect(
        (yield* Effect.flip(pm.saveWorkPlan({ ...edit, packages: changeFirst({ dependencies }) })))
          .reason,
      ).toBe("dependency");
    }
    expect(
      (yield* Effect.flip(pm.saveWorkPlan({ ...edit, packages: changeFirst({ wpId: "foreign" }) })))
        .reason,
    ).toBe("invalid");
    const updated = {
      ...edit,
      packages: changeFirst({ stage: "fixing", specification: "Tab order" }),
    };
    const results = yield* Effect.forEach(
      ["a", "b"],
      (id) => Effect.result(pm.saveWorkPlan({ ...updated, commandId: CommandId.make(id) })),
      { concurrency: "unbounded" },
    );
    expect(results.map((r) => r._tag).sort()).toEqual(["Failure", "Success"]);
    const lookup = { pmThreadId, planId: first.planId };
    const latest = yield* pm.getWorkPlan(lookup);
    expect(latest.revision).toBe(2);
    expect(latest.total).toBe(6);
    expect(latest.packages).toEqual(updated.packages);
    expect(latest.packages[0]?.issues).toEqual(references);
    expect(yield* pm.saveWorkPlan(request)).toEqual(first);
    expect(yield* pm.getWorkPlan({ ...lookup, revision: 1 })).toEqual(first);
    yield* pm.setThreadRole({ threadId: otherPmThreadId, role: "pm" });
    expect(
      (yield* Effect.flip(pm.getWorkPlan({ ...lookup, pmThreadId: otherPmThreadId }))).reason,
    ).toBe("unavailable");
    yield* pm.setThreadRole({ threadId: pmThreadId, role: "standard" });
    expect((yield* Effect.flip(pm.listWorkPlans(pmThreadId))).reason).toBe("unavailable");
    expect((yield* Effect.flip(pm.saveWorkPlan(request))).reason).toBe("unavailable");
    yield* pm.setThreadRole({ threadId: pmThreadId, role: "pm" });
    const completed = yield* pm.saveWorkPlan({
      ...edit,
      expectedRevision: 2,
      packages: latest.packages.map((wp, i) =>
        i === 0
          ? { ...wp, stage: "merged" }
          : i === 1
            ? { ...wp, stage: "closed" }
            : i === 2
              ? { ...wp, withdrawn: true }
              : wp,
      ),
    });
    expect(yield* pm.listWorkPlans(pmThreadId)).toMatchObject([
      {
        total: 5,
        revision: 3,
        counts: [
          { stage: "merged", count: 1 },
          { stage: "closed", count: 1 },
          { stage: "preparing", count: 2 },
          { stage: "implementing", count: 1 },
        ],
      },
    ]);
    expect(
      (yield* Effect.flip(
        pm.saveWorkPlan({
          ...edit,
          commandId: CommandId.make("revert"),
          expectedRevision: completed.revision,
        }),
      )).reason,
    ).toBe("invalid");
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at='deleted'`;
    expect((yield* Effect.flip(pm.getWorkPlan(lookup))).reason).toBe("unavailable");
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "links local runs to the current work package and preserves comparisons across revisions and retries",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const pm = yield* PmService.PmService;
      yield* runMigrations({ toMigrationInclusive: 207 });
      yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${pmThreadId}, 'project', 'PM', 'codex', 'agent', 'interactive',
        '2027-01-01T00:00:00Z','2027-01-01T00:00:00Z','{}'
      )
    `;
      yield* pm.setThreadRole({ threadId: pmThreadId, role: "pm" });
      const entry = {
        wpId: null,
        key: "WP1",
        title: "Ship",
        path: [],
        requirement: "Release",
        specification: "Sign",
        dependencies: [],
        issues: [],
        stage: "implementing",
        waiting: null,
        withdrawn: false,
      } as const;
      const input = {
        pmThreadId,
        planId: null,
        expectedRevision: 0,
        title: "Delivery",
        commandId: CommandId.make("create"),
        packages: [entry],
      };
      const plan = yield* pm.saveWorkPlan(input);
      // Revision 207 snapshots have no plannedMinutes field.
      yield* sql`UPDATE pm_work_plan_revisions
        SET snapshot_json = json_remove(snapshot_json, '$.packages[0].plannedMinutes')
        WHERE plan_id = ${plan.planId}`;
      for (const [id, start, end] of [
        ["a", "00:00", "00:20"],
        ["b", "00:10", "00:30"],
      ] as const) {
        yield* sql`
        INSERT INTO agent_worklog_entries
          (id,source,source_key,environment_id,provider,agent_key,run_id,thread_title,thread_role,status,started_at,ended_at,created_at,updated_at)
        VALUES (${id},'t3_run',${"t3_run:" + id},'legacy','codex','agent',${id},'Ship','worker','completed',
          ${"2027-01-02T" + start + ":00Z"},${"2027-01-02T" + end + ":00Z"},'2027-01-02T00:00:00Z','2027-01-02T00:30:00Z')
      `;
      }
      yield* runMigrations();
      yield* runMigrations();
      const runId = RunId.make("a");
      const read = { environmentId: envLocal, runIds: [runId], includeChoices: true };
      const peer = EnvironmentId.make("peer");
      expect((yield* Effect.flip(pm.readWorklog({ ...read, environmentId: peer }))).reason).toBe(
        "unavailable",
      );
      const initial = yield* pm.readWorklog(read);
      expect(initial.runs[0]?.wp).toBeNull();
      const target = initial.choices[0]!;
      yield* pm.setThreadRole({ threadId: otherPmThreadId, role: "pm" });
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES (${otherPmThreadId},'other','Second PM','codex','agent','interactive',
      '2027-01-01T00:00:00Z','2027-01-01T00:00:00Z','{}')`;
      yield* pm.saveWorkPlan({ ...input, pmThreadId: otherPmThreadId });
      const alternatives = yield* pm.readWorklog(read);
      expect(alternatives.choices.map((c) => c.pmTitle).sort()).toEqual(["PM", "Second PM"]);
      const other = alternatives.choices.find((c) => c.pmThreadId === otherPmThreadId)!;
      const link = { environmentId: envLocal, runId, target, expectedVersion: 0, unlink: false };
      expect((yield* Effect.flip(pm.linkWorklog({ ...link, environmentId: peer }))).reason).toBe(
        "unavailable",
      );
      yield* Effect.flip(pm.linkWorklog({ ...link, runId: RunId.make("unknown") }));
      yield* pm.linkWorklog(link);
      yield* pm.linkWorklog(link);
      expect((yield* pm.readWorklog(read)).runs[0]?.wp).toMatchObject({ plannedMinutes: null });
      const revise = (expectedRevision: number, minutes?: number | null) =>
        pm.saveWorkPlan({
          ...input,
          planId: plan.planId,
          expectedRevision,
          commandId: CommandId.make("edit-" + expectedRevision),
          packages: [
            {
              ...entry,
              wpId: target.wpId,
              ...(minutes === undefined ? {} : { plannedMinutes: minutes }),
            },
          ],
        });
      yield* revise(1, 45);
      yield* revise(2);
      const second = { ...link, runId: RunId.make("b") };
      yield* Effect.flip(pm.linkWorklog(second));
      yield* pm.linkWorklog({ ...second, target: { ...target, revision: 3 } });
      const result = yield* pm.readWorklog({ ...read, includeChoices: false });
      expect(result.choices).toEqual([]);
      expect(result.runs[0]?.wp).toMatchObject({
        plannedMinutes: 45,
        actualMs: 1_800_000,
        differenceMs: -900_000,
      });
      yield* revise(3, null);
      expect((yield* pm.readWorklog(read)).runs[0]?.wp).toMatchObject({ plannedMinutes: null });
      yield* pm.saveWorkPlan({
        ...input,
        planId: plan.planId,
        expectedRevision: 4,
        commandId: CommandId.make("withdraw"),
        packages: [{ ...entry, wpId: target.wpId, withdrawn: true, plannedMinutes: 60 }],
      });
      const withdrawn = yield* pm.readWorklog(read);
      expect(withdrawn.choices).toEqual([other]);
      expect(withdrawn.runs[0]?.wp).toEqual({ ...target, revision: 5, withdrawn: true });
      const latest = { ...link, target: { ...target, revision: 5 } };
      const unlink = { ...latest, expectedVersion: 1, unlink: true };
      yield* pm.linkWorklog(unlink);
      yield* pm.linkWorklog(unlink);
      yield* Effect.flip(pm.linkWorklog(latest));
      expect((yield* pm.readWorklog(read)).runs[0]).toEqual({ runId, version: 2, wp: null });
      yield* Effect.flip(pm.linkWorklog({ ...latest, expectedVersion: 2 }));
      yield* pm.linkWorklog({ ...link, target: other, expectedVersion: 2 });
      expect((yield* pm.readWorklog(read)).runs[0]?.wp).toMatchObject({
        pmThreadId: otherPmThreadId,
        actualMs: 1_200_000,
      });
      const release = { ...link, expectedVersion: 3, target: null, unlink: true };
      yield* Effect.flip(pm.linkWorklog(release));
      yield* pm.setThreadRole({ threadId: otherPmThreadId, role: "standard" });
      expect(yield* pm.readWorklog(read)).toEqual({ choices: [], runs: [] });
      yield* Effect.flip(pm.linkWorklog(release));
      yield* Effect.flip(
        pm.linkWorklog({ ...link, target: other, expectedVersion: 3, unlink: true }),
      );
      yield* pm.setThreadRole({ threadId: otherPmThreadId, role: "pm" });
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at='deleted'
        WHERE thread_id=${otherPmThreadId}`;
      expect(yield* pm.readWorklog(read)).toEqual({
        choices: [],
        runs: [{ runId, version: 3, wp: "ownerDeleted" }],
      });
      yield* Effect.flip(pm.linkWorklog({ ...release, environmentId: peer }));
      yield* Effect.flip(pm.linkWorklog({ ...release, expectedVersion: 1 }));
      yield* Effect.flip(pm.linkWorklog({ ...release, unlink: false }));
      yield* Effect.flip(pm.linkWorklog({ ...release, target: other }));
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at=NULL
        WHERE thread_id=${otherPmThreadId}`;
      yield* Effect.flip(pm.linkWorklog(release));
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at='deleted'
        WHERE thread_id=${otherPmThreadId}`;
      yield* pm.linkWorklog(release);
      yield* pm.linkWorklog(release);
      expect((yield* pm.readWorklog(read)).runs).toEqual([{ runId, version: 4, wp: null }]);
      yield* revise(5, 20);
      yield* pm.linkWorklog({ ...link, target: { ...target, revision: 6 }, expectedVersion: 4 });
      yield* Effect.flip(pm.linkWorklog(release));
      expect((yield* pm.readWorklog(read)).runs[0]).toMatchObject({
        version: 5,
        wp: { pmThreadId, plannedMinutes: 20, actualMs: 1_800_000 },
      });
    }).pipe(Effect.provide(makeTestLayer({ localEnvironmentId: envLocal }))),
);
it.effect(
  "reserves one local parent per package and fences late retries after restart and release",
  () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const file = (yield* Path.Path).join(dir, "pm.sqlite");
      let preparations = 0;
      const open = () =>
        Effect.provide(
          makeTestLayer(
            {
              localEnvironmentId: envLocal,
              preparation: {
                destination: (branch) => "/trees/" + branch,
                create: () =>
                  Effect.sync(() => {
                    preparations++;
                  }).pipe(Effect.andThen(Effect.fail(new PmWorkPlanError({ reason: "storage" })))),
              },
            },
            file,
          ),
        );
      const { plan, input, first } = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const pm = yield* PmService.PmService;
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`PRAGMA synchronous = NORMAL`;
        yield* runMigrations({ toMigrationInclusive: 208 });
        yield* sql`INSERT INTO projection_projects (project_id,title,workspace_root,scripts_json,created_at,updated_at)
       VALUES (${projWeb},'Project','/project','[]','2027-01-01T00:00:00Z','2027-01-01T00:00:00Z')`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads
       (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
       VALUES (${pmThreadId},${projWeb},'PM','codex','agent','interactive','2027-01-01T00:00:00Z','2027-01-01T00:00:00Z','{}')`;
        yield* pm.setThreadRole({ threadId: pmThreadId, role: "pm" });
        const plan = yield* pm.saveWorkPlan({
          pmThreadId,
          commandId: CommandId.make("plan"),
          title: "Release",
          planId: null,
          expectedRevision: 0,
          packages: ["A", "B"].map((key) => ({
            key,
            wpId: null,
            path: [],
            title: key,
            requirement: "Read",
            specification: "List",
            issues: [],
            stage: "unstarted",
            withdrawn: false,
            waiting: null,
            dependencies: [],
          })),
        });
        yield* runMigrations();
        const input = {
          pmThreadId,
          environmentId: envLocal,
          planId: plan.planId,
          wpId: plan.packages[0]!.wpId,
          revision: 1,
          commandId: CommandId.make("reserve"),
          action: "reserve" as const,
          expectedVersion: 0,
        };
        expect(yield* pm.readReservations(input)).toEqual([]);
        const [first, retry] = yield* Effect.all(
          [pm.changeReservation(input), pm.changeReservation(input)],
          { concurrency: "unbounded" },
        );
        expect(retry).toEqual(first);
        expect(first.target?.projectId).toBe(projWeb);
        expect(first.target?.parentThreadId).not.toBe(pmThreadId);
        expect(first.target?.branch).toBeTruthy();
        return { plan, input, first };
      }).pipe(open());
      yield* Effect.gen(function* () {
        const pm = yield* PmService.PmService;
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        expect(yield* pm.changeReservation(input)).toEqual(first);
        const other = { ...input, wpId: plan.packages[1]!.wpId };
        expect((yield* Effect.flip(pm.changeReservation(other))).reason).toBe("conflict");
        const race = yield* Effect.forEach(
          ["b1", "b2"],
          (id) => Effect.result(pm.changeReservation({ ...other, commandId: CommandId.make(id) })),
          { concurrency: "unbounded" },
        );
        expect(race.map((r) => r._tag).sort()).toEqual(["Failure", "Success"]);
        const both = yield* pm.readReservations(input);
        expect(both).toHaveLength(2);
        expect(new Set(both.map((r) => r.target?.parentThreadId)).size).toBe(2);
        expect(new Set(both.map((r) => r.target?.branch)).size).toBe(2);
        const release = {
          ...input,
          action: "release" as const,
          expectedVersion: 1,
          commandId: CommandId.make("cancel"),
        };
        const peer = {
          ...release,
          environmentId: EnvironmentId.make("peer"),
          commandId: CommandId.make("peer-release"),
        };
        expect((yield* Effect.flip(pm.readReservations(peer))).reason).toBe("unavailable");
        expect((yield* Effect.flip(pm.changeReservation(peer))).reason).toBe("unavailable");
        expect(yield* pm.readReservations(input)).toEqual(both);
        expect(
          (yield* Effect.flip(pm.changeReservation({ ...release, pmThreadId: otherPmThreadId })))
            .reason,
        ).toBe("unavailable");
        expect((yield* Effect.flip(pm.changeReservation({ ...release, revision: 2 }))).reason).toBe(
          "conflict",
        );
        expect(standardThreadId).not.toBe(first.target!.parentThreadId);
        yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
          VALUES (${standardThreadId},${projWeb},'Other','codex','agent','interactive',
            '2027-01-01T00:00:00Z','2027-01-01T00:00:00Z',json_object('branch',${first.target!.branch}))`;
        expect((yield* Effect.flip(pm.changeReservation(release))).reason).toBe("invalid");
        expect(yield* pm.readReservations(input)).toEqual(both);
        yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_object('branch','other')
          WHERE thread_id = ${standardThreadId}`;
        yield* sql`INSERT INTO pm_worklog_links VALUES ('run',1,${pmThreadId},${plan.planId},${input.wpId})`;
        expect((yield* Effect.flip(pm.changeReservation(release))).reason).toBe("invalid");
        yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
        VALUES ('run',${pmThreadId},1,'codex','running','2027-01-01T00:00:00Z','{}')`;
        expect((yield* Effect.flip(pm.changeReservation(release))).reason).toBe("invalid");
        yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='run'`;
        const released = yield* pm.changeReservation(release);
        expect(released).toEqual({ wpId: input.wpId, version: 2, target: null });
        expect(yield* pm.changeReservation(input)).toEqual(first);
        expect(yield* pm.readReservations(input)).toContainEqual(released);
        yield* Effect.flip(pm.changeReservation({ ...input, commandId: CommandId.make("late") }));
        const next = yield* pm.changeReservation({
          ...input,
          commandId: CommandId.make("again"),
          expectedVersion: 2,
        });
        expect(next.target?.branch).not.toBe(first.target?.branch);
        expect(yield* pm.changeReservation(release)).toEqual(released);
        expect(yield* pm.readReservations(input)).toContainEqual(next);
        yield* sql`INSERT INTO orchestration_v2_thread_launch_workflows
       (command_id,thread_id,project_id,status,title,created_at,updated_at)
       VALUES ('launch',${next.target!.parentThreadId},${projWeb},'pending','WP','2027-01-01T00:00:00Z','2027-01-01T00:00:00Z')`;
        expect(
          (yield* Effect.flip(
            pm.changeReservation({
              ...release,
              expectedVersion: 3,
              commandId: CommandId.make("unsafe"),
            }),
          )).reason,
        ).toBe("invalid");
        const prepare = {
          ...other,
          commandId: CommandId.make("interrupted"),
          projectId: projWeb,
          expectedVersion: 1,
          baseCommit: "b".repeat(40),
        };
        yield* Effect.flip(pm.prepareReservation(prepare));
        expect(preparations).toBe(1);
      }).pipe(open());
      yield* Effect.gen(function* () {
        const pm = yield* PmService.PmService;
        const prepare = {
          ...input,
          wpId: plan.packages[1]!.wpId,
          commandId: CommandId.make("interrupted"),
          projectId: projWeb,
          expectedVersion: 1,
          baseCommit: "b".repeat(40),
        };
        const frozen = yield* pm.prepareReservation(prepare);
        expect(frozen.target?.preparation).toEqual({
          baseCommit: prepare.baseCommit,
          worktreePath: null,
        });
        yield* Effect.flip(
          pm.prepareReservation({ ...prepare, commandId: CommandId.make("again-after-restart") }),
        );
        yield* Effect.flip(
          pm.changeReservation({
            ...prepare,
            commandId: CommandId.make("release-after-restart"),
            action: "release",
          }),
        );
        expect(preparations).toBe(1);
        yield* pm.setThreadRole({ threadId: pmThreadId, role: "standard" });
        yield* Effect.flip(pm.readReservations(input));
        yield* Effect.flip(pm.changeReservation(input));
      }).pipe(open());
    }).pipe(Effect.provide(NodeServices.layer)),
);
