import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type PmLinkWorklog,
  type PmReadWorklog,
  type PmWorklogSnapshot,
  type PmWorkPackage,
  type PmWorkPlan,
  PmWorkPlanError,
} from "@t3tools/contracts/pm";
import type { WorklogEntryStatus } from "@t3tools/contracts/worklog";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as PmWorkPlanStore from "./PmWorkPlanStore.ts";
import { compareWorkPackageTime } from "./pmWorklog.core.ts";

interface Link {
  readonly runId: RunId;
  readonly version: number;
  readonly ownerDeleted: number;
  readonly pmThreadId: ThreadId | null;
  readonly planId: string | null;
  readonly wpId: string | null;
}

const choice = (plan: PmWorkPlan & { readonly pmTitle: string }, wp: PmWorkPackage) => ({
  pmTitle: plan.pmTitle,
  pmThreadId: plan.pmThreadId,
  planId: plan.planId,
  revision: plan.revision,
  planTitle: plan.title,
  wpId: wp.wpId,
  key: wp.key,
  title: wp.title,
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const owners = yield* PmWorkPlanStore.activePmThreads;
  const currentPlans = Effect.fn("PmStore.currentWorklogPlans")(function* (
    targets: readonly Pick<Link, "pmThreadId" | "planId">[] | null,
  ) {
    const planIds = targets && [...new Set(targets.flatMap((t) => (t.planId ? [t.planId] : [])))];
    if (planIds?.length === 0) return [];
    const rows = yield* sql<{ snapshot: string; pmTitle: string }>`
      SELECT r.snapshot_json AS snapshot, t.title AS "pmTitle" FROM pm_work_plan_revisions r
      JOIN (${owners}) c ON c.thread_id = r.pm_thread_id
      JOIN orchestration_v2_projection_threads t ON t.thread_id = c.thread_id
      WHERE ${planIds ? sql`r.plan_id IN ${sql.in(planIds)}` : sql`1=1`}
        AND r.revision = (SELECT max(revision) FROM pm_work_plan_revisions
          WHERE pm_thread_id = r.pm_thread_id AND plan_id = r.plan_id)
      ORDER BY r.pm_thread_id, r.plan_id
    `;
    return yield* Effect.forEach(rows, (row) =>
      PmWorkPlanStore.decodePlan(row.snapshot).pipe(
        Effect.map((plan) => ({ ...plan, pmTitle: row.pmTitle })),
      ),
    );
  });
  const localLinks = (runIds: readonly RunId[]) =>
    sql<Link>`
      SELECT e.run_id AS "runId", coalesce(l.version,0) AS version,
        l.pm_thread_id AS "pmThreadId", l.plan_id AS "planId", l.wp_id AS "wpId",
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads t
          JOIN pm_thread_configs c ON c.thread_id = t.thread_id
          WHERE t.thread_id = l.pm_thread_id AND t.deleted_at IS NOT NULL AND c.role = 'pm'
        ) AS "ownerDeleted"
      FROM agent_worklog_entries e
      LEFT JOIN pm_worklog_links l ON l.run_id = e.run_id
      WHERE e.source = 't3_run' AND e.source_key IN ${sql.in(runIds.map((id) => `t3_run:${id}`))}
    `;

  const readWorklog = Effect.fn("PmStore.readWorklog")(
    function* (input: PmReadWorklog) {
      const links = yield* localLinks(input.runIds);
      const plans = yield* currentPlans(input.includeChoices ? null : links);
      const choices = input.includeChoices
        ? plans.flatMap((plan) =>
            plan.packages.filter((wp) => !wp.withdrawn).map((wp) => choice(plan, wp)),
          )
        : [];
      const now = yield* Clock.currentTimeMillis;
      type Run = PmWorklogSnapshot["runs"][number];
      const runs: Run[] = [];
      const totals = new Map<PmWorkPackage, Run["wp"]>();
      for (const link of links) {
        const { runId, version } = link;
        if (link.wpId === null) {
          runs.push({ runId, version, wp: null });
          continue;
        }
        if (link.ownerDeleted) {
          runs.push({ runId, version, wp: "ownerDeleted" });
          continue;
        }
        const plan = plans.find(
          (p) => p.planId === link.planId && p.pmThreadId === link.pmThreadId,
        );
        const wp = plan?.packages.find((p) => p.wpId === link.wpId);
        if (!plan || !wp) continue;
        if (wp.withdrawn) {
          runs.push({ runId, version, wp: { ...choice(plan, wp), withdrawn: true } });
          continue;
        }
        let summary = totals.get(wp);
        if (!summary) {
          const intervals = yield* sql<{
            startedAt: string;
            endedAt: string;
            status: WorklogEntryStatus;
          }>`
          SELECT e.started_at AS "startedAt", e.ended_at AS "endedAt", e.status
          FROM pm_worklog_links l
          JOIN agent_worklog_entries e ON e.source_key = 't3_run:' || l.run_id
          WHERE l.pm_thread_id = ${plan.pmThreadId} AND l.plan_id = ${plan.planId}
            AND l.wp_id = ${wp.wpId} AND e.source = 't3_run'
        `;
          const plannedMinutes = wp.plannedMinutes ?? null;
          summary = {
            ...choice(plan, wp),
            withdrawn: false,
            plannedMinutes,
            ...compareWorkPackageTime(intervals, plannedMinutes, now),
          };
          totals.set(wp, summary);
        }
        runs.push({ runId, version, wp: summary });
      }
      return { choices, runs };
    },
    sql.withTransaction,
    Effect.mapError(PmWorkPlanStore.failure),
  );

  const linkWorklog = Effect.fn("PmStore.linkWorklog")(
    function* (input: PmLinkWorklog) {
      const { runId, expectedVersion, target, unlink } = input;
      const [link] = yield* localLinks([runId]);
      if (!link) return yield* new PmWorkPlanError({ reason: "unavailable" });
      if (target === null) {
        if (!unlink) return yield* new PmWorkPlanError({ reason: "invalid" });
        if (link.version === expectedVersion + 1 && link.wpId === null) return;
        if (!link.ownerDeleted) return yield* new PmWorkPlanError({ reason: "unavailable" });
      } else {
        const plan = (yield* currentPlans([target])).find(
          (p) => p.pmThreadId === target.pmThreadId && p.planId === target.planId,
        );
        const wp = plan?.packages.find((p) => p.wpId === target.wpId);
        if (!plan || !wp || (wp.withdrawn && !unlink))
          return yield* new PmWorkPlanError({ reason: "unavailable" });
        const same =
          link.pmThreadId === target.pmThreadId &&
          link.planId === target.planId &&
          link.wpId === target.wpId;
        if (plan.revision !== target.revision)
          return yield* new PmWorkPlanError({ reason: "conflict" });
        if (link.version === expectedVersion + 1 && (unlink ? link.wpId === null : same)) return;
        if (unlink ? !same : link.wpId !== null)
          return yield* new PmWorkPlanError({ reason: "conflict" });
      }
      if (link.version !== expectedVersion)
        return yield* new PmWorkPlanError({ reason: "conflict" });
      const next = unlink ? null : target;
      yield* sql`
      INSERT INTO pm_worklog_links(run_id, version, pm_thread_id, plan_id, wp_id)
      VALUES (${runId}, ${expectedVersion + 1}, ${next?.pmThreadId ?? null}, ${next?.planId ?? null}, ${next?.wpId ?? null})
      ON CONFLICT(run_id) DO UPDATE SET version=excluded.version, pm_thread_id=excluded.pm_thread_id,
        plan_id=excluded.plan_id, wp_id=excluded.wp_id
    `;
    },
    sql.withTransaction,
    Effect.mapError(PmWorkPlanStore.failure),
  );

  return { readWorklog, linkWorklog };
});
