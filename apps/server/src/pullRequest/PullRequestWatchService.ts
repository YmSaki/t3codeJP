import {
  CommandId,
  pullRequestWatchMode,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type PullRequestUnavailableError,
  type PullRequestWatchHandoff,
  type PullRequestWatchUntil,
  type ThreadPullRequestKey,
  type ThreadPullRequestWatch,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import type { PostedRemarkIds } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "./PullRequestService.ts";
import {
  resolveTarget,
  type PullRequestTarget,
  type PullRequestTargetError,
  type ResolvedTarget,
} from "./pullRequestTarget.ts";
import {
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";

export class PullRequestWatchFailedError extends Schema.TaggedError<PullRequestWatchFailedError>()(
  "PullRequestWatchFailedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not change whether the pull request is watched.";
  }
}

export class PullRequestWatchFromSubagentError extends Schema.TaggedError<PullRequestWatchFromSubagentError>()(
  "PullRequestWatchFromSubagentError",
  {},
) {
  override get message(): string {
    return "This thread is a subagent, so it cannot watch pull requests. Its parent thread owns the pull request: finish your task and report back instead.";
  }
}

export class PullRequestWatchThreadNotFoundError extends Schema.TaggedError<PullRequestWatchThreadNotFoundError>()(
  "PullRequestWatchThreadNotFoundError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found.`;
  }
}

export class PullRequestWatchService extends Context.Service<
  PullRequestWatchService,
  {
    /**
     * `watching` is whether the watch holds the thread. Stopping with `handOff` keeps a watch on
     * and delivering news, holding nothing; without it the watch ends.
     */
    readonly setWatching: (input: {
      readonly threadId: ThreadId;
      readonly target: PullRequestTarget;
      readonly watching: boolean;
      readonly until?: PullRequestWatchUntil | undefined;
      readonly handOff?: boolean | undefined;
    }) => Effect.Effect<
      ResolvedTarget & {
        readonly watching: boolean;
        readonly wasWatching: boolean;
        /** Set when the PR already ended, so no watch was registered. */
        readonly state?: "merged" | "closed";
        /** Set while the thread still receives news it no longer works on. */
        readonly handoff?: PullRequestWatchHandoff;
      },
      | PullRequestWatchFailedError
      | PullRequestWatchFromSubagentError
      | PullRequestWatchThreadNotFoundError
      | PullRequestTargetError
      | PullRequestUnavailableError
    >;
    /**
     * Posts for the thread, so its watches on that pull request hold remarks back while it runs
     * and then skip the remarks it made. Noting fails only into the log, never the post.
     */
    readonly postAsThread: <E, R>(
      threadId: ThreadId,
      pullRequest: ThreadPullRequestKey,
      post: Effect.Effect<PostedRemarkIds, E, R>,
    ) => Effect.Effect<void, E, R>;
  }
>()("t3/pullRequest/PullRequestWatchService") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const random = yield* SecureRandom.SecureRandom;

  const requireThread = Effect.fn("PullRequestWatchService.requireThread")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* engine
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new PullRequestWatchFailedError({ cause })));
    if (thread === null || thread.deletedAt !== null) {
      return yield* new PullRequestWatchThreadNotFoundError({ threadId });
    }
    return thread;
  });

  // Keep the registration span stable across the service extraction.
  const setWatching = Effect.fn("PullRequestsToolkit.setWatching")(function* (input: {
    readonly threadId: ThreadId;
    readonly target: PullRequestTarget;
    readonly watching: boolean;
    readonly until?: PullRequestWatchUntil | undefined;
    readonly handOff?: boolean | undefined;
  }) {
    const { watching } = input;
    const thread = yield* requireThread(input.threadId);
    const project = yield* projects.getShell(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.mapError((cause) => new PullRequestWatchFailedError({ cause })),
    );
    const target = yield* resolveTarget(input.target, project);
    const watchedLink = (shell: OrchestrationV2ThreadShell) =>
      threadPullRequestsOf(shell).find(
        (link) => link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, target),
      );
    if (watching && thread.lineage.relationshipToParent === "subagent") {
      return yield* new PullRequestWatchFromSubagentError();
    }
    const before = watchedLink(thread);
    const holds = (watch: ThreadPullRequestWatch | undefined) =>
      pullRequestWatchMode(watch) === "holding";
    const wasWatching = holds(before?.watch);
    // A hand-off keeps the subscription and the delivery the user chose; it never starts one.
    const handoff =
      !watching && input.handOff === true && before?.watch !== undefined
        ? (before.watch.handoff ?? "notify")
        : undefined;
    // A watch on an ended PR could only report that it ended, so report it now instead.
    const alreadyEnded = (state: "merged" | "closed") => ({
      ...target,
      watching: false,
      wasWatching,
      state,
    });
    // A closed snapshot still gets a read below, since the PR may have reopened.
    if (watching && before?.snapshot?.state === "merged") return alreadyEnded("merged");
    // A pending rollup has no failure yet, so any failure the first read finds is news.
    let checksPendingAtStart: boolean | undefined;
    if (watching && !wasWatching) {
      const read = yield* pullRequests
        .summary(
          {
            projectId: thread.projectId,
            host: target.host,
            repository: target.repository,
            number: target.number,
            allowStale: false,
          },
          { recoverTransientFailure: false, bypassCache: true },
        )
        .pipe(
          Effect.catchTags({
            // Host and transport errors can recover while the watch is active.
            // A failed read leaves the seed to the link's last sync.
            PullRequestOperationError: () => Effect.undefined,
          }),
        );
      if (read?.state === "merged" || read?.state === "closed") return alreadyEnded(read.state);
      checksPendingAtStart = read === undefined ? undefined : read.checksState === "pending";
    }
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    yield* engine
      .dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`server:mcp-pr-watch:${thread.id}:${uuid}`),
        threadId: thread.id,
        host: target.host,
        repository: target.repository,
        number: target.number,
        watching: watching || handoff !== undefined,
        ...(handoff === undefined ? {} : { handoff }),
        ...(watching ? { link: { url: target.url, source: "agent" as const } } : {}),
        ...(watching && input.until !== undefined && { until: input.until }),
        ...(watching && checksPendingAtStart !== undefined
          ? { checksPending: checksPendingAtStart }
          : {}),
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause as Cause.Cause<never>)
            : Effect.fail(new PullRequestWatchFailedError({ cause })),
        ),
      );
    const afterWatch = watchedLink(yield* requireThread(thread.id))?.watch;
    return {
      ...target,
      watching: holds(afterWatch),
      wasWatching,
      ...(afterWatch?.handoff === undefined ? {} : { handoff: afterWatch.handoff }),
    };
  });

  const postAsThread = Effect.fn("PullRequestWatchService.postAsThread")(function* <E, R>(
    threadId: ThreadId,
    pullRequest: ThreadPullRequestKey,
    post: Effect.Effect<PostedRemarkIds, E, R>,
  ) {
    const postId = yield* random.uuidV4().pipe(Effect.orDie);
    const { host, repository, number } = pullRequest;
    const note = (
      step: string,
      command:
        | { readonly type: "thread.pull-request-watch.posting" }
        | {
            readonly type: "thread.pull-request-watch.own-remarks";
            remarkIds: ReadonlyArray<string>;
          },
    ) =>
      engine
        .dispatch({
          ...command,
          commandId: CommandId.make(`server:pr-${step}:${threadId}:${postId}`),
          threadId,
          host,
          repository,
          number,
          postId,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause as Cause.Cause<never>)
              : Effect.logWarning(
                  "noting a pull request post for the thread's watches failed",
                  cause,
                ),
          ),
        );
    yield* note("posting", { type: "thread.pull-request-watch.posting" });
    yield* post.pipe(
      // A failed or interrupted post still ends, so remarks are not held back for it.
      Effect.onExit((exit) =>
        note("posted", {
          type: "thread.pull-request-watch.own-remarks",
          remarkIds: Exit.isSuccess(exit) ? (exit.value ?? []) : [],
        }),
      ),
    );
  });

  return PullRequestWatchService.of({ setWatching, postAsThread });
});

export const layer = Layer.effect(PullRequestWatchService, make);
