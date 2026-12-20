import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS repo_monitor_pending_actions (
      rule_id TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      project_id TEXT NOT NULL,
      admitted_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (rule_id, dedupe_key)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_repo_monitor_pending_project
    ON repo_monitor_pending_actions (project_id, admitted_at)
  `;
});
