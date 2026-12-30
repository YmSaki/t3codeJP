import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import { createEnvironmentRpcCommand, followStreamInEnvironment } from "./runtime.ts";

export function createSessionMonitorEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  /** The server's monitor state for one thread, streamed while a view reads it. */
  const state = Atom.family((key: string) => {
    const { environmentId, threadId } = JSON.parse(key) as {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
    };
    return runtime
      .atom(
        followStreamInEnvironment(
          environmentId,
          subscribe(WS_METHODS.sessionMonitorSubscribe, { threadId }),
        ),
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:session-monitor:${key}`));
  });
  return {
    state: (environmentId: EnvironmentId, threadId: ThreadId) =>
      state(JSON.stringify({ environmentId, threadId })),
    set: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:session-monitor:set",
      tag: WS_METHODS.sessionMonitorSet,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.threadId]),
      },
    }),
  };
}
