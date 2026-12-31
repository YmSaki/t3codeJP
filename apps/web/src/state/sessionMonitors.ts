import { useAtomValue } from "@effect/atom-react";
import { createSessionMonitorEnvironmentAtoms } from "@t3tools/client-runtime/state/sessionMonitors";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  SessionMonitorStatus,
  SessionMonitorThreadState,
} from "@t3tools/contracts/sessionMonitor";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { useServerConfigs } from "./entities";

export const sessionMonitorEnvironment =
  createSessionMonitorEnvironmentAtoms(connectionAtomRuntime);

const NO_SESSION_MONITOR: Atom.Atom<AsyncResult.AsyncResult<SessionMonitorThreadState, unknown>> =
  Atom.make(AsyncResult.initial<SessionMonitorThreadState, unknown>()).pipe(
    Atom.withLabel("web-session-monitor:none"),
  );

/**
 * The thread's monitor as the server reports it: `undefined` until known or where the server
 * has no session monitor, `null` while none runs.
 */
export function useSessionMonitor(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): SessionMonitorStatus | null | undefined {
  const supported =
    useServerConfigs().get(environmentId)?.environment.capabilities.sessionMonitor === true;
  const result = useAtomValue(
    supported && threadId !== null
      ? sessionMonitorEnvironment.state(environmentId, threadId)
      : NO_SESSION_MONITOR,
  );
  return AsyncResult.isSuccess(result) ? result.value.monitor : undefined;
}
