import { expect, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { connectExtension, hello } from "./ChromeExtensionChannel.testkit.ts";
import {
  CHROME_EXTENSION_INCOMPATIBLE_CLOSE_CODE,
  CHROME_EXTENSION_PROTOCOL_VERSION,
  CHROME_EXTENSION_REPLACED_CLOSE_CODE,
} from "@t3tools/contracts/chromeExtensionProtocol";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";

import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";

import * as ChromeExtensionChannel from "./ChromeExtensionChannel.ts";

const testLayer = ChromeExtensionChannel.layer.pipe(Layer.provide(NodeCrypto.layer));
const currentStatus = (channel: Pick<ChromeExtensionChannel.LocalClient, "status">) =>
  channel.status.pipe(Stream.runHead, Effect.map(Option.getOrThrow));

const threadId = ThreadId.make("thread-1");
const messageId = MessageId.make("message-1");
const runId = RunId.make("run-1");
const turn = { threadId, messageId, runId, stillActive: Effect.succeed(true) };
const url = "https://example.test/preview";
const open = { ...turn, action: "open", url } as const;
const status = { ...turn, action: "status" } as const;

const setup = Effect.gen(function* () {
  const channel = yield* ChromeExtensionChannel.ChromeExtensionChannel;
  const extension = yield* connectExtension(channel);
  yield* extension.send(hello());
  expect(yield* extension.nextJson).toMatchObject({
    type: "welcome",
    protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
  });
  const client = channel.localClient();
  const initial = yield* currentStatus(client);
  if (initial.state !== "connected" || !initial.control) throw new Error("Missing local control");
  const { connectionId, enabled } = initial.control;
  expect(enabled).toBe(false);
  expect(yield* client.control({ action: "enable", connectionId })).toBe(true);
  yield* client.sent(threadId, messageId, runId);

  const prompt = client.status.pipe(
    Stream.map((value) => (value.state === "connected" ? value.control?.pending : undefined)),
    Stream.filter((pending) => pending !== undefined),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
  const expectRejected = Effect.fn("test.expectRejected")(function* (
    request: ChromeExtensionChannel.ChromeRequest,
  ) {
    expect(yield* Effect.raceFirst(channel.perform(request), prompt)).toBe("failed");
  });
  const start = Effect.fn("test.startChromeAction")(function* (
    request: ChromeExtensionChannel.ChromeRequest,
  ) {
    const result = yield* channel.perform(request).pipe(Effect.forkChild);
    const pending = yield* prompt;
    expect(pending).toMatchObject({ threadId, action: request.action, url });
    expect(yield* extension.queued).toBe(0);
    return {
      result,
      allow: { action: "allow", connectionId, requestId: pending.requestId } as const,
    };
  });
  return { channel, extension, client, connectionId, start, expectRejected };
});

it.effect("turns away an extension that speaks another protocol version", () =>
  Effect.gen(function* () {
    const channel = yield* ChromeExtensionChannel.ChromeExtensionChannel;
    const extension = yield* connectExtension(channel);
    yield* extension.send(hello(CHROME_EXTENSION_PROTOCOL_VERSION + 1));

    const closed = yield* extension.next;
    expect(Socket.isCloseEvent(closed) && closed.code).toBe(
      CHROME_EXTENSION_INCOMPATIBLE_CLOSE_CODE,
    );
    expect(yield* currentStatus(channel)).toMatchObject({
      state: "incompatible",
      extensionProtocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION + 1,
    });
  }).pipe(Effect.provide(testLayer)),
);

it.effect("lets a newer extension connection replace the older one", () =>
  Effect.gen(function* () {
    const { channel, extension: first, client, start } = yield* setup;
    const { result, allow } = yield* start(open);
    const stale = yield* connectExtension(channel);
    yield* stale.send(hello(CHROME_EXTENSION_PROTOCOL_VERSION - 1));
    yield* stale.next;
    expect(yield* currentStatus(client)).toMatchObject({
      control: { pending: { requestId: allow.requestId } },
    });
    const second = yield* connectExtension(channel);
    yield* second.send(hello());
    yield* second.next;
    yield* second.send(JSON.stringify({ type: "ping" }));
    expect(yield* Fiber.join(result)).toBe("failed");
    expect(yield* client.control(allow)).toBe(false);
    expect(yield* currentStatus(client)).toMatchObject({ control: { enabled: false } });
    expect(yield* second.queued).toBe(0);

    const closed = yield* first.next;
    expect(Socket.isCloseEvent(closed) && closed.code).toBe(CHROME_EXTENSION_REPLACED_CLOSE_CODE);
    // The replaced socket ending must not mark the newer connection gone.
    yield* Fiber.interrupt(first.fiber);

    expect((yield* currentStatus(channel)).state).toBe("connected");
    yield* Fiber.interrupt(second.fiber);
    expect((yield* currentStatus(channel)).state).toBe("disconnected");
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "requires fresh approval for open and status and limits status to the run's own tab",
  () =>
    Effect.gen(function* () {
      const { extension, client, start, expectRejected } = yield* setup;
      yield* expectRejected(status);
      const opening = yield* start(open);
      expect(yield* client.control(opening.allow)).toBe(true);
      const tab = yield* extension.nextAction;
      expect(tab).toEqual({
        type: "open",
        url,
        tabKey: expect.any(String),
        requestId: opening.allow.requestId,
      });
      expect(yield* client.control(opening.allow)).toBe(false);
      yield* extension.send(
        JSON.stringify({ type: "result", requestId: tab.requestId, outcome: "loading" }),
      );
      expect(yield* Fiber.join(opening.result)).toBe("loading");

      const other = ThreadId.make("thread-2");
      yield* client.sent(other, messageId, runId);
      yield* expectRejected({ ...status, threadId: other });
      const checking = yield* start(status);
      expect(yield* client.control(opening.allow)).toBe(false);
      expect(yield* client.control(checking.allow)).toBe(true);
      const check = yield* extension.nextAction;
      expect(check).toEqual({ ...tab, type: "status", requestId: checking.allow.requestId });
      yield* extension.send(
        JSON.stringify({ type: "result", requestId: tab.requestId, outcome: "failed" }),
      );
      yield* extension.send(
        JSON.stringify({ type: "result", requestId: check.requestId, outcome: "ready" }),
      );
      expect(yield* Fiber.join(checking.result)).toBe("ready");

      const nextRun = RunId.make("run-2");
      yield* client.sent(threadId, messageId, nextRun);
      yield* expectRejected({ ...status, runId: nextRun });
      yield* expectRejected(open);
      expect(yield* extension.queued).toBe(0);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("rejects invalid targets and turns sent from another local socket", () =>
  Effect.gen(function* () {
    const { channel, extension, expectRejected } = yield* setup;
    for (const target of ["file:///private", "https://user@example.test/", "not a URL"]) {
      yield* expectRejected({ ...open, url: target });
    }
    const foreignMessage = MessageId.make("foreign-message");
    yield* channel.localClient().sent(threadId, foreignMessage, runId);
    yield* expectRejected({ ...open, messageId: foreignMessage });
    expect(yield* extension.queued).toBe(0);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("keeps consent private to the initiating socket and consumes a denial", () =>
  Effect.gen(function* () {
    const { channel, extension, client, start } = yield* setup;
    const foreign = channel.localClient();
    const { result, allow } = yield* start(open);
    expect(yield* currentStatus(channel)).not.toHaveProperty("control");
    expect(yield* currentStatus(foreign)).not.toHaveProperty("control");
    expect(yield* foreign.control(allow)).toBe(false);
    expect(yield* client.control({ ...allow, action: "deny" })).toBe(true);
    expect(yield* Fiber.join(result)).toBe("failed");
    expect(yield* client.control(allow)).toBe(false);
    expect(yield* extension.queued).toBe(0);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("disabling control cancels an in-flight action and forgets the turn", () =>
  Effect.gen(function* () {
    const { extension, client, connectionId, start, expectRejected } = yield* setup;
    const { result, allow } = yield* start(open);
    expect(yield* client.control(allow)).toBe(true);
    yield* extension.nextAction;
    expect(yield* client.control({ action: "disable", connectionId })).toBe(true);
    expect(yield* Fiber.join(result)).toBe("failed");
    expect(yield* client.control({ action: "enable", connectionId })).toBe(true);
    yield* expectRejected(open);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("revokes pending consent when the run changes or its local socket disconnects", () =>
  Effect.gen(function* () {
    const { extension, client, start } = yield* setup;
    const first = yield* start(open);
    const nextRun = RunId.make("run-2");
    yield* client.sent(threadId, messageId, nextRun);
    expect(yield* Fiber.join(first.result)).toBe("failed");

    const second = yield* start({ ...open, runId: nextRun });
    expect(yield* client.control(first.allow)).toBe(false);
    yield* client.disconnect;
    expect(yield* Fiber.join(second.result)).toBe("failed");
    expect(yield* client.control(second.allow)).toBe(false);
    expect(yield* extension.queued).toBe(0);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("rechecks the active turn after approval before writing to the extension", () =>
  Effect.gen(function* () {
    const { extension, client, start } = yield* setup;
    let active = true;
    const { result, allow } = yield* start({ ...open, stillActive: Effect.sync(() => active) });
    active = false;
    expect(yield* client.control(allow)).toBe(true);
    expect(yield* Fiber.join(result)).toBe("failed");
    expect(yield* extension.queued).toBe(0);
  }).pipe(Effect.provide(testLayer)),
);
