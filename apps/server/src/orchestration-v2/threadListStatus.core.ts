import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadListItem } from "@t3tools/contracts/orchestratorMcp";
import { pendingRequestKindForUser, type RolledUpRequest } from "@t3tools/shared/agentAwareness";
import {
  rollupThreadStatusFromListedThread,
  type RollupThreadStatus,
} from "@t3tools/shared/metaProjectRollup.core";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

type ListedThreadStatus = OrchestratorMcpThreadListItem["status"];

// Awaited background work keeps a thread live after its turn ends, as auto-settle and the sidebar treat it.
function threadStatus(
  activeStatus: ListedThreadStatus | null | undefined,
  settledStatus: ListedThreadStatus,
  pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"],
): ListedThreadStatus {
  if (activeStatus != null) return activeStatus;
  if (settledStatus === "failed") return settledStatus;
  return backgroundWorkHoldsCompletion(pendingBackgroundTasks ?? []) ? "waiting" : settledStatus;
}

export function listedThreadStatus(
  shell: Pick<
    OrchestrationV2ThreadShell,
    "activityRunStatus" | "status" | "pendingBackgroundTasks"
  >,
): ListedThreadStatus {
  return threadStatus(shell.activityRunStatus, shell.status, shell.pendingBackgroundTasks);
}

export function isListedThreadSettled(
  shell: Pick<OrchestrationV2ThreadShell, "settledOverride">,
): boolean {
  return shell.settledOverride === "settled";
}

/** The rollup status a linked environment derives from this thread's `t3_thread_list` item. */
export function listedThreadRollupStatus(
  shell: Pick<
    OrchestrationV2ThreadShell,
    | "activityRunStatus"
    | "status"
    | "pendingBackgroundTasks"
    | "settledOverride"
    | "pendingRuntimeRequest"
  >,
  descendantRequest: RolledUpRequest | undefined,
): RollupThreadStatus {
  return rollupThreadStatusFromListedThread({
    status: listedThreadStatus(shell),
    settled: isListedThreadSettled(shell),
    pendingRequestKind: pendingRequestKindForUser(shell, descendantRequest),
  });
}
