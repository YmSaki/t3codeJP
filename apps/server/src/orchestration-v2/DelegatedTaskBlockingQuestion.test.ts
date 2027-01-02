import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { delegatedTaskProgress } from "@t3tools/provider-core/server/subagentProjection";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for delegated questions"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = DelegatedTaskQuestionReactor.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "delegated-blocking-question" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provide(NodeCrypto.layer),
);

const askedQuestions: readonly [OrchestrationV2UserInputQuestion] = [
  {
    id: "scope",
    header: "Scope",
    question: "Which scope should the migration cover?",
    options: [
      { label: "Server", description: "Only the server tables." },
      { label: "All", description: "Server and client caches." },
    ],
  },
];

/** A parent that delegated one task whose child turn is running, as `delegate_task` leaves it. */
const seedDelegatedTask = Effect.fn("test.seedDelegatedTask")(function* (
  key: string,
  completionWake: "always" | "settled_only" = "always",
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const parentThreadId = ThreadId.make(`thread:${key}-parent`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create-${key}-parent`),
    threadId: parentThreadId,
    projectId: ProjectId.make(`project:${key}`),
    title: "Parent",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`start-${key}-parent`),
    threadId: parentThreadId,
    messageId: MessageId.make(`message:${key}-parent`),
    text: "Delegate the migration",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  const parentRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs[0]!;
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make(`delegate-${key}`),
    parentThreadId,
    parentRunId: parentRun.id,
    parentNodeId: parentRun.rootNodeId!,
    task: "Plan the migration",
    completionWake,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "agent",
    creationSource: "mcp",
  });
  const task = (yield* projections.getThreadRecords(parentThreadId, ["subagents"])).subagents[0]!;
  const childThreadId = task.childThreadId!;
  const queued = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs[0]!;
  const now = yield* DateTime.now;
  // The effect worker is off, so the child's turn is put in progress here.
  yield* eventSink.write({
    commandId: CommandId.make(`command:runtime-reconcile:${key}-child-running`),
    events: [
      {
        id: EventId.make(`event:${key}-child-running`),
        type: "run.updated",
        threadId: childThreadId,
        runId: queued.id,
        occurredAt: now,
        payload: { ...queued, status: "running", startedAt: now },
      },
    ],
  });
  const childRun = { ...queued, status: "running" as const, startedAt: now };
  return { parentThreadId, task, childThreadId, childRun };
});

const ask = Effect.fn("test.ask")(function* (
  seeded: Effect.Success<ReturnType<typeof seedDelegatedTask>>,
  key: string,
  run: OrchestrationV2Run = seeded.childRun,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const requestId = RuntimeRequestId.make(`delegator-question:${key}`);
  yield* orchestrator.dispatch({
    type: "runtime-request.ask",
    commandId: CommandId.make(`ask-${key}`),
    threadId: seeded.childThreadId,
    runId: run.id,
    requestId,
    nodeId: NodeId.make(`node:${requestId}`),
    turnItemId: TurnItemId.make(`turn-item:${requestId}`),
    questions: askedQuestions,
  });
  return requestId;
});

/** Ends a child turn as its provider would, then lets finalization see it. */
const endChildRun = Effect.fn("test.endChildRun")(function* (
  childThreadId: ThreadId,
  run: OrchestrationV2Run,
  status: "completed" | "interrupted",
) {
  const eventSink = yield* EventSink.EventSinkV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const now = yield* DateTime.now;
  yield* eventSink.write({
    commandId: CommandId.make(`command:runtime-reconcile:end-${run.id}`),
    events: [
      {
        id: EventId.make(`event:end-${run.id}`),
        type: "run.updated",
        threadId: childThreadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status, completedAt: now },
      },
    ],
  });
  yield* orchestrator.recoverDelegatedTasks;
});

const readTask = Effect.fn("test.readTask")(function* (
  seeded: Effect.Success<ReturnType<typeof seedDelegatedTask>>,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const parent = yield* projections.getThreadRecords(seeded.parentThreadId, ["subagents"]);
  const child = yield* projections.getThreadRecords(seeded.childThreadId, [
    "runs",
    "runtimeRequests",
    "messages",
    "subagents",
    "providerThreads",
  ]);
  const task = parent.subagents.find((candidate) => candidate.id === seeded.task.id)!;
  return {
    task,
    tasks: parent.subagents,
    child,
    workState: delegatedTaskProgress({
      ...child,
      runs: child.runs.filter((run) => run.delegatedTaskId === undefined),
    }).state,
  };
});

/** A reactor of its own over the shared database, with some of its dependencies changed. */
const isolatedReactor = Effect.fn("test.isolatedReactor")(function* (changes: {
  readonly projections?: (
    store: ProjectionStore.ProjectionStoreV2["Service"],
  ) => ProjectionStore.ProjectionStoreV2["Service"];
  readonly engine?: (
    engine: Orchestrator.OrchestratorV2["Service"],
  ) => Orchestrator.OrchestratorV2["Service"];
}) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const context = yield* Layer.build(
    Layer.fresh(DelegatedTaskQuestionReactor.layer).pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(
            ProjectionStore.ProjectionStoreV2,
            changes.projections?.(projections) ?? projections,
          ),
          Layer.succeed(Orchestrator.OrchestratorV2, changes.engine?.(engine) ?? engine),
        ),
      ),
    ),
  );
  return Context.get(context, DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor);
});

const isWakeFor =
  (seeded: Effect.Success<ReturnType<typeof seedDelegatedTask>>, requestId: RuntimeRequestId) =>
  (event: OrchestrationV2DomainEvent) =>
    event.type === "message.updated" &&
    event.threadId === seeded.parentThreadId &&
    event.payload.notification !== undefined &&
    event.payload.text.includes(`requestId ${requestId}.`);

/** Hands the reactor the request's latest state, as the event stream would. */
const reactToRequest = Effect.fn("test.reactToRequest")(function* (
  seeded: Effect.Success<ReturnType<typeof seedDelegatedTask>>,
  requestId: RuntimeRequestId,
  reactor?: DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor["Service"],
) {
  reactor ??= yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
  const { child } = yield* readTask(seeded);
  yield* reactor.handle({
    id: EventId.make(`event:react-${requestId}`),
    type: "runtime-request.updated",
    threadId: seeded.childThreadId,
    occurredAt: yield* DateTime.now,
    payload: child.runtimeRequests.find((request) => request.id === requestId)!,
  });
});

const answerFrom = (
  seeded: Effect.Success<ReturnType<typeof seedDelegatedTask>>,
  requestId: RuntimeRequestId,
  key: string,
  responder: "parent" | "child" | "user",
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch(
      responder === "user"
        ? {
            type: "runtime-request.respond",
            commandId: CommandId.make(`answer-${key}`),
            threadId: seeded.childThreadId,
            requestId,
            answers: { scope: "All" },
          }
        : {
            type: "runtime-request.agent-respond",
            commandId: CommandId.make(`answer-${key}`),
            threadId: seeded.childThreadId,
            requestId,
            answers: { scope: "Server" },
            responderThreadId:
              responder === "parent" ? seeded.parentThreadId : seeded.childThreadId,
            rationale: "The issue scopes the migration to the server.",
          },
    ),
  );

it.layer(layerTest)("delegated task blocking questions", (it) => {
  it.effect("keeps the task waiting for a decision after its turn ends", () =>
    Effect.gen(function* () {
      const seeded = yield* seedDelegatedTask("wait");
      const requestId = yield* ask(seeded, "wait");
      yield* endChildRun(seeded.childThreadId, seeded.childRun, "completed");
      yield* Orchestrator.OrchestratorV2.use((orchestrator) => orchestrator.recoverDelegatedTasks);

      const { task, child, workState } = yield* readTask(seeded);
      assert.deepEqual(
        [
          task.status,
          task.result,
          workState,
          child.runtimeRequests.find((request) => request.id === requestId)?.status,
        ],
        ["waiting", null, "waiting_for_decision", "pending"],
      );
    }),
  );

  it.effect.each(["parent", "user"] as const)(
    "accepts the first of two answers (%s first) and continues the same task once",
    (first) =>
      Effect.gen(function* () {
        const key = `race-${first}`;
        const seeded = yield* seedDelegatedTask(key);
        const requestId = yield* ask(seeded, key);
        yield* endChildRun(seeded.childThreadId, seeded.childRun, "completed");

        const selfAnswer = yield* Effect.exit(
          answerFrom(seeded, requestId, `${key}-self`, "child"),
        );
        assert.isTrue(Exit.isFailure(selfAnswer));

        // Answers to one question serialize on its thread, so the second finds it answered.
        const second = first === "parent" ? "user" : "parent";
        yield* answerFrom(seeded, requestId, `${key}-${first}`, first);
        const lost = yield* Effect.exit(answerFrom(seeded, requestId, `${key}-${second}`, second));
        assert.isTrue(Exit.isFailure(lost));
        // A retried winner replays its receipt and starts nothing more.
        yield* answerFrom(seeded, requestId, `${key}-${first}`, first);

        const answered = yield* readTask(seeded);
        const request = answered.child.runtimeRequests.find(
          (candidate) => candidate.id === requestId,
        );
        const answerMessages = answered.child.messages.filter(
          (message) => message.id === `async-answer:${requestId}`,
        );
        const continuations = answered.child.runs.filter(
          (run) => run.userMessageId === `async-answer:${requestId}`,
        );
        assert.equal(answerMessages.length, 1);
        assert.equal(continuations.length, 1);
        assert.equal(continuations[0]?.delegatedTaskId, undefined);
        if (first === "parent") {
          assert.include(answerMessages[0]!.text, "The issue scopes the migration to the server.");
          assert.deepEqual(request?.answeredBy, {
            type: "agent",
            threadId: seeded.parentThreadId,
            rationale: "The issue scopes the migration to the server.",
          });
          assert.deepEqual(
            [answerMessages[0]?.createdBy, answerMessages[0]?.senderThreadId],
            ["agent", seeded.parentThreadId],
          );
        } else {
          assert.deepEqual(request?.answeredBy, { type: "user" });
          assert.equal(answerMessages[0]?.createdBy, "user");
        }

        // The answer takes the task back to work, and its result is the continuation's.
        yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
          orchestrator.recoverDelegatedTask(seeded.childThreadId),
        );
        assert.deepEqual(
          [(yield* readTask(seeded)).task.status, (yield* readTask(seeded)).workState],
          ["running", "working"],
        );
        yield* endChildRun(
          seeded.childThreadId,
          { ...continuations[0]!, status: "running" },
          "completed",
        );
        const finished = yield* readTask(seeded);
        assert.deepEqual(
          [finished.tasks.length, finished.task.status, finished.workState],
          [1, "completed", "result_available"],
        );
      }),
  );

  it.effect(
    "keeps an escalated decision open for the user and reports the answer on the board",
    () =>
      Effect.gen(function* () {
        const seeded = yield* seedDelegatedTask("decision");
        const requestId = yield* ask(seeded, "decision");
        yield* endChildRun(seeded.childThreadId, seeded.childRun, "completed");
        const engine = yield* Orchestrator.OrchestratorV2;
        yield* reactToRequest(seeded, requestId);
        const target = { threadId: seeded.childThreadId, requestId };
        const missing = yield* Effect.exit(
          engine.dispatch({
            ...target,
            type: "runtime-request.agent-respond",
            responderThreadId: seeded.parentThreadId,
            commandId: CommandId.make("no-reason"),
            answers: { scope: "Server" },
          }),
        );
        assert.isTrue(Exit.isFailure(missing));
        const escalation = {
          reason: "Product scope needs a decision.",
          options: "Server limits migration. All also changes the client.",
          recommendation: "Server",
          reference: "#42",
        };
        const command = {
          ...target,
          type: "runtime-request.escalate" as const,
          responderThreadId: seeded.parentThreadId,
          escalation,
          commandId: CommandId.make("escalate"),
        };
        yield* Effect.flip(
          engine.dispatch({
            ...command,
            responderThreadId: seeded.childThreadId,
            commandId: CommandId.make("self"),
          }),
        );
        const store = yield* ProjectionStore.ProjectionStoreV2;
        assert.isTrue(
          (yield* store.getThreadShell(seeded.childThreadId))?.pendingRuntimeRequest
            ?.awaitingDelegator,
        );
        yield* engine.dispatch(command);
        yield* engine.dispatch(command);
        assert.isTrue(
          (yield* store.getThreadShell(seeded.childThreadId))?.pendingRuntimeRequest?.userOnly,
        );
        yield* reactToRequest(seeded, requestId);
        assert.isFalse(
          (yield* store.getThreadRecords(seeded.parentThreadId, ["runs"])).runs.some(
            (r) =>
              r.status === "queued" &&
              r.userMessageId?.startsWith("message:delegated-task-question:"),
          ),
        );
        const held = yield* readTask(seeded);
        assert.equal(held.workState, "waiting_for_decision");
        assert.deepEqual(
          held.child.runtimeRequests.find((r) => r.id === requestId)?.escalation,
          escalation,
        );
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const readBoard = projections.listDirectAppOwnedTasks(seeded.parentThreadId, {
          finishedLimit: 10,
        });
        assert.deepEqual((yield* readBoard).tasks[0]?.question?.escalation, escalation);
        yield* Effect.flip(answerFrom(seeded, requestId, "late-parent", "parent"));
        yield* answerFrom(seeded, requestId, "user-decides", "user");
        const resumed = yield* readTask(seeded);
        assert.deepEqual(
          resumed.child.runtimeRequests.find((r) => r.id === requestId)?.answeredBy,
          { type: "user" },
        );
        assert.equal(
          resumed.child.runs.filter((r) => r.userMessageId === `async-answer:${requestId}`).length,
          1,
        );
        assert.deepEqual((yield* readBoard).tasks[0]?.question?.answeredBy, { type: "user" });
      }),
  );

  it("queues a blocking answer for a steering session without receipts, such as Pi", () => {
    const pi = { supportsActiveSteering: true, reportsSteerAcceptance: undefined };
    assert.isFalse(Orchestrator.canSteerQuestionAnswer(true, pi));
    assert.isTrue(Orchestrator.canSteerQuestionAnswer(undefined, pi));
    assert.isTrue(
      Orchestrator.canSteerQuestionAnswer(true, { ...pi, reportsSteerAcceptance: true }),
    );
    assert.isFalse(
      Orchestrator.canSteerQuestionAnswer(true, {
        supportsActiveSteering: false,
        reportsSteerAcceptance: true,
      }),
    );
  });

  it.effect("keeps a blocking answer queued when Send now cannot confirm receipt", () =>
    Effect.gen(function* () {
      const seeded = yield* seedDelegatedTask("send-now");
      const id = yield* ask(seeded, "send-now");
      yield* answerFrom(seeded, id, "answer-now", "user");
      const queued = (yield* readTask(seeded)).child.runs.find(
        (r) => r.userMessageId === `async-answer:${id}`,
      )!;
      assert.equal(queued.status, "queued");
      const engine = yield* Orchestrator.OrchestratorV2;
      const error = yield* Effect.flip(
        engine.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("send-answer-now"),
          threadId: seeded.childThreadId,
          queuedRunId: queued.id,
          targetRunId: seeded.childRun.id,
        }),
      );
      assert.include(String(error.cause), "receipt");
      const after = (yield* readTask(seeded)).child.runs.find((r) => r.id === queued.id)!;
      assert.equal(after.status, "queued");
      assert.isUndefined(after.steerWhenReadyRunId);

      const original = (yield* readTask(seeded)).child.messages.find(
        (message) => message.id === seeded.childRun.userMessageId,
      )!;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("compacting"),
            threadId: seeded.childThreadId,
            runId: seeded.childRun.id,
            occurredAt: yield* DateTime.now,
            type: "message.updated",
            payload: { ...original, text: "/compact", attachments: [] },
          },
        ],
      });
      const result = yield* engine.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("skip-compact"),
        threadId: seeded.childThreadId,
        queuedRunId: queued.id,
        targetRunId: seeded.childRun.id,
      });
      assert.isTrue(
        result.storedEvents.some(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === seeded.childRun.id &&
            event.payload.status === "interrupted",
        ),
      );
      const remaining = (yield* readTask(seeded)).child.runs.find((r) => r.id === queued.id)!;
      assert.equal(remaining.status, "queued");
      assert.isUndefined(remaining.steerWhenReadyRunId);
    }),
  );

  it.effect("does not let the parent's answer authorize the next tool call", () =>
    Effect.gen(function* () {
      const seeded = yield* seedDelegatedTask("approval");
      const id = yield* ask(seeded, "approval");
      yield* endChildRun(seeded.childThreadId, seeded.childRun, "completed");
      yield* answerFrom(seeded, id, "specification", "parent");
      const { child } = yield* readTask(seeded);
      const next = child.runs.find((run) => run.userMessageId === `async-answer:${id}`)!;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const requestId = RuntimeRequestId.make("permission-after-specification");
      const common = { threadId: seeded.childThreadId, runId: next.id, occurredAt: now };
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const answer = child.messages.find((m) => m.id === next.userMessageId)!;
      const readBoard = projection.listDirectAppOwnedTasks(seeded.parentThreadId, {
        finishedLimit: 10,
      });
      assert.isFalse((yield* readBoard).tasks[0]?.question?.resumed);
      yield* sink.write({
        events: [
          {
            ...common,
            type: "message.updated",
            id: EventId.make("answer-steered"),
            runId: seeded.childRun.id,
            payload: { ...answer, runId: seeded.childRun.id },
          },
        ],
      });
      const item = (yield* projection.getThreadRecords(seeded.childThreadId, [
        "turnItems",
      ])).turnItems.find((i) => i.type === "user_message" && i.messageId === answer.id);
      if (item?.type !== "user_message") throw new Error("missing answer item");
      for (const status of ["pending", "cancelled", "completed"] as const) {
        yield* sink.write({
          events: [
            {
              ...common,
              type: "turn-item.updated",
              id: EventId.make("receipt-" + status),
              runId: seeded.childRun.id,
              payload: { ...item, runId: seeded.childRun.id, inputIntent: "steer", status },
            },
          ],
        });
        assert.equal((yield* readBoard).tasks[0]?.question?.resumed, status === "completed");
      }
      yield* sink.write({
        events: [
          {
            ...common,
            type: "turn-item.updated",
            id: EventId.make("requeued-item"),
            payload: item,
          },
        ],
      });
      yield* sink.write({
        events: [
          {
            ...common,
            type: "message.updated",
            id: EventId.make("answer-requeued"),
            payload: answer,
          },
        ],
      });
      yield* sink.write({
        events: [
          {
            ...common,
            id: EventId.make("approval-running"),
            type: "run.updated",
            payload: { ...next, status: "running", startedAt: now },
          },
          {
            ...common,
            id: EventId.make("permission-pending"),
            type: "runtime-request.updated",
            payload: {
              id: requestId,
              nodeId: next.rootNodeId!,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("fixture"),
              },
              createdAt: now,
              resolvedAt: null,
            },
          },
        ],
      });
      yield* Effect.flip(answerFrom(seeded, requestId, "cannot-approve", "parent"));
      const after = yield* readTask(seeded);
      assert.equal(after.child.runtimeRequests.find((r) => r.id === requestId)?.status, "pending");
      const board = yield* (yield* ProjectionStore.ProjectionStoreV2).listDirectAppOwnedTasks(
        seeded.parentThreadId,
        { finishedLimit: 10 },
      );
      assert.deepEqual(
        board.tasks[0]?.question?.answeredBy,
        child.runtimeRequests.find((r) => r.id === id)?.answeredBy,
      );
      assert.isTrue(board.tasks[0]?.question?.resumed);
    }),
  );

  it.effect.each(["completed", "interrupted"] as const)(
    "recovers a blocking wait after the caller switches to always and ends %s without deciding",
    (status) =>
      Effect.gen(function* () {
        const seeded = yield* seedDelegatedTask("wait-mode-" + status, "settled_only");
        const id = yield* ask(seeded, "wait-mode-" + status);
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = seeded.parentThreadId;
        const read = store.getThreadRecords(threadId, ["runs", "messages"]);
        const parent = (yield* read).runs[0]!;
        yield* reactToRequest(seeded, id);
        assert.lengthOf((yield* read).runs, 1);
        yield* Orchestrator.OrchestratorV2.use((engine) =>
          engine.dispatch({
            type: "delegated_task.wake-policy",
            commandId: CommandId.make("wait-finished-" + status),
            parentThreadId: threadId,
            taskId: seeded.task.id,
            completionWake: "always",
          }),
        );
        const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
        const finish = (run: OrchestrationV2Run) =>
          Effect.gen(function* () {
            const occurredAt = yield* DateTime.now;
            const event = {
              type: "run.updated" as const,
              threadId,
              id: EventId.make("wait-finished-" + run.id),
              runId: run.id,
              occurredAt,
              payload: { ...run, status, completedAt: occurredAt },
            };
            yield* (yield* EventSink.EventSinkV2).write({ events: [event] });
            yield* reactor.handle(event);
          });
        if (status === "interrupted") {
          const { storedEvents } = yield* Orchestrator.OrchestratorV2.use((engine) =>
            engine.dispatch({
              type: "run.interrupt",
              commandId: CommandId.make("interrupt-wait"),
              threadId,
              runId: parent.id,
            }),
          );
          const interrupted = (yield* read).runs.find((r) => r.id === parent.id)!;
          assert.equal(interrupted.status, status);
          assert.equal((yield* readTask(seeded)).task.completionDelivery?.state, "disposed");
          for (const { event } of storedEvents) yield* reactor.handle(event);
        } else {
          yield* finish(parent);
        }
        const wake = (yield* read).runs.find((r) => r.id !== parent.id);
        if (status === "interrupted") assert.isUndefined(wake);
        if (wake) yield* finish(wake);
        assert.isNull((yield* store.getRuntimeRequest(seeded.childThreadId, id))?.escalation);
      }),
  );

  it.effect("hands an unanswered wake to the user only after its own run ends", () =>
    Effect.gen(function* () {
      const seeded = yield* seedDelegatedTask("undecided");
      const id = yield* ask(seeded, "undecided");
      yield* reactToRequest(seeded, id);
      const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parent = yield* projections.getThreadRecords(seeded.parentThreadId, ["runs"]);
      const wake = parent.runs.find((r) =>
        r.userMessageId?.startsWith("message:delegated-task-question:"),
      )!;
      for (const run of [parent.runs[0]!, wake]) {
        yield* reactor.handle({
          id: EventId.make(`finished:${run.id}`),
          threadId: seeded.parentThreadId,
          runId: run.id,
          occurredAt: yield* DateTime.now,
          type: "run.updated",
          payload: { ...run, status: "completed" },
        });
        const question = yield* projections.getRuntimeRequest(seeded.childThreadId, id);
        assert.strictEqual(question?.escalation, run === wake ? null : undefined);
        assert.equal(question?.status, "pending");
      }
      yield* answerFrom(seeded, id, "after-fallback", "user");
    }),
  );

  it.effect.each(["event", "restart"] as const)(
    "finds a question steered into a running parent via %s",
    (via) =>
      Effect.gen(function* () {
        const seeded = yield* seedDelegatedTask("steered-" + via);
        const id = yield* ask(seeded, "steered-" + via);
        yield* reactToRequest(seeded, id);
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = seeded.parentThreadId;
        const parent = yield* projections.getThreadRecords(threadId, ["runs", "messages"]);
        const message = parent.messages.find((m) =>
          m.id.startsWith("message:delegated-task-question:"),
        )!;
        const run = parent.runs.find((r) => r.userMessageId !== message.id)!;
        const occurredAt = yield* DateTime.now;
        const event = {
          id: EventId.make("finished-" + via),
          type: "run.updated" as const,
          threadId,
          runId: run.id,
          occurredAt,
          payload: { ...run, status: "completed" as const, completedAt: occurredAt },
        };
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("steer-" + via),
              type: "message.updated",
              threadId,
              runId: run.id,
              occurredAt,
              payload: { ...message, runId: run.id },
            },
            event,
          ],
        });
        if (via === "event") {
          const earlier = RuntimeRequestId.make("already-answered");
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("racing-steer"),
                type: "message.updated",
                threadId,
                runId: run.id,
                occurredAt,
                payload: {
                  ...message,
                  id: MessageId.make(`message:delegated-task-question:${threadId}:${earlier}`),
                  runId: run.id,
                  createdAt: DateTime.subtract(message.createdAt, { seconds: 1 }),
                },
              },
            ],
          });
          const reactor = yield* isolatedReactor({
            projections: (store) => ({
              ...store,
              getRuntimeRequest: (child, requestId) =>
                store.getRuntimeRequest(child, requestId === earlier ? id : requestId),
            }),
          });
          yield* reactor.handle(event);
        } else yield* reactToRequest(seeded, id);
        assert.isNull((yield* projections.getRuntimeRequest(seeded.childThreadId, id))?.escalation);
      }),
  );

  it.effect("recovers a missed wake cancellation without waking the parent again", () =>
    Effect.gen(function* () {
      const seeded = yield* seedDelegatedTask("lost-cancel");
      const id = yield* ask(seeded, "lost-cancel");
      yield* reactToRequest(seeded, id);
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parent = yield* projections.getThreadRecords(seeded.parentThreadId, ["runs"]);
      const wake = parent.runs.find((r) =>
        r.userMessageId?.startsWith("message:delegated-task-question:"),
      )!;
      yield* Orchestrator.OrchestratorV2.use((engine) =>
        engine.dispatch({
          type: "queued-run.cancel",
          threadId: seeded.parentThreadId,
          commandId: CommandId.make("cancel-delegator-wake"),
          runId: wake.id,
        }),
      );
      yield* reactToRequest(seeded, id);
      yield* reactToRequest(seeded, id);
      const question = yield* projections.getRuntimeRequest(seeded.childThreadId, id);
      assert.isNull(question?.escalation);
      assert.equal(question?.status, "pending");
      assert.lengthOf(
        (yield* projections.getThreadRecords(seeded.parentThreadId, ["runs"])).runs,
        parent.runs.length,
      );
    }),
  );

  it.effect.each(["user", "agent"] as const)(
    "routes a follow-up from %s to its decision owner",
    (author) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const seeded = yield* seedDelegatedTask("followup-" + author);
        yield* endChildRun(seeded.childThreadId, seeded.childRun, "completed");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("followup-message-" + author),
          threadId: seeded.childThreadId,
          messageId: MessageId.make("message:followup-" + author),
          text: "Also plan the client caches",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          ...(author === "user"
            ? { createdBy: "user" as const, creationSource: "web" as const }
            : {
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                senderThreadId: ThreadId.make("other-agent"),
              }),
        });
        const queued = (yield* readTask(seeded)).child.runs.find(
          (run) => run.userMessageId === "message:followup-" + author,
        )!;
        const now = yield* DateTime.now;
        const followUpRun = { ...queued, status: "running" as const, startedAt: now };
        yield* eventSink.write({
          commandId: CommandId.make("command:runtime-reconcile:followup-running-" + author),
          events: [
            {
              id: EventId.make("event:followup-running-" + author),
              type: "run.updated",
              threadId: seeded.childThreadId,
              runId: queued.id,
              occurredAt: now,
              payload: followUpRun,
            },
          ],
        });
        const requestId = yield* ask(seeded, "followup-" + author, followUpRun);
        yield* endChildRun(seeded.childThreadId, followUpRun, "completed");
        const followUpOf = Effect.map(readTask(seeded), ({ tasks }) =>
          tasks.find((task) => task.id === queued.delegatedTaskId),
        );
        assert.deepEqual(
          [(yield* followUpOf)?.status, (yield* followUpOf)?.result],
          ["waiting", null],
        );

        yield* reactToRequest(seeded, requestId);
        const pending = (yield* readTask(seeded)).child.runtimeRequests.find(
          (r) => r.id === requestId,
        );
        assert.strictEqual(pending?.escalation, author === "user" ? undefined : null);
        yield* answerFrom(
          seeded,
          requestId,
          "followup-" + author,
          author === "user" ? "parent" : "user",
        );
        const continuation = (yield* readTask(seeded)).child.runs.find(
          (run) => run.userMessageId === `async-answer:${requestId}`,
        )!;
        assert.equal(continuation.delegatedTaskId, queued.delegatedTaskId);
        yield* orchestrator.recoverDelegatedTask(seeded.childThreadId);
        assert.equal((yield* followUpOf)?.status, "running");
        yield* endChildRun(
          seeded.childThreadId,
          { ...continuation, status: "running" },
          "completed",
        );
        const finished = yield* readTask(seeded);
        assert.deepEqual([finished.tasks.length, (yield* followUpOf)?.status], [2, "completed"]);
      }),
  );

  it.effect("ends the wait on dismiss without resuming the child", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const seeded = yield* seedDelegatedTask("dismiss");
      const requestId = yield* ask(seeded, "dismiss");
      yield* endChildRun(seeded.childThreadId, seeded.childRun, "completed");
      yield* orchestrator.dispatch({
        type: "thread.user-input.dismiss",
        commandId: CommandId.make("dismiss-question"),
        threadId: seeded.childThreadId,
        requestId,
      });
      yield* reactToRequest(seeded, requestId);
      const ended = yield* readTask(seeded);
      assert.deepEqual(
        [
          ended.child.runtimeRequests.find((request) => request.id === requestId)?.decision,
          ended.child.runs.length,
          ended.child.messages.some((message) => message.id === `async-answer:${requestId}`),
          ended.task.status,
          ended.workState,
        ],
        ["cancel", 1, false, "completed", "result_available"],
      );
    }),
  );

  it.effect("rejects an answer once the task that asked was cancelled", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const seeded = yield* seedDelegatedTask("cancelled");
      const requestId = yield* ask(seeded, "cancelled");
      yield* endChildRun(seeded.childThreadId, seeded.childRun, "completed");
      const { task } = yield* readTask(seeded);
      yield* eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:cancelled-task"),
        events: [
          {
            id: EventId.make("event:cancelled-task"),
            type: "subagent.updated",
            threadId: seeded.parentThreadId,
            occurredAt: yield* DateTime.now,
            payload: { ...task, cancelledRunId: seeded.childRun.id },
          },
        ],
      });
      const late = yield* Effect.exit(answerFrom(seeded, requestId, "cancelled", "user"));
      assert.isTrue(Exit.isFailure(late));
      assert.isFalse(
        (yield* readTask(seeded)).child.messages.some(
          (message) => message.id === `async-answer:${requestId}`,
        ),
      );
    }),
  );

  it.effect.each(["stop", "cancel"] as const)(
    "ends the wait on %s and rejects a late answer",
    (ending) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const seeded = yield* seedDelegatedTask(`late-${ending}`);
        const requestId = yield* ask(seeded, `late-${ending}`);
        yield* endChildRun(seeded.childThreadId, seeded.childRun, "completed");
        const stop = {
          type: "thread.stop" as const,
          commandId: CommandId.make(`stop-late-${ending}`),
          threadId: seeded.childThreadId,
        };
        if (ending === "stop") {
          yield* orchestrator.dispatch(stop);
        } else {
          yield* orchestrator.cancelDelegatedTask({
            parentThreadId: seeded.parentThreadId,
            taskId: seeded.task.id,
            command: stop,
            stopDescendants: () => Effect.void,
          });
        }
        yield* reactToRequest(seeded, requestId);

        const late = yield* Effect.exit(answerFrom(seeded, requestId, `late-${ending}`, "parent"));
        assert.isTrue(Exit.isFailure(late));
        const ended = yield* readTask(seeded);
        assert.deepEqual(
          [
            ended.child.runtimeRequests.find((request) => request.id === requestId)?.status,
            ended.child.runs.length,
            ended.child.messages.some((message) => message.id === `async-answer:${requestId}`),
            ended.task.result !== null,
            ended.workState,
          ],
          ["resolved", 1, false, true, "result_available"],
        );
        // Stopping a finished turn leaves its own outcome; a cancel settles as interrupted.
        assert.equal(ended.task.status, ending === "stop" ? "completed" : "interrupted");
      }),
  );

  it.effect("notifies the parent of a question its server missed, once", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      const seeded = yield* seedDelegatedTask("restart");
      const requestId = yield* ask(seeded, "restart");
      yield* endChildRun(seeded.childThreadId, seeded.childRun, "completed");

      // No reactor saw the question, as after a restart; startup catches up from the record.
      const afterSequence = yield* eventSink.latestSequence();
      yield* reactor.start();
      const wake = yield* eventSink.stream({ afterSequence }).pipe(
        Stream.map((stored) => stored.event),
        Stream.filter(isWakeFor(seeded, requestId)),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(wake));

      const pending = (yield* projections.getThreadRecords(seeded.childThreadId, [
        "runtimeRequests",
      ])).runtimeRequests.find((request) => request.id === requestId)!;
      yield* reactor.handle({
        id: EventId.make("event:restart-question-again"),
        type: "runtime-request.updated",
        threadId: seeded.childThreadId,
        occurredAt: yield* DateTime.now,
        payload: pending,
      });
      const wakes = (yield* projections.getThreadRecords(seeded.parentThreadId, [
        "messages",
      ])).messages.filter((message) => message.text.includes(`requestId ${requestId}.`));
      assert.equal(wakes.length, 1);
      assert.include(wakes[0]?.text, "is blocked on a question");
    }),
  );

  it.effect("notifies the parent of a question asked while startup reads missed ones", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const seeded = yield* seedDelegatedTask("startup-gap");
      const afterSequence = yield* eventSink.latestSequence();
      const asked = yield* Deferred.make<RuntimeRequestId>();
      const reactor = yield* isolatedReactor({
        // The question commits after the read but before the reactor follows new events.
        projections: (store) => ({
          ...store,
          getBlockingQuestionThreadIds: () =>
            store.getBlockingQuestionThreadIds().pipe(
              Effect.tap(() =>
                ask(seeded, "startup-gap").pipe(
                  Effect.flatMap((requestId) => Deferred.succeed(asked, requestId)),
                  Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
                  Effect.orDie,
                ),
              ),
            ),
        }),
      });
      yield* reactor.start();
      const requestId = yield* Deferred.await(asked);
      const wake = yield* eventSink.stream({ afterSequence }).pipe(
        Stream.map((stored) => stored.event),
        Stream.filter(isWakeFor(seeded, requestId)),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(wake));
    }),
  );

  it.effect.each(["recover", "cancel"] as const)(
    "ends the wait after a failure to %s while the server keeps running",
    (failing) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const key = `transient-${failing}`;
        const seeded = yield* seedDelegatedTask(key);
        const requestId = yield* ask(seeded, key);
        yield* endChildRun(seeded.childThreadId, seeded.childRun, "completed");
        const recovered = yield* Deferred.make<void>();
        let recoveries = 0;
        let cancels = 0;
        const reactor = yield* isolatedReactor({
          engine: (engine) => ({
            ...engine,
            // A rejected cancel keeps its receipt, so it fails the same way on every retry.
            dispatch: (command) => {
              if (command.type !== "queued-run.cancel" || failing !== "cancel") {
                return engine.dispatch(command);
              }
              cancels += 1;
              return Effect.fail(
                new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "rejected",
                }),
              );
            },
            recoverDelegatedTask: (threadId, options) => {
              recoveries += 1;
              return failing === "recover" && recoveries === 1
                ? Effect.fail(
                    new Orchestrator.OrchestratorProjectionError({ threadId, cause: "transient" }),
                  )
                : engine
                    .recoverDelegatedTask(threadId, options)
                    .pipe(Effect.ensuring(Deferred.succeed(recovered, undefined)));
            },
          }),
        });
        // Queues the parent's wake, which the dismissal then cancels.
        yield* reactToRequest(seeded, requestId, reactor);
        yield* orchestrator.dispatch({
          type: "thread.user-input.dismiss",
          commandId: CommandId.make(`dismiss-${key}`),
          threadId: seeded.childThreadId,
          requestId,
        });
        yield* reactToRequest(seeded, requestId, reactor);
        if (failing === "recover") {
          // The terminal event stream may already have settled the child independently.
          assert.equal(recoveries, 1);
          yield* TestClock.adjust("1 second");
        }

        yield* Deferred.await(recovered);
        assert.equal(recoveries, failing === "recover" ? 2 : 1);
        const ended = yield* readTask(seeded);
        assert.deepEqual(
          [ended.task.status, ended.workState, cancels > 0],
          ["completed", "result_available", failing === "cancel"],
        );
      }),
  );

  it.effect("keeps an older user question visible while the delegator checks a new one", () =>
    Effect.gen(function* () {
      const seeded = yield* seedDelegatedTask("mixed-questions");
      const id = yield* ask(seeded, "mixed-questions");
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const held = (yield* projection.getRuntimeRequest(seeded.childThreadId, id))!;
      const { blocking: _, ...ordinary } = held;
      const requestId = RuntimeRequestId.make("mixed-ordinary");
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("mixed-ordinary"),
            type: "runtime-request.updated",
            threadId: seeded.childThreadId,
            runId: seeded.childRun.id,
            occurredAt: held.createdAt,
            payload: {
              ...ordinary,
              id: requestId,
              nodeId: seeded.childRun.rootNodeId!,
              createdAt: DateTime.subtract(held.createdAt, { seconds: 1 }),
            },
          },
        ],
      });
      const shell = yield* projection.getThreadShell(seeded.childThreadId);
      assert.equal(shell?.pendingRuntimeRequest?.id, requestId);
    }),
  );

  it.effect("refuses a second open question so one answer resumes the child once", () =>
    Effect.gen(function* () {
      const seeded = yield* seedDelegatedTask("second-question");
      const first = yield* ask(seeded, "second-question-first");
      const second = yield* Effect.flip(ask(seeded, "second-question-second"));
      assert.include(String(second.cause), "still waiting for an answer");
      yield* endChildRun(seeded.childThreadId, seeded.childRun, "completed");

      yield* answerFrom(seeded, first, "second-question", "parent");
      const answered = yield* readTask(seeded);
      assert.deepEqual(
        [
          answered.child.runtimeRequests.map((request) => [request.id, request.status]),
          answered.child.runs.filter((run) => run.userMessageId === `async-answer:${first}`).length,
        ],
        [[[first, "resolved"]], 1],
      );
    }),
  );

  it.effect.each(["parent", "user", "sibling"] as const)(
    "leaves a non-blocking question out of the decision wait (answered by %s)",
    (responder) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const key = `unchanged-${responder}`;
        const seeded = yield* seedDelegatedTask(key);
        const now = yield* DateTime.now;
        const request = (id: string, kind: "user_input" | "command") =>
          ({
            id: EventId.make(`event:${key}-${id}`),
            type: "runtime-request.updated",
            threadId: seeded.childThreadId,
            runId: seeded.childRun.id,
            occurredAt: now,
            payload: {
              id: RuntimeRequestId.make(`${key}-${id}`),
              nodeId: seeded.childRun.rootNodeId!,
              providerTurnId: null,
              nativeRequestRef: null,
              kind,
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: null,
            },
          }) satisfies OrchestrationV2DomainEvent;
        const questionId = RuntimeRequestId.make(`${key}-question`);
        yield* eventSink.write({
          events: [
            request("question", "user_input"),
            request("approval", "command"),
            {
              id: EventId.make(`event:${key}-question-item`),
              type: "turn-item.updated",
              threadId: seeded.childThreadId,
              runId: seeded.childRun.id,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`turn-item:${key}-question`),
                threadId: seeded.childThreadId,
                runId: seeded.childRun.id,
                nodeId: seeded.childRun.rootNodeId!,
                providerThreadId: seeded.childRun.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 100,
                status: "waiting",
                title: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "user_input_request",
                requestId: questionId,
                questions: askedQuestions,
                responseMode: "message",
              },
            },
          ],
        });
        const approval = yield* Effect.exit(
          orchestrator.dispatch({
            type: "runtime-request.agent-respond",
            commandId: CommandId.make(`${key}-answer-approval`),
            threadId: seeded.childThreadId,
            requestId: RuntimeRequestId.make(`${key}-approval`),
            answers: { approve: "yes" },
            responderThreadId: seeded.parentThreadId,
          }),
        );
        assert.isTrue(Exit.isFailure(approval));

        yield* endChildRun(seeded.childThreadId, seeded.childRun, "completed");
        const ended = yield* readTask(seeded);
        assert.deepEqual(
          [ended.task.status, ended.workState, ended.task.result !== null],
          ["completed", "result_available", true],
        );

        // A later answer continues the finished task as a follow-up, unless a stranger sent it.
        const siblingThreadId = ThreadId.make(`thread:${key}-sibling`);
        if (responder === "sibling") {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create-${key}-sibling`),
            threadId: siblingThreadId,
            projectId: ProjectId.make(`project:${key}`),
            title: "Sibling",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
        }
        yield* orchestrator.dispatch(
          responder === "user"
            ? {
                type: "runtime-request.respond",
                commandId: CommandId.make(`${key}-answer`),
                threadId: seeded.childThreadId,
                requestId: questionId,
                answers: { scope: "All" },
              }
            : {
                type: "runtime-request.agent-respond",
                commandId: CommandId.make(`${key}-answer`),
                threadId: seeded.childThreadId,
                requestId: questionId,
                answers: { scope: "All" },
                responderThreadId: responder === "parent" ? seeded.parentThreadId : siblingThreadId,
              },
        );
        const answered = yield* readTask(seeded);
        const continuation = answered.child.runs.find(
          (run) => run.userMessageId === `async-answer:${questionId}`,
        );
        const message = answered.child.messages.find(
          (candidate) => candidate.id === `async-answer:${questionId}`,
        );
        assert.deepEqual(
          [
            answered.tasks.length,
            continuation?.delegatedTaskId !== undefined,
            message?.createdBy,
            message?.senderThreadId,
          ],
          responder === "user"
            ? [2, true, "user", undefined]
            : responder === "parent"
              ? [2, true, "agent", seeded.parentThreadId]
              : [2, true, "agent", siblingThreadId],
        );
        const followup = answered.tasks.find((task) => task.id === continuation?.delegatedTaskId);
        assert.isDefined(followup);
        assert.equal(followup?.completionWake, responder === "sibling" ? undefined : "always");
      }),
  );
});
