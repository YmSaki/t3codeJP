// oxlint-disable effecttsgo/node-builtin-import -- Capture is executed in the packaged native helper.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import {
  DesktopWindowCaptureCommand,
  MAX_WINDOW_CAPTURE_PNG_BYTES,
  WINDOW_INPUT_RESULT_GRACE_MS,
  WindowElementList,
  WINDOW_PALETTE_CLOSE_ID,
  type DesktopWindowCaptureResponse,
  type DesktopWindowCaptureResult,
  type DesktopWindowInputReply,
  type DesktopWindowInputAction,
  type DesktopWindowInputRequest,
  type WindowPixelBounds,
  type DesktopWindowShare,
  type WindowObservationKind,
} from "@t3tools/contracts/desktopWindowCapture";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { BrowserWindow } from "electron";

import * as WindowRendering from "../electron/WindowRendering.ts";
import bundle from "../../../../native/window-capture/bundle.json" with { type: "json" };
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { WINDOW_CAPTURE_CHANGED_CHANNEL, WINDOW_INPUT_ACTION_CHANNEL } from "../ipc/channels.ts";
import {
  approveWindowShare,
  approveWindowInput,
  canReleaseWindowObservation,
  liveWindowShares,
  requestWindowShare,
  requestWindowInput,
  sameConnection,
  type WindowShares,
} from "./WindowSharing.core.ts";

const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const decodeCommand = Schema.decodeUnknownOption(
  Schema.fromJsonString(DesktopWindowCaptureCommand),
);
const decodeElements = Schema.decodeUnknownOption(Schema.fromJsonString(WindowElementList));
type Image = Extract<DesktopWindowCaptureResult, { _tag: "image" }>;
type Elements = Omit<Extract<DesktopWindowCaptureResult, { _tag: "elements" }>, "elements"> & {
  readonly elements: ReadonlyArray<
    (typeof WindowElementList.Type.elements)[number] & { readonly ref: string }
  >;
};
type ObservedImage = Image & { readonly bounds?: WindowPixelBounds };
type NativeObservation = ObservedImage | Elements | { readonly _tag: "window_unavailable" };
type InputOutcome = Exclude<DesktopWindowCaptureResult, { _tag: "image" | "elements" }>;

const unavailable = { _tag: "window_unavailable" } as const;
const shareEnded = { _tag: "share_ended" } as const;

function samePixelBounds(a: WindowPixelBounds, b: WindowPixelBounds): boolean {
  return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
}

export class DesktopWindowCapture extends Context.Service<
  DesktopWindowCapture,
  {
    readonly available: boolean;
    readonly responses: Stream.Stream<Uint8Array>;
    readonly command: (line: string) => Effect.Effect<void>;
    readonly reset: Effect.Effect<void>;
    readonly list: (senderId: number) => Effect.Effect<ReadonlyArray<DesktopWindowShare>>;
    readonly approve: (id: string, senderId: number) => Effect.Effect<void>;
    readonly stop: (id: string, senderId: number) => Effect.Effect<void>;
    readonly approveInput: (id: string, senderId: number) => Effect.Effect<void>;
    readonly claimInputAction: (id: string, senderId: number) => Effect.Effect<number | undefined>;
    readonly finishInputAction: (
      reply: DesktopWindowInputReply,
      senderId: number,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/windowCapture/DesktopWindowCapture") {}

type CaptureSupport = "supported" | "unsupported" | "unavailable";

const probeCaptureSupport = Effect.fn("DesktopWindowCapture.probeCaptureSupport")(
  (helperPath: string) =>
    Effect.callback<CaptureSupport>((resume, signal) => {
      NodeChildProcess.execFile(
        helperPath,
        ["--check-support"],
        { windowsHide: true, timeout: 2_000, maxBuffer: 1024, signal },
        (error, output) => {
          const status = output?.trim();
          resume(
            Effect.succeed(
              !error && (status === "supported" || status === "unsupported")
                ? status
                : "unavailable",
            ),
          );
        },
      );
    }),
);

const captureWithHelper = Effect.fn("DesktopWindowCapture.captureWithHelper")(
  (helperPath: string, hwnd: string, operation: WindowObservationKind) =>
    Effect.callback<NativeObservation>((resume, signal) => {
      NodeChildProcess.execFile(
        helperPath,
        [
          hwnd,
          String(process.pid),
          ...(operation === "observe" ? ["--elements", WINDOW_PALETTE_CLOSE_ID] : []),
        ],
        {
          windowsHide: true,
          timeout: 5_000,
          maxBuffer: operation === "observe" ? 512 * 1024 : MAX_WINDOW_CAPTURE_PNG_BYTES + 16,
          encoding: "buffer",
          signal,
        },
        (error, output) => {
          if (error) return resume(Effect.succeed(unavailable));
          if (operation === "observe") {
            return resume(
              Effect.succeed(
                Option.match(decodeElements(output.toString("utf8")), {
                  onNone: () => unavailable,
                  onSome: (snapshot) => {
                    const observationId = NodeCrypto.randomUUID();
                    return {
                      _tag: "elements",
                      observationId,
                      truncated: snapshot.truncated,
                      elements: snapshot.elements.map((element, index) => ({
                        ...element,
                        ref: `${observationId}:${index}`,
                      })),
                    };
                  },
                }),
              ),
            );
          }
          const png = output.subarray(16);
          if (png.length < 24 || !png.subarray(0, pngHeader.length).equals(pngHeader)) {
            return resume(Effect.succeed(unavailable));
          }
          const bounds = {
            left: output.readInt32LE(0),
            top: output.readInt32LE(4),
            right: output.readInt32LE(8),
            bottom: output.readInt32LE(12),
          };
          const width = png.readUInt32BE(16);
          const height = png.readUInt32BE(20);
          const hasBounds =
            width > 0 &&
            height > 0 &&
            width === bounds.right - bounds.left &&
            height === bounds.bottom - bounds.top;
          resume(
            Effect.succeed({
              _tag: "image",
              imageId: NodeCrypto.randomUUID(),
              png: png.toString("base64"),
              ...(hasBounds ? { bounds } : {}),
            }),
          );
        },
      );
    }),
);

export const make = Effect.fn("DesktopWindowCapture.make")(function* (
  captureNative: (
    helperPath: string,
    hwnd: string,
    operation: WindowObservationKind,
  ) => Effect.Effect<NativeObservation> = captureWithHelper,
  probeNative: (helperPath: string) => Effect.Effect<CaptureSupport> = probeCaptureSupport,
) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const rendering = yield* WindowRendering.WindowRendering;
  const fs = yield* FileSystem.FileSystem;
  const scope = yield* Scope.Scope;
  const run = Effect.runForkWith(yield* Effect.context<never>());
  const helperPath = environment.path.join(
    environment.resourcesPath,
    bundle.directory,
    bundle.executable,
  );
  const available =
    environment.platform === "win32" &&
    (yield* fs.exists(helperPath).pipe(Effect.orElseSucceed(() => false)));
  const support = available ? yield* probeNative(helperPath) : "unavailable";
  const replies = yield* PubSub.unbounded<DesktopWindowCaptureResponse>();
  const deadlineChanges = yield* PubSub.sliding<number>(1);
  let shares: WindowShares = [];
  const observedWindows = new Set<number>();
  const captures = new Map<
    string,
    {
      readonly grant: WindowShares[number];
      readonly canceled: Deferred.Deferred<void>;
      readonly releaseRendering: () => void;
    }
  >();
  const latest = new Map<string, { snapshot: Elements; location: string }>();
  const latestImage = new Map<
    string,
    {
      imageId: string;
      location: string;
      signature: string;
    }
  >();
  const imageSignature = (image: ObservedImage) =>
    NodeCrypto.createHash("sha256")
      .update(JSON.stringify(image.bounds) ?? "")
      .update(image.png)
      .digest("hex");
  const openedDrafts = new Map<string, string>();
  const inputActions = new Map<
    string,
    {
      readonly grant: WindowShares[number];
      readonly reference: { readonly observationId: string } | { readonly imageId: string };
      readonly location: string;
      readonly expiresAt: number;
      readonly completion: Deferred.Deferred<DesktopWindowInputReply>;
      readonly pixelContentBounds?: WindowPixelBounds;
      claimed: boolean;
    }
  >();

  const listFor = (windowId: number, now: number) =>
    liveWindowShares(shares, now)
      .filter((share) => share.windowId === windowId)
      .map(({ id, approvalCode, clientLabel, windowTitle, status, input, expiresAt }) => ({
        id,
        approvalCode,
        clientLabel,
        windowTitle,
        status,
        input,
        expiresAt,
      }));

  const writeShares = Effect.fn("DesktopWindowCapture.writeShares")(function* (
    next: WindowShares,
    now: number,
  ) {
    if (next.length === shares.length && next.every((share, index) => shares[index] === share)) {
      return;
    }
    shares = next;
    for (const id of latest.keys()) {
      if (!next.some((share) => share.id === id)) latest.delete(id);
    }
    for (const id of latestImage.keys()) {
      if (!next.some((share) => share.id === id)) latestImage.delete(id);
    }
    for (const id of openedDrafts.keys()) {
      if (!next.some((share) => share.id === id)) openedDrafts.delete(id);
    }
    const revoked = [...captures].filter(
      ([, capture]) => !canReleaseWindowObservation(next, capture.grant, now),
    );
    for (const [id, capture] of revoked) {
      capture.releaseRendering();
      if (!inputActions.get(id)?.claimed) yield* Deferred.succeed(capture.canceled, undefined);
    }
    const main = yield* electronWindow.main;
    if (Option.isSome(main) && !main.value.isDestroyed()) {
      main.value.webContents.send(WINDOW_CAPTURE_CHANGED_CHANNEL, listFor(main.value.id, now));
    }
    yield* PubSub.publish(deadlineChanges, Math.min(...shares.map((share) => share.expiresAt)));
  });

  yield* Stream.fromPubSub(deadlineChanges).pipe(
    Stream.switchMap((deadline) =>
      Number.isFinite(deadline)
        ? Stream.fromEffect(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              yield* Effect.sleep(Math.max(0, deadline - now));
              const expiredAt = yield* Clock.currentTimeMillis;
              yield* writeShares(liveWindowShares(shares, expiredAt), expiredAt);
            }),
          )
        : Stream.empty,
    ),
    Stream.runDrain,
    Effect.forkScoped,
  );

  const reset = Clock.currentTimeMillis.pipe(Effect.flatMap((now) => writeShares([], now)));
  yield* Effect.addFinalizer(() => reset);

  const inputEnabled = (grant: WindowShares[number], now: number) =>
    shares.some(
      (share) =>
        share.id === grant.id &&
        share.input === "active" &&
        share.status === "active" &&
        share.expiresAt > now,
    );

  const referenceIsCurrent = (
    grantId: string,
    reference: { readonly observationId: string } | { readonly imageId: string },
    location: string,
  ) => {
    if ("imageId" in reference) {
      const saved = latestImage.get(grantId);
      return saved?.imageId === reference.imageId && saved.location === location;
    }
    const saved = latest.get(grantId);
    return saved?.snapshot.observationId === reference.observationId && saved.location === location;
  };

  const runInput = Effect.fn("DesktopWindowCapture.runInput")(function* (
    action: DesktopWindowInputAction,
    requestId: string,
    grant: WindowShares[number],
    main: BrowserWindow,
    hwnd: string,
    deadline: number,
  ) {
    const stale = {
      _tag: action._tag === "clickPixel" ? "image_stale" : "observation_stale",
    } as const;
    const unsupported = { _tag: "control_unavailable" } as const;
    const location = main.webContents.getURL();
    if (!referenceIsCurrent(grant.id, action, location)) return stale;

    const draftId = openedDrafts.get(grant.id);
    if (action._tag === "fillDraft" && !draftId) return { _tag: "draft_unavailable" } as const;
    let rendererAction: DesktopWindowInputRequest["action"];
    let pixelContentBounds: WindowPixelBounds | undefined;
    if (action._tag === "clickPixel") {
      pixelContentBounds = ElectronWindow.windowsPhysicalContentBounds(main);
      const saved = latestImage.get(grant.id);
      const [image, elements] = yield* Effect.all(
        [captureNative(helperPath, hwnd, "capture"), captureNative(helperPath, hwnd, "observe")],
        { concurrency: 2 },
      );
      if (
        image._tag !== "image" ||
        !image.bounds ||
        saved?.signature !== imageSignature(image) ||
        elements._tag !== "elements"
      )
        return stale;
      const { left, right, top, bottom } = image.bounds;
      const x = left + action.x;
      const y = top + action.y;
      if (x >= right || y >= bottom) return unsupported;
      const closeButtons = elements.elements.filter(
        ({ enabled, paletteCloseBounds }) =>
          enabled &&
          paletteCloseBounds &&
          paletteCloseBounds.left <= x &&
          x < paletteCloseBounds.right &&
          paletteCloseBounds.top <= y &&
          y < paletteCloseBounds.bottom,
      );
      const elementBounds = closeButtons[0]?.paletteCloseBounds;
      if (closeButtons.length !== 1 || !elementBounds) return unsupported;
      const contentBounds = pixelContentBounds;
      if (
        x < contentBounds.left ||
        x >= contentBounds.right ||
        y < contentBounds.top ||
        y >= contentBounds.bottom
      ) {
        return unsupported;
      }
      rendererAction = { _tag: "paletteClose", target: { x, y, contentBounds, elementBounds } };
    } else {
      const prior = latest.get(grant.id)?.snapshot;
      const snapshot = yield* captureNative(helperPath, hwnd, "observe");
      if (
        !prior ||
        snapshot._tag !== "elements" ||
        snapshot.truncated ||
        prior.truncated ||
        snapshot.elements.length !== prior.elements.length ||
        !snapshot.elements.every(({ name, role, enabled }, index) => {
          const previous = prior.elements[index];
          return previous?.name === name && previous.role === role && previous.enabled === enabled;
        })
      )
        return stale;

      switch (action._tag) {
        case "key":
          rendererAction = { _tag: action.key === "Ctrl+K" ? "paletteOpen" : "paletteClose" };
          break;
        case "clickElement": {
          const index = prior.elements.findIndex(({ ref }) => ref === action.ref);
          const current = snapshot.elements[index];
          if (
            !prior.elements[index]?.paletteCloseBounds ||
            !current?.paletteCloseBounds ||
            !current.enabled
          )
            return unsupported;
          rendererAction = { _tag: "paletteClose" };
          break;
        }
        case "scroll":
          rendererAction = { _tag: "scroll", direction: action.direction, pixels: action.pixels };
          break;
        case "openDraft":
        case "fillDraft":
          rendererAction = action;
          break;
      }
    }

    const now = yield* Clock.currentTimeMillis;
    if (!inputEnabled(grant, now) || main.isDestroyed()) return shareEnded;
    if (now >= deadline) return unavailable;
    if (main.isFocused()) return { _tag: "input_background_required" } as const;
    if (!referenceIsCurrent(grant.id, action, main.webContents.getURL())) return stale;
    const completion = yield* Deferred.make<DesktopWindowInputReply>();
    inputActions.set(requestId, {
      grant,
      reference: action,
      location,
      expiresAt: Math.min(grant.expiresAt, deadline),
      completion,
      ...(pixelContentBounds ? { pixelContentBounds } : {}),
      claimed: false,
    });
    main.webContents.send(WINDOW_INPUT_ACTION_CHANNEL, {
      id: requestId,
      action: rendererAction,
      ...(draftId ? { draftId } : {}),
    } satisfies DesktopWindowInputRequest);
    let reply = yield* Deferred.await(completion).pipe(
      Effect.timeoutOption(Duration.millis(deadline - now)),
    );
    if (Option.isNone(reply) && inputActions.get(requestId)?.claimed) {
      reply = yield* Deferred.await(completion).pipe(
        Effect.timeoutOption(Duration.millis(WINDOW_INPUT_RESULT_GRACE_MS)),
      );
      if (Option.isNone(reply)) return { _tag: "input_result_unknown" } as const;
    }
    const stillShared = inputEnabled(grant, yield* Clock.currentTimeMillis);
    if (Option.isNone(reply)) return stillShared ? unavailable : shareEnded;
    if (rendererAction._tag !== "openDraft" && rendererAction._tag !== "fillDraft") {
      if (reply.value.controlApplied) return { _tag: "control_applied" } as const;
      if (!stillShared) return shareEnded;
      return pixelContentBounds ? stale : unsupported;
    }
    if (!reply.value.draftId) {
      return stillShared ? ({ _tag: "draft_unavailable" } as const) : shareEnded;
    }
    if (rendererAction._tag === "openDraft") {
      if (stillShared) openedDrafts.set(grant.id, reply.value.draftId);
      return { _tag: "draft_opened" } as const;
    }
    return { _tag: "draft_filled" } as const;
  });

  return DesktopWindowCapture.of({
    available,
    responses: Stream.fromPubSub(replies).pipe(
      Stream.map((response) => Buffer.from(JSON.stringify(response) + "\n")),
    ),
    reset,
    list: Effect.fn("DesktopWindowCapture.list")(function* (senderId) {
      const main = yield* electronWindow.main;
      const now = yield* Clock.currentTimeMillis;
      return Option.isSome(main) && main.value.webContents.id === senderId
        ? listFor(main.value.id, now)
        : [];
    }),
    approve: Effect.fn("DesktopWindowCapture.approve")(function* (id, senderId) {
      const main = yield* electronWindow.main;
      const now = yield* Clock.currentTimeMillis;
      if (
        Option.isSome(main) &&
        main.value.webContents.id === senderId &&
        main.value.isVisible() &&
        !main.value.isMinimized()
      ) {
        yield* writeShares(approveWindowShare(shares, id, main.value.id, now), now);
      }
    }),
    stop: Effect.fn("DesktopWindowCapture.stop")(function* (id, senderId) {
      const main = yield* electronWindow.main;
      const now = yield* Clock.currentTimeMillis;
      if (Option.isSome(main) && main.value.webContents.id === senderId) {
        yield* writeShares(
          shares.filter((share) => share.id !== id || share.windowId !== main.value.id),
          now,
        );
      }
    }),
    approveInput: Effect.fn("DesktopWindowCapture.approveInput")(function* (id, senderId) {
      const main = yield* electronWindow.main;
      const now = yield* Clock.currentTimeMillis;
      if (
        Option.isSome(main) &&
        main.value.webContents.id === senderId &&
        main.value.isVisible() &&
        !main.value.isMinimized()
      ) {
        yield* writeShares(approveWindowInput(shares, id, main.value.id, now), now);
      }
    }),
    claimInputAction: Effect.fn("DesktopWindowCapture.claimInputAction")(function* (id, senderId) {
      const main = yield* electronWindow.main;
      const now = yield* Clock.currentTimeMillis;
      const pending = inputActions.get(id);
      if (
        !pending ||
        pending.claimed ||
        now >= pending.expiresAt ||
        !inputEnabled(pending.grant, now) ||
        Option.isNone(main) ||
        main.value.id !== pending.grant.windowId ||
        main.value.webContents.id !== senderId ||
        main.value.isFocused() ||
        main.value.isMinimized() ||
        !main.value.isVisible() ||
        main.value.webContents.getURL() !== pending.location ||
        !referenceIsCurrent(pending.grant.id, pending.reference, pending.location) ||
        (pending.pixelContentBounds &&
          !samePixelBounds(
            pending.pixelContentBounds,
            ElectronWindow.windowsPhysicalContentBounds(main.value),
          ))
      )
        return undefined;
      // This synchronous IPC is the commit point against a share revocation.
      pending.claimed = true;
      latest.delete(pending.grant.id);
      latestImage.delete(pending.grant.id);
      return pending.expiresAt;
    }),
    finishInputAction: Effect.fn("DesktopWindowCapture.finishInputAction")(
      function* (reply, senderId) {
        const main = yield* electronWindow.main;
        const pending = inputActions.get(reply.id);
        if (
          pending &&
          Option.isSome(main) &&
          main.value.id === pending.grant.windowId &&
          main.value.webContents.id === senderId
        ) {
          yield* Deferred.succeed(pending.completion, pending.claimed ? reply : { id: reply.id });
        }
      },
    ),
    command: Effect.fn("DesktopWindowCapture.command")(function* (line) {
      const input = decodeCommand(line);
      if (Option.isNone(input)) return;
      const command = input.value;
      const now = yield* Clock.currentTimeMillis;
      switch (command._tag) {
        case "cancel": {
          const current = captures.get(command.requestId);
          current?.releaseRendering();
          if (inputActions.get(command.requestId)?.claimed) return;
          inputActions.delete(command.requestId);
          if (current) {
            yield* Deferred.succeed(current.canceled, undefined);
          }
          return;
        }
        case "endShare":
          return yield* writeShares(
            shares.filter((share) => !sameConnection(share.connection, command.connection)),
            now,
          );
        case "endClient":
          return yield* writeShares(
            shares.filter((share) => share.connection.authSessionId !== command.authSessionId),
            now,
          );
        case "capture":
        case "input":
          break;
      }
      const reply = (result: DesktopWindowCaptureResult) =>
        PubSub.publish(replies, { requestId: command.requestId, result }).pipe(Effect.asVoid);
      if (!available) return yield* reply(unavailable);
      const needsScreenshot =
        command._tag === "capture"
          ? command.operation === "capture"
          : command.action._tag === "clickPixel";
      if (needsScreenshot && support !== "supported") {
        return yield* reply(
          support === "unsupported" ? { _tag: "capture_unsupported" } : unavailable,
        );
      }
      const current = yield* electronWindow.main;
      if (Option.isNone(current) || current.value.isDestroyed()) return yield* reply(unavailable);
      const main = current.value;
      yield* writeShares(liveWindowShares(shares, now), now);
      const grant = shares.find((share) => sameConnection(share.connection, command.connection));
      if (!grant) {
        if (command._tag === "input") return yield* reply(shareEnded);
        if (shares.length >= 8) return yield* reply(unavailable);
        const id = NodeCrypto.randomUUID();
        if (!observedWindows.has(main.id)) {
          observedWindows.add(main.id);
          main.once("closed", () => {
            observedWindows.delete(main.id);
            run(
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((closedAt) =>
                  writeShares(
                    shares.filter((share) => share.windowId !== main.id),
                    closedAt,
                  ),
                ),
              ),
            );
          });
        }
        const next = requestWindowShare(
          shares,
          {
            id,
            connection: command.connection,
            windowId: main.id,
            windowTitle: main.getTitle(),
            clientLabel: command.clientLabel,
          },
          now,
          NodeCrypto.randomInt(1_000_000),
        );
        yield* writeShares(next, now);
        const requested = next.find((share) => share.id === id);
        return yield* reply(
          requested
            ? { _tag: "approval_required", approvalCode: requested.approvalCode }
            : unavailable,
        );
      }
      if (grant.windowId !== main.id) {
        yield* writeShares(
          shares.filter((share) => share !== grant),
          now,
        );
        return yield* reply(shareEnded);
      }
      if (grant.status === "pending") {
        return yield* reply({ _tag: "approval_required", approvalCode: grant.approvalCode });
      }
      if (command._tag === "input") {
        if (grant.input !== "active") {
          yield* writeShares(requestWindowInput(shares, grant.id), now);
          return yield* reply({
            _tag: "input_approval_required",
            approvalCode: grant.approvalCode,
          });
        }
        if (main.isFocused()) return yield* reply({ _tag: "input_background_required" });
      }
      if (
        main.isMinimized() ||
        !main.isVisible() ||
        captures.size >= 2 ||
        captures.has(command.requestId)
      ) {
        return yield* reply(unavailable);
      }
      const handle = main.getNativeWindowHandle();
      const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE());
      const canceled = yield* Deferred.make<void>();
      const location = main.webContents.getURL();
      const renderingLease = yield* Effect.try({
        try: () => rendering.keepRendering(main),
        catch: () => unavailable,
      }).pipe(Effect.option);
      if (Option.isNone(renderingLease)) return yield* reply(unavailable);
      const releaseRendering = renderingLease.value;
      captures.set(command.requestId, {
        grant,
        canceled,
        releaseRendering,
      });
      yield* Effect.gen(function* () {
        const operation: Effect.Effect<NativeObservation | InputOutcome> =
          command._tag === "input"
            ? runInput(
                command.action,
                command.requestId,
                grant,
                main,
                hwnd.toString(),
                command.expiresAt,
              )
            : captureNative(helperPath, hwnd.toString(), command.operation);
        const result = yield* operation.pipe(
          Effect.raceFirst(Deferred.await(canceled).pipe(Effect.as(shareEnded))),
        );
        const completedAt = yield* Clock.currentTimeMillis;
        const valid =
          !main.isDestroyed() &&
          main.isVisible() &&
          !main.isMinimized() &&
          canReleaseWindowObservation(shares, grant, completedAt);
        const preserveInputResult =
          command._tag === "input" &&
          (result._tag === "draft_opened" ||
            result._tag === "draft_filled" ||
            result._tag === "control_applied" ||
            result._tag === "input_result_unknown");
        if (!valid && !preserveInputResult) return yield* reply(shareEnded);
        if (command._tag === "capture" && main.webContents.getURL() !== location) {
          return yield* reply(unavailable);
        }
        if (result._tag === "elements") {
          latest.set(grant.id, { snapshot: result, location });
          const elements = result.elements.map(
            ({ paletteCloseBounds: _bounds, ...element }) => element,
          );
          return yield* reply({ ...result, elements });
        }
        if (result._tag === "image") {
          latestImage.set(grant.id, {
            imageId: result.imageId,
            location,
            signature: imageSignature(result),
          });
          return yield* reply({ _tag: "image", imageId: result.imageId, png: result.png });
        }
        yield* reply(result);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            captures.delete(command.requestId);
            inputActions.delete(command.requestId);
            releaseRendering();
          }),
        ),
        Effect.forkIn(scope),
      );
    }),
  });
});

export const layer = Layer.effect(DesktopWindowCapture, make()).pipe(
  Layer.provide(WindowRendering.layer),
);
