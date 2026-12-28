import {
  ContextHandoffId,
  ContextTransferId,
  EventId,
  MessageId,
  OrchestrationV2RpcSchemas,
  OrchestrationV2ThreadStreamItem,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import {
  boundedSnapshotProjection,
  heldReplies,
} from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import { decodeThreadTextDeltas } from "@t3tools/shared/orchestrationV2TextDeltas";

import {
  buildBoundedThreadStreamSnapshot,
  decideThreadResume,
  isThreadReplayRawPayloadSafe,
  makeThreadTextEncoder,
  threadReplayEncodedBytes,
  THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES,
  THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES,
  THREAD_RESUME_MAX_REPLAY_EVENTS,
} from "./ThreadStream.ts";
import { makeLiveBodyDeduper, projectDomainEventForWire } from "./WireProjection.ts";

const NOW = DateTime.makeUnsafe("2026-09-08T00:00:00.000Z");
const THREAD_ID = ThreadId.make("thread-stream-test");
const LARGE_PROJECTABLE_OUTPUT_BYTES = 10 * 1_048_576;
const LARGE_PROJECTABLE_RAW_PAYLOAD_BYTES = 10_486_214;
const MAX_PROJECTED_DYNAMIC_REPLAY_BYTES = 2_048;

it("reuses only identical off-window replies on a bounded resume", () => {
  const reply = {
    id: MessageId.make("earlier"),
    role: "assistant" as const,
    createdBy: "agent" as const,
    creationSource: "provider" as const,
    threadId: THREAD_ID,
    nodeId: null,
    runId: RunId.make("long"),
    text: "履歴🙂".repeat(2500),
    attachments: [],
    streaming: false,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const last = { ...reply, id: MessageId.make("latest"), text: "latest" };
  const projection = { ...timelineProjection(1), messages: [reply, last] };
  const snapshot = {
    kind: "snapshot" as const,
    snapshotSequence: 9,
    hasMoreHistory: true,
    projection,
  };
  const held = heldReplies(projection);
  expect(held).toMatchObject({ start: 0, count: 1 });
  const send = () => makeThreadTextEncoder(3, held);
  expect(send()(snapshot)).toMatchObject({ reusedReplies: held, projection: { messages: [last] } });
  expect(makeThreadTextEncoder(3)(snapshot)).toBe(snapshot);
  expect(makeThreadTextEncoder(undefined, held)(snapshot)).toBe(snapshot);
  expect(makeThreadTextEncoder(10, held)(snapshot)).toBe(snapshot);
  for (const changed of [
    { text: reply.text.replace("履歴", "訂正") },
    { creationSource: "server" as const },
    { streaming: true },
    { workflowScript: true },
    { threadId: ThreadId.make("other") },
  ]) {
    const full = {
      ...snapshot,
      projection: { ...projection, messages: [{ ...reply, ...changed }, last] },
    };
    expect(send()(full)).toBe(full);
  }
  const complete = { ...snapshot, hasMoreHistory: false };
  expect(send()(complete)).toBe(complete);
  const row = projection.visibleTurnItems[0]!;
  if (row.item.type !== "command_execution") throw new Error("Unexpected timeline fixture");
  const item = {
    ...row.item,
    type: "assistant_message" as const,
    messageId: reply.id,
    text: "",
    textOmitted: true as const,
    streaming: false,
  };
  const visible = {
    ...snapshot,
    projection: { ...projection, turnItems: [], visibleTurnItems: [{ ...row, item }] },
  };
  expect(send()(visible)).toBe(visible);
  const appended = { ...last, id: MessageId.make("appended") };
  expect(
    send()({ ...snapshot, projection: { ...projection, messages: [reply, last, appended] } }),
  ).toMatchObject({ reusedReplies: held, projection: { messages: [last, appended] } });
  expect(heldReplies({ ...projection, messages: [reply] })).toBeUndefined();
  expect(
    heldReplies({
      ...projection,
      messages: [{ ...reply, text: "x".repeat(256 * 1024 + 1) }, last],
    }),
  ).toBeUndefined();
  expect(
    heldReplies({ ...projection, messages: [{ ...reply, text: "small" }, last] }),
  ).toBeUndefined();
});

it.effect("sends only appended text between full records and resets at a snapshot", () =>
  Effect.gen(function* () {
    const codec = Schema.toCodecJson(OrchestrationV2RpcSchemas.subscribeThread.output);
    const send = makeThreadTextEncoder(1);
    const row = (
      sequence: number,
      text: string,
      workflowScript = false,
    ): OrchestrationV2ThreadStreamItem => ({
      kind: "event",
      sequence,
      event: {
        type: "message.updated",
        threadId: THREAD_ID,
        id: EventId.make(`event-${sequence}`),
        occurredAt: NOW,
        payload: {
          id: MessageId.make("reply"),
          role: "assistant",
          createdBy: "agent",
          creationSource: "provider",
          threadId: THREAD_ID,
          nodeId: null,
          runId: null,
          text,
          workflowScript,
          streaming: true,
          attachments: [],
          createdAt: NOW,
          updatedAt: NOW,
        },
      },
    });
    expect(send(row(3, "前文")).kind).toBe("event");
    const delta = send(row(6, "前文🙂"));
    const encoded = yield* Schema.encodeEffect(codec)(delta);
    expect(JSON.stringify(encoded)).not.toContain("前文");
    expect(yield* Schema.decodeEffect(codec)(encoded)).toMatchObject({
      kind: "text-delta",
      sequence: 6,
      baseSequence: 3,
      sourceSequence: 3,
      chunk: "🙂",
    });
    expect(send(row(7, "訂正🙂")).kind).toBe("event");
    expect(send(row(8, "訂正🙂!", true)).kind).toBe("event");
    expect(send({ kind: "synchronized" })).toEqual({ kind: "synchronized", baseSequence: 8 });
    send({ kind: "snapshot", snapshotSequence: 2, projection: timelineProjection(0) });
    expect(send(row(9, "訂正🙂!!", true))).toEqual(row(9, "訂正🙂!!", true));
    expect(send({ kind: "synchronized" })).toEqual({ kind: "synchronized" });

    const mirror = (sequence: number, text: string): OrchestrationV2ThreadStreamItem => ({
      kind: "event",
      sequence,
      event: {
        type: "turn-item.updated",
        threadId: THREAD_ID,
        occurredAt: NOW,
        id: EventId.make(`mirror-${sequence}`),
        payload: {
          id: TurnItemId.make("reply-item"),
          threadId: THREAD_ID,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          title: null,
          startedAt: NOW,
          completedAt: null,
          type: "assistant_message",
          status: "running",
          messageId: MessageId.make("reply"),
          text,
          streaming: true,
          updatedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + sequence),
        },
      },
    });
    const records = [row(3, "AA"), mirror(4, "AA"), row(6, "AA!"), mirror(8, "AA!")].map(
      makeLiveBodyDeduper(),
    );
    const packets = yield* Effect.forEach(records.map(makeThreadTextEncoder(1)), (item) =>
      Schema.encodeEffect(codec)(item).pipe(Effect.flatMap(Schema.decodeEffect(codec))),
    );
    expect(packets[3]).toMatchObject({
      kind: "text-delta",
      sourceSequence: 4,
      baseSequence: 6,
      chunk: "",
    });
    const restored = yield* Stream.fromIterable([...packets, packets[3]!]).pipe(
      decodeThreadTextDeltas(1),
      Stream.runCollect,
    );
    expect(restored).toHaveLength(4);
    expect(restored[2]).toMatchObject({ event: { payload: { text: "AA!" } } });
    expect(restored[3]).toMatchObject({
      event: {
        id: "mirror-8",
        payload: {
          text: "",
          textOmitted: true,
          updatedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + 8),
        },
      },
    });
  }),
);

function timelineProjection(itemCount: number): OrchestrationV2ThreadProjection {
  const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = Array.from(
    { length: itemCount },
    (_, index) => {
      const id = TurnItemId.make(`item-${index}`);
      const item = {
        id,
        type: "command_execution",
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: index + 1,
        status: "completed",
        title: `Command ${index}`,
        input: `command-${index}`,
        output: `output-${index}`,
        exitCode: 0,
        startedAt: NOW,
        completedAt: NOW,
        updatedAt: NOW,
      } satisfies OrchestrationV2TurnItem;
      return {
        position: index,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: id,
        item,
      };
    },
  );
  return {
    thread: {
      id: THREAD_ID,
      projectId: "project-stream-test",
      title: "Thread stream test",
      providerInstanceId: "codex",
      modelSelection: null,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: THREAD_ID,
      },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: visibleTurnItems.map((row) => row.item),
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems,
    updatedAt: NOW,
  } as unknown as OrchestrationV2ThreadProjection;
}

describe("decideThreadResume", () => {
  it("replays when the event count is within the bound", () => {
    expect(
      decideThreadResume({
        afterSequence: 10,
        highWater: 20_000,
        replayEventCount: THREAD_RESUME_MAX_REPLAY_EVENTS,
        replayEncodedBytes: THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES,
      }),
    ).toEqual({
      mode: "replay",
      afterSequence: 10,
      throughSequence: 20_000,
    });
  });

  it("falls back to a snapshot when encoded replay bytes exceed the bound", () => {
    expect(
      decideThreadResume({
        afterSequence: 10,
        highWater: 11,
        replayEventCount: 1,
        replayEncodedBytes: THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES + 1,
      }),
    ).toEqual({ mode: "snapshot" });
  });

  it("falls back to a snapshot when the client cursor is ahead of the store", () => {
    expect(
      decideThreadResume({
        afterSequence: 50,
        highWater: 40,
        replayEventCount: 0,
        replayEncodedBytes: 0,
      }),
    ).toEqual({ mode: "snapshot" });
  });

  it("builds socket fallback snapshots with a bounded timeline and history cursor", () => {
    const projection = timelineProjection(80);
    // A delivered side chat digest stays "ready", which bounded snapshots keep.
    const sideChatHandoff = {
      id: ContextHandoffId.make("side-chat-handoff"),
      transferId: ContextTransferId.make("side-chat-transfer"),
      threadId: THREAD_ID,
      targetRunId: RunId.make("side-chat-run"),
      fromProviderThreadIds: [],
      toProviderThreadId: ProviderThreadId.make("side-chat-provider-thread"),
      coveredRunOrdinals: { from: 1, to: 1 },
      strategy: "manual_context",
      status: "ready",
      summaryMessageId: null,
      summaryText: "x".repeat(8_000),
      delivery: { nativeThreadId: "native", status: "inline", itemIds: [] },
      createdByProviderInstanceId: null,
      createdAt: NOW,
      updatedAt: NOW,
    } satisfies OrchestrationV2ContextHandoff;
    const snapshot = buildBoundedThreadStreamSnapshot({
      snapshotSequence: 44,
      projection: { ...projection, contextHandoffs: [sideChatHandoff] },
    });

    expect(snapshot.projection.contextHandoffs.map((handoff) => handoff.summaryText)).toEqual([""]);
    expect(snapshot.kind).toBe("snapshot");
    expect(snapshot.snapshotSequence).toBe(44);
    expect(snapshot.projection.visibleTurnItems).toHaveLength(75);
    expect(snapshot.projection.turnItems).toHaveLength(75);
    expect(snapshot.historyCursor).not.toBeNull();
    expect(snapshot.hasMoreHistory).toBe(true);
    expect(snapshot.latestLocalTurnOrdinal).toBe(80);
  });

  it("rejects a 10 MiB raw replay even when its projected form fits the wire budget", () => {
    const item = {
      id: TurnItemId.make("large-dynamic-tool"),
      type: "dynamic_tool",
      threadId: THREAD_ID,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: "Large result",
      toolName: "mcp__test__large_result",
      input: { query: "small" },
      output: { text: "x".repeat(LARGE_PROJECTABLE_OUTPUT_BYTES) },
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    } satisfies OrchestrationV2TurnItem;
    const event = {
      id: EventId.make("large-dynamic-tool-event"),
      type: "turn-item.updated" as const,
      threadId: THREAD_ID,
      occurredAt: NOW,
      payload: item,
    };
    const rawReplay = [{ kind: "event" as const, sequence: 10, event }];
    const projectedReplay = [
      {
        kind: "event" as const,
        sequence: 10,
        event: projectDomainEventForWire(event),
      },
    ];

    const rawPayloadBytes = Buffer.byteLength(JSON.stringify(event.payload), "utf8");
    expect(rawPayloadBytes).toBe(LARGE_PROJECTABLE_RAW_PAYLOAD_BYTES);
    expect(rawPayloadBytes).toBeGreaterThan(THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES);
    expect(isThreadReplayRawPayloadSafe(rawPayloadBytes)).toBe(false);
    expect(threadReplayEncodedBytes(rawReplay)).toBeGreaterThan(
      THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES,
    );
    const projectedBytes = threadReplayEncodedBytes(projectedReplay);
    expect(projectedBytes).toBeLessThanOrEqual(MAX_PROJECTED_DYNAMIC_REPLAY_BYTES);
    expect(
      decideThreadResume({
        afterSequence: 9,
        highWater: 10,
        replayEventCount: projectedReplay.length,
        replayEncodedBytes: projectedBytes,
      }),
    ).toEqual({ mode: "replay", afterSequence: 9, throughSequence: 10 });
  });
});

describe("compact bounded snapshots", () => {
  const FORK_PARENT = ThreadId.make("thread-stream-parent");
  const decodeStreamItem = Schema.decodeUnknownSync(
    Schema.toCodecJson(OrchestrationV2ThreadStreamItem),
  );
  const encodeStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadStreamItem));

  function forkProjection(): OrchestrationV2ThreadProjection {
    const base = timelineProjection(6);
    const local = base.visibleTurnItems.slice(3).map((row, index) => ({ ...row, position: index }));
    const inherited = base.visibleTurnItems.slice(0, 3).map((row, index) => {
      const item = { ...row.item, id: TurnItemId.make(`parent-${index}`), threadId: FORK_PARENT };
      return {
        position: index,
        visibility: "inherited" as const,
        sourceThreadId: FORK_PARENT,
        sourceItemId: item.id,
        item,
      };
    });
    const request = {
      ...base.turnItems[0]!,
      id: TurnItemId.make("interrupt-request"),
      type: "run_interrupt_request",
      ordinal: 0,
      message: "Stop",
    } as unknown as OrchestrationV2TurnItem;
    return {
      ...base,
      turnItems: [request, ...local.map((row) => row.item)],
      visibleTurnItems: [...inherited, ...local].map((row, position) => ({ ...row, position })),
    };
  }

  it.each([
    ["linear", () => timelineProjection(80)],
    ["fork with retained interrupt request", forkProjection],
  ])("restores the exact opted-out snapshot for %s threads", (_, makeProjection) => {
    const base = makeProjection();
    const projection = {
      ...base,
      thread: { ...base.thread, modelSelection: { instanceId: "codex", model: "gpt-5" } },
    } as OrchestrationV2ThreadProjection;
    const full = buildBoundedThreadStreamSnapshot({ snapshotSequence: 44, projection });
    const compact = buildBoundedThreadStreamSnapshot({
      snapshotSequence: 44,
      projection,
      compactTurnItems: true,
    });

    expect("turnItemsOmitLocalVisible" in full).toBe(false);
    expect(compact.turnItemsOmitLocalVisible).toBe(true);
    expect(compact.projection.turnItems.length).toBeLessThan(full.projection.turnItems.length);
    const { turnItemsOmitLocalVisible: _marker, ...compactFields } = compact;
    expect({ ...compactFields, projection: full.projection }).toEqual(full);

    const decodedFull = decodeStreamItem(JSON.parse(JSON.stringify(encodeStreamItem(full))));
    const decodedCompact = decodeStreamItem(JSON.parse(JSON.stringify(encodeStreamItem(compact))));
    if (decodedFull.kind !== "snapshot" || decodedCompact.kind !== "snapshot") {
      throw new Error("Expected snapshots");
    }
    expect(boundedSnapshotProjection(decodedCompact)).toEqual(decodedFull.projection);
  });
});
