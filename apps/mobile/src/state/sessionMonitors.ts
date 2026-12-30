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

export const sessionMonitorEnvironment =
  createSessionMonitorEnvironmentAtoms(connectionAtomRuntime);

const NO_SESSION_MONITOR: Atom.Atom<AsyncResult.AsyncResult<SessionMonitorThreadState, unknown>> =
  Atom.make(AsyncResult.initial<SessionMonitorThreadState, unknown>()).pipe(
    Atom.withLabel("mobile-session-monitor:none"),
  );

/** The thread's monitor, or null while none runs or where the server has none. */
export function useSessionMonitor(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  supported: boolean,
): SessionMonitorStatus | null {
  const result = useAtomValue(
    supported ? sessionMonitorEnvironment.state(environmentId, threadId) : NO_SESSION_MONITOR,
  );
  return AsyncResult.isSuccess(result) ? result.value.monitor : null;
}
