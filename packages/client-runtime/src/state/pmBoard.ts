import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import type {
  PmBoardDelegatedTask,
  PmBoardWorkerSummary,
  PmWorkPlanSummary,
  PmWorkerPolicy,
  ThreadRole,
} from "@t3tools/contracts/pm";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createPmBoardEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const reservations = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:pm:reservations",
    tag: WS_METHODS.pmReadReservations,
    staleTimeMs: 5_000,
    refreshIntervalMs: 15_000,
  });
  const workPlans = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:pm:plans",
    tag: WS_METHODS.pmListWorkPlans,
    staleTimeMs: 5_000,
    refreshIntervalMs: 15_000,
  });
  const workPlan = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:pm:plan",
    tag: WS_METHODS.pmGetWorkPlan,
    staleTimeMs: 5_000,
  });
  const board = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:pm:board",
    tag: WS_METHODS.pmGetBoard,
    staleTimeMs: 5_000,
    refreshIntervalMs: 5_000,
  });

  const refreshBoard = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    pmThreadId: ThreadId,
  ) =>
    Effect.sync(() => {
      registry.refresh(board({ environmentId, input: { pmThreadId } }));
    });

  return {
    reservations,
    changeReservation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pm:change-reservation",
      tag: WS_METHODS.pmChangeReservation,
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(
            reservations({
              environmentId,
              input: { environmentId, pmThreadId: input.pmThreadId, planId: input.planId },
            }),
          );
        }),
    }),
    workPlans,
    workPlan,
    saveWorkPlan: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pm:save-plan",
      tag: WS_METHODS.pmSaveWorkPlan,
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(workPlans({ environmentId, input: { pmThreadId: input.pmThreadId } }));
        }),
    }),
    board,
    /** Alias for board query used by callers enumerating worker rows. */
    listWorkers: board,
    /** A fresh read of one thread's PM record, for a caller about to act on it. */
    readBoard: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pm:read-board",
      tag: WS_METHODS.pmGetBoard,
    }),
    setRole: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pm:set-role",
      tag: WS_METHODS.pmSetRole,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshBoard(registry, environmentId, input.threadId),
    }),
    updatePolicy: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pm:update-policy",
      tag: WS_METHODS.pmSetRole,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshBoard(registry, environmentId, input.threadId),
    }),
    setKillSwitch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pm:set-kill-switch",
      tag: WS_METHODS.pmSetKillSwitch,
      onSuccess: ({ environmentId, input }, registry) =>
        input.threadId === undefined
          ? Effect.void
          : refreshBoard(registry, environmentId, input.threadId),
    }),
    resetKillSwitch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pm:reset-kill-switch",
      tag: WS_METHODS.pmSetKillSwitch,
      onSuccess: ({ environmentId, input }, registry) =>
        input.threadId === undefined
          ? Effect.void
          : refreshBoard(registry, environmentId, input.threadId),
    }),
    dispatchBatch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pm:dispatch-batch",
      tag: WS_METHODS.pmDispatchBatch,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshBoard(registry, environmentId, input.pmThreadId),
    }),
    stopAll: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:pm:stop-all",
      tag: WS_METHODS.pmStopAllWorkers,
      onSuccess: ({ environmentId, input }, registry) =>
        refreshBoard(registry, environmentId, input.pmThreadId),
    }),
  };
}

export interface PmPolicyUpdateTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly role: ThreadRole;
  readonly policy: PmWorkerPolicy;
  readonly metaProjectId?: string | null | undefined;
}

export function buildPmPolicyUpdateInput(target: PmPolicyUpdateTarget): {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly threadId: ThreadId;
    readonly role: ThreadRole;
    readonly policy: PmWorkerPolicy;
    readonly metaProjectId?: string | null | undefined;
  };
} {
  return {
    environmentId: target.environmentId,
    input: {
      threadId: target.threadId,
      role: target.role,
      policy: target.policy,
      ...(target.metaProjectId === undefined ? {} : { metaProjectId: target.metaProjectId }),
    },
  };
}

export interface PmBoardDelegations {
  readonly tasks: ReadonlyArray<PmBoardDelegatedTask>;
  readonly activeCount: number;
  /** Direct tasks the board leaves out; they stay visible in the PM thread's chat. */
  readonly omittedCount: number;
}

/**
 * The board's delegated tasks, or null when the environment cannot list them. Then the board
 * speaks only for PM workers and never claims delegations are empty or stopped.
 */
export function pmBoardDelegations(
  board: {
    readonly delegatedTasks?: ReadonlyArray<PmBoardDelegatedTask> | undefined;
    readonly delegatedTaskCount?: number | undefined;
  },
  capabilities: { readonly pmBoardDelegatedTasks?: boolean | undefined } | undefined,
): PmBoardDelegations | null {
  if (capabilities?.pmBoardDelegatedTasks !== true || board.delegatedTasks === undefined) {
    return null;
  }
  const tasks = board.delegatedTasks;
  return {
    tasks,
    activeCount: tasks.filter((task) => isOrchestrationV2WorkActive(task.status)).length,
    omittedCount: Math.max(0, (board.delegatedTaskCount ?? tasks.length) - tasks.length),
  };
}

export function buildPmStopAllInput(input: {
  readonly pmThreadId: ThreadId;
  readonly activateKillSwitch: boolean;
  readonly delegations: PmBoardDelegations | null;
}) {
  return {
    pmThreadId: input.pmThreadId,
    activateKillSwitch: input.activateKillSwitch,
    ...(input.delegations === null ? {} : { includeDelegatedTasks: true }),
  };
}

/** Delegated tasks Stop all stopped, or null when they were not part of it. */
export function stoppedDelegatedTaskCount(
  result: { readonly stoppedDelegatedTaskIds?: ReadonlyArray<string> | undefined },
  requested: boolean,
): number | null {
  // An older server drops the opt-in, so its answer has no count and stopped none.
  return requested && result.stoppedDelegatedTaskIds !== undefined
    ? result.stoppedDelegatedTaskIds.length
    : null;
}

export function countActivePmWorkers(workers: ReadonlyArray<PmBoardWorkerSummary>): number {
  let count = 0;
  for (const worker of workers) {
    if (
      worker.status === "queued" ||
      worker.status === "running" ||
      worker.status === "waiting_approval" ||
      worker.status === "waiting_input"
    ) {
      count += 1;
    }
  }
  return count;
}
export function selectPmWorkPlan(
  plans: readonly PmWorkPlanSummary[] | null,
  selection: { readonly planId: string; readonly revision?: number } | null,
) {
  const current = selection ? plans?.find((plan) => plan.planId === selection.planId) : plans?.[0];
  if (!current) return null;
  return {
    pmThreadId: current.pmThreadId,
    planId: current.planId,
    revision: selection?.revision ?? current.revision,
  };
}
