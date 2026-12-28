import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribeDynamicWithSession } from "../rpc/client.ts";
import { createEnvironmentSubscriptionAtomFamily } from "./runtime.ts";

const families = new WeakMap<object, (environmentId: EnvironmentId) => Atom.Atom<unknown>>();

export function createLinkedThreadRefreshesAtomFamily<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const existing = families.get(runtime);
  if (existing) return existing;
  const stream = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:linked-thread-refreshes",
    subscribe: (_input: Record<string, never>) =>
      subscribeDynamicWithSession(WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes, () =>
        Effect.succeed({}),
      ).pipe(
        // A replacement server can restart at the same revision. Don't retain the session in the cache.
        Stream.changesWith(([left, a], [right, b]) => left === right && a === b),
        Stream.map(([, revision]) => ({ revision })),
      ),
  });
  const family = Atom.family((environmentId: EnvironmentId) =>
    Atom.map(stream({ environmentId, input: {} }), (result) =>
      AsyncResult.getOrElse(result, () => null),
    ),
  );
  families.set(runtime, family);
  return family;
}
