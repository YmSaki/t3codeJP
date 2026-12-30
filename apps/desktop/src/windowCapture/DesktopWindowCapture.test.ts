import * as WindowRendering from "../electron/WindowRendering.ts";
import { expect, it } from "@effect/vitest";
import {
  DesktopWindowCaptureResponse,
  type DesktopWindowInputAction,
  type DesktopWindowCaptureResult,
  type WindowPixelBounds,
} from "@t3tools/contracts/desktopWindowCapture";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
import { WINDOW_INPUT_ACTION_CHANNEL } from "../ipc/channels.ts";

vi.mock("electron", () => ({
  screen: { dipToScreenRect: (_window: unknown, rect: Electron.Rectangle) => rect },
}));

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(DesktopWindowCaptureResponse));

const verifyShareRevocation = (support: "supported" | "unsupported" | "unavailable") =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const dispatched = yield* Queue.unbounded<string>();
      let snapshot: Extract<DesktopWindowCaptureResult, { _tag: "elements" }> | undefined;
      const bounds = { left: -50, top: 100, right: 750, bottom: 700 };
      let contentX = bounds.left;
      let onClose: (() => void) | undefined;
      const closeButton = {
        name: "Close",
        role: "button",
        ref: "fresh:1",
        enabled: true,
        focused: false,
        paletteCloseBounds: { left: -16, top: 170, right: 24, bottom: 200 },
      } as const;
      const otherButton = {
        name: "Other",
        role: "button",
        ref: "fresh:0",
        enabled: true,
        focused: false,
      } as const;
      let image: Extract<DesktopWindowCaptureResult, { _tag: "image" }> & {
        bounds: WindowPixelBounds;
      } = { _tag: "image", imageId: "first-image", png: "first", bounds };
      let proofSnapshot:
        | (NonNullable<typeof snapshot> & {
            elements: ReadonlyArray<
              NonNullable<typeof snapshot>["elements"][number] & {
                readonly paletteCloseBounds?: WindowPixelBounds;
              }
            >;
          })
        | undefined;
      const window = {
        id: 4,
        isDestroyed: () => false,
        isVisible: () => true,
        isMinimized: () => false,
        isFocused: () => false,
        getTitle: () => "Fixture",
        getContentBounds: () => ({ x: contentX, y: bounds.top, width: 800, height: 600 }),
        getNativeWindowHandle: () => Buffer.from([4, 0, 0, 0]),
        once: (_event: "closed", listener: () => void) => {
          onClose = listener;
          return window;
        },
        webContents: {
          id: 7,
          getBackgroundThrottling: () => true,
          setBackgroundThrottling: vi.fn(),
          send: (channel: string, message: { id: string }) => {
            if (channel === WINDOW_INPUT_ACTION_CHANNEL) {
              Queue.offerUnsafe(dispatched, message.id);
            }
          },
          getURL: () => "http://localhost/",
        },
      } as unknown as Electron.BrowserWindow;
      let currentWindow = window;

      const service = yield* DesktopWindowCapture.make(
        Effect.fn("captureFixture")(function* (_helper, _hwnd, operation) {
          if (operation === "capture") return image;
          if (proofSnapshot) return proofSnapshot;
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
              main: Effect.sync(() => Option.some(currentWindow)),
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
      const input = (requestId: string, action: DesktopWindowInputAction) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) =>
            service.command(
              JSON.stringify({
                _tag: "input",
                requestId,
                connection,
                action,
                expiresAt: now + 7_000,
              }),
            ),
          ),
        );
      const draft = { _tag: "openDraft", observationId: "fresh" } as const;
      yield* input("request-input", draft);
      expect((yield* Queue.take(responses)).result._tag).toBe("input_approval_required");
      yield* service.approveInput(grant!.id, 7);
      const scroll = {
        _tag: "scroll",
        observationId: "fresh",
        direction: "down",
        pixels: 50,
      } as const;
      yield* input("queued-scroll", scroll);
      expect(yield* Queue.take(dispatched)).toBe("queued-scroll");
      yield* service.stop(grant!.id, 7);
      expect(yield* service.claimInputAction("queued-scroll", 7)).toBeUndefined();
      expect(yield* Queue.take(responses)).toEqual({
        requestId: "queued-scroll",
        result: { _tag: "share_ended" },
      });

      yield* capture("new-approval", "observe");
      expect((yield* Queue.take(responses)).result._tag).toBe("approval_required");
      const [nextGrant] = yield* service.list(7);
      yield* service.approve(nextGrant!.id, 7);
      yield* capture("new-view", "observe");
      expect((yield* Queue.take(responses)).result).toEqual(snapshot);
      yield* input("request-next-input", draft);
      expect((yield* Queue.take(responses)).result._tag).toBe("input_approval_required");
      yield* service.approveInput(nextGrant!.id, 7);
      yield* input("expired-before-claim", draft);
      expect(yield* Queue.take(dispatched)).toBe("expired-before-claim");
      yield* TestClock.adjust(7_000);
      expect(yield* service.claimInputAction("expired-before-claim", 7)).toBeUndefined();
      expect((yield* Queue.take(responses)).result._tag).toBe("window_unavailable");

      yield* input("missing-reply", scroll);
      expect(yield* Queue.take(dispatched)).toBe("missing-reply");
      expect(yield* service.claimInputAction("missing-reply", 7)).toBeDefined();
      yield* TestClock.adjust(17_001);
      expect((yield* Queue.take(responses)).result._tag).toBe("input_result_unknown");
      yield* capture("after-missing-reply", "observe");
      expect((yield* Queue.take(responses)).result).toEqual(snapshot);

      for (const [id, text, expected] of [
        ["open", undefined, "draft_opened"],
        ["fill", "hello", "draft_filled"],
        ["rejected", "again", "draft_unavailable"],
      ] as const) {
        yield* input(id, text ? { _tag: "fillDraft", observationId: "fresh", text } : draft);
        expect(yield* Queue.take(dispatched)).toBe(id);
        expect(window.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
        expect(yield* service.claimInputAction(id, 7)).toBeDefined();
        yield* service.finishInputAction(
          id === "rejected" ? { id } : { id, draftId: "new-draft" },
          7,
        );
        expect((yield* Queue.take(responses)).result._tag).toBe(expected);
        expect(window.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
        yield* capture("after-" + id, "observe");
        expect((yield* Queue.take(responses)).result).toEqual(snapshot);
      }

      yield* input("committed-draft", draft);
      expect(yield* Queue.take(dispatched)).toBe("committed-draft");
      expect(yield* service.claimInputAction("committed-draft", 7)).toBe(31_001);
      yield* TestClock.adjust(9_000);
      expect(window.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
      yield* service.stop(nextGrant!.id, 7);
      expect(window.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
      yield* service.finishInputAction({ id: "committed-draft", draftId: "new-draft" }, 7);
      expect(yield* Queue.take(responses)).toEqual({
        requestId: "committed-draft",
        result: { _tag: "draft_opened" },
      });
      expect(yield* service.list(7)).toEqual([]);

      yield* capture("controls-view", "observe");
      expect((yield* Queue.take(responses)).result._tag).toBe("approval_required");
      const [controlsGrant] = yield* service.list(7);
      yield* service.approve(controlsGrant!.id, 7);
      proofSnapshot = { ...snapshot, elements: [otherButton, closeButton] };
      yield* capture("elements-for-controls", "observe");
      expect((yield* Queue.take(responses)).result).toEqual({
        ...snapshot,
        elements: [
          { name: "Other", role: "button", ref: "fresh:0", enabled: true, focused: false },
          { name: "Close", role: "button", ref: "fresh:1", enabled: true, focused: false },
        ],
      });
      const clickElement = {
        _tag: "clickElement",
        observationId: "fresh",
        ref: otherButton.ref,
      } as const;
      yield* input("request-control", clickElement);
      expect((yield* Queue.take(responses)).result._tag).toBe("input_approval_required");
      yield* service.approveInput(controlsGrant!.id, 7);
      yield* input("unsupported-element", clickElement);
      expect((yield* Queue.take(responses)).result._tag).toBe("control_unavailable");

      if (support !== "supported") {
        yield* input("coordinate-without-capture", {
          _tag: "clickPixel",
          imageId: "unknown",
          x: 0,
          y: 0,
        });
        const tag = support === "unsupported" ? "capture_unsupported" : "window_unavailable";
        expect((yield* Queue.take(responses)).result).toEqual({ _tag: tag });
        yield* input("open-palette-without-capture", {
          _tag: "key",
          observationId: "fresh",
          key: "Ctrl+K",
        });
        expect(yield* Queue.take(dispatched)).toBe("open-palette-without-capture");
        expect(yield* service.claimInputAction("open-palette-without-capture", 7)).toBe(40_001);
        yield* service.command(JSON.stringify({ _tag: "endShare", connection }));
        yield* service.finishInputAction(
          {
            id: "open-palette-without-capture",
            controlApplied: true,
          },
          7,
        );
        expect((yield* Queue.take(responses)).result._tag).toBe("control_applied");
        return;
      }

      yield* capture("old-screenshot", "capture");
      expect((yield* Queue.take(responses)).result).toEqual({
        _tag: "image",
        imageId: "first-image",
        png: "first",
      });
      image = { ...image, imageId: "second-image" };
      yield* capture("current-screenshot", "capture");
      expect((yield* Queue.take(responses)).result._tag).toBe("image");
      const click = { _tag: "clickPixel", imageId: "first-image", x: 50, y: 80 } as const;
      yield* input("stale-click", click);
      expect((yield* Queue.take(responses)).result._tag).toBe("image_stale");

      const latestClick = { ...click, imageId: "second-image" } as const;
      image = { ...image, png: "changed" };
      yield* input("changed-pixels", latestClick);
      expect((yield* Queue.take(responses)).result._tag).toBe("image_stale");
      image = { ...image, png: "first" };
      yield* input("right-edge-exclusive", { ...latestClick, x: 74 });
      expect((yield* Queue.take(responses)).result._tag).toBe("control_unavailable");
      yield* input("window-moved-after-dispatch", latestClick);
      expect(yield* Queue.take(dispatched)).toBe("window-moved-after-dispatch");
      contentX += 100;
      expect(yield* service.claimInputAction("window-moved-after-dispatch", 7)).toBeUndefined();
      yield* service.finishInputAction(
        { id: "window-moved-after-dispatch", controlApplied: false },
        7,
      );
      expect((yield* Queue.take(responses)).result._tag).toBe("image_stale");
      contentX = bounds.left;
      yield* input("close-palette", latestClick);
      expect(yield* Queue.take(dispatched)).toBe("close-palette");
      expect(yield* service.claimInputAction("close-palette", 99)).toBeUndefined();
      expect(yield* service.claimInputAction("close-palette", 7)).toBe(40_001);
      yield* TestClock.adjust(9_000);
      yield* service.finishInputAction({ id: "close-palette", controlApplied: true }, 7);
      expect((yield* Queue.take(responses)).result._tag).toBe("control_applied");

      yield* input("replayed-click", latestClick);
      expect((yield* Queue.take(responses)).result._tag).toBe("image_stale");
      yield* input("previous-observation", { ...clickElement, ref: closeButton.ref });
      expect((yield* Queue.take(responses)).result._tag).toBe("observation_stale");

      yield* capture("observe-before-close", "observe");
      expect((yield* Queue.take(responses)).result._tag).toBe("elements");
      yield* input("queued-before-close", draft);
      expect(yield* Queue.take(dispatched)).toBe("queued-before-close");
      expect(onClose).toBeDefined();
      currentWindow = { ...window, id: window.id + 1 } as Electron.BrowserWindow;
      onClose?.();
      expect(yield* service.claimInputAction("queued-before-close", 7)).toBeUndefined();
      expect(yield* Queue.take(responses)).toEqual({
        requestId: "queued-before-close",
        result: { _tag: "share_ended" },
      });
      yield* input("previous-window", draft);
      expect((yield* Queue.take(responses)).result._tag).toBe("share_ended");
      yield* capture("observe-replacement-window", "observe");
      expect((yield* Queue.take(responses)).result._tag).toBe("approval_required");
    }),
  ).pipe(Effect.provide(Path.layer));

it.effect.each(["supported", "unsupported", "unavailable"] as const)(
  "revokes observations and queued draft actions independent of screenshot support (%s)",
  verifyShareRevocation,
);
