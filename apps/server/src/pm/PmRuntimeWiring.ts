import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { PmDispatchError, type PmWorkerStatus } from "@t3tools/contracts/pm";
import { randomUuidV4 } from "@t3tools/shared/randomUuid";
import {
  pendingRequestKindForUser,
  turnItemCanChangeUserWait,
} from "@t3tools/shared/agentAwareness";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { makeMetaProjectResolver } from "./PmTurnContext.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as MetaProjectService from "../metaProject/MetaProjectService.ts";
import { resolveRuntimeMode } from "../mcp/delegatedTaskModes.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as OrchestrationMcp from "../mcp/OrchestratorMcpService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectToolkit, unresolvedDelegationBase } from "../mcp/toolkits/project/tools.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { unsupportedDelegationBase } from "../peer/PeerMcpClient.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PM_BOARD_FINISHED_DELEGATION_LIMIT } from "./pmBoardDelegations.core.ts";
import * as PmService from "./PmService.ts";
import * as PmWorkPreparation from "./PmWorkPreparation.ts";
import {
  adoptPmWorkerProjectDefault,
  decidePmWorkerModelSelection,
} from "./pmWorkerModelSelection.core.ts";

export interface PmRuntimeDeps {
  readonly hereEnvironmentId: EnvironmentId;
  readonly threads: Pick<
    ThreadManagement.ThreadManagementServiceShape,
    | "getThreadRecords"
    | "getThreadShell"
    | "dispatch"
    | "listDirectAppOwnedTasks"
    | "cancelDelegatedTasks"
  >;
  readonly threadLaunch: Pick<
    ThreadLaunch.ThreadLaunchService["Service"],
    "launch" | "acceptedLaunch"
  >;
  readonly remote: Pick<
    RemoteDelegation.RemoteDelegation["Service"],
    "delegate" | "acceptedDelegation" | "cancel"
  >;
  readonly metaProjects: Pick<MetaProjectService.MetaProjectService["Service"], "get">;
  readonly projects: ProjectService.ProjectService["Service"];
  readonly serverSettings: Pick<ServerSettings.ServerSettingsService["Service"], "getSettings">;
  readonly providerRegistry: ProviderRegistry.ProviderRegistry["Service"];
  readonly forwarding: Pick<PeerForwarding.PeerForwarding["Service"], "call" | "readThread">;
}

const dispatchError = (cause: unknown, clientKey?: string, detail?: string) =>
  new PmDispatchError({
    ...(clientKey === undefined ? {} : { clientKey }),
    ...(detail === undefined ? {} : { detail }),
    cause,
  });

const failWith = (detail: string, clientKey?: string) =>
  Effect.fail(
    new PmDispatchError({
      ...(clientKey === undefined ? {} : { clientKey }),
      detail,
      cause: new Error(detail),
    }),
  );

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
  const { threads, threadLaunch, remote, metaProjects } = deps;

  // A meta-project deleted since the PM thread was linked reads as none, as an unlinked thread does.
  const resolveMetaProject = makeMetaProjectResolver(metaProjects);
  const pmRecords = (pmThreadId: ThreadId, clientKey?: string) =>
    threads
      .getThreadRecords(pmThreadId, ["subagents"])
      .pipe(Effect.mapError((cause) => dispatchError(cause, clientKey)));

  const targetProject = Effect.fn("PmRuntimeWiring.targetProject")(function* (
    request: PmService.PmWorkerLaunchRequest,
  ) {
    const project = yield* deps.projects
      .getById(request.projectId)
      .pipe(Effect.mapError((cause) => dispatchError(cause, request.clientKey)));
    if (Option.isNone(project)) {
      return yield* failWith(`Project ${request.projectId} was not found.`, request.clientKey);
    }
    return project.value;
  });

  const newWorkerModelSelection = Effect.fn("PmRuntimeWiring.newWorkerModelSelection")(function* (
    request: PmService.PmWorkerLaunchRequest,
    pmSelection: ModelSelection,
  ) {
    const initial = decidePmWorkerModelSelection({
      pmSelection,
      providerInstanceId: request.providerInstanceId,
      model: request.model,
    });
    if (initial.type === "selected") {
      if (request.model === null) return initial.modelSelection;
      const project = yield* targetProject(request);
      yield* OrchestrationMcp.requireWorkspaceModel(
        initial.modelSelection,
        project.workspaceRoot,
      ).pipe(
        Effect.provideService(ProviderRegistry.ProviderRegistry, deps.providerRegistry),
        Effect.provideService(ProjectService.ProjectService, deps.projects),
        // The check's own wording, with its model hints, stays in `cause`.
        Effect.mapError((error) =>
          error.code === "model_unavailable"
            ? new PmDispatchError({
                clientKey: request.clientKey,
                detail: `Model ${initial.modelSelection.model} is not available on provider ${initial.modelSelection.instanceId} in the target project. orchestrator_capabilities lists its models.`,
                cause: error,
              })
            : dispatchError(error, request.clientKey),
        ),
      );
      return initial.modelSelection;
    }
    const project = yield* targetProject(request);
    const settings = yield* deps.serverSettings.getSettings.pipe(
      Effect.mapError((cause) => dispatchError(cause, request.clientKey)),
    );
    const decision = adoptPmWorkerProjectDefault(
      initial,
      resolveProjectSettings(settings, project.id, project).settings.defaultModelSelection,
    );
    if (decision.type === "rejected") return yield* failWith(decision.reason, request.clientKey);
    return decision.modelSelection;
  });

  const launchLocal = Effect.fn("PmRuntimeWiring.launchLocal")(function* (
    request: PmService.PmWorkerLaunchRequest,
  ) {
    const { thread: pm } = yield* pmRecords(request.pmThreadId, request.clientKey);
    // A retry of an accepted launch keeps the model it started with, even if the default changed since.
    const acceptedThreadId = yield* threadLaunch
      .acceptedLaunch({ commandId: request.commandId, projectId: request.projectId })
      .pipe(Effect.mapError((cause) => dispatchError(cause, request.clientKey)));
    const accepted =
      acceptedThreadId === null
        ? null
        : yield* threads
            .getThreadShell(acceptedThreadId)
            .pipe(Effect.mapError((cause) => dispatchError(cause, request.clientKey)));
    const replayed = accepted !== null && accepted.deletedAt === null ? accepted : null;
    if (replayed !== null && replayed.projectId !== request.projectId) {
      return yield* failWith(
        `Worker thread ${replayed.id} was launched in project ${replayed.projectId}, not ${request.projectId}.`,
        request.clientKey,
      );
    }
    const modelSelection =
      replayed?.modelSelection ?? (yield* newWorkerModelSelection(request, pm.modelSelection));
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
    let status = (latestRun ? toPmWorkerStatus(latestRun.status) : null) ?? "running";
    if (latestRun !== null && (status === "running" || status === "completed")) {
      const shell = yield* threads
        .getThreadShell(launched.threadId)
        .pipe(Effect.mapError((cause) => dispatchError(cause, request.clientKey)));
      if (shell === null)
        return yield* failWith("The resumed worker thread is unavailable.", request.clientKey);
      status =
        toPmWorkerStatus(shell.activityRunStatus ?? shell.status, blockingRequestKind(shell)) ??
        "running";
    }
    return { workerThreadId: launched.threadId, status } as const;
  });

  const launchRemote = Effect.fn("PmRuntimeWiring.launchRemote")(function* (
    request: PmService.PmWorkerLaunchRequest,
  ) {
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
    // Recover the original target before resolving model defaults that may have changed since.
    const recorded = yield* remote
      .acceptedDelegation(pmScope, request.commandId)
      .pipe(Effect.mapError((cause) => dispatchError(cause, request.clientKey)));
    if (recorded?.remoteChild !== undefined) {
      if (recorded.remoteChild.environmentId !== request.environmentId) {
        return yield* failWith(
          `Worker task ${recorded.id} was launched in ${recorded.remoteChild.environmentId}, not ${request.environmentId}.`,
          request.clientKey,
        );
      }
      // The delegation records the environment and thread, but only the peer knows its project.
      const { thread } = yield* deps.forwarding
        .readThread(pmScope, request.environmentId, {
          threadId: recorded.remoteChild.threadId,
          limit: 1,
          runLimit: 1,
          maxCharsPerItem: 1,
        })
        .pipe(Effect.mapError((cause) => dispatchError(cause, request.clientKey)));
      if (thread.projectId !== request.projectId) {
        return yield* failWith(
          `Worker thread ${thread.threadId} was launched in project ${thread.projectId}, not ${request.projectId}.`,
          request.clientKey,
        );
      }
      return { workerThreadId: recorded.remoteChild.threadId, status: "running" } as const;
    }
    const { thread: pm } = yield* pmRecords(request.pmThreadId, request.clientKey);
    const initial = decidePmWorkerModelSelection({
      pmSelection: pm.modelSelection,
      providerInstanceId: request.providerInstanceId,
      model: request.model,
    });
    // An explicit model or the PM's own provider goes as asked; that side checks and inherits it.
    const adopted =
      initial.type === "selected"
        ? null
        : adoptPmWorkerProjectDefault(
            initial,
            (yield* deps.forwarding
              .call(pmScope, ProjectToolkit.tools.t3_project_read, request.environmentId, {
                projectId: request.projectId,
              })
              .pipe(
                Effect.mapError((cause) =>
                  dispatchError(
                    cause,
                    request.clientKey,
                    `Could not read project ${request.projectId} in ${request.environmentId} to find its default model. Pass a model for ${initial.instanceId}.`,
                  ),
                ),
              )).effectiveDefaultModelSelection,
          );
    if (adopted?.type === "rejected") return yield* failWith(adopted.reason, request.clientKey);
    const model = adopted === null ? request.model : adopted.modelSelection.model;
    const options = adopted?.modelSelection.options;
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
          ...(model === null ? {} : { model }),
          ...(options === undefined ? {} : { options }),
        },
        ...(request.runtimeMode === undefined ? {} : { runtimeMode: request.runtimeMode }),
        ...(request.useWorktree ? { isolation: "worktree" } : {}),
        ...(request.baseRef === undefined ? {} : { baseRef: request.baseRef }),
        mode: "async",
      })
      .pipe(
        Effect.mapError((cause) =>
          dispatchError(
            cause,
            request.clientKey,
            cause === RemoteDelegation.worktreeBaseRequired || cause === unsupportedDelegationBase
              ? cause.message
              : request.baseRef !== undefined &&
                  cause.code === "invalid_request" &&
                  cause.message === unresolvedDelegationBase(request.baseRef)
                ? unresolvedDelegationBase(request.baseRef)
                : cause.code === "model_unavailable"
                  ? `Model ${model ?? pm.modelSelection.model} is not available on provider ${request.providerInstanceId ?? pm.modelSelection.instanceId} in project ${request.projectId} in ${request.environmentId}. orchestrator_capabilities with environmentId ${request.environmentId} lists its models.`
                  : undefined,
          ),
        ),
      );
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

  const launchWorker: PmService.PmWorkerLauncher = (request) => {
    const local = request.environmentId === deps.hereEnvironmentId;
    if (request.baseRef !== undefined && (local || !request.useWorktree)) {
      return failWith(
        "baseRef requires a linked environment and worktree isolation.",
        request.clientKey,
      );
    }
    return local ? launchLocal(request) : launchRemote(request);
  };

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
    listDelegatedTasks: (pmThreadId, workers, includeQuestions) =>
      threads
        .listDirectAppOwnedTasks(pmThreadId, {
          finishedLimit: PM_BOARD_FINISHED_DELEGATION_LIMIT,
          includeQuestions,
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
      serverSettings: yield* ServerSettings.ServerSettingsService,
      providerRegistry: yield* ProviderRegistry.ProviderRegistry,
      forwarding: yield* PeerForwarding.PeerForwarding,
    });
    return PmService.makeLayer({ ...options, preparation: yield* PmWorkPreparation.make });
  }),
);

const STREAM_RETRY_DELAY = Duration.seconds(5);

const blockingRequestKind = (shell: OrchestrationV2ThreadShell) =>
  backgroundWorkNeedsUserAction(shell.pendingBackgroundTasks ?? [])
    ? "user_input"
    : shell.pendingRuntimeRequest?.blocking === false
      ? null
      : pendingRequestKindForUser(shell);

function toPmWorkerStatus(
  runStatus: string,
  requestKind: ReturnType<typeof pendingRequestKindForUser> = null,
): PmWorkerStatus | null {
  if (runStatus === "completed" && requestKind === "user_input") return "waiting_input";
  switch (runStatus) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "cancelled";
    case "preparing":
    case "starting":
    case "running":
    case "waiting":
      return requestKind === "approval"
        ? "waiting_approval"
        : requestKind === "user_input"
          ? "waiting_input"
          : "running";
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
    if ((yield* pmService.getConfig(threadId)).role !== "worker") return;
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
    const shell =
      status === "running" || status === "completed"
        ? yield* orchestrator.getThreadShell(threadId)
        : null;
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
      ...(status === "running" || status === "completed"
        ? {
            status: shell
              ? (toPmWorkerStatus(status, blockingRequestKind(shell)) ?? status)
              : status,
          }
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
    if (
      event.type === "provider-thread.updated" ||
      event.type === "runtime-request.updated" ||
      (event.type === "turn-item.updated" &&
        (event.payload.type === "user_input_request" || turnItemCanChangeUserWait(event.payload)))
    ) {
      yield* syncRun(event.threadId, false);
      return;
    }
    if (event.type !== "run.updated") return;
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
        // oxlint-disable-next-line t3code/no-unbounded-retry -- the event subscriber must reconnect after stream failures until its service scope closes
        Effect.retry(Schedule.spaced(STREAM_RETRY_DELAY)),
      ),
    ],
    { concurrency: 2, discard: true },
  );
});

export const startPmWorkerStatusSync = () => Effect.forkScoped(runPmWorkerStatusSync());
