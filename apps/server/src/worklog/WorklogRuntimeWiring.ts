import {
  AgentWorklogEntry,
  type OrchestrationV2DomainEvent,
  type WorklogFilter,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { forkParked } from "../serverActivation.ts";
import {
  make as makeWorklogService,
  WorklogService,
  type BackfillOrchestrationV2Options,
  type PeerWorklogFetcher,
  type WorklogServiceConfig,
} from "./WorklogService.ts";

/**
 * The peer MCP tool that answers with that environment's own entries. It must query with
 * `includePeers: false`, or two linked environments would ask each other forever.
 */
export const WORKLOG_PEER_TOOL = "worklog_query_local";

const PeerWorklogResult = Schema.Struct({ entries: Schema.Array(AgentWorklogEntry) });

/**
 * Records every run as running once it starts executing, and again when it completes. Running
 * entries left by a stopped server or a deleted thread are re-read on start and on deletion. Runs
 * finished while no server ran need a backfill.
 */
export const runWorklogEventSubscription = Effect.fn("WorklogRuntimeWiring.runEventSubscription")(
  function* (options?: BackfillOrchestrationV2Options) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worklog = yield* WorklogService;
    const warn = (message: string, detail: Record<string, unknown>) =>
      Effect.catchCause((cause) => Effect.logWarning(message, { ...detail, cause }));
    const reconcile = worklog
      .reconcileRunningEntries(options)
      .pipe(warn("Could not reconcile running worklog entries", {}));
    yield* reconcile;
    // The stream begins at the sequence current when it subscribes, after the reconcile above, so
    // a run completed in between shows only in the projection; the first event proves it began.
    let caughtUp = false;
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
    yield* Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
      const catchUp = caughtUp ? Effect.void : reconcile;
      caughtUp = true;
      return Effect.andThen(catchUp, recordEvent(event));
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("worklog run event stream failed", { cause })),
    );
  },
);

/** @public */
export const layerEventSubscription = (options?: BackfillOrchestrationV2Options) =>
  Layer.effectDiscard(forkParked(runWorklogEventSubscription(options)));

/** Asks each linked environment for its own entries; a peer that fails only drops its entries. */
const makePeerWorklogFetcher = Effect.fn("WorklogRuntimeWiring.makePeerWorklogFetcher")(
  function* () {
    const links = yield* PeerLinks.PeerLinks;
    const client = yield* PeerMcpClient.PeerMcpClient;
    const fetcher: PeerWorklogFetcher = Effect.fn("WorklogRuntimeWiring.peerFetcher")(function* (
      filter?: WorklogFilter,
    ) {
      if (!(yield* links.enabled)) return [];
      const peers = (yield* links.names.pipe(Effect.orElseSucceed(() => []))).filter(
        (peer) =>
          filter?.environmentIds === undefined ||
          filter.environmentIds.includes(peer.environmentId),
      );
      // A peer files its entries under its own id for itself, so it filters everything else here.
      const peerFilter = { ...filter, environmentIds: undefined };
      const perPeer = yield* Effect.forEach(
        peers,
        (peer) =>
          client
            .call({
              environmentId: peer.environmentId,
              tool: WORKLOG_PEER_TOOL,
              arguments: { filter: peerFilter },
              limits: { runtimeMode: "approval-required", interactionMode: "default" },
              success: PeerWorklogResult,
            })
            .pipe(
              Effect.map((result) =>
                result.entries.map((entry) => ({ ...entry, environmentId: peer.environmentId })),
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not read a linked environment's worklog", {
                  environmentId: peer.environmentId,
                  cause,
                }).pipe(Effect.as([])),
              ),
            ),
        { concurrency: "unbounded" },
      );
      return perPeer.flat();
    });
    return fetcher;
  },
);

/** `WorklogService` whose queries and iCal feeds include linked environments' entries. */
export const layerWithPeers = (config?: Omit<WorklogServiceConfig, "peerFetcher">) =>
  Layer.effect(
    WorklogService,
    Effect.gen(function* () {
      const peerFetcher = yield* makePeerWorklogFetcher();
      return yield* makeWorklogService({ ...config, peerFetcher });
    }),
  );
