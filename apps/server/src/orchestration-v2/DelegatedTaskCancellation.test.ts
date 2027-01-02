import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as EventStore from "./EventStore.ts";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerWithThreadManagement = <E, R>(
  threadManagement: Layer.Layer<ThreadManagementService.ThreadManagementService, E, R>,
) =>
  threadManagement.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerDatabase,
        ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
        EventStore.layer.pipe(Layer.provide(layerDatabase)),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-stop" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { databaseLayer: layerDatabase, runEffectWorker: false },
        ),
      ),
    ),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provide(NodeCrypto.layer),
  );
const layerTest = layerWithThreadManagement(ThreadManagementService.layer);
// The board reads a linked environment's task, then its follower reports the run there finished.
const layerRemoteTaskFinishesAfterBoardRead = Layer.effect(
  Orchestrator.OrchestratorV2,
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const reported = yield* Ref.make(false);
    return Orchestrator.OrchestratorV2.of({
      ...orchestrator,
      getThreadRecords: (threadId, fields, filter) =>
        orchestrator.getThreadRecords(threadId, fields, filter).pipe(
          Effect.tap(() =>
            filter?.subagentIds === undefined
              ? Effect.void
              : orchestrator.getThreadRecords(threadId, ["subagents"], filter).pipe(
                  Effect.flatMap(({ subagents }) => {
                    const task = subagents.find(
                      (candidate) =>
                        candidate.remoteChild !== undefined && candidate.result === null,
                    );
                    if (task === undefined) return Effect.void;
                    return Ref.getAndSet(reported, true).pipe(
                      Effect.flatMap((done) =>
                        done
                          ? Effect.void
                          : orchestrator.dispatch({
                              type: "delegated_task.remote.complete",
                              commandId: CommandId.make(`remote-task-complete:${task.id}`),
                              parentThreadId: threadId,
                              taskId: task.id,
                              status: "completed",
                              result: "Finished there.",
                              stoppedThere: "ran-out",
                            }),
                      ),
                    );
                  }),
                ),
          ),
        ),
    });
  }),
);

const pullRequest = (number: number) => ({
  host: "github.com",
  repository: "example/repo",
  number,
});

const createWatchingThread = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:thread-stop"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* watch(threadId, number);
  });

const watch = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`watch:${threadId}:${number}`),
      threadId,
      ...pullRequest(number),
      watching: true,
      link: { url: `https://github.com/example/repo/pull/${number}`, source: "agent" },
    });
  });

const send = (threadId: ThreadId, text: string, type: "start_immediately" | "queue_after_active") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type },
      createdBy: "user",
      creationSource: "web",
    });
  });

const delegate = (parentThreadId: ThreadId, task: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${task}`),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const projection = yield* orchestrator.getThreadProjection(parentThreadId);
    return projection.subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
  });

const threadState = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return {
      runs: projection.runs.map((run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`),
      watched: (projection.thread.pullRequests ?? [])
        .filter((link) => link.watch !== undefined)
        .map((link) => link.number),
    };
  });

it.effect(
  "the board's stop of chosen tasks disposes their delivery and drops only its queued turn",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:board-stop");
      yield* createWatchingThread(parentThreadId, 21);
      yield* send(parentThreadId, "work", "start_immediately");
      const runningChild = yield* delegate(parentThreadId, "board running task");
      const queuedChild = yield* delegate(parentThreadId, "board queued task");
      yield* send(queuedChild, "unrelated follow-up", "queue_after_active");
      const now = yield* DateTime.now;
      // A fresh task whose only run waits in the queue carries no delegatedTaskId.
      const queuedRun = (yield* orchestrator.getThreadProjection(queuedChild)).runs[0]!;
      yield* projections.apply({
        id: EventId.make("event:board-stop:queued"),
        type: "run.updated",
        threadId: queuedChild,
        runId: queuedRun.id,
        occurredAt: now,
        payload: { ...queuedRun, status: "queued" },
      });
      const preparing = (yield* orchestrator.getThreadProjection(runningChild)).runs[0]!;
      const projectRun = (status: "preparing" | typeof preparing.status) =>
        projections.apply({
          id: EventId.make(`event:board-stop:${status}`),
          type: "run.updated",
          threadId: runningChild,
          runId: preparing.id,
          occurredAt: now,
          payload: { ...preparing, status },
        });
      yield* projectRun("preparing");
      const starting = yield* threads.listDirectAppOwnedTasks(parentThreadId, {
        finishedLimit: 0,
        excludedLocalThreadIds: [runningChild, queuedChild],
      });
      assert.deepEqual(starting.preparingThreadIds, [runningChild]);
      yield* projectRun(preparing.status);
      const tasks = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
      const byChild = (threadId: ThreadId) =>
        tasks.find((task) => task.childThreadId === threadId)!;
      yield* projections.apply({
        id: EventId.make("event:board-stop:gone"),
        type: "subagent.updated",
        threadId: parentThreadId,
        runId: byChild(runningChild).runId!,
        nodeId: NodeId.make("node:board-stop:gone"),
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          ...byChild(runningChild),
          id: NodeId.make("node:board-stop:gone"),
          childThreadId: ThreadId.make("thread:board-stop:gone"),
        },
      });
      // A provider's own subagent is not a delegation the board lists.
      yield* projections.apply({
        id: EventId.make("event:board-stop:native"),
        type: "subagent.updated",
        threadId: parentThreadId,
        runId: byChild(runningChild).runId!,
        nodeId: NodeId.make("node:board-stop:native"),
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          ...byChild(runningChild),
          id: NodeId.make("node:board-stop:native"),
          origin: "provider_native",
          childThreadId: null,
        },
      });
      const listed = yield* threads.listDirectAppOwnedTasks(parentThreadId, { finishedLimit: 10 });
      assert.deepEqual(
        listed.tasks.map((task) => [task.id, task.childThreadLive]),
        [
          ["node:board-stop:gone", false],
          [byChild(queuedChild).id, true],
          [byChild(runningChild).id, true],
        ],
      );
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("board-stop:remote"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "board remote task",
        driver: ProviderDriverKind.make("codex"),
        modelSelection,
        remoteChild: {
          environmentId: EnvironmentId.make("environment:board-stop-remote"),
          threadId: ThreadId.make("thread:board-stop-remote"),
          runId: RunId.make("remote:original"),
          label: "Remote",
        },
      });
      const remoteTask = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.remoteChild !== undefined,
      )!;
      for (let index = 0; index < 12; index++) {
        yield* projections.apply({
          id: EventId.make(`event:board-stop:finished:${index}`),
          type: "subagent.updated",
          threadId: parentThreadId,
          runId: parentRun.id,
          occurredAt: now,
          payload: {
            ...byChild(runningChild),
            id: NodeId.make(`node:board-stop:finished:${index}`),
            childThreadId: null,
            status: "completed",
            startedAt: DateTime.subtract(now, { hours: index + 1 }),
            completedAt: DateTime.add(now, { seconds: index + 1 }),
            updatedAt: DateTime.add(now, { seconds: index + 1 }),
          },
        });
      }
      yield* projections.apply({
        id: EventId.make("event:board-stop:finished-worker"),
        type: "subagent.updated",
        threadId: parentThreadId,
        runId: parentRun.id,
        occurredAt: now,
        payload: {
          ...remoteTask,
          id: NodeId.make("node:board-stop:finished-worker"),
          status: "completed",
          completedAt: DateTime.add(now, { seconds: 20 }),
        },
      });
      const excludedRemoteTargets = [
        ...Array.from({ length: 999 }, (_, index) => ({
          environmentId: remoteTask.remoteChild!.environmentId,
          threadId: ThreadId.make(`thread:board-stop:worker:${index}`),
        })),
        remoteTask.remoteChild!,
      ];
      const filtered = yield* threads.listDirectAppOwnedTasks(parentThreadId, {
        finishedLimit: 10,
        excludedRemoteTargets,
      });
      assert.deepEqual(
        filtered.tasks.filter((task) => task.status === "completed").map((task) => task.id),
        Array.from({ length: 10 }, (_, index) => `node:board-stop:finished:${11 - index}`),
      );
      assert.equal(filtered.total, 15);
      const withoutLocalWorker = yield* threads.listDirectAppOwnedTasks(parentThreadId, {
        finishedLimit: 0,
        excludedLocalThreadIds: [runningChild, ThreadId.make("thread:board-stop:gone")],
        excludedRemoteTargets,
      });
      assert.deepEqual(
        withoutLocalWorker.tasks.map((task) => task.id),
        ["node:board-stop:gone", byChild(queuedChild).id],
      );
      assert.equal(withoutLocalWorker.total, 14);
      const parentRunsBefore = (yield* orchestrator.getThreadProjection(parentThreadId)).runs
        .length;

      const stopped = yield* threads.cancelDelegatedTasks({
        parentThreadId,
        taskIds: [byChild(runningChild).id, byChild(queuedChild).id, remoteTask.id],
        commandId: CommandId.make("board-stop"),
        reason: "Stopped from the PM board.",
      });
      assert.deepEqual(stopped, {
        cancelled: [byChild(runningChild).id, byChild(queuedChild).id, remoteTask.id],
        failed: [],
      });
      // The task there ends here as interrupted; its follower then stops the thread there.
      const remoteAfter = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === remoteTask.id,
      );
      assert.equal(remoteAfter?.status, "interrupted");
      const waiting = yield* threads.listDirectAppOwnedTasks(parentThreadId, { finishedLimit: 0 });
      assert.deepEqual(
        waiting.tasks.filter((row) => row.stopPending).map((row) => row.id),
        [remoteTask.id],
      );
      const remote = remoteTask.remoteChild!;
      const workerTarget = { threadId: remote.threadId, environmentId: remote.environmentId };
      const workerStatus = () =>
        threads.listDirectAppOwnedTasks(parentThreadId, {
          finishedLimit: 0,
          excludedLocalThreadIds: [runningChild],
          excludedRemoteTargets: [
            workerTarget,
            { ...workerTarget, environmentId: EnvironmentId.make("other") },
          ],
        });
      const reported = (stoppedThere: boolean, original = false) =>
        projections.apply({
          id: EventId.make(`event:board-stop:remote:${stoppedThere}:${original}`),
          type: "subagent.updated",
          threadId: parentThreadId,
          runId: parentRun.id,
          occurredAt: now,
          payload: {
            ...remoteAfter!,
            id: original ? remoteTask.id : NodeId.make("node:board-stop:finished-worker"),
            remoteChild: {
              ...remote,
              runId: original ? remote.runId! : RunId.make("remote:queued"),
              stoppedThere,
            },
          },
        });
      yield* reported(false);
      assert.deepEqual((yield* workerStatus()).pendingWorkerStops, [workerTarget]);
      yield* reported(true);
      assert.deepEqual((yield* workerStatus()).pendingWorkerStops, [workerTarget]);
      yield* reported(true, true);
      assert.deepEqual((yield* workerStatus()).pendingWorkerStops, []);
      assert.equal(remoteAfter?.completionDelivery?.state, "disposed");
      assert.deepEqual((yield* threadState(runningChild)).runs, ["interrupted"]);
      // Stop held the queued turn; cancelling the task then removed it.
      assert.deepEqual((yield* threadState(queuedChild)).runs, ["cancelled:held", "queued:held"]);
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* worker.drain();
      const after = yield* orchestrator.getThreadProjection(parentThreadId);
      for (const child of [runningChild, queuedChild]) {
        const task = after.subagents.find((candidate) => candidate.childThreadId === child)!;
        assert.equal(task.completionDelivery?.state, "disposed");
      }
      // The stopped children finished without waking their parent.
      assert.equal(after.runs.length, parentRunsBefore);
      // Stopping again commits nothing new and reports nothing stopped.
      const again = yield* threads.cancelDelegatedTasks({
        parentThreadId,
        taskIds: [byChild(runningChild).id],
        commandId: CommandId.make("board-stop-again"),
        reason: "Stopped from the PM board.",
      });
      assert.deepEqual(again.cancelled, []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { scope: "board", descendantState: "active", oldDelivery: "absent" },
  { scope: "board", descendantState: "terminal", oldDelivery: "absent" },
  { scope: "thread", descendantState: "active", oldDelivery: "absent" },
  { scope: "thread", descendantState: "terminal", oldDelivery: "absent" },
  { scope: "board", descendantState: "active", oldDelivery: "pending" },
  { scope: "board", descendantState: "terminal", oldDelivery: "pending" },
  { scope: "thread", descendantState: "active", oldDelivery: "pending" },
  { scope: "thread", descendantState: "terminal", oldDelivery: "pending" },
] as const)(
  "$scope stop respects its run scope when a follow-up has descendants from an older run ($descendantState, $oldDelivery)",
  ({ scope, descendantState, oldDelivery }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:board-descendants");
      yield* createWatchingThread(parentThreadId, 25);
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "original child");
      const oldGrandchild = yield* delegate(childThreadId, "older run grandchild");
      const oldDeepChild = yield* delegate(oldGrandchild, "older run deep child");
      const original = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      const originalRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:board-descendants:original-run"),
        type: "run.updated",
        threadId: childThreadId,
        runId: originalRun.id,
        occurredAt: now,
        payload: { ...originalRun, status: "completed", startedAt: now, completedAt: now },
      });
      yield* projections.apply({
        id: EventId.make("event:board-descendants:original-task"),
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...original,
          status: "completed",
          result: "Original result",
          completedAt: now,
          completionDelivery: { state: "acknowledged", observedByRunId: null },
        },
      });
      yield* send(childThreadId, "target follow-up", "start_immediately");
      const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id !== original.id,
      )!;
      assert.isDefined(followup);
      const targetGrandchild = yield* delegate(childThreadId, "target run grandchild");
      const targetDeepChild = yield* delegate(targetGrandchild, "target run deep child");
      const grandchildRun = (yield* orchestrator.getThreadProjection(targetGrandchild)).runs[0]!;
      yield* projections.apply({
        id: EventId.make("event:board-descendants:grandchild-run"),
        type: "run.updated",
        threadId: targetGrandchild,
        runId: grandchildRun.id,
        occurredAt: now,
        payload: { ...grandchildRun, status: "completed", completedAt: now },
      });
      yield* send(targetGrandchild, "independent work", "start_immediately");
      const independentDeepChild = yield* delegate(targetGrandchild, "independent deep child");
      const independentRun = (yield* orchestrator.getThreadProjection(targetGrandchild)).runs.at(
        -1,
      )!;
      assert.include(["preparing", "starting", "running"], independentRun.status);
      const grandchildTask = (yield* orchestrator.getThreadProjection(
        childThreadId,
      )).subagents.find((task) => task.childThreadId === targetGrandchild)!;
      if (descendantState === "terminal") {
        yield* projections.apply({
          id: EventId.make("event:board-descendants:terminal-task"),
          type: "subagent.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...grandchildTask,
            status: "completed",
            result: "Already delivered",
            completedAt: now,
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          },
        });
      }
      const grandchildTaskBefore = (yield* orchestrator.getThreadProjection(
        childThreadId,
      )).subagents.find((task) => task.id === grandchildTask.id)!;
      const sourceRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[1]!;
      for (const state of ["owed", "finished"] as const) {
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make(`board-descendants:remote:${state}`),
          parentThreadId: childThreadId,
          parentRunId: sourceRun.id,
          parentNodeId: sourceRun.rootNodeId!,
          task: `remote ${state}`,
          driver: ProviderDriverKind.make("codex"),
          modelSelection,
          remoteChild: {
            environmentId: EnvironmentId.make("environment:board-descendants:remote"),
            threadId: ThreadId.make(`thread:board-descendants:remote:${state}`),
            label: "Remote",
          },
          completionWake: "always",
        });
      }
      const remoteTasks = (yield* orchestrator.getThreadProjection(childThreadId)).subagents;
      const owedRemote = remoteTasks.find((task) => task.prompt === "remote owed")!;
      const finishedRemote = remoteTasks.find((task) => task.prompt === "remote finished")!;
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("board-descendants:remote:complete"),
        parentThreadId: childThreadId,
        taskId: finishedRemote.id,
        status: "completed",
        result: "Finished there.",
        stoppedThere: "ran-out",
      });
      if (oldDelivery === "pending") {
        const before = yield* orchestrator.getThreadProjection(childThreadId);
        const oldTask = before.subagents.find((task) => task.childThreadId === oldGrandchild)!;
        yield* projections.apply({
          id: EventId.make("event:board-descendants:old-delivery"),
          type: "subagent.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: { ...oldTask, completionDelivery: { state: "pending", observedByRunId: null } },
        });
        const oldRun = before.runs.find((run) => run.id === originalRun.id)!;
        yield* projections.apply({
          id: EventId.make("event:board-descendants:old-cohort"),
          type: "run.updated",
          threadId: childThreadId,
          runId: oldRun.id,
          occurredAt: now,
          payload: {
            ...oldRun,
            delegatedCompletion: { disposition: "open", nextGeneration: 1, delivery: null },
          },
        });
      }
      const childBefore = yield* orchestrator.getThreadProjection(childThreadId);
      const oldTaskBefore = childBefore.subagents.find(
        (task) => task.childThreadId === oldGrandchild,
      )!;
      const oldCohortBefore = childBefore.runs.find(
        (run) => run.id === originalRun.id,
      )!.delegatedCompletion;
      const finishedBefore = childBefore.subagents.find((task) => task.id === finishedRemote.id)!;
      const wake = (projection: typeof childBefore) =>
        projection.runs
          .filter((run) => run.delegatedCompletion?.delivery?.taskIds.includes(finishedRemote.id))
          .map((run) => ({
            id: run.id,
            delivery: run.delegatedCompletion,
          }));
      const wakeBefore = wake(childBefore);
      assert.equal(finishedBefore.completionDelivery?.state, "claimed");
      assert.lengthOf(wakeBefore, 1);
      const eventStore = yield* EventStore.EventStoreV2;
      const afterSequence = yield* eventStore.latestSequence({ threadId: childThreadId });
      const independentBefore = yield* threadState(independentDeepChild);
      const oldStates = yield* Effect.forEach([oldGrandchild, oldDeepChild], threadState);
      const commandId = CommandId.make("board-descendants:stop");
      if (scope === "board") {
        const stopped = yield* threads.cancelDelegatedTasks({
          parentThreadId,
          taskIds: [followup.id],
          commandId,
          reason: "Stopped from the PM board.",
        });
        assert.deepEqual(stopped.cancelled, [followup.id]);
        assert.deepEqual(stopped.failed, []);
        assert.deepEqual(wake(yield* orchestrator.getThreadProjection(childThreadId)), wakeBefore);
      } else {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId,
          threadId: childThreadId,
          stopDelegatedTasks: false,
        });
        yield* threads.stopDelegatedTasks({ threadId: childThreadId, commandId });
      }
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      const childAfterStop = yield* orchestrator.getThreadProjection(childThreadId);
      const oldTaskAfter = childAfterStop.subagents.find((task) => task.id === oldTaskBefore.id)!;
      if (scope === "board") {
        assert.deepEqual(oldTaskAfter, oldTaskBefore);
        assert.deepEqual(
          childAfterStop.runs.find((run) => run.id === originalRun.id)!.delegatedCompletion,
          oldCohortBefore,
        );
      } else {
        assert.equal(oldTaskAfter.completionDelivery?.state, "disposed");
      }
      assert.deepEqual((yield* threadState(childThreadId)).runs.slice(0, 2), [
        "completed",
        "interrupted",
      ]);
      assert.deepEqual((yield* threadState(targetGrandchild)).runs, [
        "completed",
        scope === "board" ? independentRun.status : "interrupted",
      ]);
      assert.deepEqual((yield* threadState(targetDeepChild)).runs, ["interrupted"]);
      if (scope === "board") {
        const grandchildAfter = yield* orchestrator.getThreadProjection(targetGrandchild);
        const stoppedDeepTask = grandchildAfter.subagents.find(
          (task) => task.childThreadId === targetDeepChild,
        )!;
        assert.equal(stoppedDeepTask.completionDelivery?.state, "disposed");
        assert.isFalse(
          grandchildAfter.runs.some((run) =>
            run.delegatedCompletion?.delivery?.taskIds.includes(stoppedDeepTask.id),
          ),
        );
        const after = (yield* orchestrator.getThreadProjection(childThreadId)).subagents.find(
          (task) => task.id === grandchildTask.id,
        )!;
        assert.deepEqual(after, grandchildTaskBefore);
        const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
        assert.deepEqual(
          childAfter.subagents.find((task) => task.id === finishedRemote.id),
          finishedBefore,
        );
        assert.deepEqual(wake(childAfter), wakeBefore);
        // A reserved wake may be enqueued before or during the stop.
        const deliveries = childAfter.runs.filter(
          (run) => run.userMessageId === wakeBefore[0]!.delivery!.delivery!.messageId,
        );
        assert.lengthOf(deliveries, 1);
        assert.include(["queued", "starting"], deliveries[0]!.status);
        const owedAfter = childAfter.subagents.find((task) => task.id === owedRemote.id)!;
        assert.equal(owedAfter.status, "interrupted");
        assert.equal(owedAfter.completionDelivery?.state, "disposed");
        assert.isFalse(
          childAfter.runs.some((run) =>
            run.delegatedCompletion?.delivery?.taskIds.includes(owedRemote.id),
          ),
        );
        const updates = yield* eventStore
          .read({
            afterSequence,
            threadId: childThreadId,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "subagent.updated" && event.payload.id === owedRemote.id,
            ),
            Stream.runCollect,
          );
        assert.equal(new Set(Array.from(updates, (stored) => stored.commandId)).size, 1);
      } else {
        const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
        assert.equal(
          childAfter.subagents.find((task) => task.id === finishedRemote.id)?.completionDelivery
            ?.state,
          "disposed",
        );
      }
      assert.deepEqual(
        yield* threadState(independentDeepChild),
        scope === "board" ? independentBefore : { runs: ["interrupted"], watched: [] },
      );
      const oldAfter = yield* Effect.forEach([oldGrandchild, oldDeepChild], threadState);
      assert.deepEqual(
        oldAfter,
        scope === "board"
          ? oldStates
          : oldStates.map(() => ({ runs: ["interrupted"], watched: [] })),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["user", "monitor"] as const)(
  "the board's stop leaves another %s turn in the child running and a finished task's wake intact",
  (otherWork) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:board-owned");
      yield* createWatchingThread(parentThreadId, 24);
      yield* send(parentThreadId, "work", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "board owned task");
      const original = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      const now = yield* DateTime.now;
      const spawnRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      yield* projections.apply({
        id: EventId.make("event:board-owned:original"),
        type: "run.updated",
        threadId: childThreadId,
        runId: spawnRun.id,
        occurredAt: now,
        payload: { ...spawnRun, status: "completed", startedAt: now, completedAt: now },
      });
      yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: spawnRun.id });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("board-owned:other-work"),
        threadId: childThreadId,
        messageId: MessageId.make("message:board-owned:other-work"),
        text: "other work",
        attachments: [],
        dispatchMode: {
          type: otherWork === "monitor" ? "queue_after_active" : "start_immediately",
        },
        createdBy: otherWork === "monitor" ? "agent" : "user",
        creationSource: otherWork === "monitor" ? "server" : "web",
        ...(otherWork === "monitor"
          ? {
              notification: {
                source: { kind: "monitor" as const },
                outcome: "updated" as const,
                summary: "Other background work updated",
              },
            }
          : {}),
      });
      yield* send(childThreadId, "queued work", "queue_after_active");
      yield* send(childThreadId, "finished work", "queue_after_active");
      const [, otherRun, queuedRun, finishedRun] = (yield* orchestrator.getThreadProjection(
        childThreadId,
      )).runs;
      const followUp = (id: string, status: "pending" | "running") => ({
        ...original,
        id: NodeId.make(`node:board-owned:${id}`),
        status,
        result: null,
        completedAt: null,
        completionDelivery: { state: "pending" as const, observedByRunId: null },
      });
      const queued = followUp("queued", "pending");
      // Its run ended after the board read it as active; its parent row is not settled yet.
      const finished = followUp("finished", "running");
      for (const task of [queued, finished]) {
        yield* projections.apply({
          id: EventId.make(`event:board-owned:${task.id}`),
          type: "subagent.updated",
          threadId: parentThreadId,
          runId: original.runId!,
          nodeId: task.id,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: task,
        });
      }
      for (const [run, payload] of [
        [queuedRun!, { ...queuedRun!, delegatedTaskId: queued.id }],
        [
          finishedRun!,
          {
            ...finishedRun!,
            delegatedTaskId: finished.id,
            status: "completed" as const,
            startedAt: now,
            completedAt: now,
          },
        ],
      ] as const) {
        yield* projections.apply({
          id: EventId.make(`event:board-owned:${run.id}`),
          type: "run.updated",
          threadId: childThreadId,
          runId: run.id,
          occurredAt: now,
          payload,
        });
      }
      const otherStatus = otherRun!.status;
      assert.include(["preparing", "starting", "running"], otherStatus);

      const stopped = yield* threads.cancelDelegatedTasks({
        parentThreadId,
        taskIds: [finished.id, queued.id],
        commandId: CommandId.make("board-owned"),
        reason: "Stopped from the PM board.",
      });
      assert.deepEqual(stopped.cancelled, [queued.id]);
      assert.deepEqual(
        stopped.failed.map(({ taskId, cause }) => [taskId, (cause as { reason: string }).reason]),
        [[finished.id, "no_run"]],
      );
      // Only the selected task's queued turn ended; the other turn in its child kept running.
      assert.deepEqual((yield* threadState(childThreadId)).runs, [
        "completed",
        otherStatus,
        "cancelled",
        "completed",
      ]);
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* worker.drain();
      const task = (id: NodeId) =>
        Effect.map(orchestrator.getThreadProjection(parentThreadId), (projection) =>
          projection.subagents.find((candidate) => candidate.id === id)!,
        );
      assert.equal((yield* task(queued.id)).status, "cancelled");
      assert.equal((yield* task(queued.id)).completionDelivery?.state, "disposed");
      // The finished task still settles normally, with its wake.
      yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: finishedRun!.id });
      assert.equal((yield* task(finished.id)).status, "completed");
      assert.equal((yield* task(finished.id)).cancelledRunId, undefined);
      assert.include(["pending", "claimed"], (yield* task(finished.id)).completionDelivery?.state);
      const delivering = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.flatMap(
        (run) => run.delegatedCompletion?.delivery?.taskIds ?? [],
      );
      assert.notInclude(delivering, queued.id);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["active", "finished after the board read it"] as const)(
  "the board stops a linked environment's task only while its result is owed (%s)",
  (state) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const eventStore = yield* EventStore.EventStoreV2;
      const parentThreadId = ThreadId.make(`thread:board-remote:${state}`);
      yield* createWatchingThread(parentThreadId, 25);
      yield* send(parentThreadId, "work", "start_immediately");
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make(`board-remote:${state}:request`),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "board remote task",
        driver: ProviderDriverKind.make("codex"),
        modelSelection,
        remoteChild: {
          environmentId: EnvironmentId.make("environment:board-remote"),
          threadId: ThreadId.make("thread:board-remote:there"),
          label: "Remote",
        },
        completionWake: "always",
      });
      const readTask = Effect.map(orchestrator.getThreadProjection(parentThreadId), (projection) =>
        projection.subagents.find((task) => task.remoteChild !== undefined)!,
      );
      const requested = yield* readTask;
      const parentRunsBefore = (yield* orchestrator.getThreadProjection(parentThreadId)).runs
        .length;
      const afterSequence = yield* eventStore.latestSequence({ threadId: parentThreadId });

      const stopped = yield* threads.cancelDelegatedTasks({
        parentThreadId,
        taskIds: [requested.id],
        commandId: CommandId.make(`board-remote:${state}`),
        reason: "Stopped from the PM board.",
      });
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* worker.drain();
      const task = yield* readTask;
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const updates = yield* eventStore
        .read({ afterSequence, threadId: parentThreadId, eventType: "subagent.updated" })
        .pipe(
          Stream.filter(
            ({ event }) => event.type === "subagent.updated" && event.payload.id === requested.id,
          ),
          Stream.runCollect,
        );
      const observed = {
        cancelled: stopped.cancelled,
        failed: stopped.failed.map(({ cause }) => (cause as { reason: string }).reason),
        status: task.status,
        delivery: task.completionDelivery?.state,
        remoteChild: task.remoteChild,
        commits: new Set(Array.from(updates, (stored) => stored.commandId)).size,
        woken: parent.runs.some((run) =>
          run.delegatedCompletion?.delivery?.taskIds.includes(requested.id),
        ),
      };
      if (state === "active") {
        // One commit stops it here and drops its wake; the follower then stops the run there.
        assert.deepEqual(observed, {
          cancelled: [requested.id],
          failed: [],
          status: "interrupted",
          delivery: "disposed",
          remoteChild: requested.remoteChild,
          commits: 1,
          woken: false,
        });
        assert.equal(parent.runs.length, parentRunsBefore);
      } else {
        // Its result came first: it keeps its wake and owes no stop there.
        assert.deepEqual(observed, {
          cancelled: [],
          failed: ["no_run"],
          status: "completed",
          delivery: "claimed",
          remoteChild: { ...requested.remoteChild!, stoppedThere: true },
          commits: 1,
          woken: true,
        });
      }
    }).pipe(
      Effect.provide(
        layerWithThreadManagement(
          state === "active"
            ? ThreadManagementService.layer
            : ThreadManagementService.layer.pipe(
                Layer.provide(layerRemoteTaskFinishesAfterBoardRead),
              ),
        ),
      ),
    ),
);
