import * as WindowRendering from "../electron/WindowRendering.ts";
import { expect, it } from "@effect/vitest";
import { DesktopWindowCaptureResponse, type DesktopWindowCaptureResult } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopWindowCapture from "./DesktopWindowCapture.ts";
import { WINDOW_DRAFT_ACTION_CHANNEL } from "../ipc/channels.ts";

vi.mock("electron", () => ({}));

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(DesktopWindowCaptureResponse));

const verifyShareRevocation = (support: "supported" | "unsupported" | "unavailable") =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const dispatched = yield* Queue.unbounded<string>();
      let snapshot: DesktopWindowCaptureResult | undefined;
      const window = {
        id: 4,
        isDestroyed: () => false,
        isVisible: () => true,
        isMinimized: () => false,
        isFocused: () => false,
        getTitle: () => "Fixture",
        getNativeWindowHandle: () => Buffer.from([4, 0, 0, 0]),
        once: () => window,
        webContents: {
          id: 7,
          getBackgroundThrottling: () => true,
          setBackgroundThrottling: vi.fn(),
          send: (channel: string, message: { id: string }) => {
            if (channel === WINDOW_DRAFT_ACTION_CHANNEL) {
              Queue.offerUnsafe(dispatched, message.id);
            }
          },
          getURL: () => "http://localhost/",
        },
      } as unknown as Electron.BrowserWindow;

      const service = yield* DesktopWindowCapture.make(
        Effect.fn("captureFixture")(function* () {
          if (snapshot) return snapshot;
          yield* Deferred.succeed(started, undefined);
          return yield* Effect.never.pipe(
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid)),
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
      const capture = (requestId: string, operation: "capture" | "observe") =>
        service.command(
          JSON.stringify({
            _tag: "capture",
            operation,
            requestId,
            connection,
            clientLabel: "Fixture client",
          }),
        );
      yield* capture("request", "capture");
      if (support !== "supported") {
        const tag = support === "unsupported" ? "capture_unsupported" : "window_unavailable";
        expect((yield* Queue.take(responses)).result).toEqual({ _tag: tag });
        expect(yield* service.list(7)).toEqual([]);
        yield* capture("observe-without-screenshot", "observe");
      }
      const shares = yield* service.list(7);
      const approvalRequired = {
        _tag: "approval_required",
        approvalCode: shares[0]!.approvalCode,
      };
      expect((yield* Queue.take(responses)).result).toEqual(approvalRequired);
      yield* capture("retry", "observe");
      expect((yield* Queue.take(responses)).result).toEqual(approvalRequired);
      expect(window.webContents.setBackgroundThrottling).not.toHaveBeenCalled();
      yield* service.approve(shares[0]!.id, 7);
      yield* capture("elements", "observe");
      yield* Deferred.await(started);
      yield* service.stop(shares[0]!.id, 7);
      yield* Deferred.await(interrupted);
      expect(yield* Queue.take(responses)).toEqual({
        requestId: "elements",
        result: { _tag: "share_ended" },
      });
      expect(yield* service.list(7)).toEqual([]);
      snapshot = {
        _tag: "elements",
        observationId: "fresh",
        truncated: false,
        elements: [],
      };
      yield* capture("next-view", "observe");
      expect((yield* Queue.take(responses)).result._tag).toBe("approval_required");
      const [grant] = yield* service.list(7);
      yield* service.approve(grant!.id, 7);
      yield* capture("fresh-view", "observe");
      expect((yield* Queue.take(responses)).result).toEqual(snapshot);
      const draftInput = (requestId: string, text?: string) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) =>
            service.command(
              JSON.stringify({
                _tag: "input",
                requestId,
                connection,
                action: text
                  ? { _tag: "fillDraft", observationId: "fresh", text }
                  : { _tag: "openDraft", observationId: "fresh" },
                expiresAt: now + 7_000,
              }),
            ),
          ),
        );
      yield* draftInput("request-input");
      expect((yield* Queue.take(responses)).result._tag).toBe("input_approval_required");
      yield* service.approveInput(grant!.id, 7);
      yield* draftInput("queued-draft");
      expect(yield* Queue.take(dispatched)).toBe("queued-draft");
      yield* service.stop(grant!.id, 7);
      expect(yield* service.claimDraftAction("queued-draft", 7)).toBeUndefined();
      expect(yield* Queue.take(responses)).toEqual({
        requestId: "queued-draft",
        result: { _tag: "share_ended" },
      });

      yield* capture("new-approval", "observe");
      expect((yield* Queue.take(responses)).result._tag).toBe("approval_required");
      const [nextGrant] = yield* service.list(7);
      yield* service.approve(nextGrant!.id, 7);
      yield* capture("new-view", "observe");
      expect((yield* Queue.take(responses)).result).toEqual(snapshot);
      yield* draftInput("request-next-input");
      expect((yield* Queue.take(responses)).result._tag).toBe("input_approval_required");
      yield* service.approveInput(nextGrant!.id, 7);
      yield* draftInput("expired-before-claim");
      expect(yield* Queue.take(dispatched)).toBe("expired-before-claim");
      yield* TestClock.adjust(7_000);
      expect(yield* service.claimDraftAction("expired-before-claim", 7)).toBeUndefined();
      expect((yield* Queue.take(responses)).result._tag).toBe("window_unavailable");

      yield* draftInput("missing-reply");
      expect(yield* Queue.take(dispatched)).toBe("missing-reply");
      expect(yield* service.claimDraftAction("missing-reply", 7)).toBeDefined();
      yield* TestClock.adjust(17_001);
      expect((yield* Queue.take(responses)).result._tag).toBe("input_result_unknown");
      yield* capture("after-missing-reply", "observe");
      expect((yield* Queue.take(responses)).result).toEqual(snapshot);

      for (const [id, text, expected] of [
        ["open", undefined, "draft_opened"],
        ["fill", "hello", "draft_filled"],
        ["rejected", "again", "draft_unavailable"],
      ] as const) {
        yield* draftInput(id, text);
        expect(yield* Queue.take(dispatched)).toBe(id);
        expect(window.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
        expect(yield* service.claimDraftAction(id, 7)).toBeDefined();
        yield* service.finishDraftAction(
          id === "rejected" ? { id } : { id, draftId: "new-draft" },
          7,
        );
        expect((yield* Queue.take(responses)).result._tag).toBe(expected);
        expect(window.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
        yield* capture("after-" + id, "observe");
        expect((yield* Queue.take(responses)).result).toEqual(snapshot);
      }

      yield* draftInput("committed-draft");
      expect(yield* Queue.take(dispatched)).toBe("committed-draft");
      expect(yield* service.claimDraftAction("committed-draft", 7)).toBe(31_001);
      yield* TestClock.adjust(9_000);
      expect(window.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
      yield* service.stop(nextGrant!.id, 7);
      expect(window.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
      yield* service.finishDraftAction({ id: "committed-draft", draftId: "new-draft" }, 7);
      expect(yield* Queue.take(responses)).toEqual({
        requestId: "committed-draft",
        result: { _tag: "draft_opened" },
      });
      expect(yield* service.list(7)).toEqual([]);
    }),
  ).pipe(Effect.provide(Path.layer));

it.effect.each(["supported", "unsupported", "unavailable"] as const)(
  "revokes observations and queued draft actions independent of screenshot support (%s)",
  verifyShareRevocation,
);
