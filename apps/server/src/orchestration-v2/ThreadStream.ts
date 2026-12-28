import {
  OrchestrationV2DomainEvent,
  type OrchestrationV2SubscribeThreadInput,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2ThreadWireItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import {
  heldReplies,
  sameHeldReplies,
  omitLocalVisibleTurnItems,
} from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import { dedupeSnapshotBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";
import {
  appendThreadText,
  makeThreadTextWindow,
  streamingText,
} from "@t3tools/shared/orchestrationV2TextDeltas";

import {
  buildBoundedThreadProjection,
  type BoundedProjectionResult,
} from "./threadHistoryPaging.ts";
import {
  capProjectionCheckpointFilesForWire,
  projectThreadProjectionForWire,
} from "./WireProjection.ts";

export const THREAD_RESUME_MAX_REPLAY_EVENTS = 128;

const sameEvent = Schema.toEquivalence(OrchestrationV2DomainEvent);

export function makeThreadTextEncoder(
  afterSequence: number | undefined,
  held?: OrchestrationV2SubscribeThreadInput["heldReplies"],
) {
  let cursor = afterSequence;
  let sentDelta = false;
  const bases = makeThreadTextWindow();
  return (item: OrchestrationV2ThreadStreamItem): OrchestrationV2ThreadWireItem => {
    if (item.kind === "snapshot") {
      cursor = item.snapshotSequence;
      sentDelta = false;
      bases.clear();
      if (
        held &&
        afterSequence !== undefined &&
        cursor >= afterSequence &&
        item.hasMoreHistory &&
        sameHeldReplies(held, heldReplies(item.projection, held))
      ) {
        const { messages } = item.projection;
        return {
          ...item,
          reusedReplies: held,
          projection: {
            ...item.projection,
            messages: [
              ...messages.slice(0, held.start),
              ...messages.slice(held.start + held.count),
            ],
          },
        };
      }
      return item;
    }
    const baseSequence = cursor;
    if ("sequence" in item) {
      if (cursor !== undefined && item.sequence <= cursor) return item;
      cursor = item.sequence;
    }
    if (baseSequence === undefined) return item;
    // Start the delivery chain with the first delta. Idle resumes and full-only replays stay unchanged.
    const full = sentDelta ? { ...item, baseSequence } : item;
    if (item.kind !== "event") return full;
    const source = bases.remember(item);
    if (source === undefined) return full;
    const original = streamingText(source.event);
    const text = streamingText(item.event);
    if (original === undefined || text === undefined || !text.startsWith(original)) return full;
    const { type: _type, payload, ...event } = item.event;
    const delta = {
      kind: "text-delta" as const,
      sequence: item.sequence,
      baseSequence,
      sourceSequence: source.sequence,
      event,
      chunk: text.slice(original.length),
      ...("updatedAt" in payload &&
      payload.updatedAt &&
      !DateTime.Equivalence(payload.updatedAt, event.occurredAt)
        ? { updatedAt: payload.updatedAt }
        : {}),
    };
    // A change to any other field, including provider-specific metadata, needs a full record.
    const restored = appendThreadText(source, delta);
    if (!restored || !sameEvent(item.event, restored.event)) return full;
    sentDelta = true;
    return delta;
  };
}

export const THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES = 1_048_576;

/** Decoded objects and temporary strings exceed stored JSON size, even before wire slimming. */
export const THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES = 1_048_576;

export function isThreadReplayRawPayloadSafe(rawPayloadBytes: number): boolean {
  return rawPayloadBytes <= THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES;
}

export function threadReplayEncodedBytes(
  items: ReadonlyArray<unknown>,
  limit: number = THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES,
): number {
  let total = 0;
  for (const item of items) {
    const encoded = JSON.stringify(item);
    total += Buffer.byteLength(encoded ?? "", "utf8");
    if (total > limit) break;
  }
  return total;
}

type ThreadSnapshotStreamItem = Extract<
  OrchestrationV2ThreadStreamItem,
  { readonly kind: "snapshot" }
>;

export function boundedSnapshotResponseFields(input: {
  readonly bounded: BoundedProjectionResult;
  readonly compactTurnItems: boolean;
  readonly dedupeBodies: boolean;
  readonly compactIds: boolean;
}) {
  const { bounded } = input;
  const capped = capProjectionCheckpointFilesForWire(bounded.projection);
  // Dedupe keeps shared items one object, which the compaction's identity check needs.
  const projection = input.dedupeBodies ? dedupeSnapshotBodies(capped) : capped;
  const compactProjection = input.compactTurnItems ? omitLocalVisibleTurnItems(projection) : null;
  return {
    projection: compactProjection ?? projection,
    historyCursor: bounded.historyCursor,
    hasMoreHistory: bounded.hasMoreHistory,
    latestLocalTurnOrdinal: bounded.latestLocalTurnOrdinal,
    ...(compactProjection === null ? {} : { turnItemsOmitLocalVisible: true as const }),
    ...(input.compactIds ? { idTable: true as const } : {}),
  };
}

export function buildBoundedThreadStreamSnapshot(input: {
  readonly snapshotSequence: number;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly compactTurnItems?: boolean;
  readonly dedupeBodies?: boolean;
  readonly compactIds?: boolean;
}): ThreadSnapshotStreamItem {
  const bounded = buildBoundedThreadProjection({
    snapshotSequence: input.snapshotSequence,
    projection: projectThreadProjectionForWire(input.projection),
  });
  return {
    kind: "snapshot",
    snapshotSequence: input.snapshotSequence,
    ...boundedSnapshotResponseFields({
      bounded,
      compactTurnItems: input.compactTurnItems === true,
      dedupeBodies: input.dedupeBodies === true,
      compactIds: input.compactIds === true,
    }),
  };
}

export type ThreadResumePlan =
  | {
      readonly mode: "replay";
      readonly afterSequence: number;
      readonly throughSequence: number;
    }
  | { readonly mode: "snapshot" };

/** Bound event count and encoded bytes; replace excessive replay with one current snapshot. */
export function decideThreadResume(input: {
  readonly afterSequence: number;
  readonly highWater: number;
  readonly replayEventCount: number;
  readonly replayEncodedBytes: number;
}): ThreadResumePlan {
  if (
    input.afterSequence > input.highWater ||
    input.replayEventCount > THREAD_RESUME_MAX_REPLAY_EVENTS ||
    input.replayEncodedBytes > THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES
  ) {
    return { mode: "snapshot" };
  }
  return {
    mode: "replay",
    afterSequence: input.afterSequence,
    throughSequence: input.highWater,
  };
}
