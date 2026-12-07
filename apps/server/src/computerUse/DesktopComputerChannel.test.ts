import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeStream from "@effect/platform-node/NodeStream";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { writeAllToFileDescriptor } from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as DesktopComputerChannel from "./DesktopComputerChannel.ts";

vi.mock("@effect/platform-node/NodeStream", () => ({ fromReadable: vi.fn() }));
vi.mock("../resourceTelemetry/DesktopTelemetryReceiver.ts", () => ({
  writeAllToFileDescriptor: vi.fn(),
}));
vi.mock("node:net", () => ({
  Socket: class {
    destroy() {}
  },
}));

const withChannel = <A, E>(
  body: (input: {
    readonly channel: DesktopComputerChannel.DesktopComputerChannel["Service"];
    readonly send: (event: object) => Effect.Effect<boolean>;
    readonly commands: Queue.Queue<Record<string, unknown>>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    const commands = yield* Queue.unbounded<Record<string, unknown>>();
    vi.mocked(NodeStream.fromReadable).mockReturnValue(Stream.fromQueue(input));
    vi.mocked(writeAllToFileDescriptor).mockImplementation((_fd, buffer) =>
      Queue.offer(commands, JSON.parse(buffer.toString("utf8"))).pipe(Effect.asVoid),
    );
    const config = yield* ServerConfig.ServerConfig;
    return yield* Effect.gen(function* () {
      const channel = yield* DesktopComputerChannel.DesktopComputerChannel;
      const send = (event: object) =>
        Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));
      return yield* body({ channel, send, commands });
    }).pipe(
      Effect.provide(
        DesktopComputerChannel.layer.pipe(
          Layer.provide(
            ServerConfig.layer({ ...config, desktopComputerFd: 41, desktopComputerControlFd: 42 }),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "desktop-computer-channel-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  );

const enable = (
  channel: DesktopComputerChannel.DesktopComputerChannel["Service"],
  send: (event: object) => Effect.Effect<boolean>,
) =>
  Effect.gen(function* () {
    const seen = yield* Deferred.make<void>();
    yield* channel.changes.pipe(
      Stream.take(1),
      Stream.runForEach(() => Deferred.succeed(seen, undefined)),
      Effect.forkChild({ startImmediately: true }),
    );
    yield* send({ type: "state", enabled: true });
    yield* Deferred.await(seen);
  });

it.effect("refuses calls without asking the desktop while Computer Use is off", () =>
  withChannel(({ channel, commands }) =>
    Effect.gen(function* () {
      expect(channel.enabled()).toBe(false);
      const result = yield* channel.call({ threadId: "t", tool: "click", arguments: {} });
      expect(result.isError).toBe(true);
      expect(yield* Queue.size(commands)).toBe(0);
    }),
  ),
);

it.effect("relays a call and returns the desktop's result for it", () =>
  withChannel(({ channel, send, commands }) =>
    Effect.gen(function* () {
      yield* enable(channel, send);
      expect(channel.enabled()).toBe(true);
      const call = yield* channel
        .call({ threadId: "thread-1", tool: "list_windows", arguments: { pid: 4 } })
        .pipe(Effect.forkChild);
      const command = yield* Queue.take(commands);
      expect(command).toMatchObject({
        type: "call",
        threadId: "thread-1",
        tool: "list_windows",
        arguments: { pid: 4 },
      });
      yield* send({
        type: "result",
        id: command.id,
        result: { isError: false, content: [{ type: "text", text: "ok" }] },
      });
      expect(yield* Fiber.join(call)).toEqual({
        isError: false,
        content: [{ type: "text", text: "ok" }],
      });
    }),
  ),
);

it.effect("tells the desktop to stop a call the agent abandoned", () =>
  withChannel(({ channel, send, commands }) =>
    Effect.gen(function* () {
      yield* enable(channel, send);
      const call = yield* channel
        .call({ threadId: "thread-1", tool: "click", arguments: {} })
        .pipe(Effect.forkChild);
      const command = yield* Queue.take(commands);
      yield* Fiber.interrupt(call);
      expect(yield* Queue.take(commands)).toEqual({ type: "cancel", id: command.id });
    }),
  ),
);
