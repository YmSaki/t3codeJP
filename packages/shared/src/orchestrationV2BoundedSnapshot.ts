import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2SubscribeThreadInput,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { sha256 } from "@noble/hashes/sha2";
import * as Base64Url from "effect/encoding/Base64Url";

import { restoreSnapshotBodies } from "./orchestrationV2DedupedBodies.ts";

type HeldReplies = NonNullable<OrchestrationV2SubscribeThreadInput["heldReplies"]>;

// Bound the work on ordinary resumes, where the server can usually just replay events.
export function heldReplies(
  projection: OrchestrationV2ThreadProjection,
  requested?: HeldReplies,
): HeldReplies | undefined {
  const { messages } = projection;
  const limit = Math.min(
    messages.length - 1,
    256,
    requested ? requested.start + requested.count : 256,
  );
  let total = 0;
  for (let i = 0; i < limit && total < 8192; i++) total += messages[i]!.text.length;
  if (total < 8192) return;
  const visible = new Set([
    ...projection.turnItems.flatMap((item) => ("messageId" in item ? [item.messageId] : [])),
    ...projection.visibleTurnItems.flatMap(({ item }) =>
      "messageId" in item ? [item.messageId] : [],
    ),
  ]);
  let start = 0;
  let length = 0;
  let end = 0;
  for (; end < limit; end++) {
    const m = messages[end]!;
    if (
      m.role !== "assistant" ||
      m.threadId !== projection.thread.id ||
      m.streaming ||
      m.context ||
      m.attachments.length ||
      m.workflowScript ||
      m.notification ||
      m.delegatedCompletion ||
      m.linkedSender ||
      m.senderThreadId ||
      m.idleCompaction ||
      m.scheduledTaskId ||
      visible.has(m.id) ||
      length + m.text.length > 256 * 1024
    ) {
      if (length >= 8192) break;
      start = end + 1;
      length = 0;
      continue;
    }
    length += m.text.length;
  }
  if (length < 8192) return;
  const records = JSON.stringify(messages.slice(start, end));
  return {
    start,
    count: end - start,
    digest: Base64Url.encode(sha256(new TextEncoder().encode(records))),
  };
}

export function sameHeldReplies(expected: HeldReplies, actual: HeldReplies | undefined) {
  return (
    actual?.start === expected.start &&
    actual.count === expected.count &&
    actual.digest === expected.digest
  );
}

function isLocalTimelineRow(
  projection: Pick<OrchestrationV2ThreadProjection, "thread">,
  row: OrchestrationV2ProjectedTurnItem,
): boolean {
  return row.visibility === "local" || row.sourceThreadId === projection.thread.id;
}

export function omitLocalVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection | null {
  let omitted = 0;
  for (const row of projection.visibleTurnItems) {
    if (!isLocalTimelineRow(projection, row)) continue;
    // Require object identity so row restoration reproduces the exact entry.
    if (projection.turnItems[omitted] !== row.item) return null;
    omitted += 1;
  }
  if (omitted === 0) return null;
  return { ...projection, turnItems: projection.turnItems.slice(omitted) };
}

/** Restore marked snapshots before reducers or caches see them. */
export function restoreLocalVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  const local = projection.visibleTurnItems
    .filter((row) => isLocalTimelineRow(projection, row))
    .map((row) => row.item);
  if (local.length === 0) return projection;
  return { ...projection, turnItems: [...local, ...projection.turnItems] };
}

/** Undoes both opt-in compactions; bodies carry their own markers, so they need no flag. */
export function boundedSnapshotProjection(snapshot: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly turnItemsOmitLocalVisible?: true | undefined;
}): OrchestrationV2ThreadProjection {
  return restoreSnapshotBodies(
    snapshot.turnItemsOmitLocalVisible === true
      ? restoreLocalVisibleTurnItems(snapshot.projection)
      : snapshot.projection,
  );
}
