import { msg } from "gt-i18n";
import {
  isActiveRunStatus,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2PlanStep,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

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
  const completed = steps.filter((step) => step.status === "completed").length;
  return msg`${{ completed }}/${{ total: steps.length }} completed`;
}

export const checklistTitle = msg`Work checklist`;

export const checklistStepStatusMessages = {
  pending: msg("Not started"),
  running: msg("In progress"),
  completed: msg("Completed"),
} satisfies Record<OrchestrationV2PlanStep["status"], string>;

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

export function turnItemIsWorkspacePreparation(item: OrchestrationV2TurnItem): boolean {
  return (
    (item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT) ||
    (item.status === "cancelled" &&
      (item.type === "run_interrupt_request" ||
        item.type === "run_interrupt_result" ||
        (item.type === "error" &&
          item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE)))
  );
}

/** A reply the provider withdrew after a retry replaced it; it has nothing to show. */
export function turnItemIsWithdrawnReply(item: OrchestrationV2TurnItem): boolean {
  return (
    item.type === "assistant_message" &&
    item.status === "cancelled" &&
    item.text.length === 0 &&
    !item.attachments?.length
  );
}

export function workspacePreparationRetryRunIds(
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "workspacePreparation">
  >,
  items: ReadonlyArray<ThreadStructureTurnItem>,
): ReadonlySet<OrchestrationV2Run["id"]> {
  const stoppedRuns = new Map<OrchestrationV2Run["id"], "failed" | "interrupted">();
  for (const run of runs) {
    if (run.workspacePreparation === undefined) continue;
    if (
      run.status === "failed" ||
      (run.status === "interrupted" &&
        run.startedAt === null &&
        run.workspacePreparation.type === "worktree")
    ) {
      stoppedRuns.set(run.id, run.status);
    }
  }
  const retryable = new Set<OrchestrationV2Run["id"]>();
  if (stoppedRuns.size === 0) return retryable;
  for (const item of items) {
    if (item.runId === null) continue;
    const runStatus = stoppedRuns.get(item.runId);
    if (
      (runStatus === "failed" &&
        item.type === "error" &&
        item.status === "failed" &&
        item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE) ||
      (runStatus === "interrupted" &&
        item.type === "command_execution" &&
        item.input === WORKSPACE_PREPARATION_INPUT &&
        item.status === "interrupted")
    ) {
      retryable.add(item.runId);
    }
  }
  return retryable;
}
