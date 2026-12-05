import type { OrchestrationV2ThreadShell, OrchestratorMcpThreadListItem } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

type ListedThreadStatus = OrchestratorMcpThreadListItem["status"];

// Awaited background work keeps a thread live after its turn ends, as auto-settle and the sidebar treat it.
export function threadStatus(
  activeStatus: ListedThreadStatus | null | undefined,
  settledStatus: ListedThreadStatus,
  pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"],
): ListedThreadStatus {
  if (activeStatus != null) return activeStatus;
  if (settledStatus === "failed") return settledStatus;
  return backgroundWorkHoldsCompletion(pendingBackgroundTasks ?? []) ? "waiting" : settledStatus;
}

export function listedThreadStatus(shell: OrchestrationV2ThreadShell): ListedThreadStatus {
  return threadStatus(shell.activityRunStatus, shell.status, shell.pendingBackgroundTasks);
}
