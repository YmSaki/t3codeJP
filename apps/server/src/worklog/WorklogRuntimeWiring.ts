import {
  AgentWorklogEntry,
  type EnvironmentId,
  type PeerLinkName,
  WorklogChangeCursor,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { forkParked } from "../serverActivation.ts";
import {
  laterWorklogCursor,
  planWorklogPeerSync,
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

/** Records every run as it reaches completion. Runs finished while no server ran need a backfill. */
export const runWorklogEventSubscription = Effect.fn("WorklogRuntimeWiring.runEventSubscription")(
  function* (options?: BackfillOrchestrationV2Options) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worklog = yield* WorklogService;
    yield* Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      event.type === "run.updated" && event.payload.completedAt !== null
        ? worklog.recordRuns([event.payload.id], options).pipe(
            Effect.asVoid,
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not record a completed run in the worklog", {
                runId: event.payload.id,
                cause,
              }),
            ),
          )
        : Effect.void,
    ).pipe(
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

const WORKLOG_SYNC_INTERVAL = Duration.minutes(5);
/** How often the loop rereads links, so a new link syncs promptly and an unlinked one drops. */
const LINK_POLL_INTERVAL = Duration.seconds(30);
export const WORKLOG_SYNC_PAGE_LIMIT = 500;

/** Copies one linked environment's new and changed entries into the local cache. */
const syncPeerWorklog = Effect.fn("WorklogRuntimeWiring.syncPeerWorklog")(function* (
  peer: PeerLinkName,
) {
  const store = yield* WorklogStore;
  const client = yield* PeerMcpClient.PeerMcpClient;
  const label = peer.label.trim().length > 0 ? peer.label.trim() : null;
  const saved =
    (yield* store.listPeerSyncStates).find((state) => state.environmentId === peer.environmentId)
      ?.cursor ?? null;

  let cursor = saved;
  let after = worklogSyncStartCursor(saved);
  while (true) {
    const page = yield* client.call({
      environmentId: peer.environmentId,
      tool: WORKLOG_PEER_TOOL,
      arguments: {
        changes: { ...(after !== null ? { after } : {}), limit: WORKLOG_SYNC_PAGE_LIMIT },
      },
      limits: { runtimeMode: "approval-required", interactionMode: "default" },
      success: PeerChangesResult,
    });
    if (page.nextCursor === undefined) {
      return yield* store.recordPeerSyncProblem({
        environmentId: peer.environmentId,
        label,
        state: "unsupported",
        error: "This environment runs a version that cannot share its worklog.",
      });
    }
    cursor = laterWorklogCursor(cursor, page.nextCursor);
    yield* store.applyPeerChanges({
      environmentId: peer.environmentId,
      label,
      // The peer reports its own id; this environment files them under the id it linked.
      entries: page.entries.map((entry) => ({ ...entry, environmentId: peer.environmentId })),
      cursor,
      syncedAt: DateTime.formatIso(yield* DateTime.now),
    });
    if (page.entries.length < WORKLOG_SYNC_PAGE_LIMIT || page.nextCursor === null) return;
    after = page.nextCursor;
  }
});

const failureMessage = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return error instanceof Error && error.message.length > 0
    ? error.message
    : "Could not reach this environment.";
};

/** Syncs due links and drops caches of environments no longer linked. */
export const runWorklogPeerSyncTick = Effect.fn("WorklogRuntimeWiring.runPeerSyncTick")(function* (
  lastAttemptMs: Map<EnvironmentId, number>,
) {
  const links = yield* PeerLinks.PeerLinks;
  const store = yield* WorklogStore;
  // A failed listing says nothing about which links exist, so it must not drop any cache.
  const linked = (yield* links.enabled) ? yield* links.names : [];
  const cached = (yield* store.listPeerSyncStates).map((state) => state.environmentId);
  const nowMs = yield* Clock.currentTimeMillis;
  const plan = planWorklogPeerSync({
    linked: linked.map((peer) => peer.environmentId),
    cached,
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
      return syncPeerWorklog(peer).pipe(
        Effect.catchCause((cause) =>
          store
            .recordPeerSyncProblem({
              environmentId: peer.environmentId,
              label: peer.label.trim().length > 0 ? peer.label.trim() : null,
              state: "failed",
              error: failureMessage(cause),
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
    Effect.catchCause((cause) => Effect.logWarning("worklog peer sync failed", { cause })),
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
