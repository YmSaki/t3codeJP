import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type PmGetWorkPlanInput,
  type PmSaveWorkPlanInput,
  PmWorkPlan,
  PmWorkPlanError,
  PmWorkPlanSummary,
} from "@t3tools/contracts/pm";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { reviseWorkPlan } from "./pmWorkPlan.core.ts";

const planJson = Schema.fromJsonString(PmWorkPlan);
export const decodePlan = Schema.decodeUnknownEffect(planJson);
const encodePlan = Schema.encodeEffect(planJson);
const isPlanError = Schema.is(PmWorkPlanError);
const decodeSummaries = Schema.decodeUnknownEffect(
  Schema.Array(Schema.fromJsonString(PmWorkPlanSummary)),
);

export const failure = (cause: unknown) =>
  isPlanError(cause) ? cause : new PmWorkPlanError({ reason: "storage" });

export const activePmThreads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return sql`
    SELECT config.thread_id FROM pm_thread_configs AS config
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = config.thread_id
    WHERE config.role = 'pm' AND thread.deleted_at IS NULL
  `;
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const owners = yield* activePmThreads;
  const requirePm = Effect.fn("PmStore.requirePm")(function* (pmThreadId: ThreadId) {
    const rows = yield* sql`SELECT 1 FROM (${owners}) WHERE thread_id = ${pmThreadId}`;
    if (!rows.length) return yield* new PmWorkPlanError({ reason: "unavailable" });
  });

  const listWorkPlans = Effect.fn("PmStore.listWorkPlans")(
    function* (pmThreadId: ThreadId) {
      yield* requirePm(pmThreadId);
      const rows = yield* sql<{ summary: string }>`
      SELECT json_remove(r.snapshot_json, '$.packages') AS summary
      FROM pm_work_plan_revisions r
      JOIN (SELECT plan_id, MAX(revision) AS revision FROM pm_work_plan_revisions
            WHERE pm_thread_id = ${pmThreadId} GROUP BY plan_id) latest
        USING (plan_id, revision)
      WHERE r.pm_thread_id = ${pmThreadId}
      ORDER BY r.rowid DESC
    `;
      return yield* decodeSummaries(rows.map((row) => row.summary));
    },
    sql.withTransaction,
    Effect.mapError(failure),
  );

  const read = Effect.fn("PmStore.readWorkPlan")(function* (input: PmGetWorkPlanInput) {
    const [row] = yield* sql<{ snapshot_json: string }>`
      SELECT snapshot_json FROM pm_work_plan_revisions
      WHERE pm_thread_id = ${input.pmThreadId} AND plan_id = ${input.planId}
        AND (${input.revision ?? null} IS NULL OR revision = ${input.revision ?? null})
      ORDER BY revision DESC LIMIT 1
    `;
    if (!row) return yield* new PmWorkPlanError({ reason: "unavailable" });
    return yield* decodePlan(row.snapshot_json);
  });

  const getWorkPlan = Effect.fn("PmStore.getWorkPlan")(
    function* (input: PmGetWorkPlanInput) {
      yield* requirePm(input.pmThreadId);
      return yield* read(input);
    },
    sql.withTransaction,
    Effect.mapError(failure),
  );

  const saveWorkPlan = Effect.fn("PmStore.saveWorkPlan")(
    function* (
      input: PmSaveWorkPlanInput,
      requestHash: string,
      ids: Parameters<typeof reviseWorkPlan>[2],
      updatedAt: PmWorkPlan["updatedAt"],
    ) {
      yield* requirePm(input.pmThreadId);
      const [receipt] = yield* sql<{ request_hash: string; snapshot_json: string }>`
      SELECT request_hash, snapshot_json FROM pm_work_plan_revisions
      WHERE pm_thread_id = ${input.pmThreadId} AND command_id = ${input.commandId}
    `;
      if (receipt) {
        if (requestHash !== receipt.request_hash)
          return yield* new PmWorkPlanError({ reason: "conflict" });
        return yield* decodePlan(receipt.snapshot_json);
      }
      const previous =
        input.planId === null
          ? null
          : yield* read({ pmThreadId: input.pmThreadId, planId: input.planId });
      const next = reviseWorkPlan(input, previous, ids, updatedAt);
      if (isPlanError(next)) return yield* next;
      const snapshot = yield* encodePlan(next);
      const inserted = yield* sql`
      INSERT INTO pm_work_plan_revisions
        (pm_thread_id, plan_id, revision, command_id, request_hash, snapshot_json)
      VALUES (${input.pmThreadId}, ${next.planId}, ${next.revision}, ${input.commandId}, ${requestHash}, ${snapshot})
      ON CONFLICT DO NOTHING RETURNING revision
    `;
      if (!inserted.length) return yield* new PmWorkPlanError({ reason: "conflict" });
      return next;
    },
    sql.withTransaction,
    Effect.mapError(failure),
  );

  return { listWorkPlans, getWorkPlan, saveWorkPlan };
});

export type Operations = Effect.Success<typeof make>;
