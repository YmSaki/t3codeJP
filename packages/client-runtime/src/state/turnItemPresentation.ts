import {
  isActiveRunStatus,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2PlanStep,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";

import type { ThreadRunSummary, ThreadStructureTurnItem } from "./models.ts";

export function activeTurnChecklist(
  plans: ReadonlyArray<OrchestrationV2PlanArtifact> | undefined,
  run: Pick<ThreadRunSummary, "runId" | "status" | "turnEnded"> | null,
) {
  if (!run || !isActiveRunStatus(run.status) || run.turnEnded) return null;

  const latest = plans?.findLast(
    (plan) => plan.kind === "todo_list" && plan.runId === run.runId && plan.status !== "superseded",
  );
  return latest?.kind === "todo_list" && latest.steps.length > 0 ? latest : null;
}

export function checklistProgressMessage(steps: ReadonlyArray<OrchestrationV2PlanStep>) {
  return msg("{completed}/{total} completed", {
    completed: steps.filter((step) => step.status === "completed").length,
    total: steps.length,
  });
}

export const checklistTitle = msg("Work checklist");

export const checklistStepStatusMessages = {
  pending: msg("Not started"),
  running: msg("In progress"),
  completed: msg("Completed"),
} satisfies Record<OrchestrationV2PlanStep["status"], string>;

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

export function turnItemIsWorkspacePreparation(item: OrchestrationV2TurnItem): boolean {
  return (
    (item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT) ||
    (item.type === "error" &&
      item.status === "cancelled" &&
      item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE)
  );
}

export function workspacePreparationRetryRunIds(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "workspacePreparation">>,
  items: ReadonlyArray<ThreadStructureTurnItem>,
): ReadonlySet<OrchestrationV2Run["id"]> {
  const failedRuns = new Set(
    runs.flatMap((run) =>
      run.status === "failed" && run.workspacePreparation !== undefined ? [run.id] : [],
    ),
  );
  const retryable = new Set<OrchestrationV2Run["id"]>();
  if (failedRuns.size === 0) return retryable;
  for (const item of items) {
    if (
      item.type === "error" &&
      item.status === "failed" &&
      item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE &&
      item.runId !== null &&
      failedRuns.has(item.runId)
    )
      retryable.add(item.runId);
  }
  return retryable;
}
