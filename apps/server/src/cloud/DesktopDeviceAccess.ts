import type { DesktopConnectAction, DesktopConnectState } from "@t3tools/contracts/environmentHttp";
import { OFFICIAL_CONNECT } from "@t3tools/shared/productConfig";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import type { CloudCliTokenManager } from "./CliTokenManager.ts";

export type DeviceAccess = (action: DesktopConnectAction) => Effect.Effect<DesktopConnectState>;

export const unavailable: DeviceAccess = () => Effect.succeed({ status: "unavailable" });

export const make = Effect.fn("DesktopDeviceAccess.make")(function* <R, L, D, M>(input: {
  readonly tokens: Pick<CloudCliTokenManager["Service"], "loginHeadless" | "clear">;
  readonly read: Effect.Effect<DesktopConnectState, R>;
  readonly discover: Effect.Effect<DesktopConnectState, M>;
  readonly link: Effect.Effect<void, L>;
  readonly disconnect: Effect.Effect<void, D>;
}) {
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  let state: DesktopConnectState | undefined;
  let pending: Fiber.Fiber<void> | undefined;

  const login = Effect.gen(function* () {
    yield* input.tokens.loginHeadless((prompt) =>
      Effect.sync(() => {
        const url = URL.parse(prompt.verificationUri);
        if (url?.origin !== OFFICIAL_CONNECT.verificationOrigin || url.username || url.password) {
          throw new Error("Unexpected device verification origin");
        }
        state = { status: "pending", userCode: prompt.userCode, verificationUrl: url.href };
      }),
    );
    state = { status: "linking" };
    yield* input.link;
    state = undefined;
  }).pipe(
    Effect.catchCause(() =>
      Effect.sync(() => {
        state = { status: state?.status === "linking" ? "tunnel-failed" : "failed" };
      }),
    ),
  );

  const read = input.read.pipe(Effect.orElseSucceed(() => ({ status: "unavailable" }) as const));
  const access: DeviceAccess = (action) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        if (action === "status") return state ?? (yield* read);
        if (action === "discover") {
          if (state) return { status: "idle" } as const;
          return yield* input.discover.pipe(
            Effect.orElseSucceed(() => ({ status: "unavailable" }) as const),
          );
        }
        if (action === "start") {
          if (
            state?.status === "pending" ||
            state?.status === "starting" ||
            state?.status === "linking"
          )
            return state;
          const current = yield* read;
          if (current.status !== "idle" && current.status !== "tunnel-failed") return current;
          state = { status: "starting" };
          pending = yield* login.pipe(Effect.forkIn(scope));
          return state ?? (yield* read);
        }
        if (state?.status === "linking") {
          if (action === "cancel") return state;
          if (pending) yield* Fiber.await(pending);
        }
        if (pending) yield* Fiber.interrupt(pending);
        pending = undefined;
        if (action === "disconnect") {
          const done = yield* input.disconnect.pipe(
            Effect.andThen(input.tokens.clear),
            Effect.isSuccess,
          );
          state = done ? undefined : { status: "unlink-failed" };
        } else {
          state = undefined;
        }
        return state ?? (yield* read);
      }).pipe(Effect.uninterruptible),
    );
  return access;
});
