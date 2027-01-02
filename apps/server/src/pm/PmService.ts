// oxlint-disable effecttsgo/node-builtin-import -- hashes retry identities without retaining the worker briefs in ids.
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  type EnvironmentId,
  type NodeId,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type PmChangeReservation,
  type PmPrepareReservation,
  type PmWorkReservation,
  type PmSaveWorkPlanInput,
  type PmWorkPlan,
  type PmBoardDelegatedTask,
  type PmBoardSnapshot,
  type PmBoardWorkerSummary,
  PmWorkPlanError,
  type PmDispatchAccepted,
  type PmDispatchBatchInput,
  type PmDispatchBatchResult,
  type PmDispatchRejected,
  PmDispatchError,
  PmThreadNotFoundError,
  type PmWorkerPolicy,
  type PmWorkerStatus,
  type ThreadRole,
  type WorkerContextBrief,
} from "@t3tools/contracts/pm";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  buildPmContext,
  isActivePmWorkerStatus,
  type PmContextDelivery,
  type PmContextMetaProject,
} from "@t3tools/shared/pmContextBuilder.core";
import {
  evaluateDispatchBatch,
  type PmGuardRepoMember,
  type PmGuardResult,
  resolvePmWorkerIsolation,
} from "@t3tools/shared/pmGuard.core";
import { randomUuidV4 } from "@t3tools/shared/randomUuid";
import { stableStringify } from "@t3tools/shared/relaySigning";
import {
  buildWorkerBriefPrompt,
  type WorkerBriefBudget,
  type WorkerBriefBuildInput,
  type WorkerBriefPromptPack,
  type WorkerFileExcerpt,
} from "@t3tools/shared/workerBrief.core";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { DirectAppOwnedTasks } from "../orchestration-v2/ProjectionStore.ts";
import { boardDelegatedTasks, stoppableDelegatedTaskIds } from "./pmBoardDelegations.core.ts";
import * as PmStore from "./PmStore.ts";
import * as PmWorkPlanStore from "./PmWorkPlanStore.ts";

export type PmServiceError = PmStore.PmStoreError | PmThreadNotFoundError | PmDispatchError;

export interface PmPendingQuestionSummary {
  readonly workerThreadId: ThreadId;
  readonly title: string;
  readonly status: PmWorkerStatus;
  readonly questions: ReadonlyArray<string>;
}

export interface PmBoardSnapshotWithQuestions extends PmBoardSnapshot {
  readonly pendingQuestions: ReadonlyArray<PmPendingQuestionSummary>;
  /** Present only when the caller asked for delegated tasks. */
  readonly delegatedTasks?: ReadonlyArray<PmBoardDelegatedTask> | undefined;
  readonly delegatedTaskCount?: number | undefined;
}

export interface PmWorkerLaunchRequest {
  readonly commandId: CommandId;
  readonly pmThreadId: ThreadId;
  readonly clientKey: string;
  readonly title: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly targetRepoRole: string | null;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly runtimeMode: RuntimeMode | undefined;
  readonly baseRef?: string | undefined;
  readonly useWorktree: boolean;
  readonly brief: WorkerContextBrief;
  readonly promptPack: WorkerBriefPromptPack;
  readonly initializeWorker?: (threadId: ThreadId) => Effect.Effect<void, PmDispatchError>;
}

export interface PmWorkerLaunchResponse {
  readonly workerThreadId: ThreadId;
  readonly status?: PmWorkerStatus | undefined;
}

export type PmWorkerLauncher = (
  request: PmWorkerLaunchRequest,
) => Effect.Effect<PmWorkerLaunchResponse, PmDispatchError>;

export interface PmWorkerStopRequest {
  readonly pmThreadId: ThreadId;
  readonly workerThreadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly reason: string;
}

export type PmWorkerStopper = (input: PmWorkerStopRequest) => Effect.Effect<void, PmDispatchError>;

export type PmMetaProjectResolver = (
  metaProjectId: string,
) => Effect.Effect<PmContextMetaProject | null, PmServiceError>;

export type PmDelegatedTaskLister = (
  pmThreadId: ThreadId,
  workers: ReadonlyArray<Pick<PmStore.PmWorkerDispatchRecord, "environmentId" | "workerThreadId">>,
  includeQuestions: boolean,
) => Effect.Effect<DirectAppOwnedTasks, PmDispatchError>;

export type PmDelegatedTaskCanceller = (input: {
  readonly pmThreadId: ThreadId;
  readonly taskIds: ReadonlyArray<NodeId>;
  readonly reason: string;
}) => Effect.Effect<
  {
    readonly cancelled: ReadonlyArray<NodeId>;
    readonly failed: ReadonlyArray<{ readonly taskId: NodeId; readonly cause: unknown }>;
  },
  PmDispatchError
>;

type NewPreparation = Extract<
  Effect.Success<ReturnType<PmStore.PmStore["Service"]["claimPreparation"]>>,
  { replay: false }
>;

export interface PmServiceOptions {
  readonly preparation?: {
    readonly destination: (branch: string) => string;
    readonly create: (
      input: PmPrepareReservation,
      claim: NewPreparation,
      check: Effect.Effect<void, PmWorkPlanError>,
    ) => Effect.Effect<void, PmWorkPlanError>;
  };
  readonly localEnvironmentId?: EnvironmentId | undefined;
  readonly launchWorker?: PmWorkerLauncher | undefined;
  readonly stopWorker?: PmWorkerStopper | undefined;
  readonly listDelegatedTasks?: PmDelegatedTaskLister | undefined;
  readonly cancelDelegatedTasks?: PmDelegatedTaskCanceller | undefined;
  readonly resolveMetaProject?: PmMetaProjectResolver | undefined;
}

export interface PmDispatchBatchOptions {
  readonly members?: ReadonlyArray<PmGuardRepoMember> | undefined;
  readonly handbookMarkdown?: string | undefined;
  readonly excerptsByClientKey?:
    | Readonly<Record<string, ReadonlyArray<WorkerFileExcerpt>>>
    | undefined;
  readonly budget?: WorkerBriefBudget | undefined;
  readonly launchWorker?: PmWorkerLauncher | undefined;
}

export interface PmStopAllWorkersResult {
  readonly pmThreadId: ThreadId;
  readonly killSwitchActive: boolean;
  readonly stoppedWorkerThreadIds: ReadonlyArray<ThreadId>;
  /** Present only when the caller asked to stop delegated tasks. */
  readonly stoppedDelegatedTaskIds?: ReadonlyArray<NodeId> | undefined;
}

export class PmService extends Context.Service<
  PmService,
  {
    readonly readReservations: PmStore.PmStore["Service"]["readReservations"];
    readonly prepareReservation: (
      input: PmPrepareReservation,
    ) => Effect.Effect<PmWorkReservation, PmWorkPlanError>;
    readonly changeReservation: (
      input: PmChangeReservation,
    ) => Effect.Effect<PmWorkReservation, PmWorkPlanError>;
    readonly listWorkPlans: PmStore.PmStore["Service"]["listWorkPlans"];
    readonly getWorkPlan: PmStore.PmStore["Service"]["getWorkPlan"];
    readonly saveWorkPlan: (
      input: PmSaveWorkPlanInput,
    ) => Effect.Effect<PmWorkPlan, PmWorkPlanError>;
    readonly workerRegistrations: Stream.Stream<{
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
    }>;
    readonly setThreadRole: (input: {
      readonly threadId: ThreadId;
      readonly role: ThreadRole;
      readonly metaProjectId?: string | null | undefined;
      readonly delegationDepth?: number | undefined;
      readonly policy?: PmWorkerPolicy | undefined;
    }) => Effect.Effect<PmStore.PmThreadConfigRecord, PmServiceError>;
    readonly getConfig: (
      threadId: ThreadId,
    ) => Effect.Effect<PmStore.PmThreadConfigRecord, PmServiceError>;
    /** Applies the thread's PM isolation policy to a delegation it starts outside `pm_dispatch_batch`. */
    readonly resolveDelegationIsolation: (input: {
      readonly threadId: ThreadId;
      readonly isolation: "shared" | "worktree" | undefined;
    }) => Effect.Effect<PmGuardResult<"shared" | "worktree" | undefined>, PmServiceError>;
    readonly setKillSwitch: (input: {
      readonly scope: "global" | "thread";
      readonly threadId?: ThreadId | undefined;
      readonly active: boolean;
    }) => Effect.Effect<
      {
        readonly scope: "global" | "thread";
        readonly active: boolean;
        readonly threadId?: ThreadId | undefined;
      },
      PmServiceError
    >;
    readonly getBoardSnapshot: (
      pmThreadId: ThreadId,
      options?: { readonly includeDelegatedTasks?: boolean | undefined },
    ) => Effect.Effect<PmBoardSnapshotWithQuestions, PmServiceError>;
    readonly readWorklog: PmStore.PmStore["Service"]["readWorklog"];
    readonly linkWorklog: PmStore.PmStore["Service"]["linkWorklog"];
    readonly buildTurnContextPrefix: (input: {
      readonly threadId: ThreadId;
      readonly supportsSystemContext: boolean;
      readonly providerDriver?: ProviderDriverKind | undefined;
      readonly userPrompt?: string | undefined;
      readonly metaProject?: PmContextMetaProject | null | undefined;
    }) => Effect.Effect<PmContextDelivery | null, PmServiceError>;
    readonly buildWorkerBrief: (
      input: WorkerBriefBuildInput,
    ) => Effect.Effect<WorkerBriefPromptPack, PmServiceError>;
    readonly dispatchBatch: (
      input: PmDispatchBatchInput,
      options?: PmDispatchBatchOptions,
    ) => Effect.Effect<PmDispatchBatchResult, PmServiceError>;
    readonly stopAllWorkers: (
      input: {
        readonly pmThreadId: ThreadId;
        readonly activateKillSwitch?: boolean | undefined;
        readonly reason?: string | undefined;
        /** Off by default, so an older client never stops tasks it does not show. */
        readonly includeDelegatedTasks?: boolean | undefined;
      },
      options?: {
        readonly stopWorker?: PmWorkerStopper | undefined;
      },
    ) => Effect.Effect<PmStopAllWorkersResult, PmServiceError>;
    readonly recordWorkerUpdate: (input: {
      readonly workerThreadId: ThreadId;
      readonly status?: PmWorkerStatus | undefined;
      readonly turnCount?: number | undefined;
      readonly summary?: string | null | undefined;
      readonly pendingQuestions?: ReadonlyArray<string> | undefined;
    }) => Effect.Effect<PmStore.PmWorkerDispatchRecord, PmServiceError>;
  }
>()("t3/pm/PmService") {}

/** `delegate_task`'s isolation for a thread with this config, by the rule `pm_dispatch_batch` uses. */
export const delegationIsolation = (
  config: Pick<PmStore.PmThreadConfigRecord, "role" | "policy">,
  isolation: "shared" | "worktree" | undefined,
): PmGuardResult<"shared" | "worktree" | undefined> => {
  const decision = resolvePmWorkerIsolation(
    { role: config.role, requireWorktreeIsolation: config.policy.requireWorktreeIsolation },
    isolation === undefined ? undefined : isolation === "worktree",
  );
  if (!decision.ok) return decision;
  return {
    ok: true,
    value: decision.value === undefined ? undefined : decision.value ? "worktree" : "shared",
  };
};

const formatWorkerPreview = (record: PmStore.PmWorkerDispatchRecord): string | null => {
  const questionSuffix =
    record.pendingQuestions.length === 0 ? "" : `Questions: ${record.pendingQuestions.join("; ")}`;
  if (record.summary !== null && record.summary.trim() !== "") {
    return questionSuffix === "" ? record.summary : `${record.summary} (${questionSuffix})`;
  }
  return questionSuffix === "" ? null : questionSuffix;
};

const toBoardWorkerSummary = (record: PmStore.PmWorkerDispatchRecord): PmBoardWorkerSummary => ({
  threadId: record.workerThreadId,
  environmentId: record.environmentId,
  projectId: record.projectId,
  title: record.title,
  status: record.status,
  targetRepoRole: record.targetRepoRole,
  providerInstanceId: record.providerInstanceId,
  turnCount: record.turnCount,
  lastMessagePreview: formatWorkerPreview(record),
  startedAt: record.startedAt,
  updatedAt: record.updatedAt,
});

const notConfigured = (what: "launcher" | "stopper") =>
  new PmDispatchError({
    cause: new Error(
      `PM worker ${what} is not configured; no worker was ${what === "launcher" ? "started" : "stopped"}.`,
    ),
  });

const delegationsNotConfigured = () =>
  new PmDispatchError({
    cause: new Error("Delegated tasks cannot be read or stopped on this server."),
  });

/** @public */
export const make = Effect.fn("PmService.make")(function* (serviceOptions?: PmServiceOptions) {
  const store = yield* PmStore.PmStore;
  const registrations = yield* Queue.unbounded<{
    readonly threadId: ThreadId;
    readonly environmentId: EnvironmentId;
  }>();
  const dispatchLocks = new Map<ThreadId, { semaphore: Semaphore.Semaphore; users: number }>();
  const withDispatchLock = Effect.fn("PmService.withDispatchLock")(function* <A, E, R>(
    threadId: ThreadId,
    effect: Effect.Effect<A, E, R>,
  ) {
    const lock = dispatchLocks.get(threadId) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
    dispatchLocks.set(threadId, lock);
    lock.users++;
    return yield* lock.semaphore.withPermit(effect).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          lock.users--;
          if (lock.users === 0) dispatchLocks.delete(threadId);
        }),
      ),
    );
  });

  const getConfig: PmService["Service"]["getConfig"] = Effect.fn("PmService.getConfig")(
    function* (threadId) {
      const existing = yield* store.getConfig(threadId);
      if (existing !== null) return existing;
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      return {
        threadId,
        metaProjectId: null,
        role: "standard",
        delegationDepth: 0,
        policy: PmStore.DEFAULT_PM_WORKER_POLICY,
        killSwitchActive: false,
        delegatedTurnCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    },
  );

  const resolveDelegationIsolation: PmService["Service"]["resolveDelegationIsolation"] = Effect.fn(
    "PmService.resolveDelegationIsolation",
  )(function* (input) {
    return delegationIsolation(yield* getConfig(input.threadId), input.isolation);
  });

  const setThreadRole: PmService["Service"]["setThreadRole"] = Effect.fn("PmService.setThreadRole")(
    function* (input) {
      return yield* store.upsertConfig({
        threadId: input.threadId,
        metaProjectId: input.metaProjectId,
        role: input.role,
        delegationDepth: input.delegationDepth,
        policy: input.policy,
      });
    },
  );

  const setKillSwitch: PmService["Service"]["setKillSwitch"] = Effect.fn("PmService.setKillSwitch")(
    function* (input) {
      if (input.scope === "global") {
        const active = yield* store.setGlobalKillSwitch(input.active);
        return { scope: "global", active };
      }
      if (input.threadId === undefined) {
        return yield* new PmDispatchError({
          cause: new Error("Thread kill switch requires a threadId."),
        });
      }
      const updated = yield* store.setThreadKillSwitch(input.threadId, input.active);
      return {
        scope: "thread",
        active: updated.killSwitchActive,
        threadId: input.threadId,
      };
    },
  );

  // Board rows and Stop all's targets come from this one read, so the two cannot differ.
  const readDelegatedTasks = Effect.fn("PmService.readDelegatedTasks")(function* (
    pmThreadId: ThreadId,
    workers: ReadonlyArray<PmStore.PmWorkerDispatchRecord>,
    includeQuestions: boolean,
  ) {
    const lister = serviceOptions?.listDelegatedTasks;
    const hereEnvironmentId = serviceOptions?.localEnvironmentId;
    if (lister === undefined || hereEnvironmentId === undefined) {
      return yield* delegationsNotConfigured();
    }
    const listed = yield* lister(pmThreadId, workers, includeQuestions);
    return boardDelegatedTasks({ ...listed, hereEnvironmentId, workers });
  });

  const getBoardSnapshot: PmService["Service"]["getBoardSnapshot"] = Effect.fn(
    "PmService.getBoardSnapshot",
  )(function* (pmThreadId, options) {
    const config = yield* getConfig(pmThreadId);
    const globalKillSwitch = yield* store.getGlobalKillSwitch;
    const workerRecords = yield* store.listWorkersByPmThread(pmThreadId);
    const delegated =
      options?.includeDelegatedTasks === true
        ? yield* readDelegatedTasks(pmThreadId, workerRecords, true)
        : undefined;
    const generatedAt = DateTime.formatIso(yield* DateTime.now);
    const pendingQuestions: Array<PmPendingQuestionSummary> = [];
    for (const record of workerRecords) {
      if (record.pendingQuestions.length > 0) {
        pendingQuestions.push({
          workerThreadId: record.workerThreadId,
          title: record.title,
          status: record.status,
          questions: record.pendingQuestions,
        });
      }
    }
    return {
      pmThreadId,
      role: config.role,
      metaProjectId: config.metaProjectId,
      policy: config.policy,
      killSwitchActive: globalKillSwitch || config.killSwitchActive,
      delegatedTurnCount: config.delegatedTurnCount,
      workers: workerRecords.map((record) => ({
        ...toBoardWorkerSummary(record),
        ...delegated?.workerActivity(record),
      })),
      pendingQuestions,
      generatedAt,
      ...(delegated === undefined
        ? {}
        : { delegatedTasks: delegated.rows, delegatedTaskCount: delegated.count }),
    };
  });

  const resolveMetaProject = (metaProjectId: string | null) =>
    metaProjectId === null || serviceOptions?.resolveMetaProject === undefined
      ? Effect.succeed<PmContextMetaProject | null>(null)
      : serviceOptions.resolveMetaProject(metaProjectId);

  const buildTurnContextPrefix: PmService["Service"]["buildTurnContextPrefix"] = Effect.fn(
    "PmService.buildTurnContextPrefix",
  )(function* (input) {
    const config = yield* getConfig(input.threadId);
    if (config.role !== "pm") return null;
    const board = yield* getBoardSnapshot(input.threadId, {
      includeDelegatedTasks:
        serviceOptions?.listDelegatedTasks !== undefined &&
        serviceOptions.localEnvironmentId !== undefined,
    });
    const metaProject =
      input.metaProject === undefined
        ? yield* resolveMetaProject(config.metaProjectId)
        : input.metaProject;
    return buildPmContext({
      board,
      metaProject,
      providerDriver: input.providerDriver,
      supportsSystemContext: input.supportsSystemContext,
      userPrompt: input.userPrompt,
    });
  });

  const buildWorkerBrief: PmService["Service"]["buildWorkerBrief"] = (input) =>
    Effect.succeed(buildWorkerBriefPrompt(input));

  const dispatchBatch: PmService["Service"]["dispatchBatch"] = Effect.fn("PmService.dispatchBatch")(
    function* (input, options) {
      const config = yield* getConfig(input.pmThreadId);
      const globalKillSwitch = yield* store.getGlobalKillSwitch;
      const existingWorkers = yield* store.listWorkersByPmThread(input.pmThreadId);
      // Older clients have no commandId; identical payloads still share a durable retry identity.
      const batchCommandId =
        input.commandId ??
        CommandId.make(
          `pm-batch:${NodeCrypto.createHash("sha256").update(stableStringify(input.items)).digest("hex")}`,
        );
      const replayed = new Map(
        existingWorkers
          .filter((worker) => worker.dispatchCommandId === batchCommandId)
          .map((worker) => [worker.clientKey, worker]),
      );
      const uniqueItems: Array<PmDispatchBatchInput["items"][number]> = [];
      const duplicateRejections: PmDispatchRejected[] = [];
      const seenKeys = new Set<string>();
      for (const item of input.items) {
        if (seenKeys.has(item.clientKey)) {
          duplicateRejections.push({
            clientKey: item.clientKey,
            reason: "duplicate_client_key",
            detail: `clientKey "${item.clientKey}" repeats in the batch.`,
          });
        } else {
          seenKeys.add(item.clientKey);
          uniqueItems.push(
            item.baseRef !== undefined && item.useWorktree === undefined
              ? { ...item, useWorktree: true }
              : item,
          );
        }
      }
      const activeWorkerCount = existingWorkers.filter((worker) =>
        isActivePmWorkerStatus(worker.status),
      ).length;
      const metaProject = yield* resolveMetaProject(config.metaProjectId);
      const members: ReadonlyArray<PmGuardRepoMember> =
        options?.members ??
        metaProject?.members.map((member) => ({
          environmentId: member.environmentId,
          projectId: member.projectId,
          role: member.role,
          name: member.name,
        })) ??
        [];
      const handbookMarkdown = options?.handbookMarkdown ?? metaProject?.handbookMarkdown;

      const decision = evaluateDispatchBatch({
        requester: {
          threadId: input.pmThreadId,
          role: config.role,
          delegationDepth: config.delegationDepth,
        },
        killSwitch: {
          global: globalKillSwitch,
          stoppedThreadIds: config.killSwitchActive
            ? new Set([input.pmThreadId])
            : new Set<ThreadId>(),
        },
        policy: config.policy,
        members,
        activeWorkerCount,
        delegatedTurnCount: config.delegatedTurnCount,
        items: uniqueItems.filter((item) => !replayed.has(item.clientKey)),
      });

      const itemsByKey = new Map(uniqueItems.map((item) => [item.clientKey, item]));
      const launcher = options?.launchWorker ?? serviceOptions?.launchWorker;
      const dispatched = new Map<string, PmDispatchAccepted>();
      for (const item of uniqueItems) {
        const worker = replayed.get(item.clientKey);
        if (worker !== undefined) {
          dispatched.set(item.clientKey, {
            clientKey: item.clientKey,
            threadId: worker.workerThreadId,
            environmentId: worker.environmentId,
            projectId: worker.projectId,
            useWorktree: worker.useWorktree,
          });
        }
      }

      for (const accepted of decision.accepted) {
        const item = itemsByKey.get(accepted.clientKey);
        if (item === undefined) continue;
        if (launcher === undefined) return yield* notConfigured("launcher");
        const promptPack = buildWorkerBriefPrompt({
          title: item.title,
          brief: item.brief,
          assignment: {
            pmThreadId: input.pmThreadId,
            environmentId: accepted.environmentId,
            projectId: accepted.projectId,
            targetRepoRole: item.targetRepoRole,
            runtimeMode: item.runtimeMode,
          },
          handbookMarkdown,
          excerpts: options?.excerptsByClientKey?.[item.clientKey],
          budget: options?.budget,
        });
        const workerConfig = {
          metaProjectId: config.metaProjectId,
          delegationDepth: config.delegationDepth + 1,
          policy: config.policy,
        };
        const launched = yield* launcher({
          commandId: CommandId.make(
            `command:pm-worker:${NodeCrypto.createHash("sha256")
              .update(stableStringify([input.pmThreadId, batchCommandId, item.clientKey]))
              .digest("hex")}`,
          ),
          pmThreadId: input.pmThreadId,
          clientKey: item.clientKey,
          title: item.title,
          environmentId: accepted.environmentId,
          projectId: accepted.projectId,
          targetRepoRole: item.targetRepoRole ?? null,
          providerInstanceId: item.providerInstanceId ?? null,
          model: item.model ?? null,
          runtimeMode: item.runtimeMode,
          useWorktree: accepted.useWorktree,
          ...(item.baseRef === undefined ? {} : { baseRef: item.baseRef }),
          brief: item.brief,
          promptPack,
          initializeWorker: Effect.fn("PmService.initializeWorker")(function* (threadId: ThreadId) {
            yield* store
              .initializeWorkerConfig({ ...workerConfig, threadId })
              .pipe(
                Effect.mapError(
                  (cause) => new PmDispatchError({ clientKey: item.clientKey, cause }),
                ),
              );
          }),
        });
        yield* store.recordWorkerLaunch(
          {
            dispatchCommandId: batchCommandId,
            workerThreadId: launched.workerThreadId,
            pmThreadId: input.pmThreadId,
            clientKey: item.clientKey,
            environmentId: accepted.environmentId,
            projectId: accepted.projectId,
            title: item.title,
            targetRepoRole: item.targetRepoRole ?? null,
            providerInstanceId: item.providerInstanceId ?? null,
            useWorktree: accepted.useWorktree,
            status: launched.status ?? "running",
            turnCount: 1,
            brief: item.brief,
          },
          workerConfig,
        );
        dispatched.set(accepted.clientKey, {
          clientKey: accepted.clientKey,
          threadId: launched.workerThreadId,
          environmentId: accepted.environmentId,
          projectId: accepted.projectId,
          useWorktree: accepted.useWorktree,
        });
        yield* Queue.offer(registrations, {
          threadId: launched.workerThreadId,
          environmentId: accepted.environmentId,
        });
      }

      return {
        pmThreadId: input.pmThreadId,
        dispatched: uniqueItems.flatMap((item) => {
          const worker = dispatched.get(item.clientKey);
          return worker === undefined ? [] : [worker];
        }),
        rejected: [...duplicateRejections, ...decision.rejected],
      };
    },
    (effect, input) => withDispatchLock(input.pmThreadId, effect),
  );

  const stopAllWorkers: PmService["Service"]["stopAllWorkers"] = Effect.fn(
    "PmService.stopAllWorkers",
  )(function* (input, options) {
    const activateKillSwitch = input.activateKillSwitch ?? true;
    const reason = input.reason ?? "Stopped by PM kill switch.";
    if (activateKillSwitch) {
      yield* store.setThreadKillSwitch(input.pmThreadId, true);
    }
    const existingWorkers = yield* store.listWorkersByPmThread(input.pmThreadId);
    const activeWorkers = existingWorkers.filter((worker) => isActivePmWorkerStatus(worker.status));
    const stopper = options?.stopWorker ?? serviceOptions?.stopWorker;
    // Every worker is attempted; only one its stopper confirmed is recorded as cancelled.
    const unstopped: Array<{ readonly workerThreadId: ThreadId; readonly cause: unknown }> = [];
    for (const worker of activeWorkers) {
      if (stopper === undefined) return yield* notConfigured("stopper");
      const result = yield* Effect.result(
        stopper({
          pmThreadId: input.pmThreadId,
          workerThreadId: worker.workerThreadId,
          environmentId: worker.environmentId,
          projectId: worker.projectId,
          reason,
        }),
      );
      if (Result.isFailure(result)) {
        unstopped.push({ workerThreadId: worker.workerThreadId, cause: result.failure });
        continue;
      }
      yield* store.updateWorkerProgress({
        workerThreadId: worker.workerThreadId,
        status: "cancelled",
        summary: reason,
      });
    }
    // Selected again on every call, so a retry reaches only the tasks still running.
    const stopDelegations = Effect.fn("PmService.stopDelegations")(function* () {
      const canceller = serviceOptions?.cancelDelegatedTasks;
      if (canceller === undefined) return yield* delegationsNotConfigured();
      const { rows } = yield* readDelegatedTasks(input.pmThreadId, existingWorkers, false);
      const taskIds = stoppableDelegatedTaskIds(rows);
      return taskIds.length === 0
        ? { cancelled: [], failed: [] }
        : yield* canceller({ pmThreadId: input.pmThreadId, taskIds, reason });
    });
    const delegations = input.includeDelegatedTasks === true ? yield* stopDelegations() : undefined;
    const failures: ReadonlyArray<{ readonly id: string; readonly cause: unknown }> = [
      ...unstopped.map((entry) => ({ id: entry.workerThreadId, cause: entry.cause })),
      ...(delegations?.failed ?? []).map((entry) => ({ id: entry.taskId, cause: entry.cause })),
    ];
    if (failures.length > 0) {
      return yield* new PmDispatchError({
        cause: new AggregateError(
          failures.map((entry) => entry.cause),
          `Could not stop: ${failures.map((entry) => entry.id).join(", ")}.`,
        ),
      });
    }
    const updatedConfig = yield* getConfig(input.pmThreadId);
    return {
      pmThreadId: input.pmThreadId,
      killSwitchActive: updatedConfig.killSwitchActive,
      stoppedWorkerThreadIds: activeWorkers.map((worker) => worker.workerThreadId),
      ...(delegations === undefined ? {} : { stoppedDelegatedTaskIds: delegations.cancelled }),
    };
  });

  const recordWorkerUpdate: PmService["Service"]["recordWorkerUpdate"] = Effect.fn(
    "PmService.recordWorkerUpdate",
  )(function* (input) {
    const updated = yield* store.updateWorkerProgress(input);
    if (updated === null) {
      return yield* new PmThreadNotFoundError({ threadId: input.workerThreadId });
    }
    return updated;
  });

  const saveWorkPlan = Effect.fn("PmService.saveWorkPlan")(function* (input: PmSaveWorkPlanInput) {
    const hash = NodeCrypto.createHash("sha256").update(stableStringify(input)).digest("hex");
    const wpIds = yield* Effect.forEach(input.packages, (wp) =>
      wp.wpId === null ? randomUuidV4 : Effect.succeed(wp.wpId),
    );
    return yield* store.saveWorkPlan(
      input,
      hash,
      {
        planId: input.planId ?? (yield* randomUuidV4),
        wpIds,
      },
      DateTime.formatIso(yield* DateTime.now),
    );
  });

  const readReservations: PmService["Service"]["readReservations"] = Effect.fn(
    "PmService.readReservations",
  )(function* (input) {
    if (input.environmentId !== serviceOptions?.localEnvironmentId)
      return yield* new PmWorkPlanError({ reason: "unavailable" });
    return yield* store.readReservations(input);
  });
  const changeReservation: PmService["Service"]["changeReservation"] = Effect.fn(
    "PmService.changeReservation",
  )(function* (input) {
    if (input.environmentId !== serviceOptions?.localEnvironmentId)
      return yield* new PmWorkPlanError({ reason: "unavailable" });
    const hash = NodeCrypto.createHash("sha256").update(stableStringify(input)).digest("hex");
    return yield* store.changeReservation(input, hash, ThreadId.make(yield* randomUuidV4));
  });

  const prepareReservation = Effect.fn("PmService.prepareReservation")(function* (
    input: PmPrepareReservation,
  ) {
    const preparation = serviceOptions?.preparation;
    if (input.environmentId !== serviceOptions?.localEnvironmentId || !preparation)
      return yield* new PmWorkPlanError({ reason: "unavailable" });
    const check = Effect.gen(function* () {
      const disabled = yield* store.getGlobalKillSwitch.pipe(
        Effect.mapError(PmWorkPlanStore.failure),
      );
      if (disabled) return yield* new PmWorkPlanError({ reason: "unavailable" });
    });
    yield* check;
    const hash = NodeCrypto.createHash("sha256").update(stableStringify(input)).digest("hex");
    const claim = yield* store.claimPreparation(
      input,
      hash,
      CommandId.make(yield* randomUuidV4),
      preparation.destination,
    );
    if (claim.replay) return claim.reservation;
    const current = Effect.andThen(check, store.checkPreparation(input, claim.launchId));
    yield* preparation.create(input, claim, current);
    const reservation = (yield* readReservations(input)).find((row) => row.wpId === input.wpId);
    if (!reservation?.target?.preparation?.worktreePath)
      return yield* new PmWorkPlanError({ reason: "unavailable" });
    return reservation;
  });

  const readWorklog: PmService["Service"]["readWorklog"] = Effect.fn("PmService.readWorklog")(
    function* (input) {
      if (input.environmentId !== serviceOptions?.localEnvironmentId)
        return yield* new PmWorkPlanError({ reason: "unavailable" });
      return yield* store.readWorklog(input);
    },
  );
  const linkWorklog: PmService["Service"]["linkWorklog"] = Effect.fn("PmService.linkWorklog")(
    function* (input) {
      if (input.environmentId !== serviceOptions?.localEnvironmentId)
        return yield* new PmWorkPlanError({ reason: "unavailable" });
      yield* store.linkWorklog(input);
    },
  );

  return PmService.of({
    readReservations,
    changeReservation,
    prepareReservation,
    listWorkPlans: store.listWorkPlans,
    getWorkPlan: store.getWorkPlan,
    saveWorkPlan,
    workerRegistrations: Stream.fromQueue(registrations),
    setThreadRole,
    getConfig,
    resolveDelegationIsolation,
    setKillSwitch,
    getBoardSnapshot,
    readWorklog,
    linkWorklog,
    buildTurnContextPrefix,
    buildWorkerBrief,
    dispatchBatch,
    stopAllWorkers,
    recordWorkerUpdate,
  });
});

export const makeLayer = (options?: PmServiceOptions) => Layer.effect(PmService, make(options));
