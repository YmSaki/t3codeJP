import {
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  SessionMonitorClassifierState,
  SessionMonitorFinding,
  SessionMonitorObservationKind,
  SessionMonitorRef,
  SessionMonitorTarget,
} from "@t3tools/contracts/sessionMonitor";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

export class SessionMonitorStoreError extends Schema.TaggedError<SessionMonitorStoreError>()(
  "SessionMonitorStoreError",
  {
    operation: Schema.Literals(["read", "write", "delete"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Session monitor store ${this.operation} failed.`;
  }
}

/** What the classifier said a record is; the record's progress is read from the thread each time. */
export const StoredSessionMonitorObservation = Schema.Struct({
  ref: SessionMonitorRef,
  at: IsoDateTime,
  kind: SessionMonitorObservationKind,
  targets: Schema.Array(SessionMonitorTarget),
  headSha: Schema.NullOr(TrimmedNonEmptyString),
});
export type StoredSessionMonitorObservation = typeof StoredSessionMonitorObservation.Type;

export const SessionMonitorRecord = Schema.Struct({
  threadId: ThreadId,
  startedAt: IsoDateTime,
  classifier: SessionMonitorClassifierState,
  observations: Schema.Array(StoredSessionMonitorObservation),
  /** Records at or before this time count as classified, so the id list below stays short. */
  classifiedThrough: Schema.NullOr(IsoDateTime),
  /** Records after `classifiedThrough` already classified, so each one costs one classification. */
  classifiedRecords: Schema.Array(Schema.Struct({ id: Schema.String, at: IsoDateTime })),
  /** Failed classifications of the current batch; it is retried on later activity, then dropped. */
  failedAttempts: NonNegativeInt,
  missedRecords: NonNegativeInt,
  findings: Schema.Array(SessionMonitorFinding),
  /** Findings whose notice the thread accepted; others are sent again on the next evaluation. */
  deliveredKeys: Schema.Array(Schema.String),
});
export type SessionMonitorRecord = typeof SessionMonitorRecord.Type;

export class SessionMonitorStore extends Context.Service<
  SessionMonitorStore,
  {
    readonly get: (
      threadId: ThreadId,
    ) => Effect.Effect<SessionMonitorRecord | null, SessionMonitorStoreError>;
    /** Starts a monitor, replacing any earlier one on the thread. */
    readonly create: (
      record: SessionMonitorRecord,
    ) => Effect.Effect<void, SessionMonitorStoreError>;
    /** Saves the monitor that started at `record.startedAt`; false once it was stopped or replaced. */
    readonly update: (
      record: SessionMonitorRecord,
    ) => Effect.Effect<boolean, SessionMonitorStoreError>;
    readonly remove: (threadId: ThreadId) => Effect.Effect<void, SessionMonitorStoreError>;
    readonly listThreadIds: Effect.Effect<ReadonlyArray<ThreadId>, SessionMonitorStoreError>;
  }
>()("t3/sessionMonitor/SessionMonitorStore") {}

const SessionMonitorRow = Schema.Struct({
  state: Schema.fromJsonString(SessionMonitorRecord),
});
const encodeState = Schema.encodeEffect(Schema.fromJsonString(SessionMonitorRecord));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const findRow = SqlSchema.findAll({
    Request: ThreadId,
    Result: SessionMonitorRow,
    execute: (threadId) => sql`
      SELECT state_json AS "state" FROM session_monitors WHERE thread_id = ${threadId} LIMIT 1
    `,
  });

  const get: SessionMonitorStore["Service"]["get"] = Effect.fn("SessionMonitorStore.get")(
    function* (threadId) {
      const rows = yield* findRow(threadId).pipe(
        Effect.mapError((cause) => new SessionMonitorStoreError({ operation: "read", cause })),
      );
      return rows[0]?.state ?? null;
    },
  );

  const encode = (record: SessionMonitorRecord) =>
    Effect.all([encodeState(record), DateTime.now.pipe(Effect.map(DateTime.formatIso))]).pipe(
      Effect.mapError((cause) => new SessionMonitorStoreError({ operation: "write", cause })),
    );

  const create: SessionMonitorStore["Service"]["create"] = Effect.fn("SessionMonitorStore.create")(
    function* (record) {
      const [state, updatedAt] = yield* encode(record);
      yield* sql`
        INSERT INTO session_monitors (thread_id, started_at, state_json, updated_at)
        VALUES (${record.threadId}, ${record.startedAt}, ${state}, ${updatedAt})
        ON CONFLICT (thread_id) DO UPDATE SET
          started_at = excluded.started_at,
          state_json = excluded.state_json,
          updated_at = excluded.updated_at
      `.pipe(
        Effect.mapError((cause) => new SessionMonitorStoreError({ operation: "write", cause })),
      );
    },
  );

  const update: SessionMonitorStore["Service"]["update"] = Effect.fn("SessionMonitorStore.update")(
    function* (record) {
      const [state, updatedAt] = yield* encode(record);
      const rows = yield* sql`
        UPDATE session_monitors SET state_json = ${state}, updated_at = ${updatedAt}
        WHERE thread_id = ${record.threadId} AND started_at = ${record.startedAt}
        RETURNING thread_id
      `.pipe(
        Effect.mapError((cause) => new SessionMonitorStoreError({ operation: "write", cause })),
      );
      return rows.length > 0;
    },
  );

  const remove: SessionMonitorStore["Service"]["remove"] = Effect.fn("SessionMonitorStore.remove")(
    function* (threadId) {
      yield* sql`DELETE FROM session_monitors WHERE thread_id = ${threadId}`.pipe(
        Effect.mapError((cause) => new SessionMonitorStoreError({ operation: "delete", cause })),
      );
    },
  );

  const listThreadIds: SessionMonitorStore["Service"]["listThreadIds"] = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ threadId: ThreadId }),
    execute: () => sql`SELECT thread_id AS "threadId" FROM session_monitors`,
  })(undefined).pipe(
    Effect.map((rows) => rows.map((row) => row.threadId)),
    Effect.mapError((cause) => new SessionMonitorStoreError({ operation: "read", cause })),
  );

  return SessionMonitorStore.of({ get, create, update, remove, listThreadIds });
});

export const layer = Layer.effect(SessionMonitorStore, make);
