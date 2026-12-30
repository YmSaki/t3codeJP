import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { MetaProjectError } from "@t3tools/contracts/metaProject";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2Subagent,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { PmDispatchError, type PmWorkerPolicy } from "@t3tools/contracts/pm";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  makePmRuntimeOptions,
  runPmWorkerStatusSync,
  startPmWorkerStatusSync,
  type PmRuntimeDeps,
} from "./PmRuntimeWiring.ts";
import type * as PeerForwarding from "../peer/PeerForwarding.ts";
import type * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import migrate107 from "../persistence/Migrations/107_PmOrchestration.ts";
import migrate112 from "../persistence/Migrations/112_PmDispatchIdempotency.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import type * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PmService from "./PmService.ts";
import * as PmStore from "./PmStore.ts";

const here = EnvironmentId.make("env-here");
const there = EnvironmentId.make("env-there");
const projectId = ProjectId.make("proj-web");
const apiProject = ProjectId.make("proj-api");
const pmThreadId = ThreadId.make("thread-pm");
const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claude");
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

const claudeProvider = {
  instanceId: claude,
  models: [{ slug: "claude-sonnet-4-5" }, { slug: "claude-opus-4-1" }],
} as unknown as ServerProvider;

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
  model: null,
  runtimeMode: undefined,
  useWorktree: true,
  brief: {
    objective: "Build it",
    background: "",
    constraints: [],
    relatedFiles: [],
    completionCriteria: ["It is built"],
    verificationCommands: [],
  },
  promptPack: { prompt: "WORKER PROMPT" } as PmService.PmWorkerLaunchRequest["promptPack"],
  ...overrides,
});

const pmScopeFor = (threadId: ThreadId) =>
  Effect.provideService(McpInvocationContext.McpInvocationContext, {
    environmentId: here,
    requestNamespace: `provider:${threadId}`,
    thread: { threadId, providerSessionId: "session-pm", providerInstanceId: codex },
    client: undefined,
    capabilities: new Set(["orchestration" as const]),
    issuedAt: 0,
  });
const pmScope = pmScopeFor(pmThreadId);

type RemoteProjectRead =
  | { readonly effectiveDefaultModelSelection?: ModelSelection | null }
  | "unreachable";

const makeHarness = () => {
  const launches: Array<ThreadLaunch.ThreadLaunchInput> = [];
  // Accepted launches by command id, as the receipt store keeps them; a retry replays its thread.
  const accepted = new Map<
    CommandId,
    { threadId: ThreadId; projectId: ProjectId; modelSelection: ModelSelection }
  >();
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
  const projectDefaults = new Map<ProjectId, ModelSelection>();
  // What t3_project_read returns there; an environment on an older version omits the field.
  let remoteProjectRead: RemoteProjectRead = {};
  const forwarded: Array<{ tool: string; environmentId: EnvironmentId; params: unknown }> = [];
  let delegateFailure: OrchestratorMcpFailure | undefined;
  let launchOverride:
    | ((
        input: ThreadLaunch.ThreadLaunchInput,
      ) => Effect.Success<ReturnType<ThreadLaunch.ThreadLaunchService["Service"]["launch"]>>)
    | undefined;
  let resumedShell: OrchestrationV2ThreadShell | null = null;
  const deps: PmRuntimeDeps = {
    hereEnvironmentId: here,
    threads: {
      getThreadRecords: (() =>
        Effect.succeed({
          thread: pmThread,
          subagents: delegated.length === 0 && cancelled.length === 0 ? [] : [remoteTask],
        })) as unknown as ThreadManagement.ThreadManagementServiceShape["getThreadRecords"],
      getThreadShell: ((threadId: ThreadId) =>
        Effect.sync(() => {
          const launch = [...accepted.values()].find((entry) => entry.threadId === threadId);
          return launch === undefined ? resumedShell : { ...launch, id: threadId, deletedAt: null };
        })) as unknown as ThreadManagement.ThreadManagementServiceShape["getThreadShell"],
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
          const threadId =
            accepted.get(input.commandId)?.threadId ??
            ThreadId.make(
              accepted.size === 0 ? "thread-local-worker" : `thread-local-worker-${accepted.size}`,
            );
          if (!accepted.has(input.commandId)) {
            accepted.set(input.commandId, {
              threadId,
              projectId: input.projectId,
              modelSelection: input.modelSelection,
            });
          }
          return { threadId } as Effect.Success<
            ReturnType<ThreadLaunch.ThreadLaunchService["Service"]["launch"]>
          >;
        }),
      acceptedLaunch: ({ commandId }) =>
        Effect.sync(() => accepted.get(commandId)?.threadId ?? null),
    },
    remote: {
      delegate: (scope, input) =>
        Effect.suspend(() => {
          if (delegateFailure !== undefined) return Effect.fail(delegateFailure);
          delegateScopes.push(scope);
          delegated.push(input);
          return Effect.succeed({ taskId: remoteTaskId });
        }),
      // The task a delegate with this caller and key recorded, as RemoteDelegation finds it.
      acceptedDelegation: (scope, clientRequestId) =>
        Effect.sync(() => {
          const index = delegated.findIndex(
            (input, at) =>
              input.clientRequestId === clientRequestId &&
              delegateScopes[at]?.requestNamespace === scope.requestNamespace,
          );
          const input = delegated[index];
          return input === undefined
            ? null
            : ({
                ...remoteTask,
                remoteChild: {
                  ...remoteTask.remoteChild,
                  environmentId: input.target.environmentId,
                },
              } as OrchestrationV2Subagent);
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
    projects: {
      getById: (id: ProjectId) => Effect.succeedSome({ id, workspaceRoot: `/home/user/${id}` }),
      workspaceScanDirectory: (cwd: string) => Effect.succeed(cwd),
    } as unknown as ProjectService.ProjectService["Service"],
    serverSettings: {
      getSettings: Effect.sync(() => ({
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: Object.fromEntries(
          [...projectDefaults].map(([id, selection]) => [
            id,
            {
              defaultModelSelection: selection,
              providerInstances: { [selection.instanceId]: { enabled: true } },
            },
          ]),
        ),
      })),
    },
    providerRegistry: {
      getProviders: Effect.succeed([claudeProvider]),
      refreshWorkspaceSnapshot: () => Effect.succeed([claudeProvider]),
    } as unknown as ProviderRegistry.ProviderRegistry["Service"],
    forwarding: {
      readThread: (_scope, _environmentId, input) =>
        Effect.succeed({
          thread: { threadId: input.threadId, projectId: delegated[0]?.target.projectId },
        } as OrchestratorMcpThreadReadResult),
      call: ((
        _scope: unknown,
        tool: { name: string },
        environmentId: EnvironmentId,
        params: unknown,
      ) =>
        Effect.suspend(() => {
          forwarded.push({ tool: tool.name, environmentId, params });
          return remoteProjectRead === "unreachable"
            ? Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "The linked environment did not answer.",
                }),
              )
            : Effect.succeed({
                id: apiProject,
                workspaceRoot: "/home/user/api",
                ...remoteProjectRead,
              });
        })) as unknown as PeerForwarding.PeerForwarding["Service"]["call"],
    },
  };
  return {
    deps,
    launches,
    forwarded,
    setRemoteProjectRead: (read: RemoteProjectRead) => {
      remoteProjectRead = read;
    },
    setDelegateFailure: (failure: OrchestratorMcpFailure | undefined) => {
      delegateFailure = failure;
    },
    dispatched,
    delegated,
    delegateScopes,
    cancelled,
    boardCancels,
    setResumedShell: (shell: OrchestrationV2ThreadShell) => {
      resumedShell = shell;
    },
    setProjectDefault: (id: ProjectId, selection: ModelSelection | null) => {
      if (selection === null) projectDefaults.delete(id);
      else projectDefaults.set(id, selection);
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

    const claudeLaunch = (commandId: string, model: string | null = null) =>
      launchRequest({
        commandId: CommandId.make(commandId),
        providerInstanceId: claude,
        projectId: apiProject,
        model,
      });
    const otherProvider = yield* options.launchWorker!(claudeLaunch("claude-no-default")).pipe(
      Effect.flip,
    );
    expect(otherProvider).toBeInstanceOf(PmDispatchError);
    expect(otherProvider.message).toContain("The target project has no default model.");
    expect(harness.launches).toHaveLength(1);

    // Only the target project's default counts, not another project's.
    const claudeDefault = { instanceId: claude, model: "claude-sonnet-4-5" };
    harness.setProjectDefault(projectId, claudeDefault);
    const otherProject = yield* options.launchWorker!(claudeLaunch("claude-other-project")).pipe(
      Effect.flip,
    );
    expect(otherProject.message).toContain("The target project has no default model.");
    harness.setProjectDefault(apiProject, claudeDefault);
    yield* options.launchWorker!(claudeLaunch("claude-default"));
    expect(harness.launches[1]).toMatchObject({
      projectId: apiProject,
      modelSelection: claudeDefault,
    });

    yield* options.launchWorker!(claudeLaunch("claude-explicit", "claude-opus-4-1"));
    expect(harness.launches[2]?.modelSelection).toEqual({
      instanceId: claude,
      model: "claude-opus-4-1",
    });

    // A retry whose accepted thread sits in another project is refused, not relaunched.
    const moved = yield* options.launchWorker!({
      ...claudeLaunch("claude-explicit", "claude-opus-4-1"),
      projectId,
    }).pipe(Effect.flip);
    expect(moved.message).toContain(`was launched in project ${apiProject}, not ${projectId}.`);
    expect(harness.launches).toHaveLength(3);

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

    const launched = yield* options.launchWorker!({ ...remoteRequest, model: "gpt-5-mini" }).pipe(
      pmScope,
    );
    expect(launched.workerThreadId).toBe(remoteWorker);
    // A named model goes as asked, so an older or unreachable environment still takes it.
    expect(harness.forwarded).toEqual([]);
    expect(harness.delegateScopes[0]?.requestNamespace).toBe(`pm:${pmThreadId}`);
    expect(harness.delegated).toMatchObject([
      {
        clientRequestId: "pm-worker-launch",
        task: "WORKER PROMPT",
        target: { environmentId: there, projectId, model: "gpt-5-mini" },
        mode: "async",
      },
    ]);
    expect(harness.delegated[0]).not.toHaveProperty("isolation");

    // A retry returns the recorded task without delegating again, but not for another environment.
    const replayed = yield* options.launchWorker!({ ...remoteRequest, model: "gpt-5-mini" }).pipe(
      pmScope,
    );
    expect(replayed.workerThreadId).toBe(remoteWorker);
    const third = EnvironmentId.make("env-third");
    const moved = yield* options.launchWorker!({
      ...remoteRequest,
      model: "gpt-5-mini",
      environmentId: third,
    }).pipe(pmScope, Effect.flip);
    expect(moved.message).toContain(`was launched in ${there}, not ${third}.`);
    expect(harness.delegated).toHaveLength(1);

    const worktree = yield* options.launchWorker!({
      ...remoteRequest,
      commandId: CommandId.make("pm-worker-worktree"),
      useWorktree: true,
    }).pipe(pmScope);
    expect(worktree.workerThreadId).toBe(remoteWorker);
    expect(harness.delegated[1]).toMatchObject({ isolation: "worktree" });

    // Only a refused model is explained; another refusal there stays generic.
    harness.setDelegateFailure(
      new OrchestratorMcpFailure({ code: "orchestration_error", message: "Link dropped." }),
    );
    const dropped = yield* options.launchWorker!({
      ...remoteRequest,
      commandId: CommandId.make("pm-worker-dropped"),
    }).pipe(pmScope, Effect.flip);
    expect(dropped.message).toBe("PM dispatch failed for 'fe'.");
    harness.setDelegateFailure(undefined);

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

it.effect(
  "adopts a linked project's default only when it reports one on the requested provider",
  () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const options = makePmRuntimeOptions(harness.deps);
      const request = launchRequest({
        environmentId: there,
        projectId: apiProject,
        useWorktree: false,
        providerInstanceId: claude,
      });

      const refusals = [
        [{}, "The linked environment does not report the target project's default model."],
        [{ effectiveDefaultModelSelection: null }, "The target project has no default model."],
        [
          { effectiveDefaultModelSelection: pmThread.modelSelection },
          "The target project's default model is on codex.",
        ],
        [
          "unreachable",
          `Could not read project ${apiProject} in ${there} to find its default model. Pass a model for claude.`,
        ],
      ] as const;
      for (const [read, explanation] of refusals) {
        harness.setRemoteProjectRead(read);
        const refused = yield* options.launchWorker!(request).pipe(pmScope, Effect.flip);
        expect(refused.message).toContain(explanation);
      }
      expect(harness.delegated).toEqual([]);
      expect(harness.forwarded).toEqual(
        refusals.map(() => ({
          tool: "t3_project_read",
          environmentId: there,
          params: { projectId: apiProject },
        })),
      );

      const claudeDefault = {
        instanceId: claude,
        model: "claude-sonnet-4-5",
        options: [{ id: "effort", value: "max" }],
      };
      harness.setRemoteProjectRead({ effectiveDefaultModelSelection: claudeDefault });
      yield* options.launchWorker!(request).pipe(pmScope);
      expect(harness.delegated).toMatchObject([
        {
          target: {
            environmentId: there,
            projectId: apiProject,
            providerInstanceId: claude,
            model: "claude-sonnet-4-5",
            options: [{ id: "effort", value: "max" }],
          },
        },
      ]);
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
      { status: "completed", request: "user_input", expected: "waiting_input" },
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
        type: "provider-thread.updated",
        status: "completed",
        pending: null,
        needsUserAction: true,
      },
      { type: "provider-thread.updated", status: "completed", pending: null },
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
                activityRunStatus: current.status === "completed" ? null : current.status,
                pendingRuntimeRequest: current.pending,
                pendingBackgroundTasks:
                  "needsUserAction" in current
                    ? [{ taskId: "login", kind: "command", awaited: true, needsUserAction: true }]
                    : [],
              }) as unknown as OrchestrationV2ThreadShell,
          ),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadRecords: () =>
          Effect.succeed({ runs: [{ status: current.status }], turnItems: [] } as never),
      }),
      Layer.mock(PmService.PmService)({
        workerRegistrations: Stream.empty,
        getConfig: (threadId) =>
          Effect.succeed({
            threadId,
            metaProjectId: null,
            role: threadId === worker ? "worker" : "standard",
            delegationDepth: 1,
            policy: PmStore.DEFAULT_PM_WORKER_POLICY,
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
      "waiting_input",
      "completed",
    ]);
  }).pipe(Effect.scoped),
);

const policy: PmWorkerPolicy = {
  maxConcurrentWorkers: 4,
  requireWorktreeIsolation: false,
  allowNestedDelegation: false,
  allowedTargets: [],
  maxDelegatedTurns: 10,
  directEditSuppressedProviders: [],
};

const pmLayer = PmStore.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

it.layer(pmLayer)("PM dispatch through the launch wiring", (it) => {
  it.effect("rejects an unadvertised model without launching or recording a worker", () =>
    Effect.gen(function* () {
      yield* migrate107;
      yield* migrate112;
      const harness = makeHarness();
      const service = yield* PmService.make(makePmRuntimeOptions(harness.deps));
      yield* service.setThreadRole({ threadId: pmThreadId, role: "pm", policy });

      const failure = yield* service
        .dispatchBatch(
          {
            commandId: CommandId.make("batch-typo"),
            pmThreadId,
            items: [
              {
                clientKey: "api",
                title: "API",
                target: { environmentId: here, projectId: apiProject },
                brief: launchRequest().brief,
                providerInstanceId: claude,
                model: "claude-sonet-4-5",
              },
            ],
          },
          { members: [{ environmentId: here, projectId: apiProject, role: "api", name: "api" }] },
        )
        .pipe(Effect.flip);
      expect(failure.message).toContain(
        "Model claude-sonet-4-5 is not available on provider claude in the target project.",
      );
      expect(harness.launches).toEqual([]);

      // There the launch refuses the model before accepting it, and the PM explains why.
      harness.setDelegateFailure(
        new OrchestratorMcpFailure({
          code: "model_unavailable",
          message: "Model claude-sonet-4-5 is not listed for claude.",
        }),
      );
      const remoteFailure = yield* service
        .dispatchBatch(
          {
            commandId: CommandId.make("batch-remote-typo"),
            pmThreadId,
            items: [
              {
                clientKey: "api",
                title: "API",
                target: { environmentId: there, projectId: apiProject },
                brief: launchRequest().brief,
                providerInstanceId: claude,
                model: "claude-sonet-4-5",
              },
            ],
          },
          { members: [{ environmentId: there, projectId: apiProject, role: "api", name: "api" }] },
        )
        .pipe(pmScope, Effect.flip);
      expect(remoteFailure.message).toContain(
        `Model claude-sonet-4-5 is not available on provider claude in project ${apiProject} in ${there}.`,
      );
      expect(harness.delegated).toEqual([]);
      expect((yield* service.getBoardSnapshot(pmThreadId)).workers).toEqual([]);
    }),
  );

  /** A store whose first worker record fails, as after the launch it records was accepted. */
  const failingFirstRecord = Effect.gen(function* () {
    const store = yield* PmStore.PmStore;
    let failRecord = true;
    return {
      ...store,
      recordWorkerLaunch: (...args) =>
        Effect.suspend(() => {
          if (!failRecord) return store.recordWorkerLaunch(...args);
          failRecord = false;
          return Effect.fail(new PmStore.PmStoreError({ operation: "write", detail: "disk full" }));
        }),
    } satisfies PmStore.PmStore["Service"];
  });

  it.effect("records a linked worker delegated before a failed record once", () =>
    Effect.gen(function* () {
      yield* migrate107;
      yield* migrate112;
      const harness = makeHarness();
      harness.setRemoteProjectRead({
        effectiveDefaultModelSelection: { instanceId: claude, model: "claude-sonnet-4-5" },
      });
      const service = yield* PmService.make(makePmRuntimeOptions(harness.deps)).pipe(
        Effect.provideService(PmStore.PmStore, yield* failingFirstRecord),
      );
      const retryPm = ThreadId.make("thread-pm-remote-retry");
      yield* service.setThreadRole({ threadId: retryPm, role: "pm", policy });
      const batch = {
        commandId: CommandId.make("batch-remote-retry"),
        pmThreadId: retryPm,
        items: [
          {
            clientKey: "api",
            title: "API",
            target: { environmentId: there, projectId: apiProject },
            brief: launchRequest().brief,
            providerInstanceId: claude,
          },
        ],
      };
      const members = [{ environmentId: there, projectId: apiProject, role: "api", name: "api" }];

      yield* service.dispatchBatch(batch, { members }).pipe(pmScopeFor(retryPm), Effect.flip);
      const otherTarget = { environmentId: there, projectId };
      const mismatch = yield* service
        .dispatchBatch(
          { ...batch, items: batch.items.map((item) => ({ ...item, target: otherTarget })) },
          { members: [...members, { ...otherTarget, role: "web", name: "web" }] },
        )
        .pipe(pmScopeFor(retryPm), Effect.flip);
      expect(mismatch.message).toContain(
        `was launched in project ${apiProject}, not ${projectId}.`,
      );
      expect(harness.delegated).toHaveLength(1);
      expect((yield* service.getBoardSnapshot(retryPm)).workers).toEqual([]);

      harness.setRemoteProjectRead({ effectiveDefaultModelSelection: null });
      const retried = yield* service.dispatchBatch(batch, { members }).pipe(pmScopeFor(retryPm));

      expect(retried.rejected).toEqual([]);
      expect(retried.dispatched.map((worker) => worker.threadId)).toEqual([remoteWorker]);
      expect(harness.delegated).toHaveLength(1);
      expect(harness.forwarded).toHaveLength(1);
      const board = yield* service.getBoardSnapshot(retryPm);
      expect(board.workers.map((worker) => worker.threadId)).toEqual([remoteWorker]);
    }),
  );

  it.effect("records a launch accepted before a failed record once, with its original model", () =>
    Effect.gen(function* () {
      yield* migrate107;
      yield* migrate112;
      const harness = makeHarness();
      harness.setProjectDefault(apiProject, { instanceId: claude, model: "claude-sonnet-4-5" });
      const service = yield* PmService.make(makePmRuntimeOptions(harness.deps)).pipe(
        Effect.provideService(PmStore.PmStore, yield* failingFirstRecord),
      );
      const retryPm = ThreadId.make("thread-pm-retry");
      yield* service.setThreadRole({ threadId: retryPm, role: "pm", policy });
      const batch = {
        commandId: CommandId.make("batch-retry-default"),
        pmThreadId: retryPm,
        items: [
          {
            clientKey: "api",
            title: "API",
            target: { environmentId: here, projectId: apiProject },
            brief: launchRequest().brief,
            providerInstanceId: claude,
          },
        ],
      };
      const members = [{ environmentId: here, projectId: apiProject, role: "api", name: "api" }];

      yield* service.dispatchBatch(batch, { members }).pipe(Effect.flip);
      harness.setProjectDefault(apiProject, null);
      const retried = yield* service.dispatchBatch(batch, { members });

      expect(retried.rejected).toEqual([]);
      expect(retried.dispatched.map((worker) => worker.threadId)).toEqual(["thread-local-worker"]);
      expect(harness.launches.map((input) => input.modelSelection)).toEqual([
        { instanceId: claude, model: "claude-sonnet-4-5" },
        { instanceId: claude, model: "claude-sonnet-4-5" },
      ]);
      const board = yield* service.getBoardSnapshot(retryPm);
      expect(board.workers.map((worker) => worker.threadId)).toEqual(["thread-local-worker"]);
    }),
  );
});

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
      yield* service.setThreadRole({ threadId: worker, role: "worker" });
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
          getThreadShell: () =>
            Effect.succeed({
              pendingRuntimeRequest:
                requestStatus === "pending" && !responseMode && latestRunId === runId
                  ? {
                      kind: "user_input",
                      id: RuntimeRequestId.make("question"),
                      createdAt: DateTime.makeUnsafe(0),
                    }
                  : null,
            } as OrchestrationV2ThreadShell),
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
        { workerThreadId: worker, status: "running", pendingQuestions: [] },
        { workerThreadId: worker, status: "completed", pendingQuestions: [], summary },
        { workerThreadId: worker, status: "completed", pendingQuestions: [] },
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
