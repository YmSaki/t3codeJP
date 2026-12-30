import { expect, it } from "@effect/vitest";
import type { DesktopWindowCaptureCommand } from "@t3tools/contracts/desktopWindowCapture";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SessionStore from "../auth/SessionStore.ts";
import * as DesktopWindowCaptureChannel from "./DesktopWindowCaptureChannel.ts";

it.effect.each(["draft_opened", "share_ended", "pipe_closed", "no_response"] as const)(
  "waits for the desktop input outcome through MCP disconnection (%s)",
  (result) =>
    Effect.scoped(
      Effect.gen(function* () {
        const writes = yield* Queue.unbounded<DesktopWindowCaptureCommand>();
        const responses = yield* Queue.unbounded<string, Cause.Done>();
        const disconnected = yield* Deferred.make<void>();
        const channel = yield* DesktopWindowCaptureChannel.makeWithPipe({
          responses: Stream.fromQueue(responses),
          write: (command) => Queue.offer(writes, command).pipe(Effect.asVoid),
        }).pipe(
          Effect.provide(
            Layer.mock(SessionStore.SessionStore)({
              cookieName: "test",
              legacyCookieName: undefined,
              streamChanges: Stream.empty,
            }),
          ),
        );
        const connection = { authSessionId: "oauth", mcpSessionId: "mcp" };
        const input = yield* channel
          .input(connection, { _tag: "openDraft", observationId: "fresh" })
          .pipe(Effect.forkScoped);
        const request = yield* Queue.take(writes);
        expect(request._tag).toBe("input");
        if (request._tag !== "input") return;

        yield* channel
          .endShare(connection)
          .pipe(Effect.andThen(Deferred.succeed(disconnected, undefined)), Effect.forkScoped);
        expect(yield* Queue.take(writes)).toEqual({ _tag: "endShare", connection });
        expect(yield* Deferred.isDone(disconnected)).toBe(false);

        if (result === "pipe_closed" || result === "no_response") {
          if (result === "pipe_closed") yield* Queue.end(responses);
          else yield* TestClock.adjust(17_001);
          expect(yield* Fiber.join(input)).toEqual({ _tag: "input_result_unknown" });
          yield* Deferred.await(disconnected);
          return;
        }
        yield* TestClock.adjust(9_000);
        yield* Queue.offer(
          responses,
          JSON.stringify({ requestId: request.requestId, result: { _tag: result } }),
        );
        expect(yield* Fiber.join(input)).toEqual({ _tag: result });
        yield* Deferred.await(disconnected);
      }),
    ),
);
