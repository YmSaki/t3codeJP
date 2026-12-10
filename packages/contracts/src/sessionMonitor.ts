import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";

/** A session record a monitor observation or finding points back to. */
export const SessionMonitorRef = Schema.Union([
  Schema.Struct({ type: Schema.Literal("message"), messageId: MessageId }),
  Schema.Struct({ type: Schema.Literal("turn_item"), turnItemId: TurnItemId }),
  Schema.Struct({
    type: Schema.Literal("subagent"),
    subagentId: NodeId,
    childThreadId: Schema.NullOr(ThreadId),
  }),
]);
export type SessionMonitorRef = typeof SessionMonitorRef.Type;

/** Null repository: the record named only the number, so it matches any repository. */
export const SessionMonitorTarget = Schema.Struct({
  type: Schema.Literals(["pull_request", "issue"]),
  repository: Schema.NullOr(TrimmedNonEmptyString),
  number: PositiveInt,
});
export type SessionMonitorTarget = typeof SessionMonitorTarget.Type;

export const SessionMonitorObservationKind = Schema.Literals([
  "concern",
  "concern_cleared",
  "review_launch",
  "work_launch",
  "check",
]);
export type SessionMonitorObservationKind = typeof SessionMonitorObservationKind.Type;

export const SessionMonitorFindingKind = Schema.Literals([
  "review_at_concern_head",
  "work_before_check",
]);
export type SessionMonitorFindingKind = typeof SessionMonitorFindingKind.Type;

export const SessionMonitorFinding = Schema.Struct({
  key: TrimmedNonEmptyString,
  kind: SessionMonitorFindingKind,
  status: Schema.Literals(["open", "resolved"]),
  /** Unverified: the monitor could not observe the head or the work's state, so it may be wrong. */
  verification: Schema.Literals(["verified", "unverified"]),
  target: SessionMonitorTarget,
  headSha: Schema.NullOr(TrimmedNonEmptyString),
  /** The concern or check the action went against. */
  basis: SessionMonitorRef,
  action: SessionMonitorRef,
  openedAt: IsoDateTime,
  resolvedAt: Schema.NullOr(IsoDateTime),
  resolution: Schema.NullOr(Schema.Literals(["head_moved", "concern_cleared", "check_completed"])),
});
export type SessionMonitorFinding = typeof SessionMonitorFinding.Type;

export const SessionMonitorClassifierState = Schema.Union([
  Schema.Struct({ status: Schema.Literal("pending") }),
  Schema.Struct({ status: Schema.Literal("ok"), at: IsoDateTime }),
  Schema.Struct({ status: Schema.Literal("failed"), at: IsoDateTime, detail: Schema.String }),
]);
export type SessionMonitorClassifierState = typeof SessionMonitorClassifierState.Type;

export const SessionMonitorStatus = Schema.Struct({
  startedAt: IsoDateTime,
  classifier: SessionMonitorClassifierState,
  /** Records the classifier failed on and gave up, so findings about them may be missing. */
  missedRecords: NonNegativeInt,
  findings: Schema.Array(SessionMonitorFinding),
});
export type SessionMonitorStatus = typeof SessionMonitorStatus.Type;

export const SessionMonitorThreadInput = Schema.Struct({ threadId: ThreadId });
export type SessionMonitorThreadInput = typeof SessionMonitorThreadInput.Type;

export const SessionMonitorSetInput = Schema.Struct({
  threadId: ThreadId,
  active: Schema.Boolean,
});
export type SessionMonitorSetInput = typeof SessionMonitorSetInput.Type;

/** Null monitor: the thread is not monitored. */
export const SessionMonitorThreadState = Schema.Struct({
  threadId: ThreadId,
  monitor: Schema.NullOr(SessionMonitorStatus),
});
export type SessionMonitorThreadState = typeof SessionMonitorThreadState.Type;

export class SessionMonitorError extends Schema.TaggedError<SessionMonitorError>()(
  "SessionMonitorError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
