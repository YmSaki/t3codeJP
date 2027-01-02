import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2RunStatus,
  isUnfinishedRunStatus,
} from "@t3tools/contracts/orchestrationV2";
import {
  type PmChangeReservation,
  type PmReadReservations,
  type PmWorkReservation,
  PmWorkPlanError,
} from "@t3tools/contracts/pm";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as PmWorkPlanStore from "./PmWorkPlanStore.ts";
import { changeReservation as decide } from "./pmWorkReservation.core.ts";

const isPlanError = Schema.is(PmWorkPlanError);
const terminal = OrchestrationV2RunStatus.literals.filter(
  (status) => !isUnfinishedRunStatus(status),
);

interface Row {
  readonly wp_id: string;
  readonly version: number;
  readonly project_id: ProjectId | null;
  readonly parent_thread_id: ThreadId | null;
  readonly branch: string | null;
}

const snapshot = (row: Row): PmWorkReservation => ({
  wpId: row.wp_id,
  version: row.version,
  target:
    row.parent_thread_id && row.branch && row.project_id
      ? {
          parentThreadId: row.parent_thread_id,
          projectId: row.project_id,
          branch: row.branch,
        }
      : null,
});

export const make = Effect.fn("PmReservations.make")(function* (plans: PmWorkPlanStore.Operations) {
  const sql = yield* SqlClient.SqlClient;
  const owners = yield* PmWorkPlanStore.activePmThreads;
  const readReservations = Effect.fn("PmStore.readReservations")(
    function* (input: PmReadReservations) {
      const [owner] = yield* sql`
        SELECT 1 FROM pm_work_plan_revisions r
        JOIN (${owners}) c ON c.thread_id = r.pm_thread_id
        WHERE r.pm_thread_id = ${input.pmThreadId} AND r.plan_id = ${input.planId} LIMIT 1
      `;
      if (!owner) return yield* new PmWorkPlanError({ reason: "unavailable" });
      const rows = yield* sql<Row>`
       SELECT r.wp_id,r.version,r.project_id,r.parent_thread_id,r.branch
       FROM pm_work_reservations r
       JOIN (SELECT wp_id, max(version) AS version FROM pm_work_reservations
             WHERE pm_thread_id = ${input.pmThreadId} AND plan_id = ${input.planId} GROUP BY wp_id)
       USING (wp_id,version)
       WHERE r.pm_thread_id = ${input.pmThreadId} AND r.plan_id = ${input.planId}
       ORDER BY r.wp_id
     `;
      return rows.map(snapshot);
    },
    sql.withTransaction,
    Effect.mapError(PmWorkPlanStore.failure),
  );

  const changeReservation = Effect.fn("PmStore.changeReservation")(
    function* (input: PmChangeReservation, hash: string, parentThreadId: ThreadId) {
      const { pmThreadId, planId, wpId, commandId } = input;
      const plan = yield* plans.getWorkPlan({ pmThreadId, planId });
      const [receipt] = yield* sql<Row & { request_hash: string }>`
       SELECT * FROM pm_work_reservations WHERE command_id = ${commandId}
     `;
      if (receipt) {
        if (receipt.request_hash !== hash)
          return yield* new PmWorkPlanError({ reason: "conflict" });
        return snapshot(receipt);
      }
      const [project] = yield* sql<{ project_id: ProjectId }>`
       SELECT p.project_id FROM orchestration_v2_projection_threads t
       JOIN projection_projects p ON p.project_id = t.project_id
       WHERE t.thread_id = ${pmThreadId} AND t.archived_at IS NULL
         AND p.deleted_at IS NULL AND p.archived_at IS NULL
     `;
      if (!project) return yield* new PmWorkPlanError({ reason: "unavailable" });
      const target = sql`pm_thread_id = ${pmThreadId} AND plan_id = ${planId} AND wp_id = ${wpId}`;
      const [last] = yield* sql<Row>`
       SELECT * FROM pm_work_reservations WHERE ${target} ORDER BY version DESC LIMIT 1
     `;
      const next = decide(
        input,
        plan,
        last ? snapshot(last) : null,
        project.project_id,
        parentThreadId,
      );
      if (isPlanError(next)) return yield* next;

      // Never treat a release, a manually entered stage or a missing run projection as proof of a stop.
      const [blocked] = yield* sql`
       WITH targets AS (
         SELECT parent_thread_id,branch FROM pm_work_reservations WHERE ${target} AND parent_thread_id IS NOT NULL
         UNION ALL SELECT ${next.target?.parentThreadId ?? null},${next.target?.branch ?? null}
       )
       SELECT 1 WHERE EXISTS (
         SELECT 1 FROM orchestration_v2_projection_threads
         WHERE thread_id IN (SELECT parent_thread_id FROM targets)
           OR (project_id = ${project.project_id} AND json_extract(payload_json, '$.branch') IN (SELECT branch FROM targets))
       ) OR EXISTS (
         SELECT 1 FROM orchestration_v2_thread_launch_workflows
         WHERE thread_id IN (SELECT parent_thread_id FROM targets) OR branch IN (SELECT branch FROM targets)
       ) OR EXISTS (
         SELECT 1 FROM orchestration_v2_events WHERE thread_id IN (SELECT parent_thread_id FROM targets)
       ) OR EXISTS (
         SELECT 1 FROM pm_worker_dispatches WHERE worker_thread_id IN (SELECT parent_thread_id FROM targets)
       ) OR EXISTS (
         SELECT 1 FROM pm_worklog_links l LEFT JOIN orchestration_v2_projection_runs r ON l.run_id = r.run_id
         WHERE ${target} AND (r.status IS NULL OR r.status NOT IN ${sql.in(terminal)})
       )
     `;
      if (blocked) return yield* new PmWorkPlanError({ reason: "invalid" });
      const inserted = yield* sql`
       INSERT INTO pm_work_reservations
         (command_id,request_hash,pm_thread_id,plan_id,wp_id,version,project_id,parent_thread_id,branch)
       VALUES (${commandId},${hash},${pmThreadId},${planId},${wpId},${next.version},
               ${next.target?.projectId ?? null},${next.target?.parentThreadId ?? null},${next.target?.branch ?? null})
       ON CONFLICT DO NOTHING RETURNING version
     `;
      if (!inserted.length) return yield* new PmWorkPlanError({ reason: "conflict" });
      return next;
    },
    sql.withTransaction,
    Effect.mapError(PmWorkPlanStore.failure),
  );
  return { readReservations, changeReservation };
});

export type Operations = Effect.Success<ReturnType<typeof make>>;
