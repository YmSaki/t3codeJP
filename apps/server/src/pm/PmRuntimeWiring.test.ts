import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MetaProjectError,
  NodeId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Subagent,
  PmDispatchError,
  ProjectId,
  ProviderInstanceId,
  ServerSettings,
  type OrchestrationV2DomainEvent,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import migrate107 from "../persistence/Migrations/107_PmOrchestration.ts";
import migrate112 from "../persistence/Migrations/112_PmDispatchIdempotency.ts";
import * as PmService from "./PmService.ts";
import * as PmStore from "./PmStore.ts";
import {
  makePmRuntimeOptions,
  type PmRuntimeDeps,
  runPmWorkerStatusSync,
} from "./PmRuntimeWiring.ts";

const here = EnvironmentId.make("env-here");
const there = EnvironmentId.make("env-there");
const projectId = ProjectId.make("proj-web");
const pmThreadId = ThreadId.make("thread-pm");
const codex = ProviderInstanceId.make("codex");
const codexWork = ProviderInstanceId.make("codex-work");
const projectDefaultSelection = { instanceId: codexWork, model: "gpt-5" };
const projectDefaultSettings = Schema.decodeSync(ServerSettings)({
  providerInstances: { [codexWork]: { driver: "codex", enabled: true } },
  projectSettingsOverrides: {
    [projectId]: { defaultModelSelection: projectDefaultSelection },
  },
});
const remoteWorker = ThreadId.make("thread-remote-worker");
const remoteTaskId = NodeId.make("node-remote-task");

const pmThread = {
  id: pmThreadId,
  projectId,
  modelSelection: { instanceId: codex, model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
};

const remoteTask = {
  id: remoteTaskId,
  remoteChild: { environmentId: there, threadId: remoteWorker, label: "There", title: "W" },
} as unknown as OrchestrationV2Subagent;

const launchRequest = (
  overrides: Partial<PmService.PmWorkerLaunchRequest> = {},
): PmService.PmWorkerLaunchRequest => ({
  commandId: CommandId.make("pm-worker-launch"),
  pmThreadId,
  clientKey: "fe",
  title: "Frontend drawer",
  environmentId: here,
  projectId,
  targetRepoRole: "frontend",
  providerInstanceId: null,
  runtimeMode: undefined,
  useWorktree: true,
  brief: {
    objective: "Build it",
    background: "",
    constraints: [],
    relatedFiles: [],
    completionCriteria: [],
    verificationCommands: [],
  },
  promptPack: { prompt: "WORKER PROMPT" } as PmService.PmWorkerLaunchRequest["promptPack"],
  ...overrides,
});

const pmScope = Effect.provideService(McpInvocationContext.McpInvocationContext, {
  environmentId: here,
  requestNamespace: `provider:${pmThreadId}`,
  thread: { threadId: pmThreadId, providerSessionId: "session-pm", providerInstanceId: codex },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
});

const makeHarness = () => {
  const launches: Array<ThreadLaunch.ThreadLaunchInput> = [];
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const delegated: Array<Parameters<RemoteDelegation.RemoteDelegation["Service"]["delegate"]>[1]> =
    [];
  const delegateScopes: Array<
    Parameters<RemoteDelegation.RemoteDelegation["Service"]["delegate"]>[0]
  > = [];
  const cancelled: Array<{ readonly taskId: NodeId; readonly reason: string | undefined }> = [];
  const boardCancels: Array<
    Parameters<ThreadManagement.ThreadManagementServiceShape["cancelDelegatedTasks"]>[0]
  > = [];
  let launchOverride:
    | ((
        input: ThreadLaunch.ThreadLaunchInput,
      ) => Effect.Success<ReturnType<ThreadLaunch.ThreadLaunchService["Service"]["launch"]>>)
    | undefined;
  const deps: PmRuntimeDeps = {
    hereEnvironmentId: here,
    threads: {
      getThreadRecords: (() =>
        Effect.succeed({
          thread: pmThread,
          subagents: delegated.length === 0 && cancelled.length === 0 ? [] : [remoteTask],
        })) as unknown as ThreadManagement.ThreadManagementServiceShape["getThreadRecords"],
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command);
          return {} as Effect.Success<
            ReturnType<ThreadManagement.ThreadManagementServiceShape["dispatch"]>
          >;
        }),
      listDirectAppOwnedTasks: () => Effect.succeed({ tasks: [], total: 0 }),
      cancelDelegatedTasks: (input) =>
        Effect.sync(() => {
          boardCancels.push(input);
          return { cancelled: input.taskIds, failed: [] };
        }),
    },
    threadLaunch: {
      launch: (input) =>
        Effect.sync(() => {
          launches.push(input);
          if (launchOverride !== undefined) {
            return launchOverride(input);
          }
          return { threadId: ThreadId.make("thread-local-worker") } as Effect.Success<
            ReturnType<ThreadLaunch.ThreadLaunchService["Service"]["launch"]>
          >;
        }),
    },
    remote: {
      delegate: (scope, input) =>
        Effect.sync(() => {
          delegateScopes.push(scope);
          delegated.push(input);
          return { taskId: remoteTaskId };
        }),
      cancel: (_scope, task, input) =>
        Effect.sync(() => {
          cancelled.push({ taskId: task.id, reason: input.reason });
          return { taskId: task.id, status: "cancelled" as const };
        }),
    },
    metaProjects: {
      get: () =>
        Effect.fail(new MetaProjectError({ reason: "not_found", message: "Missing meta project" })),
    },
    projects: { getById: () => Effect.succeedNone },
    settings: {
      getSettings: Effect.succeed(projectDefaultSettings),
    },
  };
  return {
    deps,
    launches,
    dispatched,
    delegated,
    delegateScopes,
    cancelled,
    boardCancels,
    setLaunchOverride: (
      fn: (
        input: ThreadLaunch.ThreadLaunchInput,
      ) => Effect.Success<ReturnType<ThreadLaunch.ThreadLaunchService["Service"]["launch"]>>,
    ) => {
      launchOverride = fn;
    },
  };
};

it.effect("launches a local worker through ThreadLaunchService with the PM thread's model", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const options = makePmRuntimeOptions(harness.deps);

    const launched = yield* options.launchWorker!(launchRequest());
    expect(launched.workerThreadId).toBe("thread-local-worker");
    expect(harness.launches).toHaveLength(1);
    expect(harness.launches[0]).toMatchObject({
      commandId: "pm-worker-launch",
      projectId,
      title: "Frontend drawer",
      modelSelection: pmThread.modelSelection,
      runtimeMode: "full-access",
      workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
      initialMessage: { text: "WORKER PROMPT", attachments: [] },
    });

    yield* options.launchWorker!(launchRequest({ providerInstanceId: codexWork }));
    expect(harness.launches[1]?.modelSelection).toEqual(projectDefaultSelection);

    const unknownProvider = yield* options.launchWorker!(
      launchRequest({ providerInstanceId: ProviderInstanceId.make("cursor") }),
    ).pipe(Effect.flip);
    expect(unknownProvider).toBeInstanceOf(PmDispatchError);
    expect(harness.launches).toHaveLength(2);

    yield* options.stopWorker!({
      pmThreadId,
      workerThreadId: launched.workerThreadId,
      environmentId: here,
      projectId,
      reason: "Emergency stop",
    });
    expect(harness.dispatched).toMatchObject([
      { type: "thread.stop", threadId: "thread-local-worker", reason: "Emergency stop" },
    ]);
  }),
);

it.effect("drives a linked-environment worker through RemoteDelegation as the PM caller", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const options = makePmRuntimeOptions(harness.deps);
    const remoteRequest = launchRequest({ environmentId: there, useWorktree: false });

    const noCaller = yield* options.launchWorker!(remoteRequest).pipe(Effect.flip);
    expect(noCaller).toBeInstanceOf(PmDispatchError);
    expect(harness.delegated).toEqual([]);

    const worktree = yield* options.launchWorker!({ ...remoteRequest, useWorktree: true }).pipe(
      pmScope,
      Effect.flip,
    );
    expect(worktree).toBeInstanceOf(PmDispatchError);
    expect(harness.delegated).toEqual([]);

    const launched = yield* options.launchWorker!(remoteRequest).pipe(pmScope);
    expect(launched.workerThreadId).toBe(remoteWorker);
    expect(harness.delegateScopes[0]?.requestNamespace).toBe(`pm:${pmThreadId}`);
    expect(harness.delegated).toMatchObject([
      {
        clientRequestId: "pm-worker-launch",
        task: "WORKER PROMPT",
        target: { environmentId: there, projectId },
        mode: "async",
      },
    ]);

    const stop = {
      pmThreadId,
      workerThreadId: remoteWorker,
      environmentId: there,
      projectId,
      reason: "Emergency stop",
    };
    const otherCaller = Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: here,
      requestNamespace: "provider:thread-other",
      thread: {
        threadId: ThreadId.make("thread-other"),
        providerSessionId: "session-other",
        providerInstanceId: codex,
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    });
    expect(yield* options.stopWorker!(stop).pipe(otherCaller, Effect.flip)).toBeInstanceOf(
      PmDispatchError,
    );
    expect(harness.cancelled).toEqual([]);
    expect(harness.boardCancels).toEqual([]);
    yield* options.stopWorker!(stop).pipe(pmScope);
    expect(harness.cancelled).toEqual([{ taskId: remoteTaskId, reason: "Emergency stop" }]);
    // The user's Stop has no agent caller; the PM thread stops its own task, as its parent.
    yield* options.stopWorker!(stop);
    expect(harness.boardCancels).toMatchObject([
      { parentThreadId: pmThreadId, taskIds: [remoteTaskId], reason: "Emergency stop" },
    ]);
    expect(harness.cancelled).toHaveLength(1);
    expect(harness.dispatched).toEqual([]);
  }),
);

it.effect("resolves a deleted meta-project as none", () =>
  Effect.gen(function* () {
    const options = makePmRuntimeOptions(makeHarness().deps);
    expect(yield* options.resolveMetaProject!("meta-gone")).toBeNull();
  }),
);

it.effect("recovers terminal worker status from launch projection on local replay", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    harness.setLaunchOverride(
      () =>
        ({
          threadId: ThreadId.make("thread-local-worker"),
          resumed: true,
          projection: {
            runs: [
              { ordinal: 1, status: "completed" },
              { ordinal: 2, status: "completed" },
              { ordinal: 3, status: "queued" },
              { ordinal: 4, status: "cancelled", startedAt: null },
            ],
          },
        }) as unknown as Effect.Success<
          ReturnType<ThreadLaunch.ThreadLaunchService["Service"]["launch"]>
        >,
    );
    const options = makePmRuntimeOptions(harness.deps);
    const launched = yield* options.launchWorker!(launchRequest());
    expect(launched).toEqual({
      workerThreadId: "thread-local-worker",
      status: "completed",
    });
  }),
);

it.effect.each(["during-stop", "after-stop"] as const)(
  "syncs worker questions and final replies with a terminal notification %s",
  (notificationOrder) =>
    Effect.gen(function* () {
      const worker = ThreadId.make("thread-local-worker");
      const runId = RunId.make("run-worker");
      const otherRunId = RunId.make("run-worker-later");
      const persistence = yield* Layer.build(
        PmService.makeLayer().pipe(
          Layer.provideMerge(PmStore.layer),
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      );
      yield* migrate107.pipe(Effect.provide(persistence));
      yield* migrate112.pipe(Effect.provide(persistence));
      const service = yield* PmService.PmService.pipe(Effect.provide(persistence));
      const store = yield* PmStore.PmStore.pipe(Effect.provide(persistence));
      yield* service.setThreadRole({ threadId: pmThreadId, role: "pm" });
      yield* store.putWorkerDispatch({
        workerThreadId: worker,
        pmThreadId,
        clientKey: "fe",
        environmentId: here,
        projectId,
        title: "Frontend drawer",
        useWorktree: true,
        status: "running",
        brief: {
          ...launchRequest().brief,
          completionCriteria: ["The drawer shows worker progress."],
        },
      });
      const updates: Array<Parameters<PmService.PmService["Service"]["recordWorkerUpdate"]>[0]> =
        [];
      const pending: Array<OrchestrationV2DomainEvent> = [];
      let runStatus = "running";
      let latestRunId = runId;
      let requestStatus = "pending";
      let responseMode: "message" | undefined;
      let otherRequestStatus: string | undefined;
      const request = () => ({
        type: "user_input_request",
        runId,
        status: requestStatus,
        responseMode,
        questions: [{ question: "Which database?" }],
      });
      const records = [
        { type: "assistant_message", runId, text: "  Migrated the schema.  " },
        { type: "assistant_message", runId, text: " " },
      ];
      const interruptRequests: Array<{
        type: "run_interrupt_request";
        runId: RunId;
        message: string;
      }> = [];
      const layer = Layer.mergeAll(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(here),
          getDescriptor: Effect.die("unused"),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.suspend(() => Stream.fromIterable(pending.splice(0))),
        }),
        Layer.succeed(PmService.PmService, {
          ...service,
          workerRegistrations: Stream.empty,
          recordWorkerUpdate: (input) =>
            Effect.suspend(() => {
              updates.push(input);
              return service.recordWorkerUpdate(input);
            }),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadRecords: ((
            ...args: Parameters<ThreadManagement.ThreadManagementServiceShape["getThreadRecords"]>
          ) =>
            Effect.sync(() => {
              const filter = args[2];
              const otherRequests =
                otherRequestStatus === undefined
                  ? []
                  : [
                      {
                        ...request(),
                        runId: otherRunId,
                        status: otherRequestStatus,
                        responseMode: "message",
                        questions: [{ question: "Which region?" }],
                      },
                    ];
              return {
                runs: [{ id: filter?.runIds?.[0] ?? latestRunId, status: runStatus }],
                turnItems: [request(), ...otherRequests, ...records, ...interruptRequests].filter(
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
      const deliver = (event: unknown) => {
        pending.push(event as OrchestrationV2DomainEvent);
        return runPmWorkerStatusSync().pipe(Effect.provide(layer));
      };
      const runUpdated = (status: string, id = runId) => {
        runStatus = status;
        latestRunId = id;
        return deliver({ type: "run.updated", threadId: worker, payload: { id, status } });
      };
      const requestUpdated = (status: string) => {
        requestStatus = status;
        return deliver({ type: "turn-item.updated", threadId: worker, payload: request() });
      };

      yield* requestUpdated("pending");
      yield* runUpdated("running");
      yield* requestUpdated("completed");
      yield* runUpdated("waiting");
      yield* runUpdated("completed");
      yield* requestUpdated("cancelled");
      responseMode = "message";
      yield* runUpdated("running");
      yield* requestUpdated("waiting");
      yield* runUpdated("completed");

      const asked = {
        workerThreadId: worker,
        status: "waiting_input",
        pendingQuestions: ["Which database?"],
      };
      const summary = "Migrated the schema.";
      expect(updates).toEqual([
        asked,
        asked,
        { workerThreadId: worker, status: "running", pendingQuestions: [] },
        { workerThreadId: worker, status: "completed", pendingQuestions: [], summary },
        { workerThreadId: worker, pendingQuestions: [] },
        { workerThreadId: worker, status: "running", pendingQuestions: [] },
        { workerThreadId: worker, status: "running", pendingQuestions: ["Which database?"] },
        { ...asked, status: "completed", summary },
      ]);

      otherRequestStatus = "pending";
      yield* service.recordWorkerUpdate({
        workerThreadId: worker,
        status: "completed",
        summary: "Newer run finished.",
        pendingQuestions: ["Which database?", "Which region?"],
      });
      yield* requestUpdated("cancelled");
      const completedBoard = yield* service.getBoardSnapshot(pmThreadId);
      expect(completedBoard.pendingQuestions.map((entry) => entry.questions)).toEqual([
        ["Which region?"],
      ]);
      expect(completedBoard.workers[0]).toMatchObject({
        status: "completed",
        lastMessagePreview: "Newer run finished. (Questions: Which region?)",
      });

      yield* runUpdated("failed", otherRunId);
      const failedBoard = yield* service.getBoardSnapshot(pmThreadId);
      expect(failedBoard.workers[0]).toMatchObject({
        status: "failed",
        lastMessagePreview: "Questions: Which region?",
      });
      expect((yield* store.getWorkerDispatch(worker))?.summary).toBeNull();
      const context = yield* service.buildTurnContextPrefix({
        threadId: pmThreadId,
        supportsSystemContext: false,
      });
      expect(context?.promptText).toContain("[failed]");
      expect(context?.promptText).not.toContain("Newer run finished.");
      yield* requestUpdated("cancelled");
      expect((yield* store.getWorkerDispatch(worker))?.summary).toBeNull();

      yield* runUpdated("running", otherRunId);
      const stopped = yield* service.stopAllWorkers(
        {
          pmThreadId,
          reason: "Stopped.",
          activateKillSwitch: notificationOrder === "after-stop",
        },
        {
          stopWorker: (input) =>
            Effect.gen(function* () {
              interruptRequests.push({
                type: "run_interrupt_request",
                runId: otherRunId,
                message: input.reason,
              });
              if (notificationOrder === "during-stop") {
                yield* runUpdated("interrupted", otherRunId).pipe(Effect.orDie);
              }
            }),
        },
      );
      expect(stopped.stoppedWorkerThreadIds).toEqual([worker]);
      expect((yield* store.getWorkerDispatch(worker))?.summary).toBe("Stopped.");
      if (notificationOrder === "after-stop") yield* runUpdated("interrupted", otherRunId);
      const interruptedBoard = yield* service.getBoardSnapshot(pmThreadId);
      expect(interruptedBoard.workers[0]).toMatchObject({
        status: "cancelled",
        lastMessagePreview: "Stopped. (Questions: Which region?)",
      });
      otherRequestStatus = "cancelled";
      yield* deliver({
        type: "turn-item.updated",
        threadId: worker,
        payload: { ...request(), runId: otherRunId },
      });
      const stoppedBoard = yield* service.getBoardSnapshot(pmThreadId);
      expect(stoppedBoard.pendingQuestions).toEqual([]);
      expect(stoppedBoard.workers[0]).toMatchObject({
        status: "cancelled",
        lastMessagePreview: "Stopped.",
      });
      const resumedRunId = RunId.make("run-worker-resumed");
      const newStopReason = "Stopped newer work.";
      latestRunId = resumedRunId;
      runStatus = "interrupted";
      interruptRequests.push({
        type: "run_interrupt_request",
        runId: resumedRunId,
        message: newStopReason,
      });
      pending.push({
        type: "run.updated",
        threadId: worker,
        payload: { id: resumedRunId, status: "running" },
      } as OrchestrationV2DomainEvent);
      yield* deliver({
        type: "run.updated",
        threadId: worker,
        payload: { id: resumedRunId, status: "interrupted" },
      });
      const resumedBoard = yield* service.getBoardSnapshot(pmThreadId);
      expect(resumedBoard.workers[0]).toMatchObject({
        status: "cancelled",
        lastMessagePreview: newStopReason,
      });
      const stoppedContext = yield* service.buildTurnContextPrefix({
        threadId: pmThreadId,
        supportsSystemContext: false,
      });
      expect(stoppedContext?.promptText).toContain(newStopReason);
      expect(stoppedContext?.promptText).not.toContain("Stopped.");
      const failedRunId = RunId.make("run-worker-failed-after-resume");
      yield* runUpdated("running", failedRunId);
      yield* runUpdated("failed", failedRunId);
      expect((yield* store.getWorkerDispatch(worker))?.summary).toBeNull();
      const resumedContext = yield* service.buildTurnContextPrefix({
        threadId: pmThreadId,
        supportsSystemContext: false,
      });
      expect(resumedContext?.promptText).not.toContain("Stopped.");
      expect(resumedContext?.promptText).not.toContain(newStopReason);
    }).pipe(Effect.scoped),
);
