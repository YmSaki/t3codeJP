import {
  CommandId,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Subagent,
  PmDispatchError,
  type PmWorkerStatus,
  type ThreadId,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as MetaProjectService from "../metaProject/MetaProjectService.ts";
import { resolveRuntimeMode } from "../mcp/delegatedTaskModes.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PM_BOARD_FINISHED_DELEGATION_LIMIT } from "./pmBoardDelegations.core.ts";
import * as PmService from "./PmService.ts";
import { makeMetaProjectResolver } from "./PmTurnContext.ts";

export interface PmRuntimeDeps {
  readonly hereEnvironmentId: EnvironmentId;
  readonly threads: Pick<
    ThreadManagement.ThreadManagementServiceShape,
    "getThreadRecords" | "dispatch" | "listDirectAppOwnedTasks" | "cancelDelegatedTasks"
  >;
  readonly threadLaunch: Pick<ThreadLaunch.ThreadLaunchService["Service"], "launch">;
  readonly remote: Pick<RemoteDelegation.RemoteDelegation["Service"], "delegate" | "cancel">;
  readonly metaProjects: Pick<MetaProjectService.MetaProjectService["Service"], "get">;
  readonly projects: Pick<ProjectService.ProjectService["Service"], "getById">;
  readonly settings: Pick<ServerSettings.ServerSettingsService["Service"], "getSettings">;
}

const dispatchError = (cause: unknown, clientKey?: string) =>
  new PmDispatchError({ ...(clientKey === undefined ? {} : { clientKey }), cause });

const failWith = (message: string, clientKey?: string) =>
  Effect.fail(dispatchError(new Error(message), clientKey));

/** A linked environment is driven as the PM thread's MCP caller, so it needs that caller's live scope. */
const requirePmCallerScope = Effect.fn("PmRuntimeWiring.requirePmCallerScope")(function* (
  pmThreadId: ThreadId,
  operation: string,
  clientKey?: string,
) {
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  if (Option.isNone(scope) || scope.value.thread?.threadId !== pmThreadId) {
    return yield* failWith(
      `${operation} in a linked environment needs the PM thread's own agent as the MCP caller.`,
      clientKey,
    );
  }
  return scope.value as McpInvocationContext.McpThreadInvocationScope;
});

export const makePmRuntimeOptions = (deps: PmRuntimeDeps): PmService.PmServiceOptions => {
  const { threads, threadLaunch, remote, metaProjects, projects, settings } = deps;
  const resolveMetaProject = makeMetaProjectResolver(metaProjects);

  const pmRecords = (pmThreadId: ThreadId, clientKey?: string) =>
    threads
      .getThreadRecords(pmThreadId, ["subagents"])
      .pipe(Effect.mapError((cause) => dispatchError(cause, clientKey)));

  // Another provider has no model to inherit; only the target project's default names one.
  const workerModelSelection = Effect.fn("PmRuntimeWiring.workerModelSelection")(function* (
    request: PmService.PmWorkerLaunchRequest,
    pmSelection: ModelSelection,
  ) {
    const instanceId = request.providerInstanceId;
    if (instanceId === null || instanceId === pmSelection.instanceId) return pmSelection;
    const project = yield* projects
      .getById(request.projectId)
      .pipe(Effect.mapError((cause) => dispatchError(cause, request.clientKey)));
    const serverSettings = yield* settings.getSettings.pipe(
      Effect.mapError((cause) => dispatchError(cause, request.clientKey)),
    );
    const projectDefault = resolveProjectSettings(
      serverSettings,
      request.projectId,
      Option.getOrNull(project),
    ).settings.defaultModelSelection;
    if (projectDefault?.instanceId === instanceId) return projectDefault;
    return yield* failWith(
      `Worker provider ${instanceId} differs from the PM thread's ${pmSelection.instanceId}, and project ${request.projectId} has no default model on it. Omit providerInstanceId, or set that project's default model to ${instanceId}.`,
      request.clientKey,
    );
  });

  const launchLocal = Effect.fn("PmRuntimeWiring.launchLocal")(function* (
    request: PmService.PmWorkerLaunchRequest,
  ) {
    const { thread: pm } = yield* pmRecords(request.pmThreadId, request.clientKey);
    const modelSelection = yield* workerModelSelection(request, pm.modelSelection);
    const runtimeMode = yield* resolveRuntimeMode(pm.runtimeMode, request.runtimeMode).pipe(
      Effect.mapError((cause) => dispatchError(cause, request.clientKey)),
    );
    const initializeWorker = request.initializeWorker;
    const launched = yield* threadLaunch
      .launch(
        {
          commandId: request.commandId,
          projectId: request.projectId,
          title: request.title,
          titleRenamed: true,
          modelSelection,
          runtimeMode,
          interactionMode: pm.interactionMode,
          workspaceStrategy: request.useWorktree
            ? { type: "worktree", baseRef: "HEAD" }
            : { type: "root" },
          initialMessage: { text: request.promptPack.prompt, attachments: [] },
          createdBy: "agent",
          creationSource: "mcp",
        },
        initializeWorker === undefined
          ? undefined
          : {
              beforeInitialMessage: (threadId) =>
                initializeWorker(threadId).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ThreadLaunch.ThreadLaunchError({
                        operation: "update-thread",
                        commandId: request.commandId,
                        projectId: request.projectId,
                        threadId,
                        cause,
                      }),
                  ),
                ),
            },
      )
      .pipe(Effect.mapError((cause) => dispatchError(cause, request.clientKey)));
    const latestRun =
      launched.resumed && launched.projection ? latestExecutedRun(launched.projection.runs) : null;
    const status = (latestRun ? toPmWorkerStatus(latestRun.status) : null) ?? "running";
    return { workerThreadId: launched.threadId, status } as const;
  });

  const launchRemote = Effect.fn("PmRuntimeWiring.launchRemote")(function* (
    request: PmService.PmWorkerLaunchRequest,
  ) {
    // A task there runs in that project's checkout; RemoteDelegation cannot isolate it in a worktree.
    if (request.useWorktree) {
      return yield* failWith(
        `Worktree isolation is not supported for workers in linked environment ${request.environmentId}.`,
        request.clientKey,
      );
    }
    const scope = yield* requirePmCallerScope(
      request.pmThreadId,
      "Launching a worker",
      request.clientKey,
    );
    // Provider sessions rotate across restarts, so remote retry identity uses the durable PM thread.
    const pmScope: McpInvocationContext.McpThreadInvocationScope = {
      ...scope,
      requestNamespace: `pm:${request.pmThreadId}`,
    };
    const { taskId } = yield* remote
      .delegate(pmScope, {
        clientRequestId: request.commandId,
        task: request.promptPack.prompt,
        title: request.title,
        target: {
          environmentId: request.environmentId,
          projectId: request.projectId,
          ...(request.providerInstanceId === null
            ? {}
            : { providerInstanceId: request.providerInstanceId }),
        },
        ...(request.runtimeMode === undefined ? {} : { runtimeMode: request.runtimeMode }),
        mode: "async",
      })
      .pipe(Effect.mapError((cause) => dispatchError(cause, request.clientKey)));
    const { subagents } = yield* pmRecords(request.pmThreadId, request.clientKey);
    const workerThreadId = subagents.find((task) => task.id === taskId)?.remoteChild?.threadId;
    if (workerThreadId === undefined) {
      return yield* failWith(
        `Remote task ${taskId} was recorded without its thread in ${request.environmentId}.`,
        request.clientKey,
      );
    }
    return { workerThreadId, status: "running" } as const;
  });

  const launchWorker: PmService.PmWorkerLauncher = (request) =>
    request.environmentId === deps.hereEnvironmentId ? launchLocal(request) : launchRemote(request);

  const stopLocal = Effect.fn("PmRuntimeWiring.stopLocal")(function* (
    input: PmService.PmWorkerStopRequest,
  ) {
    yield* threads
      .dispatch({
        type: "thread.stop",
        commandId: CommandId.make(`command:pm-stop:${yield* randomUuidV4}`),
        threadId: input.workerThreadId,
        reason: input.reason,
      })
      .pipe(Effect.mapError((cause) => dispatchError(cause)));
  });

  const cancelDelegatedTasks: PmService.PmDelegatedTaskCanceller = Effect.fn(
    "PmRuntimeWiring.cancelDelegatedTasks",
  )(function* (input) {
    return yield* threads.cancelDelegatedTasks({
      parentThreadId: input.pmThreadId,
      taskIds: input.taskIds,
      commandId: CommandId.make(`command:pm-board-stop:${yield* randomUuidV4}`),
      reason: input.reason,
    });
  });

  const stopRemote = Effect.fn("PmRuntimeWiring.stopRemote")(function* (
    input: PmService.PmWorkerStopRequest,
  ) {
    const caller = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    const scope = Option.isNone(caller)
      ? undefined
      : yield* requirePmCallerScope(input.pmThreadId, "Stopping a worker");
    const { subagents } = yield* pmRecords(input.pmThreadId);
    const task: OrchestrationV2Subagent | undefined = subagents.find(
      (candidate) =>
        candidate.remoteChild?.threadId === input.workerThreadId &&
        candidate.remoteChild.environmentId === input.environmentId,
    );
    if (task === undefined) {
      return yield* failWith(
        `No remote task of PM thread ${input.pmThreadId} runs worker ${input.workerThreadId}.`,
      );
    }
    if (scope === undefined) {
      // The user's own Stop: the PM thread ends its task and its follower stops the thread there.
      const { failed } = yield* cancelDelegatedTasks({
        pmThreadId: input.pmThreadId,
        taskIds: [task.id],
        reason: input.reason,
      });
      if (failed[0] !== undefined) return yield* dispatchError(failed[0].cause);
      return;
    }
    yield* remote
      .cancel(scope, task, { reason: input.reason })
      .pipe(Effect.mapError((cause) => dispatchError(cause)));
  });

  const stopWorker: PmService.PmWorkerStopper = (input) =>
    input.environmentId === deps.hereEnvironmentId ? stopLocal(input) : stopRemote(input);

  return {
    launchWorker,
    stopWorker,
    listDelegatedTasks: (pmThreadId, workers) =>
      threads
        .listDirectAppOwnedTasks(pmThreadId, {
          finishedLimit: PM_BOARD_FINISHED_DELEGATION_LIMIT,
          excludedLocalThreadIds: workers
            .filter((worker) => worker.environmentId === deps.hereEnvironmentId)
            .map((worker) => worker.workerThreadId),
          excludedRemoteTargets: workers
            .filter((worker) => worker.environmentId !== deps.hereEnvironmentId)
            .map((worker) => ({
              environmentId: worker.environmentId,
              threadId: worker.workerThreadId,
            })),
        })
        .pipe(Effect.mapError((cause) => dispatchError(cause))),
    cancelDelegatedTasks,
    resolveMetaProject,
    localEnvironmentId: deps.hereEnvironmentId,
  };
};

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const hereEnvironmentId = yield* ServerEnvironment.ServerEnvironment.pipe(
      Effect.flatMap((environment) => environment.getEnvironmentId),
    );
    const options = makePmRuntimeOptions({
      hereEnvironmentId,
      threads: yield* ThreadManagement.ThreadManagementService,
      threadLaunch: yield* ThreadLaunch.ThreadLaunchService,
      remote: yield* RemoteDelegation.RemoteDelegation,
      metaProjects: yield* MetaProjectService.MetaProjectService,
      projects: yield* ProjectService.ProjectService,
      settings: yield* ServerSettings.ServerSettingsService,
    });
    return PmService.makeLayer(options);
  }),
);

const STREAM_RETRY_DELAY = Duration.seconds(5);

// Run status "waiting" is the checkpoint drain, not a worker waiting for input, so it maps to nothing.
function toPmWorkerStatus(runStatus: string): PmWorkerStatus | null {
  switch (runStatus) {
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "cancelled";
    default:
      return null;
  }
}

const SUMMARY_MAX_CHARS = 2_000;

/** Syncs PM worker status, its latest reply, and its open questions so the board shows real progress. */
export const runPmWorkerStatusSync = Effect.fn("PmRuntimeWiring.runWorkerStatusSync")(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const pmService = yield* PmService.PmService;
  const here = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const lock = yield* Semaphore.make(1);
  const threads = yield* ThreadManagement.ThreadManagementService;

  // Async questions outlive their run, so pending questions belong to the whole worker thread.
  const syncRun = Effect.fn("PmRuntimeWiring.syncWorkerRun")(function* (
    threadId: ThreadId,
    fromRunEvent: boolean,
  ) {
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      runStatuses: [],
      includeLatestExecutedRun: true,
    });
    let run = latestExecutedRun(runs);
    if (run === null) {
      const { runs: pending } = yield* threads.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["queued"],
        latestRunLimit: 1,
      });
      run = pending.find((candidate) => candidate.status === "queued") ?? pending.at(-1) ?? null;
    }
    const status = run === null ? null : toPmWorkerStatus(run.status);
    if (status === null && fromRunEvent) return;
    const requests = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_input_request"],
      turnItemStatuses: ["pending", "waiting"],
    });
    const open = requests.turnItems.filter(
      (item) =>
        item.type === "user_input_request" &&
        (item.status === "pending" || item.status === "waiting"),
    );
    const blocked = open.some(
      (item) =>
        item.type === "user_input_request" &&
        item.runId === run?.id &&
        item.responseMode !== "message",
    );
    const resultItems =
      status === "running" || !fromRunEvent || run === null
        ? []
        : (yield* threads.getThreadRecords(threadId, ["turnItems"], {
            turnItemRunIds: [run.id],
            turnItemTypes:
              status === "cancelled"
                ? ["assistant_message", "run_interrupt_request"]
                : ["assistant_message"],
          })).turnItems;
    const reply = resultItems.findLast(
      (item) => item.type === "assistant_message" && item.text.trim() !== "",
    );
    const interruption = resultItems.findLast(
      (item) => item.type === "run_interrupt_request" && item.message.trim() !== "",
    );
    const summary =
      interruption?.type === "run_interrupt_request"
        ? interruption.message
        : reply?.type === "assistant_message"
          ? reply.text
          : null;
    yield* pmService.recordWorkerUpdate({
      workerThreadId: threadId,
      ...(status === "running"
        ? { status: blocked ? ("waiting_input" as const) : ("running" as const) }
        : fromRunEvent && status !== null
          ? { status }
          : {}),
      pendingQuestions: open.flatMap((item) =>
        item.type === "user_input_request"
          ? item.questions.map((question) => question.question)
          : [],
      ),
      ...(fromRunEvent && status !== null && status !== "running"
        ? { summary: summary?.trim().slice(0, SUMMARY_MAX_CHARS) ?? null }
        : {}),
    });
  });

  // Per-event work for every thread; the span is the worker update it leads to.
  const sync = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    if (event.type === "turn-item.updated") {
      const item = event.payload;
      if (item.type !== "user_input_request" || item.runId === null) return;
      yield* syncRun(event.threadId, false);
      return;
    }
    if (event.type !== "run.updated" || toPmWorkerStatus(event.payload.status) === null) return;
    yield* syncRun(event.threadId, true);
  });

  const handle = (event: OrchestrationV2DomainEvent) =>
    lock.withPermit(sync(event)).pipe(
      Effect.catchTags({ PmThreadNotFoundError: () => Effect.void }),
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to sync PM worker progress", {
          threadId: event.threadId,
          eventType: event.type,
          cause,
        }),
      ),
    );

  const reconcileRegistration = Effect.fn("PmRuntimeWiring.reconcileWorkerRegistration")(
    function* (registration: {
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
    }) {
      if (registration.environmentId !== here) return;
      yield* lock.withPermit(syncRun(registration.threadId, true));
    },
  );

  // Registration and event reconciliation share the permit through the PM write.
  yield* Effect.all(
    [
      Stream.runForEach(pmService.workerRegistrations, (registration) =>
        reconcileRegistration(registration).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("failed to reconcile registered PM worker", {
              threadId: registration.threadId,
              cause,
            }),
          ),
        ),
      ),
      Stream.runForEach(orchestrator.streamDomainEvents, handle).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("PM worker status sync stream failed; resubscribing", { error }),
        ),
        Effect.retry(Schedule.spaced(STREAM_RETRY_DELAY)),
      ),
    ],
    { concurrency: 2, discard: true },
  );
});

export const startPmWorkerStatusSync = () => Effect.forkScoped(runPmWorkerStatusSync());
