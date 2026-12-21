import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(repo_monitor_rules)`;
  if (!columns.some((column) => column.name === "model_selection_json")) {
    yield* sql`ALTER TABLE repo_monitor_rules ADD COLUMN model_selection_json TEXT`;
  }
});
