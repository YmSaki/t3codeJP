import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Serves linked environments' change-feed reads in cursor order.
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_agent_worklog_entries_updated_id
    ON agent_worklog_entries (updated_at, id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_worklog_entries (
      environment_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      entry_json TEXT NOT NULL,
      PRIMARY KEY (environment_id, entry_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_peer_worklog_entries_started_ended
    ON peer_worklog_entries (started_at, ended_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_worklog_sync_state (
      environment_id TEXT PRIMARY KEY,
      label TEXT,
      state TEXT NOT NULL,
      cursor_updated_at TEXT,
      cursor_id TEXT,
      last_synced_at TEXT,
      error TEXT
    )
  `;
});
