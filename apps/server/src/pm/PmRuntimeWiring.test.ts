import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MetaProjectError,
  NodeId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Subagent,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  PmDispatchError,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as PmService from "./PmService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { DEFAULT_PM_WORKER_POLICY } from "./PmStore.ts";
import {
  makePmRuntimeOptions,
  startPmWorkerStatusSync,
  type PmRuntimeDeps,
} from "./PmRuntimeWiring.ts";

const here = EnvironmentId.make("env-here");
const there = EnvironmentId.make("env-there");
const projectId = ProjectId.make("proj-web");
const pmThreadId = ThreadId.make("thread-pm");
const codex = ProviderInstanceId.make("codex");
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
  let launchOverride:
    | ((
        input: ThreadLaunch.ThreadLaunchInput,
      ) => Effect.Success<ReturnType<ThreadLaunch.ThreadLaunchService["Service"]["launch"]>>)
    | undefined;
  let resumedShell: OrchestrationV2ThreadShell | null = null;
  const deps: PmRuntimeDeps = {
    hereEnvironmentId: here,
    threads: {
      getThreadShell: () => Effect.succeed(resumedShell),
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
  };
  return {
    deps,
    launches,
    dispatched,
    delegated,
    delegateScopes,
    cancelled,
    setResumedShell: (shell: OrchestrationV2ThreadShell) => {
      resumedShell = shell;
    },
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

    const otherProvider = yield* options.launchWorker!(
      launchRequest({ providerInstanceId: ProviderInstanceId.make("claude") }),
    ).pipe(Effect.flip);
    expect(otherProvider).toBeInstanceOf(PmDispatchError);
    expect(harness.launches).toHaveLength(1);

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
    expect(yield* options.stopWorker!(stop).pipe(Effect.flip)).toBeInstanceOf(PmDispatchError);
    expect(harness.cancelled).toEqual([]);
    yield* options.stopWorker!(stop).pipe(pmScope);
    expect(harness.cancelled).toEqual([{ taskId: remoteTaskId, reason: "Emergency stop" }]);
    expect(harness.dispatched).toEqual([]);
  }),
);

it.effect("resolves a deleted meta-project as none", () =>
  Effect.gen(function* () {
    const options = makePmRuntimeOptions(makeHarness().deps);
    expect(yield* options.resolveMetaProject!("meta-gone")).toBeNull();
  }),
);

it.effect("recovers terminal status and current request waits on local launch replay", () =>
  Effect.gen(function* () {
    const harness = makeHarness();
    const options = makePmRuntimeOptions(harness.deps);
    for (const row of [
      { status: "completed", request: null, expected: "completed" },
      { status: "waiting", request: null, expected: "running" },
      { status: "waiting", request: "dynamic_tool_call", expected: "waiting_approval" },
      { status: "running", request: "user_input", expected: "waiting_input" },
    ] as const) {
      harness.setResumedShell({
        status: row.status,
        activityRunStatus: row.status,
        pendingRuntimeRequest:
          row.request === null
            ? null
            : {
                id: RuntimeRequestId.make("replayed-request"),
                kind: row.request,
                createdAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
              },
      } as OrchestrationV2ThreadShell);
      harness.setLaunchOverride(
        () =>
          ({
            threadId: ThreadId.make("thread-local-worker"),
            resumed: true,
            projection: {
              runs: [
                { ordinal: 1, status: "running" },
                { ordinal: 2, status: row.status },
              ],
            },
          }) as unknown as Effect.Success<
            ReturnType<ThreadLaunch.ThreadLaunchService["Service"]["launch"]>
          >,
      );
      const launched = yield* options.launchWorker!(launchRequest());
      expect(launched).toEqual({
        workerThreadId: "thread-local-worker",
        status: row.expected,
      });
    }
  }),
);

it.effect("syncs PM worker waits from current requests and clears them without a run update", () =>
  Effect.gen(function* () {
    const at = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
    const worker = ThreadId.make("worker-wait-reason");
    const request = (kind: "dynamic_tool_call" | "user_input" | "auth_refresh") => ({
      id: RuntimeRequestId.make("request-wait-reason"),
      kind,
      createdAt: at,
    });
    const rows = [
      { type: "run.updated", status: "waiting", pending: null },
      { type: "runtime-request.updated", status: "running", pending: request("dynamic_tool_call") },
      { type: "runtime-request.updated", status: "running", pending: request("auth_refresh") },
      {
        type: "runtime-request.updated",
        status: "running",
        pending: { ...request("user_input"), blocking: false },
      },
      { type: "runtime-request.updated", status: "running", pending: request("user_input") },
      {
        type: "turn-item.updated",
        itemType: "link_request",
        status: "waiting",
        pending: { ...request("user_input"), userOnly: true },
      },
      { type: "turn-item.updated", itemType: "user_message", status: "waiting", pending: null },
      { type: "run.updated", status: "completed", pending: null },
      {
        type: "turn-item.updated",
        itemType: "assistant_message",
        status: "running",
        pending: null,
      },
      { type: "run.updated", status: "waiting", pending: null, standard: true },
    ] as const;
    let current: (typeof rows)[number] = rows[0];
    const updates: Array<Parameters<PmService.PmService["Service"]["recordWorkerUpdate"]>[0]> = [];
    const stream = Stream.fromIterable(rows).pipe(
      Stream.rechunk(1),
      Stream.map((row) => {
        current = row;
        return {
          id: EventId.make(`worker-wait:${updates.length}`),
          threadId: "standard" in row ? pmThreadId : worker,
          occurredAt: at,
          type: row.type,
          payload:
            row.type === "turn-item.updated" ? { type: row.itemType } : { status: row.status },
        } as OrchestrationV2DomainEvent;
      }),
    );
    const dependencies = Layer.mergeAll(
      Layer.mock(ServerEnvironment.ServerEnvironment)({ getEnvironmentId: Effect.succeed(here) }),
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: stream,
        getThreadShell: () =>
          Effect.sync(
            () =>
              ({
                status: current.status,
                activityRunStatus: current.status,
                pendingRuntimeRequest: current.pending,
              }) as OrchestrationV2ThreadShell,
          ),
      }),
      Layer.mock(PmService.PmService)({
        workerRegistrations: Stream.empty,
        getConfig: (threadId) =>
          Effect.succeed({
            threadId,
            metaProjectId: null,
            role: threadId === worker ? "worker" : "standard",
            delegationDepth: 1,
            policy: DEFAULT_PM_WORKER_POLICY,
            killSwitchActive: false,
            delegatedTurnCount: 0,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          }),
        recordWorkerUpdate: (input) =>
          Effect.sync(() => {
            updates.push(input);
            return {} as Effect.Success<
              ReturnType<PmService.PmService["Service"]["recordWorkerUpdate"]>
            >;
          }),
      }),
    );
    yield* startPmWorkerStatusSync().pipe(Effect.flatMap(Fiber.join), Effect.provide(dependencies));
    expect(updates.map(({ status }) => status)).toEqual([
      "running",
      "waiting_approval",
      "running",
      "running",
      "waiting_input",
      "waiting_input",
      "running",
      "completed",
    ]);
  }).pipe(Effect.scoped),
);
