import type {
  OrchestrationV2SubscribeThreadInput,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2ThreadWireItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Stream from "effect/Stream";
import { sameHeldReplies } from "./orchestrationV2BoundedSnapshot.ts";

type EventItem = Extract<OrchestrationV2ThreadStreamItem, { kind: "event" }>;
type Delta = Extract<OrchestrationV2ThreadWireItem, { kind: "text-delta"; sourceSequence: number }>;

export function streamingText(event: OrchestrationV2DomainEvent) {
  switch (event.type) {
    case "message.updated":
      return event.payload.streaming && event.payload.role === "assistant"
        ? event.payload.text
        : undefined;
    case "plan.updated":
      return event.payload.kind === "proposed_plan" ? event.payload.markdown : undefined;
    case "turn-item.updated": {
      const item = event.payload;
      if (item.status !== "running") return undefined;
      if (item.type === "proposed_plan" && item.streaming) return item.markdown;
      if (item.type === "reasoning" && item.streaming) return item.text;
      // An omitted mirror stays blank until the projection restores it from its message.
      if (item.type === "assistant_message" && item.streaming) return item.text;
    }
  }
}

// Keep only delivered records. Snapshots, optimistic edits and older pages are never delta bases.
export function makeThreadTextWindow() {
  const records = new Map<string, EventItem>();
  return {
    clear: () => records.clear(),
    source(sequence: number) {
      for (const record of records.values()) if (record.sequence === sequence) return record;
      return undefined;
    },
    remember(item: EventItem) {
      const { event } = item;
      if (
        event.type !== "message.updated" &&
        event.type !== "turn-item.updated" &&
        event.type !== "plan.updated"
      )
        return undefined;
      const key = event.type + ":" + event.payload.id;
      const previous = records.get(key);
      records.delete(key);
      const text = streamingText(event);
      if (text === undefined) return undefined;
      records.set(key, item);
      if (records.size > 16) records.delete(records.keys().next().value!);
      return previous;
    },
  };
}

export function appendThreadText(source: EventItem, delta: Delta): EventItem | undefined {
  const { event } = source;
  if (delta.event.threadId !== event.threadId) return undefined;
  const text = streamingText(event);
  if (text === undefined) return undefined;
  const value = text + delta.chunk;
  const updatedAt = delta.updatedAt ?? delta.event.occurredAt;
  const next = { kind: "event" as const, sequence: delta.sequence };
  switch (event.type) {
    case "message.updated":
      return {
        ...next,
        event: {
          ...delta.event,
          type: event.type,
          payload: { ...event.payload, text: value, updatedAt },
        },
      };
    case "turn-item.updated": {
      const item = event.payload;
      if (item.type === "proposed_plan")
        return {
          ...next,
          event: {
            ...delta.event,
            type: event.type,
            payload: { ...item, markdown: value, updatedAt },
          },
        };
      if (item.type === "assistant_message" || item.type === "reasoning")
        return {
          ...next,
          event: { ...delta.event, type: event.type, payload: { ...item, text: value, updatedAt } },
        };
      break;
    }
    case "plan.updated":
      if (event.payload.kind === "proposed_plan")
        return {
          ...next,
          event: {
            ...delta.event,
            type: event.type,
            payload: { ...event.payload, markdown: value },
          },
        };
  }
  return undefined;
}

export const decodeThreadTextDeltas =
  (
    afterSequence: number | undefined,
    offered?: OrchestrationV2SubscribeThreadInput["heldReplies"],
  ) =>
  <E, R>(stream: Stream.Stream<OrchestrationV2ThreadWireItem, E, R>) =>
    Stream.suspend(() => {
      let cursor = afterSequence;
      const bases = makeThreadTextWindow();
      return stream.pipe(
        Stream.map((item): OrchestrationV2ThreadStreamItem | undefined => {
          if (item.kind === "snapshot") {
            if (
              item.reusedReplies &&
              (afterSequence === undefined ||
                item.snapshotSequence < afterSequence ||
                !item.hasMoreHistory ||
                !sameHeldReplies(item.reusedReplies, offered))
            ) {
              throw new Error("Unexpected thread reply reference");
            }
            cursor = item.snapshotSequence;
            bases.clear();
            return item;
          }
          const sequence = "sequence" in item ? item.sequence : undefined;
          if (sequence !== undefined && cursor !== undefined && sequence <= cursor)
            return undefined;
          // As with a schema decode defect, the owner restarts this subscription without a cursor.
          if (
            "baseSequence" in item &&
            item.baseSequence !== undefined &&
            item.baseSequence !== cursor
          )
            throw new Error("Missing thread stream update");
          if (item.kind === "synchronized") return item;
          cursor = sequence;
          if (item.kind === "unknown-event") return item;
          let full;
          if (item.kind === "text-delta") {
            if ("target" in item) return item;
            const source = bases.source(item.sourceSequence);
            full = source && appendThreadText(source, item);
            if (!full) throw new Error("Missing thread text source");
          } else full = item;
          bases.remember(full);
          return full;
        }),
        Stream.filter((item) => item !== undefined),
      );
    });
