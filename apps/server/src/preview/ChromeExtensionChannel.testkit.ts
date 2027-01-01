import { ChromeExtensionAction } from "@t3tools/contracts/chromeExtension";
import { CHROME_EXTENSION_PROTOCOL_VERSION } from "@t3tools/contracts/chromeExtensionProtocol";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import type * as ChromeExtensionChannel from "./ChromeExtensionChannel.ts";
export const hello = (protocolVersion = CHROME_EXTENSION_PROTOCOL_VERSION) =>
  JSON.stringify({
    type: "hello",
    protocolVersion,
    extensionVersion: "0.1.0",
    browser: { name: "Google Chrome", version: "138" },
  });

/** An extension on the other end of a socket: what it sends in, and what the server wrote out. */
export const connectExtension = Effect.fn("test.connectExtension")(function* (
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
  return {
    send: (message: string) => Queue.offer(inbound, message),
    next,
    nextJson,
    nextAction: nextJson.pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(ChromeExtensionAction, { onExcessProperty: "error" }),
      ),
    ),
    queued: Queue.size(outbound),
    fiber,
  };
});
