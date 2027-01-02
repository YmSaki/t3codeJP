import type { EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import type { PmBoardDelegatedTask } from "@t3tools/contracts/pm";

import type { DirectAppOwnedTaskSummary } from "../orchestration-v2/ProjectionStore.ts";

export const PM_BOARD_FINISHED_DELEGATION_LIMIT = 10;

/**
 * The PM thread's direct delegations as board rows. A task whose thread is a PM worker is that
 * worker's row already, so it is left out; each target then has one row and one stop path.
 */
export function boardDelegatedTasks(input: {
  readonly tasks: ReadonlyArray<DirectAppOwnedTaskSummary>;
  readonly total: number;
  readonly hereEnvironmentId: EnvironmentId;
  readonly workers: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly workerThreadId: ThreadId;
  }>;
}): { readonly rows: ReadonlyArray<PmBoardDelegatedTask>; readonly count: number } {
  const workerKeys = new Set(
    input.workers.map((worker) => `${worker.environmentId}\u0000${worker.workerThreadId}`),
  );
  const rows = input.tasks.flatMap((task): ReadonlyArray<PmBoardDelegatedTask> => {
    const target =
      task.remoteChild !== null
        ? { environmentId: task.remoteChild.environmentId, threadId: task.remoteChild.threadId }
        : task.childThreadId !== null && task.childThreadLive
          ? { environmentId: input.hereEnvironmentId, threadId: task.childThreadId }
          : null;
    if (target !== null && workerKeys.has(`${target.environmentId}\u0000${target.threadId}`)) {
      return [];
    }
    return [
      {
        taskId: task.id,
        ...(target &&
        task.remoteChild === null &&
        task.question &&
        (task.question.answeredBy || isOrchestrationV2WorkActive(task.status))
          ? { question: task.question }
          : {}),
        environmentId: target?.environmentId ?? input.hereEnvironmentId,
        threadId: target?.threadId ?? null,
        label: task.remoteChild?.label ?? null,
        title: task.title,
        status: task.status,
        stoppable: target !== null && isOrchestrationV2WorkActive(task.status),
        startedAt: task.startedAt,
        updatedAt: task.updatedAt,
      },
    ];
  });
  return { rows, count: Math.max(rows.length, input.total - (input.tasks.length - rows.length)) };
}

export function stoppableDelegatedTaskIds(
  rows: ReadonlyArray<PmBoardDelegatedTask>,
): ReadonlyArray<NodeId> {
  return rows.filter((row) => row.stoppable).map((row) => row.taskId);
}
