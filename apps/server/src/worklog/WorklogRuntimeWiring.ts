import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { PeerLinkName } from "@t3tools/contracts/peerLink";
import { AgentWorklogEntry, WorklogChangeCursor } from "@t3tools/contracts/worklog";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { forkParked } from "../serverActivation.ts";
import {
  WORKLOG_SYNC_PAGE_LIMIT,
  laterWorklogCursor,
  planWorklogPeerSync,
  worklogCursorAdvances,
  worklogSyncStartCursor,
} from "./worklogPeerSync.core.ts";
import {
  make as makeWorklogService,
  WorklogService,
  type BackfillOrchestrationV2Options,
  type WorklogServiceConfig,
} from "./WorklogService.ts";
import { WorklogStore } from "./WorklogStore.ts";

/** The peer MCP tool that serves this environment's own entries, never its cached peers'. */
export const WORKLOG_PEER_TOOL = "worklog_query_local";

/**
 * Records every run as running once it starts executing, and again when it completes. Running
 * entries left by a stopped server or a deleted thread are re-read on start and on deletion. Runs
 * finished while no server ran need a backfill.
 */
export const runWorklogEventSubscription = Effect.fn("WorklogRuntimeWiring.runEventSubscription")(
  function* (options?: BackfillOrchestrationV2Options) {
    const worklog = yield* WorklogService;
    const warn = (message: string, detail: Record<string, unknown>) =>
      Effect.catchCause((cause) => Effect.logWarning(message, { ...detail, cause }));
    const reconcile = worklog
      .reconcileRunningEntries(options)
      .pipe(warn("Could not reconcile running worklog entries", {}));
    // Replay from before reconciliation so runs that start and finish during startup are kept.
    const eventSink = yield* EventSink.EventSinkV2;
    const afterSequence = yield* eventSink.latestSequence();
    yield* reconcile;
    // run.updated repeats while a run executes; its start needs recording only once.
    const recordedStarts = new Set<string>();
    const recordEvent = (event: OrchestrationV2DomainEvent) => {
      if (event.type === "thread.deleted") {
        return worklog
          .reconcileRunningEntries({ ...options, threadId: event.threadId })
          .pipe(warn("Could not end a deleted thread's running worklog entries", {}));
      }
      if (event.type !== "run.created" && event.type !== "run.updated") return Effect.void;
      const run = event.payload;
      if (run.completedAt !== null) {
        recordedStarts.delete(run.id);
      } else if (run.startedAt === null || recordedStarts.has(run.id)) {
        return Effect.void;
      }
      return worklog.recordRuns([run.id], options).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (
              run.completedAt === null &&
              result.entries.some((entry) => entry.runId === run.id)
            ) {
              recordedStarts.add(run.id);
            }
          }),
        ),
        Effect.asVoid,
        warn("Could not record a run in the worklog", { runId: run.id }),
      );
    };
    yield* eventSink.stream({ afterSequence }).pipe(
      Stream.runForEach((stored) => recordEvent(stored.event)),
      Effect.catchCause((cause) => Effect.logWarning("worklog run event stream failed", { cause })),
    );
  },
);

/** @public */
export const layerEventSubscription = (options?: BackfillOrchestrationV2Options) =>
  Layer.effectDiscard(forkParked(runWorklogEventSubscription(options)));

const PeerChangesResult = Schema.Struct({
  entries: Schema.Array(AgentWorklogEntry),
  // Absent from peers that predate the change feed: they ignore `changes` and answer a query.
  nextCursor: Schema.optional(Schema.NullOr(WorklogChangeCursor)),
});

// Older MCP servers can reject the changes argument before the worklog handler runs.
const changesRefusal =
  /^Invalid parameters for tool 'worklog_query_local': (?:Unknown argument "changes"\. Accepted arguments: |Expected no excess property\s+at \["changes"\])/;

const WORKLOG_SYNC_INTERVAL = Duration.minutes(5);
/** How often the loop rereads links, so a new link syncs promptly and an unlinked one drops. */
const LINK_POLL_INTERVAL = Duration.seconds(30);

/** Copies one linked environment's new and changed entries into the local cache. */
const syncPeerWorklog = Effect.fn("WorklogRuntimeWiring.syncPeerWorklog")(function* (
  peer: PeerLinkName,
  saved: WorklogChangeCursor | null,
) {
  const store = yield* WorklogStore;
  const client = yield* PeerMcpClient.PeerMcpClient;
  const label = peer.label.trim().length > 0 ? peer.label.trim() : null;

  let cursor = saved;
  let after = worklogSyncStartCursor(saved);
  while (true) {
    const page = yield* client
      .call({
        environmentId: peer.environmentId,
        tool: WORKLOG_PEER_TOOL,
        arguments: {
          changes: { ...(after !== null ? { after } : {}), limit: WORKLOG_SYNC_PAGE_LIMIT },
        },
        limits: { runtimeMode: "approval-required", interactionMode: "default" },
        success: PeerChangesResult,
      })
      .pipe(
        Effect.catchIf(
          (error) =>
            error.code === "invalid_request" &&
            (error.message === "Tool 'worklog_query_local' not found" ||
              changesRefusal.test(error.message)),
          () => Effect.succeed(null),
        ),
      );
    if (page?.nextCursor === undefined) {
      return yield* store.recordPeerSyncProblem({
        environmentId: peer.environmentId,
        label,
        state: "unsupported",
        error: "This environment runs a version that cannot share its worklog.",
      });
    }
    // Lookback pages may precede the saved cursor, but must advance past their own request.
    if (page.entries.length > 0 && !worklogCursorAdvances(after, page.nextCursor)) {
      return yield* store.recordPeerSyncProblem({
        environmentId: peer.environmentId,
        label,
        state: "failed",
        error: "The linked environment returned a non-advancing worklog cursor.",
      });
    }
    cursor = laterWorklogCursor(cursor, page.nextCursor);
    // Save progress per page, but only completed pulls can outrank another host’s cache.
    const hasMore = page.entries.length === WORKLOG_SYNC_PAGE_LIMIT && page.nextCursor !== null;
    yield* store.applyPeerChanges({
      environmentId: peer.environmentId,
      hasMore,
      label,
      // The peer reports its own id; this environment files them under the id it linked.
      entries: page.entries.map((entry) => ({ ...entry, environmentId: peer.environmentId })),
      cursor,
      syncedAt: DateTime.formatIso(yield* DateTime.now),
    });
    if (!hasMore) return;
    after = page.nextCursor;
  }
});

/** Syncs due links and drops caches of environments no longer linked. */
export const runWorklogPeerSyncTick = Effect.fn("WorklogRuntimeWiring.runPeerSyncTick")(function* (
  lastAttemptMs: Map<EnvironmentId, number>,
) {
  const links = yield* PeerLinks.PeerLinks;
  const store = yield* WorklogStore;
  // A failed listing says nothing about which links exist, so it must not drop any cache.
  const linked = links.disabled === undefined ? yield* links.names : [];
  const cursors = new Map(
    (yield* store.listPeerSyncStates).map((state) => [state.environmentId, state.cursor]),
  );
  const nowMs = yield* Clock.currentTimeMillis;
  const plan = planWorklogPeerSync({
    linked: linked.map((peer) => peer.environmentId),
    cached: [...cursors.keys()],
    lastAttemptMs,
    nowMs,
    intervalMs: Duration.toMillis(WORKLOG_SYNC_INTERVAL),
  });
  yield* store.removePeers(plan.stale);
  for (const environmentId of plan.stale) lastAttemptMs.delete(environmentId);
  const due = new Set(plan.due);
  yield* Effect.forEach(
    linked.filter((peer) => due.has(peer.environmentId)),
    (peer) => {
      lastAttemptMs.set(peer.environmentId, nowMs);
      return syncPeerWorklog(peer, cursors.get(peer.environmentId) ?? null).pipe(
        Effect.catchCause(() =>
          store
            .recordPeerSyncProblem({
              environmentId: peer.environmentId,
              label: peer.label.trim().length > 0 ? peer.label.trim() : null,
              state: "failed",
              error: "Could not sync this environment's worklog.",
            })
            .pipe(Effect.ignore),
        ),
      );
    },
    { concurrency: 4, discard: true },
  );
});

const runWorklogPeerSyncLoop = Effect.fn("WorklogRuntimeWiring.runPeerSyncLoop")(function* () {
  const lastAttemptMs = new Map<EnvironmentId, number>();
  yield* runWorklogPeerSyncTick(lastAttemptMs).pipe(
    Effect.catchCause(() => Effect.logWarning("worklog peer sync failed")),
    Effect.repeat(Schedule.spaced(LINK_POLL_INTERVAL)),
  );
});

/** Keeps linked environments' worklogs cached here. */
export const layerPeerSync = Layer.effectDiscard(forkParked(runWorklogPeerSyncLoop()));

/** `WorklogService` that reports local entries under this server's environment id. */
export const layer = (config?: Omit<WorklogServiceConfig, "defaultEnvironmentId">) =>
  Layer.effect(
    WorklogService,
    Effect.gen(function* () {
      const environment = yield* ServerEnvironment.ServerEnvironment;
      const defaultEnvironmentId = yield* environment.getEnvironmentId;
      return yield* makeWorklogService({ ...config, defaultEnvironmentId });
    }),
  );
