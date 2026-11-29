import type {
  NodeId,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";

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
