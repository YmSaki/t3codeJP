import { expect, it } from "@effect/vitest";
import {
  CHROME_EXTENSION_INCOMPATIBLE_CLOSE_CODE,
  CHROME_EXTENSION_PROTOCOL_VERSION,
  CHROME_EXTENSION_REPLACED_CLOSE_CODE,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";

import * as ChromeExtensionChannel from "./ChromeExtensionChannel.ts";

const hello = (protocolVersion = CHROME_EXTENSION_PROTOCOL_VERSION) =>
  JSON.stringify({
    type: "hello",
    protocolVersion,
    extensionVersion: "0.1.0",
    browser: { name: "Google Chrome", version: "138" },
  });

/** An extension on the other end of a socket: what it sends in, and what the server wrote out. */
const connectExtension = Effect.fn("test.connectExtension")(function* (
  channel: ChromeExtensionChannel.ChromeExtensionChannel["Service"],
) {
  const inbound = yield* Queue.unbounded<string>();
  const outbound = yield* Queue.unbounded<string | Socket.CloseEvent>();
  const socket = Socket.make({
    reader: Effect.succeed({
      pull: Queue.take(inbound).pipe(Effect.map((message) => [message] as const)),
      upgrade: () => Effect.void,
    }),
    writer: Effect.succeed({
      write: (chunk) =>
        Queue.offer(
          outbound,
          typeof chunk === "string" || Socket.isCloseEvent(chunk) ? chunk : "",
        ).pipe(Effect.asVoid),
      writeAll: () => Effect.void,
    }),
  });
  const fiber = yield* channel.serve(socket).pipe(Effect.scoped, Effect.forkChild);
  const next = Queue.take(outbound);
  const nextJson = next.pipe(Effect.map((message) => JSON.parse(String(message))));
  return { send: (message: string) => Queue.offer(inbound, message), next, nextJson, fiber };
});

const currentStatus = (channel: ChromeExtensionChannel.ChromeExtensionChannel["Service"]) =>
  channel.status.pipe(Stream.runHead, Effect.map(Option.getOrThrow));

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
    expect(yield* channel.isConnected).toBe(false);
  }).pipe(Effect.provide(ChromeExtensionChannel.layer)),
);

it.effect("answers requests over the socket and fails them when the extension goes away", () =>
  Effect.gen(function* () {
    const channel = yield* ChromeExtensionChannel.ChromeExtensionChannel;
    const extension = yield* connectExtension(channel);
    yield* extension.send(hello());
    expect(yield* extension.nextJson).toMatchObject({
      type: "welcome",
      protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
    });
    expect(yield* currentStatus(channel)).toMatchObject({
      state: "connected",
      browser: { name: "Google Chrome" },
    });

    const opened = yield* channel.openTab("https://example.com/").pipe(Effect.forkChild);
    const request = yield* extension.nextJson;
    expect(request).toMatchObject({
      type: "request",
      request: { type: "openTab", url: "https://example.com/" },
    });
    yield* extension.send(
      JSON.stringify({ type: "result", id: request.request.id, result: { tabId: 7 } }),
    );
    expect(yield* Fiber.join(opened)).toBe(7);

    const refused = yield* channel.openTab("https://example.com/").pipe(Effect.forkChild);
    const second = yield* extension.nextJson;
    yield* extension.send(
      JSON.stringify({ type: "result", id: second.request.id, error: "No window." }),
    );
    expect(yield* Fiber.join(refused).pipe(Effect.flip)).toMatchObject({ message: "No window." });

    const abandoned = yield* channel.openTab("https://example.com/").pipe(Effect.forkChild);
    yield* extension.nextJson;
    yield* Fiber.interrupt(extension.fiber);
    const exit = yield* Fiber.await(abandoned);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(yield* currentStatus(channel)).toEqual({ state: "disconnected" });
    expect(yield* channel.isConnected).toBe(false);
  }).pipe(Effect.provide(ChromeExtensionChannel.layer)),
);

it.effect("lets a newer extension connection replace the older one", () =>
  Effect.gen(function* () {
    const channel = yield* ChromeExtensionChannel.ChromeExtensionChannel;
    const first = yield* connectExtension(channel);
    yield* first.send(hello());
    yield* first.next;
    const second = yield* connectExtension(channel);
    yield* second.send(hello());
    yield* second.next;

    const closed = yield* first.next;
    expect(Socket.isCloseEvent(closed) && closed.code).toBe(CHROME_EXTENSION_REPLACED_CLOSE_CODE);
    // The replaced socket ending must not mark the newer connection gone.
    yield* Fiber.interrupt(first.fiber);
    expect(yield* channel.isConnected).toBe(true);
    expect((yield* currentStatus(channel)).state).toBe("connected");
  }).pipe(Effect.provide(ChromeExtensionChannel.layer)),
);
