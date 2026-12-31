import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  SessionMonitorError,
  type SessionMonitorFinding,
  type SessionMonitorSetInput,
  type SessionMonitorTarget,
  type SessionMonitorThreadState,
} from "@t3tools/contracts/sessionMonitor";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  acceptClassification,
  evaluateSessionMonitor,
  findingNotice,
  headTargets,
  keptObservations,
  markClassified,
  sessionMonitorSameTarget,
  sessionMonitorSourceRecords,
  unclassifiedRecords,
  withProgress,
} from "./sessionMonitor.core.ts";
import * as SessionMonitorStore from "./SessionMonitorStore.ts";

/** Records read when a monitor starts, so concerns raised just before it count. */
const INITIAL_RECORDS = 60;
/** Records one classification call reads; the rest wait for the next evaluation. */
const CLASSIFY_BATCH = 40;
const CLASSIFIED_RECORDS_KEPT = 2_000;
/** Older observations stop counting; evaluation compares observations pairwise. */
const OBSERVATIONS_KEPT = 500;
/** A batch that keeps failing is dropped after this many tries and counted as missed. */
const CLASSIFY_ATTEMPTS = 3;
const CLASSIFY_TIMEOUT = Duration.minutes(2);
const CLASSIFY_RETRY_SPACING = Duration.minutes(1);

/** A notice the orchestrator rejected is rejected again on retry, so it is not sent again. */
const REJECTED = new Set([
  "OrchestratorCommandRejectedError",
  "OrchestratorCommandPreviouslyRejectedError",
]);

export class SessionMonitorService extends Context.Service<
  SessionMonitorService,
  {
    readonly set: (
      input: SessionMonitorSetInput,
    ) => Effect.Effect<SessionMonitorThreadState, SessionMonitorError>;
    readonly subscribe: (
      threadId: ThreadId,
    ) => Stream.Stream<SessionMonitorThreadState, SessionMonitorError>;
    /** Re-reads the thread, classifies new records, and records and delivers findings. */
    readonly evaluate: (threadId: ThreadId) => Effect.Effect<void, SessionMonitorError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Resolves once every queued evaluation has finished. */
    readonly drain: Effect.Effect<void>;
  }
>()("t3/sessionMonitor/SessionMonitorService") {}

const failed = (message: string) => (cause: unknown) => new SessionMonitorError({ message, cause });

/** Events that can change what the monitor sees or let it deliver; streaming output is left out. */
const relevantThreadId = (event: OrchestrationV2DomainEvent): ThreadId | null => {
  switch (event.type) {
    case "message.updated":
      return event.payload.streaming ? null : event.threadId;
    case "subagent.updated":
    case "thread.pull-request-link-updated":
    case "thread.deleted":
      return event.threadId;
    // A running provider turn is the first moment a held finding can be delivered.
    case "provider-turn.updated":
      return event.payload.status === "running" ? event.threadId : null;
    case "turn-item.updated":
      return event.payload.type === "dynamic_tool" || event.payload.type === "command_execution"
        ? event.threadId
        : null;
    default:
      return null;
  }
};

const make = Effect.gen(function* () {
  const store = yield* SessionMonitorStore.SessionMonitorStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const changes = yield* PubSub.unbounded<SessionMonitorThreadState>();
  const monitored = new Set<ThreadId>();
  const pending = new Set<ThreadId>();

  const worker = yield* makeDrainableWorker((threadId: ThreadId) =>
    Effect.sync(() => pending.delete(threadId)).pipe(
      Effect.andThen(Effect.suspend(() => evaluate(threadId))),
      Effect.catchCause((cause) =>
        Effect.logWarning("session monitor evaluation failed", { threadId, cause }),
      ),
    ),
  );

  // A thread already queued picks up the newer records when it runs, so it is queued once.
  const enqueue = (threadId: ThreadId) =>
    Effect.suspend(() => {
      if (pending.has(threadId)) return Effect.void;
      pending.add(threadId);
      return worker.enqueue(threadId);
    });

  const stateOf = (
    threadId: ThreadId,
    record: SessionMonitorStore.SessionMonitorRecord | null,
  ): SessionMonitorThreadState => ({
    threadId,
    monitor:
      record === null
        ? null
        : {
            startedAt: record.startedAt,
            classifier: record.classifier,
            missedRecords: record.missedRecords,
            findings: record.findings,
          },
  });

  /** False when the monitor was stopped or restarted while this evaluation ran. */
  const save = Effect.fnUntraced(function* (record: SessionMonitorStore.SessionMonitorRecord) {
    const saved = yield* store
      .update(record)
      .pipe(Effect.mapError(failed("Could not save the session monitor.")));
    if (saved) yield* PubSub.publish(changes, stateOf(record.threadId, record));
    return saved;
  });

  const stop = Effect.fnUntraced(function* (threadId: ThreadId) {
    yield* store
      .remove(threadId)
      .pipe(Effect.mapError(failed("Could not stop the session monitor.")));
    monitored.delete(threadId);
    yield* PubSub.publish(changes, stateOf(threadId, null));
  });

  const headsFor = Effect.fnUntraced(function* (
    targets: ReadonlyArray<SessionMonitorTarget>,
    thread: OrchestrationV2AppThread,
  ) {
    const heads: Array<readonly [SessionMonitorTarget, string | null]> = [];
    const links = threadPullRequestsOf(thread);
    for (const target of targets) {
      const link = links.find(
        (candidate) =>
          candidate.number === target.number &&
          (target.repository === null ||
            candidate.repository.toLowerCase() === target.repository.toLowerCase()),
      );
      const watched = link?.watch?.headSha ?? null;
      const repository = target.repository ?? link?.repository ?? null;
      const head =
        watched ??
        (repository === null
          ? null
          : yield* pullRequests
              .summary({
                projectId: thread.projectId,
                repository,
                number: target.number,
                ...(link === undefined ? {} : { host: link.host }),
              })
              .pipe(
                Effect.map((summary) => summary.headSha ?? null),
                Effect.orElseSucceed(() => null),
              ));
      heads.push([target, head]);
    }
    return (target: SessionMonitorTarget) =>
      heads.find(([candidate]) => sessionMonitorSameTarget(candidate, target))?.[1] ?? null;
  });

  /** Steers the running turn; only called while one runs, so it never starts a turn itself. */
  const deliver = Effect.fnUntraced(function* (threadId: ThreadId, finding: SessionMonitorFinding) {
    const notice = findingNotice(finding);
    const id = `session-monitor:${threadId}:${finding.key}`;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:${id}`),
      threadId,
      messageId: MessageId.make(`message:${id}`),
      text: notice.text,
      notification: {
        source: { kind: "session_monitor", findingKey: finding.key },
        outcome: "updated",
        summary: notice.summary,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const evaluate: SessionMonitorService["Service"]["evaluate"] = Effect.fn(
    "SessionMonitorService.evaluate",
  )(function* (threadId) {
    const record = yield* store
      .get(threadId)
      .pipe(Effect.mapError(failed("Could not read the session monitor.")));
    if (record === null) return;
    const found = yield* projections
      .findThread(threadId)
      .pipe(Effect.mapError(failed("Could not read the monitored thread.")));
    if (found === null || found.deletedAt !== null) return yield* stop(threadId);
    const projection = yield* projections
      .getThreadRecords(threadId, ["messages", "turnItems", "subagents", "runs"])
      .pipe(Effect.mapError(failed("Could not read the monitored thread.")));
    const now = DateTime.formatIso(yield* DateTime.now);

    const { skipped, pending: unclassified } = unclassifiedRecords(
      sessionMonitorSourceRecords(projection),
      record,
      INITIAL_RECORDS,
    );
    const batch = unclassified.slice(0, CLASSIFY_BATCH);
    let cursor = markClassified(record, skipped, [], CLASSIFIED_RECORDS_KEPT);
    let observations = record.observations;
    let classifier = record.classifier;
    let failedAttempts = record.failedAttempts;
    let missedRecords = record.missedRecords;
    // One burst of activity must not use up every retry of a short outage.
    const retryWaits =
      classifier.status === "failed" &&
      Date.parse(now) - Date.parse(classifier.at) < Duration.toMillis(CLASSIFY_RETRY_SPACING);
    if (batch.length > 0 && !retryWaits) {
      const project = yield* projects
        .get(found.projectId)
        .pipe(Effect.mapError(failed("Could not read the monitored thread's project.")));
      const settings = resolveProjectSettings(
        yield* serverSettings.getSettings.pipe(
          Effect.mapError(failed("Could not read server settings.")),
        ),
        found.projectId,
      ).settings;
      const result = yield* textGeneration
        .classifySessionMonitorRecords({
          cwd: found.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot ?? ".",
          records: batch.map(({ id, source, text }) => ({ id, source, text })),
          modelSelection: settings.textGenerationModelSelection,
          projectId: found.projectId,
        })
        .pipe(Effect.timeout(CLASSIFY_TIMEOUT), Effect.result);
      if (result._tag === "Success") {
        observations = keptObservations(
          [...observations, ...acceptClassification(batch, result.success)],
          record.findings,
          OBSERVATIONS_KEPT,
        );
        cursor = markClassified(cursor, [], batch, CLASSIFIED_RECORDS_KEPT);
        classifier = { status: "ok", at: now };
        failedAttempts = 0;
      } else {
        classifier = {
          status: "failed",
          at: now,
          detail:
            "detail" in result.failure
              ? result.failure.detail
              : "The text generation model did not answer in time.",
        };
        failedAttempts += 1;
        // Retried on later activity, never in a loop; a batch that keeps failing is given up.
        if (failedAttempts >= CLASSIFY_ATTEMPTS) {
          cursor = markClassified(cursor, [], batch, CLASSIFIED_RECORDS_KEPT);
          missedRecords += batch.length;
          failedAttempts = 0;
        }
      }
    } else if (classifier.status === "pending") {
      classifier = { status: "ok", at: now };
    }

    const evaluation = evaluateSessionMonitor({
      observations: withProgress(projection, observations),
      headOf: yield* headsFor(headTargets(observations, record.findings), found),
      previous: record.findings,
      now,
    });
    const next: SessionMonitorStore.SessionMonitorRecord = {
      ...record,
      ...cursor,
      classifier,
      observations,
      failedAttempts,
      missedRecords,
      findings: evaluation.findings,
    };
    if (!(yield* save(next))) return;
    if (classifier.status === "ok" && unclassified.length > batch.length) yield* enqueue(threadId);

    // Findings reach the agent only as notes on its running turn; the UI shows them meanwhile.
    if (!monitored.has(threadId) || !projection.runs.some((run) => run.status === "running")) {
      return;
    }
    // The row is saved first; a notice the thread never accepted is sent again next time.
    const delivered = new Set(next.deliveredKeys);
    const owed = next.findings.filter(
      (finding) => finding.status === "open" && !delivered.has(finding.key),
    );
    if (owed.length === 0) return;
    for (const finding of owed) {
      const sent = yield* deliver(threadId, finding).pipe(
        Effect.as(true),
        // No turn can take it now; it is held and sent when a turn runs.
        Effect.catchTags({ OrchestratorNoticeNotSteerableError: () => Effect.succeed(false) }),
        Effect.catchIf(
          (error) => REJECTED.has(error._tag),
          (error) =>
            Effect.logWarning("the thread rejected a session monitor finding", {
              threadId,
              key: finding.key,
              error,
            }).pipe(Effect.as(true)),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("delivering a session monitor finding failed", {
            threadId,
            key: finding.key,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      if (sent) delivered.add(finding.key);
    }
    yield* save({ ...next, deliveredKeys: [...delivered] });
  });

  const set: SessionMonitorService["Service"]["set"] = Effect.fn("SessionMonitorService.set")(
    function* (input) {
      const thread = yield* projections
        .findThread(input.threadId)
        .pipe(Effect.mapError(failed("Could not read the thread.")));
      if (thread === null || thread.deletedAt !== null) {
        return yield* new SessionMonitorError({ message: "This thread no longer exists." });
      }
      const existing = yield* store
        .get(input.threadId)
        .pipe(Effect.mapError(failed("Could not read the session monitor.")));
      if (!input.active) {
        if (existing !== null) yield* stop(input.threadId);
        return stateOf(input.threadId, null);
      }
      if (existing !== null) return stateOf(input.threadId, existing);
      const record: SessionMonitorStore.SessionMonitorRecord = {
        threadId: input.threadId,
        startedAt: DateTime.formatIso(yield* DateTime.now),
        classifier: { status: "pending" },
        observations: [],
        classifiedThrough: null,
        classifiedRecords: [],
        failedAttempts: 0,
        missedRecords: 0,
        findings: [],
        deliveredKeys: [],
      };
      yield* store
        .create(record)
        .pipe(Effect.mapError(failed("Could not start the session monitor.")));
      yield* PubSub.publish(changes, stateOf(input.threadId, record));
      monitored.add(input.threadId);
      yield* enqueue(input.threadId);
      return stateOf(input.threadId, record);
    },
  );

  const subscribe: SessionMonitorService["Service"]["subscribe"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const current = yield* store
          .get(threadId)
          .pipe(Effect.mapError(failed("Could not read the session monitor.")));
        return Stream.concat(
          Stream.make(stateOf(threadId, current)),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((state) => state.threadId === threadId),
          ),
        );
      }),
    );

  const start: SessionMonitorService["Service"]["start"] = Effect.fn("SessionMonitorService.start")(
    function* () {
      const threadIds = yield* store.listThreadIds.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("reading session monitors failed", { cause }).pipe(Effect.as([])),
        ),
      );
      for (const threadId of threadIds) {
        monitored.add(threadId);
        yield* enqueue(threadId);
      }
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) => {
          const threadId = relevantThreadId(event);
          return threadId !== null && monitored.has(threadId) ? enqueue(threadId) : Effect.void;
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("session monitor event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return SessionMonitorService.of({
    set,
    subscribe,
    evaluate,
    start,
    drain: worker.drain,
  });
});

export const layer = Layer.effect(SessionMonitorService, make);
