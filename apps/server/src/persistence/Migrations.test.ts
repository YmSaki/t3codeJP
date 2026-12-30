import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts/server";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import {
  checkpointDatabase,
  checkMigrations,
  BUILD_MIGRATION_HEAD,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;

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
  it.effect.each([
    "valid",
    "archived",
    "bad-archive",
    "lost-archive",
    "lost-history",
    "empty-history",
    "orphaned-archive",
    "missing-index",
    "partial-target",
    "future",
    "incomplete",
    "renamed",
    "mixed",
    "missing-column",
    "ddl-failure",
  ])("imports only verified upstream histories and rolls back failures: %s", (variant) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (variant === "orphaned-archive") {
        yield* sql`CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)`;
        yield* sql`CREATE TABLE t3codejp_upstream_migrations AS SELECT * FROM effect_sql_migrations`;
        const failure = yield* Effect.flip(checkMigrations());
        assert.equal(failure._tag, "MigrationError");
        assert.deepStrictEqual(yield* history, []);
        return;
      }
      const restored =
        variant === "archived" || variant === "bad-archive" || variant === "lost-archive";
      yield* runMigrations({ toMigrationInclusive: restored ? 119 : 105 });
      const modules = [
        () => import("./Migrations/135_WorktreePathKeyIndex.ts"),
        () => import("./Migrations/136_DeferredSlashCommandIndex.ts"),
        () => import("./Migrations/137_AgentFeedback.ts"),
        () => import("./Migrations/120_IssueTrackerAccounts.ts"),
        () => import("./Migrations/121_Workflows.ts"),
        () => import("./Migrations/138_SupersededRunAttemptIndex.ts"),
        () => import("./Migrations/139_LayoutCommandApprovals.ts"),
        () => import("./Migrations/122_WorkflowSkippedRuns.ts"),
        () => import("./Migrations/123_WorkflowRunIndexes.ts"),
        () => import("./Migrations/124_WorkflowRunTags.ts"),
        () => import("./Migrations/140_ForkHistoryMembership.ts"),
        () => import("./Migrations/125_WorkflowMailSender.ts"),
      ] as const;
      if (restored)
        yield* sql`CREATE TABLE original_history AS SELECT * FROM effect_sql_migrations WHERE 0`;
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
        const migration = yield* Effect.promise(modules[index]!);
        yield* migration.default;
        if (restored) {
          yield* sql`INSERT INTO original_history (migration_id, name) VALUES (${106 + index}, ${name})`;
        } else {
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${106 + index}, ${name})`;
        }
      }
      if (restored) {
        for (const [id, name] of migrationManifest.slice(119, 125)) {
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
        }
        yield* runMigrations({ toMigrationInclusive: 134 });
        yield* sql`ALTER TABLE original_history RENAME TO t3codejp_upstream_migrations`;
        if (variant === "lost-archive") yield* sql`DROP TABLE t3codejp_upstream_migrations`;
        if (variant === "bad-archive")
          yield* sql`DELETE FROM t3codejp_upstream_migrations WHERE migration_id = 111`;
      }
      if (variant === "lost-history" || variant === "empty-history") {
        if (variant === "lost-history") yield* sql`DROP TABLE effect_sql_migrations`;
        else yield* sql`DELETE FROM effect_sql_migrations`;
        const failure = yield* Effect.flip(checkMigrations());
        assert.equal(failure._tag, "MigrationError");
        assert.include(failure.message, "without matching migration history");
        return;
      }
      if (variant === "missing-index") yield* sql`DROP INDEX workflow_runs_skipped`;
      if (variant === "missing-column")
        yield* sql`ALTER TABLE workflow_mail DROP COLUMN sender_json`;
      if (variant === "mixed") {
        yield* sql`UPDATE effect_sql_migrations SET name = ${migrationManifest[106]![1]} WHERE migration_id = 107`;
      }
      if (variant === "future")
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (118, 'WorkflowPools')`;
      if (variant === "incomplete")
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 110`;
      if (variant === "renamed")
        yield* sql`UPDATE effect_sql_migrations SET name = 'OtherMigration' WHERE migration_id = 106`;
      if (variant === "ddl-failure") yield* sql`CREATE TABLE pm_worker_dispatches (thread_id TEXT)`;
      const before = yield* history;
      if (variant !== "valid" && variant !== "archived") {
        const target = variant === "partial-target" ? { toMigrationInclusive: 130 } : {};
        assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations(target))));
        assert.deepStrictEqual(yield* history, before);
        if (restored) return;
        const created =
          yield* sql`SELECT name FROM sqlite_master WHERE name IN ('t3codejp_upstream_migrations', 'meta_projects')`;
        assert.deepStrictEqual(created, []);
        if (variant !== "ddl-failure") return;
        yield* sql`DROP TABLE pm_worker_dispatches`;
      }
      assert.strictEqual((yield* checkMigrations()).latest, restored ? 134 : 105);
      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id > (restored ? 134 : 105)),
      );
      assert.deepStrictEqual(yield* history, migrationManifest);
      const archived = yield* sql<{
        readonly migration_id: number;
        readonly name: string;
      }>`SELECT migration_id, name FROM t3codejp_upstream_migrations ORDER BY migration_id`;
      assert.deepStrictEqual(
        archived.map((row) => [row.migration_id, row.name] as const),
        names.map((name, index) => [106 + index, name] as const),
      );
      yield* sql`SELECT dispatch_command_id FROM pm_worker_dispatches`;
      yield* sql`SELECT id FROM web_push_subscriptions`;
      yield* sql`PRAGMA query_only = ON`;
      assert.strictEqual((yield* checkMigrations()).latest, BUILD_MIGRATION_HEAD);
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

  it.effect.each([0, 113, 114, 118, 119, 120, 131, 134])(
    "upgrades a database at exactly %s, then rechecks it without a write lock",
    (id) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        if (id > 0) yield* runMigrations({ toMigrationInclusive: id });
        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationManifest.filter(([migrationId]) => migrationId > id),
        );
        assert.deepStrictEqual(yield* history, migrationManifest);
        assert.isAbove(yield* v2TableCount, 0);
        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (
            'orchestration_v2_projection_threads_pull_requests_idx',
            'orchestration_v2_projection_runs_scheduled_prompt_idx'
          )`;
        assert.lengthOf(indexes, 2);
        yield* sql`SELECT thread_id, started_at, state_json, updated_at FROM session_monitors`;

        // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* history, migrationManifest);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps.map((step) => step && { current: step.current, total: step.total }),
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.isTrue(steps.some((step) => step?.long));
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 177 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
        VALUES
          ('owned', 'thread-a', 'codex', 'idle', '2026-01-01', '{"nativeThreadRef":{"nativeId":"n1"}}', 'codex', 'codex'),
          ('broken', 'thread-b', 'codex', 'idle', '2026-01-01', 'not json', 'codex', 'codex')
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
      `;
      const details = rows.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_provider_threads_native_id_idx");
      assert.include(details, "<expr>=?");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("builds the authored and resuming message indexes past a malformed user message", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 197 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('broken', 'thread-a', 'user', 0, '2026-01-01', '2026-01-01', 'not json')
      `;

      yield* runMigrations({ toMigrationInclusive: 200 });

      const indexes = yield* sql`PRAGMA index_list(orchestration_v2_projection_messages)`;
      assert.includeMembers(
        indexes.map((index) => index.name),
        [
          "orchestration_v2_projection_messages_latest_authored_idx",
          "orchestration_v2_projection_messages_resuming_idx",
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refreshes the search text of settled messages with multiline or quoted code", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 201 });
      const code = "Find `before\nold\\_東京\nafter`.";
      const stale = "Find `before\nold_東京\nafter`.";
      const quote = serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        messageId: MessageId.make("message"),
        text: "東京",
        start: 0,
        end: 2,
        prefix: "",
        suffix: "",
      });
      const insert = (
        id: string,
        streaming: number,
        text: string,
        searchText: string | null,
      ) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
        ) VALUES (
          ${id}, 'thread', 'user', ${streaming}, '2026-12-01T00:00:00.000Z',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify({ text })}, ${searchText}
        )
      `;
      yield* insert("code", 0, code, stale);
      yield* insert("quote", 0, `See \`${quote}\`.`, null);
      yield* insert("streaming", 1, code, stale);

      yield* runMigrations({ toMigrationInclusive: 202 });

      const rows = yield* sql`
        SELECT message_id, search_text, cjk_bigrams
        FROM orchestration_v2_projection_messages ORDER BY message_id
      `;
      assert.deepStrictEqual(rows, [
        { message_id: "code", search_text: null, cjk_bigrams: "東京" },
        { message_id: "quote", search_text: "See `東京`.", cjk_bigrams: "東京" },
        { message_id: "streaming", search_text: stale, cjk_bigrams: null },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

it.effect("retries a busy checkpoint and flushes the pending WAL frames", () =>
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

      // A concurrent checkpoint can finish before a probe observes its lock. Supply its busy
      // result once, then let SQLite perform the actual checkpoint on the retry.
      let first = true;
      const result = yield* checkpointDatabase().pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement, make) => {
          if (!first) return Effect.succeed(statement);
          first = false;
          return Effect.succeed(make`SELECT 1 AS busy, -1 AS log, -1 AS checkpointed`);
        }),
      );
      assert.isTrue(result.complete);
      assert.isAbove(result.log, 0);
      assert.equal(result.checkpointed, result.log);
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
