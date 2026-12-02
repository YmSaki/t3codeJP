import * as WindowRendering from "../electron/WindowRendering.ts";
import { expect, it } from "@effect/vitest";
import { DesktopWindowCaptureResponse } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopWindowCapture from "./DesktopWindowCapture.ts";

vi.mock("electron", () => ({}));

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(DesktopWindowCaptureResponse));

it.effect.each(["supported", "unsupported", "unavailable"] as const)(
  "validates capture support before creating a share (%s)",
  (support) =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        const window = {
          id: 4,
          isDestroyed: () => false,
          isVisible: () => true,
          isMinimized: () => false,
          getTitle: () => "Fixture",
          getNativeWindowHandle: () => Buffer.from([4, 0, 0, 0]),
          once: () => window,
          webContents: {
            id: 7,
            send: vi.fn(),
            getBackgroundThrottling: () => true,
            setBackgroundThrottling: vi.fn(),
          },
        } as unknown as Electron.BrowserWindow;

        const service = yield* DesktopWindowCapture.make(
          Effect.fn("captureFixture")(function* () {
            yield* Deferred.succeed(started, undefined);
            return yield* Effect.never.pipe(
              Effect.onInterrupt(() =>
                Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid),
              ),
            );
          }),
          () => Effect.succeed(support),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              WindowRendering.layer,
              DesktopEnvironment.layer({
                dirname: "/fixture/app",
                homeDirectory: "/fixture",
                platform: "win32",
                processArch: "x64",
                appVersion: "1.2.3",
                appPath: "/fixture/app",
                isPackaged: true,
                resourcesPath: "/fixture/resources",
                runningUnderArm64Translation: false,
              }).pipe(Layer.provide(DesktopConfig.layerTest({}))),
              FileSystem.layerNoop({ exists: () => Effect.succeed(true) }),
              Layer.mock(ElectronWindow.ElectronWindow)({
                main: Effect.succeedSome(window),
              }),
            ),
          ),
        );
        const responses = yield* Queue.unbounded<DesktopWindowCaptureResponse>();
        yield* service.responses.pipe(
          Stream.runForEach((data) =>
            decode(Buffer.from(data).toString()).pipe(
              Effect.flatMap((response) => Queue.offer(responses, response)),
              Effect.asVoid,
            ),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
        const connection = { authSessionId: "oauth", mcpSessionId: "session" };
        const capture = (requestId: string) =>
          service.command(
            JSON.stringify({
              _tag: "capture",
              requestId,
              connection,
              clientLabel: "Fixture client",
            }),
          );
        yield* capture("request");
        const shares = yield* service.list(7);
        if (support !== "supported") {
          const tag = support === "unsupported" ? "capture_unsupported" : "window_unavailable";
          expect((yield* Queue.take(responses)).result).toEqual({ _tag: tag });
          expect(shares).toEqual([]);
          expect(yield* Deferred.isDone(started)).toBe(false);
          expect(window.webContents.send).not.toHaveBeenCalled();
          return;
        }
        const approvalRequired = {
          _tag: "approval_required",
          approvalCode: shares[0]!.approvalCode,
        };
        expect((yield* Queue.take(responses)).result).toEqual(approvalRequired);
        yield* capture("retry");
        expect((yield* Queue.take(responses)).result).toEqual(approvalRequired);
        expect(window.webContents.setBackgroundThrottling).not.toHaveBeenCalled();
        yield* service.approve(shares[0]!.id, 7);
        yield* capture("image");
        yield* Deferred.await(started);
        expect(window.webContents.setBackgroundThrottling).toHaveBeenCalledWith(false);
        yield* service.stop(shares[0]!.id, 7);
        yield* Deferred.await(interrupted);
        expect(yield* Queue.take(responses)).toEqual({
          requestId: "image",
          result: { _tag: "share_ended" },
        });
        expect(window.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
        expect(yield* service.list(7)).toEqual([]);
      }),
    ).pipe(Effect.provide(Path.layer)),
);
