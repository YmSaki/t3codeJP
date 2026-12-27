import type { ApplicationStoredEvent, ThreadId } from "@t3tools/contracts";

import { isSubagentTranscriptEvent, type ShellApplicationEvent } from "./ShellStream.ts";

// A changed row costs what a snapshot row does, about 1.6 KB decoded. A busy host's trimmed
// snapshot (the 25 newest settled threads plus every open one) is about 50 rows, so a cursor with
// more changes after it takes the snapshot. One replay batch reads all of them.
const MAX_CHANGED_AGGREGATES = 50;

type ProjectChange = Extract<ShellApplicationEvent, { readonly aggregateKind: "project" }>;

interface ThreadChange {
  readonly threadId: ThreadId;
  readonly sequence: number;
  /** The last event a subagent's shell row keeps; 0 when none. */
  readonly subagentSequence: number;
  /** Its `thread.created` as a subagent; 0 when not seen. */
  readonly subagentCreatedSequence: number;
}

type ShellChange = ProjectChange | ThreadChange;

/** The last change of each project and thread after a cursor, oldest first. */
export interface ShellChanges {
  /** Every change through this sequence is listed, so the live tail resumes after it. */
  readonly throughSequence: number;
  readonly changes: ReadonlyArray<ShellChange>;
}

// A cursor is safe only if every later commit is covered. Gaps, repeats and evictions
// move the lower bound forward without invalidating more recent cursors.
export function makeShellChangeLog() {
  // Ordered by each key's last change, oldest first.
  const changes = new Map<string, ShellChange>();
  let head: number | undefined;
  let coveredAfter = Number.POSITIVE_INFINITY;

  const recordThread = (
    stored: Extract<ApplicationStoredEvent, { readonly event: unknown }>,
    previous: ThreadChange | undefined,
  ): ThreadChange => {
    const { event, sequence } = stored;
    return {
      threadId: event.threadId,
      sequence,
      subagentSequence: isSubagentTranscriptEvent(event)
        ? (previous?.subagentSequence ?? 0)
        : sequence,
      subagentCreatedSequence:
        event.type === "thread.created" && event.payload.lineage.relationshipToParent === "subagent"
          ? sequence
          : (previous?.subagentCreatedSequence ?? 0),
    };
  };

  return {
    /** Records committed events in the order they were published. */
    record(events: ReadonlyArray<ApplicationStoredEvent>): void {
      for (const stored of events) {
        if (head === undefined) {
          coveredAfter = stored.sequence - 1;
        } else if (stored.sequence !== head + 1) {
          coveredAfter = Math.max(coveredAfter, stored.sequence - 1, head);
          if (stored.sequence <= head) continue;
        }
        head = stored.sequence;
        const key =
          "aggregateKind" in stored
            ? `project:${stored.aggregateId}`
            : `thread:${stored.event.threadId}`;
        const previous = changes.get(key);
        changes.delete(key);
        changes.set(
          key,
          "aggregateKind" in stored
            ? {
                aggregateKind: stored.aggregateKind,
                aggregateId: stored.aggregateId,
                type: stored.type,
                sequence: stored.sequence,
              }
            : recordThread(
                stored,
                previous === undefined || "aggregateKind" in previous ? undefined : previous,
              ),
        );
        if (changes.size > MAX_CHANGED_AGGREGATES) {
          const [oldestKey, oldest] = changes.entries().next().value!;
          changes.delete(oldestKey);
          coveredAfter = Math.max(coveredAfter, oldest.sequence);
        }
      }
    },

    /** The changes after a cursor, or undefined when the log cannot vouch for every one. */
    changesAfter(afterSequence: number): ShellChanges | undefined {
      if (head === undefined || afterSequence < coveredAfter || afterSequence > head) {
        return undefined;
      }
      const after: Array<ShellChange> = [];
      for (const change of changes.values()) {
        if (change.sequence > afterSequence) after.push(change);
      }
      return { throughSequence: head, changes: after };
    },
  };
}

/**
 * What replaying the events after `afterSequence` would coalesce to: each key's last event that
 * the subagent filter keeps. Include new subagents when filtering the subsequent live stream.
 */
export function shellReplayFromChanges(
  changes: ReadonlyArray<ShellChange>,
  afterSequence: number,
  subagentThreadIds: Set<string>,
): ReadonlyArray<ShellApplicationEvent> {
  return changes
    .flatMap((change): ReadonlyArray<ShellApplicationEvent> => {
      if ("aggregateKind" in change) return [change];
      if (change.subagentCreatedSequence > afterSequence) {
        subagentThreadIds.add(change.threadId);
      }
      const sequence = subagentThreadIds.has(change.threadId)
        ? change.subagentSequence
        : change.sequence;
      if (sequence <= afterSequence) return [];
      return [
        {
          sequence,
          event: { threadId: change.threadId },
        },
      ];
    })
    .sort((left, right) => left.sequence - right.sequence);
}
