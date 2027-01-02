import {
  CommandId,
  MessageId,
  type RunId,
  RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isUnfinishedRunStatus,
  questionBlocksWork,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import * as PmStore from "../pm/PmStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  delegatedTaskRuns,
  isQuietFollowup,
  parentJoinedFollowup,
} from "./RestartBackgroundNote.ts";

export class DelegatedTaskQuestionReactor extends Context.Service<
  DelegatedTaskQuestionReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DelegatedTaskQuestionReactor") {}

// Startup recovery settles whatever is still missed after this window.
const resolutionRetry = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
  Schedule.upTo({ duration: Duration.hours(1) }),
);

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const resolutionRetries = yield* FiberSet.make();
  const pm = yield* Effect.serviceOption(PmStore.PmStore);
  const escalate = Effect.fn("DelegatedTaskQuestionReactor.escalate")(function* (
    parent: ThreadId,
    child: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    yield* engine.dispatch({
      type: "runtime-request.escalate",
      threadId: child,
      requestId,
      responderThreadId: parent,
      commandId: CommandId.make(`server:undecided:${child}:${requestId}`),
      escalation: null,
    });
  });

  const wakeParent = Effect.fnUntraced(function* (
    task: OrchestrationV2Subagent,
    request: OrchestrationV2RuntimeRequest,
  ) {
    if (task.childThreadId === null || request.escalation !== undefined) return;
    if (request.blocking) {
      const parent = yield* projections.getThreadShell(task.threadId);
      if (
        !parent ||
        parent.latestRunStopRequested ||
        parent.status === "interrupted" ||
        (pm._tag === "Some" &&
          ((yield* pm.value.getGlobalKillSwitch) ||
            (yield* pm.value.getConfig(task.threadId))?.killSwitchActive))
      )
        return yield* escalate(task.threadId, task.childThreadId, request.id);
    }
    const key = `${task.threadId}:${request.id}`;
    const label = reportLabel(task.title?.trim() || task.prompt);
    const situation = questionBlocksWork(request)
      ? `Delegated task ${task.id} is blocked on a question and cannot continue until it is answered.`
      : `Delegated task ${task.id} asked a question and is still working.`;
    const instructions = request.blocking
      ? "Check the original task, latest issue and agreed work package. For settled requirements or reversible choices within scope, respond with answers and cite the basis in rationale. For unsettled product behavior, security, irreversible or out-of-scope choices use action escalate with answers containing reason, options and their impacts (options), recommendation and reference. The user answers the child directly. Never approve a tool."
      : "Respond when the answer follows from the task or the user's instructions; otherwise ask the user first.";
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:delegated-task-question:${key}`),
      threadId: task.threadId,
      messageId: MessageId.make(`message:delegated-task-question:${key}`),
      text: `${situation} Read it with t3_pending_request action read, threadId ${task.childThreadId}, and requestId ${request.id}. ${instructions} If it is no longer pending, it was answered or dismissed.`,
      notification: {
        source: { kind: "delegated_task", taskIds: [task.id], childThreadId: task.childThreadId },
        outcome: "updated",
        summary: `Delegated task${label === undefined ? "" : ` "${label}"`} has a question`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  /** Tries every wake, then fails with the first failure so a caller can retry. */
  const cancelQueuedWakes = Effect.fnUntraced(function* (
    parentThreadId: ThreadId,
    requestIds: ReadonlyArray<RuntimeRequestId>,
  ) {
    const parent = yield* projections.getThreadRecords(parentThreadId, ["runs"], {
      runStatuses: ["queued"],
    });
    let failure: Exit.Exit<unknown, Orchestrator.OrchestratorV2Error> | undefined;
    for (const requestId of requestIds) {
      const key = `${parentThreadId}:${requestId}`;
      const messageId = MessageId.make(`message:delegated-task-question:${key}`);
      const queued = parent.runs.find(
        (run) => run.status === "queued" && run.userMessageId === messageId,
      );
      if (queued === undefined) continue;
      const cancelled = yield* Effect.exit(
        engine.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`server:delegated-task-question-cancel:${key}`),
          threadId: parentThreadId,
          runId: queued.id,
        }),
      );
      if (Exit.isFailure(cancelled)) failure ??= cancelled;
    }
    if (failure !== undefined) yield* failure;
  });

  // An answer or dismissal must end the task's wait even after a transient failure. A rejected
  // cancel keeps its receipt, so retrying it cannot succeed; a wake left queued says to re-check.
  const settleResolvedQuestion = Effect.fnUntraced(function* (
    childThreadId: ThreadId,
    parentThreadId: ThreadId,
    request: OrchestrationV2RuntimeRequest,
  ) {
    yield* cancelQueuedWakes(parentThreadId, [request.id]).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("cancelling a delegated task question's wake failed", {
          threadId: childThreadId,
          requestId: request.id,
          cause,
        }),
      ),
    );
    if (request.blocking === true) yield* engine.recoverDelegatedTask(childThreadId);
  });

  // Its deterministic command id keeps a question's wake single, also when a restart delivers it again.
  const deliverQuestion = Effect.fnUntraced(function* (
    childThreadId: ThreadId,
    requestId: RuntimeRequestId,
    runId: RunId | undefined,
  ) {
    const child = yield* projections.getThread(childThreadId);
    const parentThreadId = child.lineage.parentThreadId;
    if (parentThreadId === null) return;
    const request = yield* projections.getRuntimeRequest(childThreadId, requestId);
    if (request?.status !== "pending") {
      yield* cancelQueuedWakes(parentThreadId, [requestId]);
      return;
    }
    if (request.escalation !== undefined) {
      yield* cancelQueuedWakes(parentThreadId, [requestId]);
      return;
    }
    const {
      runs: [askingRun],
    } = yield* projections.getThreadRecords(child.id, ["runs"], {
      runIds: runId === undefined ? [] : [runId],
    });
    const run =
      askingRun ??
      (yield* projections.getThreadRecords(child.id, ["runs"], { latestRunLimit: 1 })).runs[0];
    const taskId =
      run?.delegatedTaskId ??
      (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined);
    if (taskId === undefined) return;
    const parent = yield* projections.getThreadRecords(parentThreadId, ["subagents", "runs"], {
      subagentIds: [taskId],
      runStatuses: ["preparing", "starting", "running"],
    });
    const task = parent.subagents.find((candidate) => candidate.origin === "app_owned");
    if (task === undefined) return;
    if (
      parent.thread.archivedAt !== null ||
      parent.thread.deletedAt !== null ||
      (request.blocking && task.completionDelivery?.state === "disposed")
    ) {
      if (request.blocking) yield* escalate(parentThreadId, child.id, request.id);
      return;
    }
    if (isQuietFollowup(task, child)) {
      const controls = yield* projections.getDelegatedChildControls(child.id, {
        taskIds: [task.id],
        windowSize: Orchestrator.DELEGATED_CHILD_RUN_WINDOW,
      });
      const { messages } = yield* projections.getThreadRecords(child.id, ["messages"], {
        messageRoles: ["user"],
        messageRunIds: delegatedTaskRuns(controls, task.id).map(({ id }) => id),
      });
      if (!parentJoinedFollowup(messages, parentThreadId)) {
        if (request.blocking) yield* escalate(parentThreadId, child.id, request.id);
        return;
      }
    }
    // A blocking delegate_task wait delivers the question itself.
    if (
      task.completionWake === "settled_only" &&
      questionBlocksWork(request) &&
      parent.runs.some(
        (run) =>
          run.id === task.runId &&
          (run.status === "preparing" || run.status === "starting" || run.status === "running"),
      )
    ) {
      return;
    }
    if (runId === undefined && request.blocking) {
      // A restart can miss the end of a wake already delivered before shutdown.
      const messageId = MessageId.make(
        `message:delegated-task-question:${parentThreadId}:${request.id}`,
      );
      const { messages } = yield* projections.getThreadRecords(parentThreadId, ["messages"], {
        messageIds: [messageId],
      });
      const wakeId = messages[0]?.runId;
      if (wakeId) {
        const { runs } = yield* projections.getThreadRecords(parentThreadId, ["runs"], {
          runIds: [wakeId],
        });
        const wake = runs[0];
        if (wake && !isUnfinishedRunStatus(wake.status))
          yield* escalate(parentThreadId, child.id, request.id);
        return;
      }
    }
    yield* wakeParent(task, request);
  });

  // Runs for every domain event; most events return before any work is needed.
  const handle: DelegatedTaskQuestionReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "run.updated") {
        const prefix = `message:delegated-task-question:${event.threadId}:`;
        if (!isUnfinishedRunStatus(event.payload.status)) {
          const { messages } = yield* projections.getThreadRecords(event.threadId, ["messages"], {
            messageRunIds: [event.payload.id],
            delegatedQuestionsOnly: true,
          });
          for (const message of messages) {
            const source = message.notification?.source;
            if (
              !message.id.startsWith(prefix) ||
              source?.kind !== "delegated_task" ||
              !source.childThreadId
            )
              continue;
            const id = RuntimeRequestId.make(message.id.slice(prefix.length));
            const child = source.childThreadId;
            yield* projections.getRuntimeRequest(child, id).pipe(
              Effect.flatMap((request) =>
                request?.blocking &&
                request.status === "pending" &&
                request.escalation === undefined
                  ? escalate(event.threadId, child, id)
                  : Effect.void,
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("Escalating an unanswered delegated question failed", {
                  threadId: child,
                  requestId: id,
                  cause,
                }),
              ),
            );
          }
        }
        const stopped = ["interrupted", "cancelled", "rolled_back"].includes(event.payload.status);
        if (!stopped && !["completed", "failed", "waiting"].includes(event.payload.status)) return;
        const parent = yield* projections.getThreadRecords(event.threadId, ["subagents"], {
          subagentRunIds: [event.payload.id],
          subagentStatuses: ["idle", "pending", "running", "waiting"],
        });
        if (parent.thread.archivedAt !== null || parent.thread.deletedAt !== null) return;
        for (const task of parent.subagents) {
          if (
            task.origin !== "app_owned" ||
            (task.completionWake !== "settled_only" && task.completionWake !== "always") ||
            (!stopped && task.completionDelivery?.state === "disposed") ||
            task.childThreadId === null
          ) {
            continue;
          }
          // A question can arrive after the parent read, so check each child separately.
          const child = yield* projections.getThreadRecords(
            task.childThreadId,
            ["runtimeRequests"],
            {
              runtimeRequestStatuses: ["pending"],
            },
          );
          for (const request of child.runtimeRequests) {
            if (
              request.kind !== "user_input" ||
              request.status !== "pending" ||
              !questionBlocksWork(request) ||
              request.escalation !== undefined ||
              ((stopped || task.completionWake === "always") && !request.blocking)
            ) {
              continue;
            }
            // Returning a question from delegate_task(wait) also upgrades its wake policy.
            const wake = stopped
              ? escalate(event.threadId, task.childThreadId, request.id)
              : task.completionWake === "always"
                ? deliverQuestion(task.childThreadId, request.id, undefined)
                : wakeParent(task, request);
            yield* wake.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("catching up a delegated task question failed", {
                  taskId: task.id,
                  requestId: request.id,
                  cause,
                }),
              ),
            );
          }
        }
        return;
      }
      if (event.type === "subagent.updated") {
        const task = event.payload;
        if (
          task.origin !== "app_owned" ||
          task.childThreadId === null ||
          !["completed", "failed", "cancelled", "interrupted"].includes(task.status)
        ) {
          return;
        }
        // A settled task can no longer use an answer to its still-pending questions.
        const { runtimeRequests } = yield* projections.getThreadRecords(task.childThreadId, [
          "runtimeRequests",
        ]);
        const questions = runtimeRequests.filter((request) => request.kind === "user_input");
        if (questions.length === 0) return;
        const { nodes } = yield* projections.getThreadRecords(task.childThreadId, ["nodes"], {
          nodeIds: questions.map((request) => request.nodeId),
        });
        const child = yield* projections.getThreadRecords(task.childThreadId, ["runs"], {
          runIds: nodes.flatMap((node) => node.runId ?? []),
        });
        const taskRunIds = new Set(
          child.runs
            .filter(
              (run) =>
                run.delegatedTaskId === task.id ||
                (run.delegatedTaskId === undefined &&
                  child.thread.forkedFrom?.type === "node" &&
                  child.thread.forkedFrom.nodeId === task.id),
            )
            .map((run) => run.id),
        );
        const taskNodeIds = new Set(
          nodes
            .filter((node) => node.runId !== null && taskRunIds.has(node.runId))
            .map((node) => node.id),
        );
        yield* cancelQueuedWakes(
          task.threadId,
          questions
            .filter((request) => taskNodeIds.has(request.nodeId))
            .map((request) => request.id),
        );
        return;
      }
      if (event.type !== "runtime-request.updated" || event.payload.kind !== "user_input") {
        return;
      }
      if (event.payload.status === "pending") {
        return yield* deliverQuestion(event.threadId, event.payload.id, event.runId);
      }
      const child = yield* projections.getThread(event.threadId);
      const parentThreadId = child.lineage.parentThreadId;
      if (parentThreadId === null) return;
      const settle = settleResolvedQuestion(event.threadId, parentThreadId, event.payload);
      yield* settle.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Retrying the end of a delegated task question", {
            threadId: event.threadId,
            requestId: event.payload.id,
            cause,
          }).pipe(
            Effect.andThen(
              settle.pipe(
                Effect.retry({ schedule: resolutionRetry }),
                Effect.delay("1 second"),
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to end a delegated task question", {
                    threadId: event.threadId,
                    requestId: event.payload.id,
                    cause,
                  }),
                ),
                FiberSet.run(resolutionRetries),
              ),
            ),
          ),
        ),
      );
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("waking the parent of a delegated task question failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  // Blocking questions outlive their runs, so one asked before a restart still reaches the parent.
  const deliverBlockingQuestions = Effect.fn(
    "DelegatedTaskQuestionReactor.deliverBlockingQuestions",
  )(
    function* (parentReactions: KeyedLock.KeyedRunner<ThreadId>) {
      for (const childThreadId of yield* projections.getBlockingQuestionThreadIds()) {
        yield* Effect.gen(function* () {
          const child = yield* projections.getThread(childThreadId);
          const parentThreadId = child.lineage.parentThreadId;
          if (parentThreadId === null) return;
          const { runtimeRequests } = yield* projections.getThreadRecords(
            childThreadId,
            ["runtimeRequests"],
            { runtimeRequestStatuses: ["pending"] },
          );
          for (const request of runtimeRequests) {
            if (request.kind !== "user_input" || request.blocking !== true) continue;
            yield* parentReactions.run(
              parentThreadId,
              deliverQuestion(childThreadId, request.id, undefined).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("delivering a blocking question after restart failed", {
                    threadId: childThreadId,
                    requestId: request.id,
                    cause,
                  }),
                ),
              ),
            );
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("reading a child's blocking questions after restart failed", {
              threadId: childThreadId,
              cause,
            }),
          ),
        );
      }
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("reading blocking questions after restart failed", { cause }),
    ),
  );

  // Every wake and cancel goes to the parent, so keying by it keeps a question's wake ahead of
  // its task's cancel while a busy parent's lock delays only that parent's reactions.
  const parentOf = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "run.updated":
        return Effect.succeed(event.threadId);
      case "subagent.updated":
        return Effect.succeed(event.payload.threadId);
      case "runtime-request.updated":
        return event.payload.kind === "user_input"
          ? projections
              .getThread(event.threadId)
              .pipe(Effect.map((child) => child.lineage.parentThreadId))
          : Effect.succeed(null);
      default:
        return Effect.succeed(null);
    }
  };

  const start: DelegatedTaskQuestionReactor["Service"]["start"] = Effect.fn(
    "DelegatedTaskQuestionReactor.start",
  )(function* () {
    const parentReactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Effect.gen(function* () {
        // Taken before the scan, so a question committed during it replays from the log;
        // the question's wake command id keeps an overlap single.
        const afterSequence = yield* eventSink.latestSequence();
        yield* deliverBlockingQuestions(parentReactions);
        yield* Stream.runForEach(engine.streamReactorEvents("lifecycle", afterSequence), (event) =>
          parentOf(event).pipe(
            Effect.flatMap((parentThreadId) =>
              parentThreadId === null
                ? Effect.void
                : parentReactions.run(parentThreadId, handle(event)),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("finding the parent of a delegated task question failed", {
                threadId: event.threadId,
                cause,
              }),
            ),
          ),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("delegated task question event stream failed", { cause }),
        ),
      ),
    );
  });

  return { start, handle } satisfies DelegatedTaskQuestionReactor["Service"];
});

export const layer = Layer.effect(DelegatedTaskQuestionReactor, make);
