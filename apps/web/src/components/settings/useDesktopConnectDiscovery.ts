import type { DesktopConnectMachine } from "@t3tools/contracts/environmentHttp";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useEffectEvent, useState } from "react";

import { desktopDevice } from "~/cloud/linkEnvironmentAtoms";
import { officialConnectPreference } from "~/cloud/publicConfig";
import { useAtomCommand } from "~/state/use-atom-command";

const changed = "t3:desktop-connect-account-changed";
export function invalidateDesktopConnectDiscovery() {
  window.dispatchEvent(new Event(changed));
}

export function useDesktopConnectDiscovery(primary: EnvironmentId | null) {
  const [enabled] = useState(() => officialConnectPreference() === true);
  const target = enabled ? primary : null;
  const run = useAtomCommand(desktopDevice, { reportFailure: false });
  const [request, setRequest] = useState({ target });
  if (request.target !== target) setRequest({ target });
  const [result, setResult] = useState<{
    readonly request: typeof request;
    readonly machines: readonly DesktopConnectMachine[] | null;
    readonly failed: boolean;
  }>();
  const discover = useEffectEvent((environmentId: EnvironmentId, signal: AbortSignal) =>
    run({ target: { environmentId }, action: "discover" }, { signal }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel an account listing on sign-out or when its view closes.
  useEffect(() => {
    if (request.target === null) return;
    const controller = new AbortController();
    const invalidate = () => setRequest({ target: request.target });
    window.addEventListener(changed, invalidate);
    void discover(request.target, controller.signal).then((response) => {
      if (controller.signal.aborted) return;
      const state = response._tag === "Success" ? response.value : null;
      setResult({
        request,
        machines: state?.status === "discovered" ? state.environments : null,
        failed: state?.status !== "discovered" && state?.status !== "idle",
      });
    });
    return () => {
      window.removeEventListener(changed, invalidate);
      controller.abort();
    };
  }, [request]);

  const current = result?.request === request ? result : null;
  return {
    machines: current?.machines ?? [],
    failed: current?.failed ?? false,
    listed: current?.machines != null,
    loading: target !== null && current === null,
    refresh: () => setRequest({ target }),
  };
}
