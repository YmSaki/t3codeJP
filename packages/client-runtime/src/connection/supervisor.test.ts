import { RelayClientTracer, RelayTraceConsent } from "@t3tools/shared/relayTracing";
import * as Tracer from "effect/Tracer";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { BearerConnectionProfile, type ConnectionCatalogEntry } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import { ConnectionBlockedError, BearerConnectionTarget, RelayConnectionTarget } from "./model.ts";
import { connectionRouteId } from "./routes.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const environmentId = EnvironmentId.make("environment-1");
const RELAY = new RelayConnectionTarget({ environmentId, label: "Host" });
const LEARNED = new BearerConnectionTarget({
  environmentId,
  label: "Host",
  connectionId: "learned:environment-1:https://old.example.test",
});
const RELAY_ENTRY: ConnectionCatalogEntry = {
  target: RELAY,
  profile: Option.none(),
  enabled: true,
};
const LEARNED_THEN_RELAY_ENTRY: ConnectionCatalogEntry = {
  target: LEARNED,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: LEARNED.connectionId,
      environmentId,
      label: "Host",
      httpBaseUrl: "https://old.example.test/",
      wsBaseUrl: "wss://old.example.test/",
      learned: true,
      authorization: "t3-connect",
    }),
  ),
  alternateRoutes: [{ target: RELAY, profile: Option.none() }],
  enabled: true,
};

function hostRefusal() {
  return new ConnectionBlockedError({
    reason: "authentication",
    detail: "The environment credential is invalid.",
    hop: "server",
  });
}

it.effect.each(["route withdrawn", "disconnect", "credentials refused"] as const)(
  "releases a speculative resume safely with relay tracing denied (%s)",
  (mode) =>
    Effect.gen(function* () {
      const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
      const probed = yield* Deferred.make<void>();
      const replacementDialing = yield* Deferred.make<void>();
      const finishReplacement = yield* Deferred.make<void>();
      let dials = 0;
      const released = new Set<number>();
      const syncing = yield* Deferred.make<void>();
      const spans: string[] = [];
      const tracer = Tracer.make({
        span(options) {
          spans.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      });

      const dependencies = Layer.mergeAll(
        Layer.succeed(
          Connectivity.Connectivity,
          Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
        ),
        Layer.succeed(
          ConnectionWakeups.ConnectionWakeups,
          ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
        ),
        Layer.succeed(
          ConnectionDriver.ConnectionDriver,
          ConnectionDriver.ConnectionDriver.of({
            connect: () =>
              Effect.gen(function* () {
                dials += 1;
                const dial = dials;
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    released.add(dial);
                  }),
                );
                // The relay stops answering, so the resume's replacement falls back to the other route.
                const target = dial === 2 && mode === "route withdrawn" ? LEARNED : RELAY;
                if (dial === 2) {
                  yield* Deferred.succeed(replacementDialing, undefined);
                  yield* Deferred.await(finishReplacement);
                  if (mode === "disconnect") {
                    yield* Deferred.succeed(syncing, undefined);
                    return yield* Effect.never;
                  }
                }
                if (dial >= 2 && mode === "credentials refused") return yield* hostRefusal();
                return {
                  prepared: {
                    environmentId,
                    label: "Host",
                    httpBaseUrl: "https://host.example.test",
                    socketUrl: "wss://host.example.test/ws",
                    httpAuthorization: null,
                    target,
                  },
                  session: {
                    client: {} as WsRpcProtocolClient,
                    initialConfig: Effect.never,
                    subscribeServerConfig: () => Stream.never,
                    ready: Effect.void,
                    probe: Deferred.succeed(probed, undefined).pipe(
                      Effect.andThen(
                        mode === "credentials refused"
                          ? Effect.sleep("300 millis").pipe(
                              Effect.andThen(Effect.fail(hostRefusal())),
                            )
                          : Effect.never,
                      ),
                    ),
                    inboundFrames: Effect.succeed(0),
                    awaitingReply: Effect.succeed(false),
                    closed: Effect.never,
                  },
                  refusedRouteIds: [],
                };
              }),
            preflight: () => Effect.succeed("silent"),
            checkHost: () => Effect.succeed("unchecked"),
          }),
        ),
      );

      const supervisor = yield* EnvironmentSupervisor.make(
        mode === "route withdrawn" ? LEARNED_THEN_RELAY_ENTRY : RELAY_ENTRY,
        {
          initiallyDesired: true,
          initialPreferredRouteId: Option.some(connectionRouteId(RELAY)),
        },
      ).pipe(
        Effect.provide(dependencies),
        Effect.provideService(RelayClientTracer, Option.some(tracer)),
        Effect.provideService(RelayTraceConsent, (id) => id !== environmentId),
      );
      const connected = (generation: number) =>
        SubscriptionRef.changes(supervisor.state).pipe(
          Stream.filter((state) => state.phase === "connected" && state.generation === generation),
          Stream.runHead,
        );

      yield* connected(1);
      yield* Queue.offer(wakeups, "application-active-probe");
      yield* Deferred.await(probed);
      yield* TestClock.adjust("150 millis");
      yield* Deferred.await(replacementDialing);

      expect(spans).toEqual([]);
      if (mode !== "route withdrawn") {
        yield* Deferred.succeed(finishReplacement, undefined);
        if (mode === "disconnect") {
          yield* Deferred.await(syncing);
          yield* supervisor.disconnect;
        }
        yield* TestClock.adjust("1 minute");
        expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe(
          mode === "disconnect" ? "available" : "blocked",
        );
        expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);
        expect(released.size).toBe(dials);
        return;
      }
      yield* supervisor.updateEntry!(RELAY_ENTRY);
      yield* Deferred.succeed(finishReplacement, undefined);
      yield* connected(2);

      const active = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
      expect(connectionRouteId(active.target)).toBe(connectionRouteId(RELAY));
    }),
);
