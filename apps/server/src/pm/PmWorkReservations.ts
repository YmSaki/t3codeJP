import type { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2RunStatus,
  isUnfinishedRunStatus,
} from "@t3tools/contracts/orchestrationV2";
import {
  type PmChangeReservation,
  type PmReadReservations,
  type PmPrepareReservation,
  canReserveWorkPackage,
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
  readonly base_commit?: string | null;
  readonly prepared_path?: string | null;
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
          ...(row.base_commit
            ? {
                preparation: {
                  baseCommit: row.base_commit,
                  worktreePath: row.prepared_path ?? null,
                },
              }
            : {}),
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
       SELECT r.wp_id,r.version,r.project_id,r.parent_thread_id,r.branch,p.base_commit,
         CASE WHEN p.ready = 1 AND t.project_id = r.project_id AND t.deleted_at IS NULL AND t.archived_at IS NULL
           AND json_extract(t.payload_json,'$.worktreePath') = p.worktree_path
           AND json_extract(t.payload_json,'$.branch') = r.branch THEN p.worktree_path END AS prepared_path
       FROM pm_work_reservations r
       JOIN (SELECT wp_id, max(version) AS version FROM pm_work_reservations
             WHERE pm_thread_id = ${input.pmThreadId} AND plan_id = ${input.planId} GROUP BY wp_id)
       USING (wp_id,version)
       LEFT JOIN pm_work_preparations p ON p.parent_thread_id = r.parent_thread_id
       LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = r.parent_thread_id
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
         SELECT 1 FROM pm_work_preparations WHERE parent_thread_id IN (SELECT parent_thread_id FROM targets)
       ) OR EXISTS (
         SELECT 1 FROM orchestration_v2_projection_threads
         WHERE thread_id IN (SELECT parent_thread_id FROM targets)
           OR (project_id = ${project.project_id} AND json_extract(payload_json, '$.branch') IN (SELECT branch FROM targets))
       ) OR EXISTS (
         SELECT 1 FROM orchestration_v2_thread_launch_workflows
         WHERE thread_id IN (SELECT parent_thread_id FROM targets) OR branch IN (SELECT branch FROM targets)
       ) OR EXISTS (
         SELECT 1 FROM orchestration_v2_events WHERE thread_id IN (SELECT parent_thread_id FROM targets)
       ) OR EXISTS (
         SELECT 1 FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id IN (SELECT parent_thread_id FROM targets)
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
  const claimPreparation = Effect.fn("PmStore.claimPreparation")(
    function* (
      input: PmPrepareReservation,
      hash: string,
      launchId: CommandId,
      destination: (branch: string) => string,
    ) {
      const { pmThreadId, planId, wpId, projectId, commandId, revision } = input;
      const plan = yield* plans.getWorkPlan({ pmThreadId, planId });
      const reservation = (yield* readReservations(input)).find((item) => item.wpId === wpId);
      const target = reservation?.target;
      if (
        !target ||
        target.projectId !== projectId ||
        reservation.version !== input.expectedVersion
      )
        return yield* new PmWorkPlanError({ reason: "conflict" });
      const [receipt] = yield* sql<{ request_hash: string }>`
        SELECT request_hash FROM pm_work_preparations WHERE command_id = ${commandId}`;
      if (receipt) {
        if (receipt.request_hash !== hash)
          return yield* new PmWorkPlanError({ reason: "conflict" });
        return { replay: true as const, reservation };
      }
      const wp = plan.packages.find((row) => row.wpId === wpId);
      if (plan.revision !== revision || target.preparation)
        return yield* new PmWorkPlanError({ reason: "conflict" });
      if (!wp || !canReserveWorkPackage(wp))
        return yield* new PmWorkPlanError({ reason: "invalid" });
      const { parentThreadId, branch } = target;
      const worktreePath = destination(branch);
      const [project] = yield* sql<{ workspace_root: string }>`
        SELECT p.workspace_root FROM projection_projects p JOIN orchestration_v2_projection_threads t USING(project_id)
        JOIN pm_thread_configs c ON c.thread_id = t.thread_id
        WHERE t.thread_id = ${pmThreadId} AND p.project_id = ${projectId}
          AND p.deleted_at IS NULL AND p.archived_at IS NULL AND t.archived_at IS NULL
          AND c.kill_switch_active = 0 AND json_array_length(p.tracked_folders_json) = 0
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_threads
            WHERE thread_id = ${parentThreadId} OR (project_id = ${projectId}
              AND (json_extract(payload_json,'$.branch') = ${branch} OR json_extract(payload_json,'$.worktreePath') = ${worktreePath})))
          AND NOT EXISTS (SELECT 1 FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ${parentThreadId})
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_events WHERE thread_id = ${parentThreadId})
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_thread_launch_workflows
            WHERE thread_id = ${parentThreadId} OR branch = ${branch})
          AND NOT EXISTS (SELECT 1 FROM pm_worker_dispatches WHERE worker_thread_id = ${parentThreadId})
          AND NOT EXISTS (SELECT 1 FROM pm_worklog_links l LEFT JOIN orchestration_v2_projection_runs r ON l.run_id = r.run_id
            WHERE l.pm_thread_id = ${pmThreadId} AND l.plan_id = ${planId} AND l.wp_id = ${wpId}
              AND (r.status IS NULL OR r.status NOT IN ${sql.in(terminal)}))
      `;
      if (!project) return yield* new PmWorkPlanError({ reason: "invalid" });
      const inserted = yield* sql`
        INSERT INTO pm_work_preparations
          (parent_thread_id,command_id,request_hash,launch_id,revision,base_commit,workspace_root,worktree_path)
        VALUES (${parentThreadId},${commandId},${hash},${launchId},${revision},${input.baseCommit},${project.workspace_root},${worktreePath})
        ON CONFLICT DO NOTHING RETURNING parent_thread_id`;
      if (!inserted.length) return yield* new PmWorkPlanError({ reason: "conflict" });
      return {
        replay: false as const,
        target,
        title: wp.title,
        root: project.workspace_root,
        worktreePath,
        launchId,
      };
    },
    sql.withTransaction,
    Effect.mapError(PmWorkPlanStore.failure),
  );
  const checkPreparation = Effect.fn("PmStore.checkPreparation")(function* (
    input: PmPrepareReservation,
    launchId: CommandId,
  ) {
    const [current] = yield* sql`
        SELECT 1 FROM pm_work_preparations p
        JOIN pm_work_reservations r USING(parent_thread_id)
        JOIN pm_thread_configs c ON r.pm_thread_id = c.thread_id
        JOIN orchestration_v2_projection_threads t ON c.thread_id = t.thread_id
        JOIN projection_projects j ON j.project_id = t.project_id
        WHERE p.launch_id = ${launchId} AND p.ready = 0 AND c.kill_switch_active = 0 AND c.role = 'pm'
          AND r.pm_thread_id = ${input.pmThreadId} AND t.deleted_at IS NULL AND t.archived_at IS NULL
          AND j.project_id = r.project_id AND j.workspace_root = p.workspace_root
          AND j.archived_at IS NULL AND j.deleted_at IS NULL AND json_array_length(j.tracked_folders_json) = 0
          AND p.revision = (SELECT MAX(revision) FROM pm_work_plan_revisions WHERE pm_thread_id = r.pm_thread_id AND plan_id = r.plan_id)
          AND NOT EXISTS (SELECT 1 FROM pm_worklog_links l LEFT JOIN orchestration_v2_projection_runs a ON a.run_id = l.run_id
            WHERE l.pm_thread_id = r.pm_thread_id AND l.plan_id = r.plan_id AND l.wp_id = r.wp_id
              AND (a.status IS NULL OR a.status NOT IN ${sql.in(terminal)}))
      `;
    if (!current) return yield* new PmWorkPlanError({ reason: "invalid" });
  }, Effect.mapError(PmWorkPlanStore.failure));
  return { readReservations, changeReservation, claimPreparation, checkPreparation };
});

export type Operations = Effect.Success<ReturnType<typeof make>>;
