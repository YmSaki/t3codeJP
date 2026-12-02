// @effect-diagnostics nodeBuiltinImport:off -- Capture is executed in the packaged native helper.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import {
  DesktopWindowCaptureCommand,
  MAX_WINDOW_CAPTURE_PNG_BYTES,
  WINDOW_INPUT_RESULT_GRACE_MS,
  WindowElementList,
  type DesktopWindowCaptureResponse,
  type DesktopWindowCaptureResult,
  type DesktopWindowDraftReply,
  type WindowDraftAction,
  type DesktopWindowShare,
  type WindowObservationKind,
} from "@t3tools/contracts";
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
import { WINDOW_CAPTURE_CHANGED_CHANNEL, WINDOW_DRAFT_ACTION_CHANNEL } from "../ipc/channels.ts";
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
const unavailable = { _tag: "window_unavailable" } as const;
const shareEnded = { _tag: "share_ended" } as const;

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
    readonly claimDraftAction: (id: string, senderId: number) => Effect.Effect<number | undefined>;
    readonly finishDraftAction: (
      reply: DesktopWindowDraftReply,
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
    Effect.callback<DesktopWindowCaptureResult>((resume, signal) => {
      NodeChildProcess.execFile(
        helperPath,
        [hwnd, String(process.pid), ...(operation === "observe" ? ["--elements"] : [])],
        {
          windowsHide: true,
          timeout: 5_000,
          maxBuffer: operation === "observe" ? 512 * 1024 : MAX_WINDOW_CAPTURE_PNG_BYTES,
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
          resume(
            Effect.succeed(
              output.subarray(0, pngHeader.length).equals(pngHeader)
                ? { _tag: "image", png: output.toString("base64") }
                : unavailable,
            ),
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
  ) => Effect.Effect<DesktopWindowCaptureResult> = captureWithHelper,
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
  type Elements = Extract<DesktopWindowCaptureResult, { _tag: "elements" }>;
  const latest = new Map<string, { snapshot: Elements; location: string }>();
  const openedDrafts = new Map<string, string>();
  const draftActions = new Map<
    string,
    {
      readonly grant: WindowShares[number];
      readonly observationId: string;
      readonly location: string;
      readonly expiresAt: number;
      readonly completion: Deferred.Deferred<DesktopWindowDraftReply>;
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
    for (const id of openedDrafts.keys()) {
      if (!next.some((share) => share.id === id)) openedDrafts.delete(id);
    }
    const revoked = [...captures].filter(
      ([, capture]) => !canReleaseWindowObservation(next, capture.grant, now),
    );
    for (const [id, capture] of revoked) {
      capture.releaseRendering();
      if (!draftActions.get(id)?.claimed) yield* Deferred.succeed(capture.canceled, undefined);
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

  const runInput = Effect.fn("DesktopWindowCapture.runInput")(function* (
    action: WindowDraftAction,
    requestId: string,
    grant: WindowShares[number],
    main: BrowserWindow,
    hwnd: string,
    deadline: number,
  ) {
    const prior = latest.get(grant.id);
    if (
      !prior ||
      prior.snapshot.observationId !== action.observationId ||
      prior.location !== main.webContents.getURL()
    )
      return { _tag: "observation_stale" } as const;
    const draftId = openedDrafts.get(grant.id);
    if (action._tag === "fillDraft" && !draftId) return { _tag: "draft_unavailable" } as const;
    const snapshot = yield* captureNative(helperPath, hwnd, "observe");
    const sameControls =
      snapshot._tag === "elements" &&
      !snapshot.truncated &&
      !prior.snapshot.truncated &&
      snapshot.elements.length === prior.snapshot.elements.length &&
      snapshot.elements.every(({ name, role, enabled }, index) => {
        const old = prior.snapshot.elements[index];
        return old?.name === name && old.role === role && old.enabled === enabled;
      });
    const now = yield* Clock.currentTimeMillis;
    if (!inputEnabled(grant, now) || main.isDestroyed()) return shareEnded;
    if (now >= deadline) return unavailable;
    if (main.isFocused()) return { _tag: "input_background_required" } as const;
    if (
      !sameControls ||
      latest.get(grant.id) !== prior ||
      main.webContents.getURL() !== prior.location
    )
      return { _tag: "observation_stale" } as const;
    const completion = yield* Deferred.make<DesktopWindowDraftReply>();
    draftActions.set(requestId, {
      grant,
      observationId: action.observationId,
      location: prior.location,
      expiresAt: Math.min(grant.expiresAt, deadline),
      completion,
      claimed: false,
    });
    main.webContents.send(WINDOW_DRAFT_ACTION_CHANNEL, {
      id: requestId,
      action,
      ...(draftId ? { draftId } : {}),
    });
    let reply = yield* Deferred.await(completion).pipe(
      Effect.timeoutOption(Duration.millis(deadline - now)),
    );
    if (Option.isNone(reply) && draftActions.get(requestId)?.claimed) {
      reply = yield* Deferred.await(completion).pipe(
        Effect.timeoutOption(Duration.millis(WINDOW_INPUT_RESULT_GRACE_MS)),
      );
      if (Option.isNone(reply)) return { _tag: "input_result_unknown" } as const;
    }
    const stillShared = inputEnabled(grant, yield* Clock.currentTimeMillis);
    if (Option.isNone(reply)) return stillShared ? unavailable : shareEnded;
    if (!reply.value.draftId) {
      return stillShared ? ({ _tag: "draft_unavailable" } as const) : shareEnded;
    }
    if (action._tag === "openDraft") {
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
    claimDraftAction: Effect.fn("DesktopWindowCapture.claimDraftAction")(function* (id, senderId) {
      const main = yield* electronWindow.main;
      const now = yield* Clock.currentTimeMillis;
      const pending = draftActions.get(id);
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
        latest.get(pending.grant.id)?.snapshot.observationId !== pending.observationId
      )
        return undefined;
      // This synchronous IPC is the commit point against a share revocation.
      pending.claimed = true;
      latest.delete(pending.grant.id);
      return pending.expiresAt;
    }),
    finishDraftAction: Effect.fn("DesktopWindowCapture.finishDraftAction")(
      function* (reply, senderId) {
        const main = yield* electronWindow.main;
        const pending = draftActions.get(reply.id);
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
          if (draftActions.get(command.requestId)?.claimed) return;
          draftActions.delete(command.requestId);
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
      if (
        command._tag === "capture" &&
        command.operation === "capture" &&
        support !== "supported"
      ) {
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
        const result = yield* (
          command._tag === "input"
            ? runInput(
                command.action,
                command.requestId,
                grant,
                main,
                hwnd.toString(),
                command.expiresAt,
              )
            : captureNative(helperPath, hwnd.toString(), command.operation)
        ).pipe(Effect.raceFirst(Deferred.await(canceled).pipe(Effect.as(shareEnded))));
        const completedAt = yield* Clock.currentTimeMillis;
        const valid =
          !main.isDestroyed() &&
          main.isVisible() &&
          !main.isMinimized() &&
          canReleaseWindowObservation(shares, grant, completedAt);
        if (
          valid &&
          command._tag === "capture" &&
          result._tag === "elements" &&
          main.webContents.getURL() === location
        ) {
          latest.set(grant.id, { snapshot: result, location });
        }
        const preserveInputResult =
          command._tag === "input" &&
          (result._tag === "draft_opened" ||
            result._tag === "draft_filled" ||
            result._tag === "input_result_unknown");
        yield* reply(valid || preserveInputResult ? result : shareEnded);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            captures.delete(command.requestId);
            draftActions.delete(command.requestId);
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
