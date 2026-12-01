import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// No backfill: existing threads stay unknown until a provider reports a new run.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{
    readonly name: string;
  }>`PRAGMA table_info(orchestration_v2_projection_threads)`;
  if (!columns.some((column) => column.name === "last_execution_json")) {
    yield* sql`ALTER TABLE orchestration_v2_projection_threads ADD COLUMN last_execution_json TEXT`;
  }
});
