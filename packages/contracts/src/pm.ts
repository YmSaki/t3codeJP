import * as Schema from "effect/Schema";

import {
  CommandId,
  EnvironmentId,
  GitRefName,
  IsoDateTime,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  RunId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { DelegatedQuestionSummary, OrchestrationV2Subagent } from "./orchestrationV2.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { RuntimeMode } from "./providerPolicy.ts";

export const ThreadRole = Schema.Literals(["standard", "pm", "worker"]);
export type ThreadRole = typeof ThreadRole.Type;

export const PM_MAX_DISPATCH_BATCH_ITEMS = 16;

export const PmTarget = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
});
export type PmTarget = typeof PmTarget.Type;

export const PmWorkerPolicy = Schema.Struct({
  maxConcurrentWorkers: PositiveInt,
  requireWorktreeIsolation: Schema.Boolean,
  allowNestedDelegation: Schema.Boolean,
  allowedTargets: Schema.Array(PmTarget).annotate({
    description: "Empty means any member of the PM's MetaProject.",
  }),
  maxDelegatedTurns: PositiveInt,
  directEditSuppressedProviders: Schema.Array(ProviderDriverKind).annotate({
    description: "Providers whose PM thread must delegate edits instead of editing directly.",
  }),
});
export type PmWorkerPolicy = typeof PmWorkerPolicy.Type;

export const WorkerLineRange = Schema.Struct({
  start: PositiveInt,
  end: PositiveInt,
}).check(
  Schema.makeFilter((range) => range.end >= range.start || "Expected end to be at least start."),
);
export type WorkerLineRange = typeof WorkerLineRange.Type;

export const WorkerRelatedFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  reason: Schema.optional(TrimmedNonEmptyString),
  lineRange: Schema.optional(WorkerLineRange),
});
export type WorkerRelatedFile = typeof WorkerRelatedFile.Type;

export const WorkerContextBrief = Schema.Struct({
  objective: TrimmedNonEmptyString,
  background: Schema.String,
  constraints: Schema.Array(TrimmedNonEmptyString),
  relatedFiles: Schema.Array(WorkerRelatedFile),
  completionCriteria: Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1)),
  verificationCommands: Schema.Array(TrimmedNonEmptyString),
});
export type WorkerContextBrief = typeof WorkerContextBrief.Type;

export const PmWorkerStatus = Schema.Literals([
  "queued",
  "running",
  "waiting_approval",
  "waiting_input",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);
export type PmWorkerStatus = typeof PmWorkerStatus.Type;

export const PmBoardWorkerSummary = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  preparing: Schema.optionalKey(Schema.Boolean),
  stopPending: Schema.optionalKey(Schema.Boolean),
  status: PmWorkerStatus,
  targetRepoRole: Schema.NullOr(TrimmedNonEmptyString),
  providerInstanceId: Schema.NullOr(ProviderInstanceId),
  turnCount: NonNegativeInt,
  lastMessagePreview: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(IsoDateTime),
  updatedAt: IsoDateTime,
});
export type PmBoardWorkerSummary = typeof PmBoardWorkerSummary.Type;

export const PmBoardSnapshot = Schema.Struct({
  pmThreadId: ThreadId,
  role: ThreadRole,
  metaProjectId: Schema.NullOr(TrimmedNonEmptyString),
  policy: PmWorkerPolicy,
  killSwitchActive: Schema.Boolean,
  delegatedTurnCount: NonNegativeInt,
  workers: Schema.Array(PmBoardWorkerSummary),
  generatedAt: IsoDateTime,
});
export type PmBoardSnapshot = typeof PmBoardSnapshot.Type;

/**
 * An app-owned task the PM thread itself delegated (`delegate_task`), read from orchestration.
 * `threadId` is null when its target is gone; `stoppable` says whether Stop all reaches it.
 */
export const PmBoardDelegatedTask = Schema.Struct({
  question: Schema.optional(DelegatedQuestionSummary),
  taskId: NodeId,
  environmentId: EnvironmentId,
  threadId: Schema.NullOr(ThreadId),
  label: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  preparing: Schema.optionalKey(Schema.Boolean),
  stopPending: Schema.optionalKey(Schema.Boolean),
  status: OrchestrationV2Subagent.fields.status,
  stoppable: Schema.Boolean,
  startedAt: Schema.NullOr(IsoDateTime),
  updatedAt: IsoDateTime,
});
export type PmBoardDelegatedTask = typeof PmBoardDelegatedTask.Type;

export const PmDispatchBatchItem = Schema.Struct({
  clientKey: TrimmedNonEmptyString.annotate({
    description: "Caller key; unique per batch; echoed back.",
  }),
  title: TrimmedNonEmptyString,
  targetRepoRole: Schema.optional(TrimmedNonEmptyString),
  targetRepoName: Schema.optional(TrimmedNonEmptyString),
  target: Schema.optional(PmTarget),
  brief: WorkerContextBrief,
  providerInstanceId: Schema.optional(ProviderInstanceId),
  model: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: Schema.optional(RuntimeMode),
  baseRef: Schema.optional(GitRefName).annotate({
    description: "Linked worktree only. Pin a branch or commit available in the target project.",
  }),
  useWorktree: Schema.optional(Schema.Boolean),
});
export type PmDispatchBatchItem = typeof PmDispatchBatchItem.Type;

export const PmDispatchBatchInput = Schema.Struct({
  commandId: Schema.optional(CommandId),
  pmThreadId: ThreadId,
  items: Schema.Array(PmDispatchBatchItem).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(PM_MAX_DISPATCH_BATCH_ITEMS),
  ),
});
export type PmDispatchBatchInput = typeof PmDispatchBatchInput.Type;

export const PmDispatchRejectionReason = Schema.Literals([
  "requester_not_pm",
  "kill_switch_active",
  "nested_delegation_forbidden",
  "delegation_depth_exceeded",
  "concurrency_limit",
  "delegated_turn_limit",
  "duplicate_client_key",
  "target_unresolved",
  "target_ambiguous",
  "target_not_allowed",
  "worktree_required",
]);
export type PmDispatchRejectionReason = typeof PmDispatchRejectionReason.Type;

export const PmDispatchAccepted = Schema.Struct({
  clientKey: TrimmedNonEmptyString,
  threadId: ThreadId,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  useWorktree: Schema.Boolean,
});
export type PmDispatchAccepted = typeof PmDispatchAccepted.Type;

export const PmDispatchRejected = Schema.Struct({
  clientKey: TrimmedNonEmptyString,
  reason: PmDispatchRejectionReason,
  detail: Schema.String,
});
export type PmDispatchRejected = typeof PmDispatchRejected.Type;

export const PmDispatchBatchResult = Schema.Struct({
  pmThreadId: ThreadId,
  dispatched: Schema.Array(PmDispatchAccepted),
  rejected: Schema.Array(PmDispatchRejected),
});
export type PmDispatchBatchResult = typeof PmDispatchBatchResult.Type;

export class PmThreadNotFoundError extends Schema.TaggedError<PmThreadNotFoundError>()(
  "PmThreadNotFoundError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Thread '${this.threadId}' does not exist.`;
  }
}

export class PmRoleRequiredError extends Schema.TaggedError<PmRoleRequiredError>()(
  "PmRoleRequiredError",
  { threadId: ThreadId, actualRole: ThreadRole },
) {
  override get message(): string {
    return `Thread '${this.threadId}' has role '${this.actualRole}', but this action requires a PM thread.`;
  }
}

export class PmKillSwitchActiveError extends Schema.TaggedError<PmKillSwitchActiveError>()(
  "PmKillSwitchActiveError",
  {
    scope: Schema.Literals(["global", "thread"]),
    threadId: Schema.optional(ThreadId),
  },
) {
  override get message(): string {
    return this.scope === "global"
      ? "PM delegation is stopped by the global kill switch."
      : `PM delegation is stopped for thread '${this.threadId ?? "unknown"}'.`;
  }
}

export class PmDispatchRejectedError extends Schema.TaggedError<PmDispatchRejectedError>()(
  "PmDispatchRejectedError",
  {
    reason: PmDispatchRejectionReason,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `PM dispatch rejected (${this.reason}): ${this.detail}`;
  }
}

export class PmDispatchError extends Schema.TaggedError<PmDispatchError>()("PmDispatchError", {
  clientKey: Schema.optional(TrimmedNonEmptyString),
  /** What the caller can fix, written by the PM dispatch from its own values, never copied from `cause`. */
  detail: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const failed =
      this.clientKey === undefined
        ? "PM dispatch failed"
        : `PM dispatch failed for '${this.clientKey}'`;
    return this.detail === undefined ? `${failed}.` : `${failed}: ${this.detail}`;
  }
}
export const PmWorkStage = Schema.Literals([
  "unstarted",
  "preparing",
  "implementing",
  "published",
  "review",
  "fixing",
  "merged",
  "closed",
]);
export type PmWorkStage = typeof PmWorkStage.Type;

const planText = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));
const planKey = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export const PlannedMinutes = PositiveInt.check(
  Schema.isLessThanOrEqualTo(Math.floor(Number.MAX_SAFE_INTEGER / 60_000)),
);
const workPackageFields = {
  key: planKey.check(Schema.isPattern(/^[^,]+$/u)),
  plannedMinutes: Schema.optionalKey(Schema.NullOr(PlannedMinutes)),
  title: planText,
  path: Schema.Array(planKey.check(Schema.isPattern(/^[^/]+$/u))).check(Schema.isMaxLength(16)),
  requirement: planText,
  specification: planText,
  dependencies: Schema.Array(planKey).check(Schema.isMaxLength(256)),
  issues: Schema.Array(planText.check(Schema.isPattern(/^[^,]+$/u))).check(
    Schema.isMaxLength(64),
    // Allow full URLs without increasing the previous per-package budget of 64 short references.
    Schema.makeFilter((items) => items.reduce((size, item) => size + item.length, 0) <= 64 * 128),
  ),
  stage: PmWorkStage,
  waiting: Schema.NullOr(planText),
  withdrawn: Schema.Boolean,
};

export const PmWorkPackage = Schema.Struct({ wpId: planKey, ...workPackageFields });
export type PmWorkPackage = typeof PmWorkPackage.Type;
export const PmSaveWorkPlanInput = Schema.Struct({
  pmThreadId: ThreadId,
  commandId: CommandId,
  planId: Schema.NullOr(planKey),
  expectedRevision: NonNegativeInt,
  title: planText,
  packages: Schema.Array(
    Schema.Struct({
      wpId: Schema.NullOr(planKey),
      ...workPackageFields,
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(256)),
});
export type PmSaveWorkPlanInput = typeof PmSaveWorkPlanInput.Type;

export const PmGetWorkPlanInput = Schema.Struct({
  pmThreadId: ThreadId,
  planId: planKey,
  revision: Schema.optional(PositiveInt),
});
export type PmGetWorkPlanInput = typeof PmGetWorkPlanInput.Type;

export const PmWorkPlanSummary = Schema.Struct({
  pmThreadId: ThreadId,
  planId: planKey,
  revision: PositiveInt,
  updatedAt: IsoDateTime,
  title: planText,
  total: NonNegativeInt,
  counts: Schema.Array(Schema.Struct({ stage: PmWorkStage, count: PositiveInt })),
});
export type PmWorkPlanSummary = typeof PmWorkPlanSummary.Type;
export const PmWorkPlan = Schema.Struct({
  ...PmWorkPlanSummary.fields,
  packages: Schema.Array(PmWorkPackage),
});
export type PmWorkPlan = typeof PmWorkPlan.Type;

export class PmWorkPlanError extends Schema.TaggedError<PmWorkPlanError>()("PmWorkPlanError", {
  reason: Schema.Literals(["unavailable", "conflict", "invalid", "dependency", "storage"]),
}) {}

export const PmWorklogTarget = Schema.Struct({
  pmThreadId: ThreadId,
  planId: planKey,
  revision: PositiveInt,
  wpId: planKey,
});
export type PmWorklogTarget = typeof PmWorklogTarget.Type;

const PmWorklogChoice = Schema.Struct({
  ...PmWorklogTarget.fields,
  pmTitle: Schema.String,
  planTitle: planText,
  key: planKey,
  title: planText,
});
export const PmReadWorklog = Schema.Struct({
  environmentId: EnvironmentId,
  runIds: Schema.Array(RunId).check(Schema.isMinLength(1)),
  includeChoices: Schema.Boolean,
});
export type PmReadWorklog = typeof PmReadWorklog.Type;
export const PmLinkWorklog = Schema.Struct({
  environmentId: EnvironmentId,
  runId: RunId,
  expectedVersion: NonNegativeInt,
  target: Schema.NullOr(PmWorklogTarget),
  unlink: Schema.Boolean,
});
export type PmLinkWorklog = typeof PmLinkWorklog.Type;

export const PmWorklogSnapshot = Schema.Struct({
  choices: Schema.Array(PmWorklogChoice),
  runs: Schema.Array(
    Schema.Struct({
      runId: RunId,
      version: NonNegativeInt,
      wp: Schema.NullOr(
        Schema.Union([
          Schema.Literal("ownerDeleted"),
          Schema.Struct({ ...PmWorklogChoice.fields, withdrawn: Schema.Literal(true) }),
          Schema.Struct({
            ...PmWorklogChoice.fields,
            withdrawn: Schema.Literal(false),
            plannedMinutes: Schema.NullOr(PlannedMinutes),
            actualMs: NonNegativeInt,
            differenceMs: Schema.NullOr(Schema.Int),
            running: Schema.Boolean,
          }),
        ]),
      ),
    }),
  ),
});
export type PmWorklogSnapshot = typeof PmWorklogSnapshot.Type;

export const canReserveWorkPackage = (wp: PmWorkPackage) =>
  !wp.withdrawn && wp.stage !== "closed" && wp.stage !== "merged";

export const PmReadReservations = Schema.Struct({
  environmentId: EnvironmentId,
  pmThreadId: ThreadId,
  planId: planKey,
});
export type PmReadReservations = typeof PmReadReservations.Type;

export const PmChangeReservation = Schema.Struct({
  ...PmReadReservations.fields,
  commandId: CommandId,
  wpId: planKey,
  revision: PositiveInt,
  expectedVersion: NonNegativeInt,
  action: Schema.Literals(["reserve", "release"]),
});
export type PmChangeReservation = typeof PmChangeReservation.Type;

export const PmPrepareReservation = Schema.Struct({
  ...PmReadReservations.fields,
  commandId: CommandId,
  wpId: planKey,
  projectId: ProjectId,
  revision: PositiveInt,
  expectedVersion: PositiveInt,
  baseCommit: Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u)),
});
export type PmPrepareReservation = typeof PmPrepareReservation.Type;

export const PmWorkReservation = Schema.Struct({
  wpId: planKey,
  version: PositiveInt,
  target: Schema.NullOr(
    Schema.Struct({
      parentThreadId: ThreadId,
      projectId: ProjectId,
      branch: planKey,
      preparation: Schema.optionalKey(
        Schema.Struct({
          baseCommit: Schema.String,
          worktreePath: Schema.NullOr(Schema.String),
        }),
      ),
    }),
  ),
});
export type PmWorkReservation = typeof PmWorkReservation.Type;
