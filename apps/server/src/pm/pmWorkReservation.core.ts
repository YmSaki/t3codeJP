import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  canReserveWorkPackage,
  type PmChangeReservation,
  type PmWorkPlan,
  type PmWorkReservation,
  PmWorkPlanError,
} from "@t3tools/contracts/pm";

export function changeReservation(
  input: PmChangeReservation,
  plan: PmWorkPlan,
  current: PmWorkReservation | null,
  projectId: ProjectId,
  parentThreadId: ThreadId,
): PmWorkReservation | PmWorkPlanError {
  const wp = plan.packages.find((row) => row.wpId === input.wpId);
  if (!wp) return new PmWorkPlanError({ reason: "unavailable" });
  if (
    input.revision !== plan.revision ||
    input.expectedVersion !== (current?.version ?? 0) ||
    input.action !== (current?.target ? "release" : "reserve")
  ) {
    return new PmWorkPlanError({ reason: "conflict" });
  }
  if (input.action === "reserve" && !canReserveWorkPackage(wp)) {
    return new PmWorkPlanError({ reason: "invalid" });
  }
  return {
    wpId: wp.wpId,
    version: input.expectedVersion + 1,
    target:
      input.action === "release"
        ? null
        : {
            projectId,
            parentThreadId,
            branch: "t3-wp-" + parentThreadId,
          },
  };
}
