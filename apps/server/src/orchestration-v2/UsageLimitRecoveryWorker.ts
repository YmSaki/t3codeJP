import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2InternalCommand,
  OrchestrationV2LimitRecoveryCancelReason,
} from "@t3tools/contracts/orchestrationV2";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

type LimitRecoveryState = Omit<
  ProjectionStore.ProjectionLimitRecoveryCandidate,
  "providerInstanceId" | "latestRunProviderInstanceId"
>;

/** Records why the armed reservation of this limit stop cannot run, under a fresh command id. */
function limitRecoveryCancelCommand(
  thread: LimitRecoveryState,
  reason: OrchestrationV2LimitRecoveryCancelReason,
): OrchestrationV2InternalCommand | null {
  const recovery = thread.limitRecovery;
  if (
    !recovery?.autoResume ||
    recovery.runId !== thread.latestRunId ||
    recovery.resetAt !== thread.usageLimitResetAt
  )
    return null;
  const identity = `${thread.id}:${recovery.runId}:${Date.parse(recovery.resetAt)}`;
  return {
    type: "thread.limit-recovery.cancel",
    commandId: CommandId.make(
      `limit-cancel:${identity}:${recovery.requestId ?? "legacy"}:${reason}`,
    ),
    threadId: thread.id,
    runId: recovery.runId,
    resetAt: recovery.resetAt,
    ...(recovery.requestId === undefined ? {} : { requestId: recovery.requestId }),
    reason,
  };
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    let acted = false;
    for (const thread of candidates) {
      const cancel =
        thread.providerInstanceId === thread.latestRunProviderInstanceId
          ? null
          : limitRecoveryCancelCommand(thread, "provider_changed");
      const command =
        cancel ??
        limitRecoveryCommand(
          thread,
          preferences.autoResumeLimitedThreads,
          nowMs,
          preferences.snoozeLimitedThreads,
        );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.limit-recovery.cancel") {
          yield* orchestrator.dispatch(command);
        } else if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command).pipe(
            // A turned-off provider refuses every retry; record that instead of retrying each tick.
            Effect.catchTags({
              ThreadManagementProviderInstanceDisabledError: Effect.fn(
                "UsageLimitRecoveryWorker.cancelDisabledResume",
              )(function* (error) {
                const disabled = limitRecoveryCancelCommand(thread, "provider_disabled");
                if (disabled === null) return yield* error;
                yield* orchestrator.dispatch(disabled);
              }),
            }),
          );
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
