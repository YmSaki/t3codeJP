import type { NodeId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";

export function hasBoundDelegatedTaskRun(
  taskId: NodeId,
  child: {
    readonly thread: Pick<OrchestrationV2ThreadProjection["thread"], "forkedFrom">;
    readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "delegatedTaskId">>;
  },
): boolean {
  return (
    (child.thread.forkedFrom?.type === "node" && child.thread.forkedFrom.nodeId === taskId) ||
    child.runs.some((run) => run.delegatedTaskId === taskId)
  );
}

/** The child run a task started: the one tagged with it, else the run its spawn transfer names. */
export function delegatedTaskRun(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
): OrchestrationV2Run | undefined {
  const taskRun = childProjection.runs.find((run) => run.delegatedTaskId === task.id);
  if (taskRun !== undefined) return taskRun;
  const spawnTransfer = childProjection.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_spawn" &&
      transfer.sourceThreadId === task.threadId &&
      transfer.targetThreadId === task.childThreadId,
  );
  if (spawnTransfer === undefined) {
    return childProjection.runs[0];
  }
  return spawnTransfer.targetRunId === null
    ? undefined
    : childProjection.runs.find((run) => run.id === spawnTransfer.targetRunId);
}

export function ownedDelegatedTaskRuns(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
): ReadonlyArray<OrchestrationV2Run> {
  const started = delegatedTaskRun(child, task);
  return child.runs.filter((run) => run.delegatedTaskId === task.id || run.id === started?.id);
}
