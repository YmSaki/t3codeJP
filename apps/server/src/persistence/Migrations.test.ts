import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";

import {
  checkpointDatabase,
  hasPendingMigrations,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = Math.max(...migrationManifest.map(([id]) => id)) + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect.each(["valid", "future", "incomplete", "renamed", "ddl-failure"])(
    "imports only verified upstream histories and rolls back failures: %s",
    (variant) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 105 });
        const names = [
          "WorktreePathKeyIndex",
          "DeferredSlashCommandIndex",
          "AgentFeedback",
          "IssueTrackerAccounts",
          "Workflows",
          "SupersededRunAttemptIndex",
          "LayoutCommandApprovals",
          "WorkflowSkippedRuns",
          "WorkflowRunIndexes",
          "WorkflowRunTags",
          "ForkHistoryMembership",
          "WorkflowMailSender",
        ];
        for (const [index, name] of names.entries()) {
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${106 + index}, ${name})`;
        }
        if (variant === "future")
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (118, 'UnknownUpstreamMigration')`;
        if (variant === "incomplete")
          yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 110`;
        if (variant === "renamed")
          yield* sql`UPDATE effect_sql_migrations SET name = 'OtherMigration' WHERE migration_id = 106`;
        if (variant === "ddl-failure")
          yield* sql`CREATE TABLE pm_worker_dispatches (thread_id TEXT)`;
        const before = yield* history;
        if (variant !== "valid") {
          assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
          assert.deepStrictEqual(yield* history, before);
          const created =
            yield* sql`SELECT name FROM sqlite_master WHERE name IN ('t3codejp_upstream_migrations', 'meta_projects')`;
          assert.deepStrictEqual(created, []);
          return;
        }
        assert.isTrue(yield* hasPendingMigrations());
        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationManifest.filter(([id]) => id >= 106),
        );
        assert.deepStrictEqual(yield* history, migrationManifest);
        const archived = yield* sql<{
          readonly migration_id: number;
          readonly name: string;
        }>`SELECT migration_id, name FROM t3codejp_upstream_migrations ORDER BY migration_id`;
        assert.deepStrictEqual(
          archived.map((row) => [row.migration_id, row.name] as const),
          before.filter(([id]) => id >= 106),
        );
        yield* sql`SELECT dispatch_command_id FROM pm_worker_dispatches`;
        yield* sql`SELECT id FROM web_push_subscriptions`;
        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when a later id would skip V2 migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'FutureMainMigration')
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      for (const [id, name] of v2Migrations) {
        assert.include(String(exit), `${id}_${name} (recorded: nothing)`);
      }
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([54, 113, 114, 118, 119])(
    "upgrades a database at exactly %s, then rechecks it without a write lock",
    (id) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: id });
        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationManifest.filter(([migrationId]) => migrationId > id),
        );
        assert.deepStrictEqual(yield* history, migrationManifest);
        assert.isAbove(yield* v2TableCount, 0);
        yield* sql`SELECT thread_id, started_at, state_json, updated_at FROM session_monitors`;

        // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* history, migrationManifest);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("drops the unused correlation index and keeps correlation values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
        )
        VALUES (
          'event-1', 'thread', 'thread-1', 0, 'thread.created', '2026-01-01T00:00:00.000Z',
          'command-1', NULL, 'correlation-1', 'client', '{}', '{}'
        )
      `;

      yield* runMigrations();

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'orchestration_events' AND sql IS NOT NULL
      `;
      const indexNames = indexes.map((row) => row.name);
      assert.notInclude(indexNames, "idx_orch_events_correlation_id");
      for (const kept of [
        "idx_orch_events_stream_version",
        "idx_orch_events_stream_sequence",
        "idx_orch_events_command_id",
        "idx_orchestration_events_agent_stream_sequence",
      ]) {
        assert.include(indexNames, kept);
      }
      const events = yield* sql<{ readonly correlation_id: string | null }>`
        SELECT correlation_id FROM orchestration_events WHERE event_id = 'event-1'
      `;
      assert.deepStrictEqual(events, [{ correlation_id: "correlation-1" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([30, 54])("still starts with a site-local migration at id %s", (id) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        UPDATE effect_sql_migrations SET name = 'SiteLocalMigration' WHERE migration_id = ${id}
      `;

      assert.deepStrictEqual(yield* runMigrations(), v2Migrations);
      assert.isAbove(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("only checks V2 migrations within the requested limit", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 55 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (56, 'SiteLocalMigration'), (${newerMigrationId}, 'NewerV2Migration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      const exit = yield* Effect.exit(runMigrations({ toMigrationInclusive: 56 }));
      assert.isTrue(Exit.isFailure(exit));
      assert.include(
        String(exit),
        "56_RemoveRedundantProjectionIndexes (recorded: SiteLocalMigration)",
      );
      assert.notInclude(String(exit), "57_ScheduledTaskWebhooks");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("reapplies peer link migrations whose ledger rows are missing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 72 });
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id BETWEEN 70 AND 72`;

      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id >= 70),
      );
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("still starts after a newer build recorded a later V2 migration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// Another connection's checkpoint holds SQLite's checkpoint lock; it needs its own thread to block.
const holdCheckpointLock = `
const { workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const reader = new DatabaseSync(workerData);
reader.exec("BEGIN");
reader.prepare("SELECT COUNT(*) FROM t").get();
const checkpointer = new DatabaseSync(workerData);
checkpointer.exec("PRAGMA busy_timeout = 1000");
const restart = checkpointer.prepare("PRAGMA wal_checkpoint(RESTART)");
// RESTART keeps the lock while it waits for the reader above; log -1 means the probe had it.
while (restart.get().log === -1);
reader.exec("COMMIT");
reader.close();
checkpointer.close();
`;

it.live("waits for another connection's checkpoint and then completes its own", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dbPath = path.join(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-" }),
      "state.sqlite",
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE t (value INTEGER)`;
      yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new NodeWorkerThreads.Worker(holdCheckpointLock, { eval: true, workerData: dbPath }),
        ),
        (worker) => Effect.promise(() => worker.terminate()),
      );
      const probe = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath)),
        (probe) => Effect.sync(() => probe.close()),
      );
      const passive = probe.prepare("PRAGMA wal_checkpoint(PASSIVE)");
      // Blocks this thread until the worker's checkpoint holds the lock, so ours meets it.
      while (passive.get()?.log !== -1);
      assert.isTrue((yield* checkpointDatabase()).complete);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
