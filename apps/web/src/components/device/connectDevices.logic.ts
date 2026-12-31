import { connectionRoutes, routeHttpBaseUrl } from "@t3tools/client-runtime/connection";
import { LOCAL_DEVICE_HOST_ID, type DeviceServiceState } from "@t3tools/contracts/device";
import { type DesktopConnectMachine } from "@t3tools/contracts/environmentHttp";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import type { EnvironmentPresentation } from "~/state/environments";

export function connectedDeviceSources(
  machines: readonly DesktopConnectMachine[],
  environments: readonly EnvironmentPresentation[],
  primary: EnvironmentId,
  read: ReadonlySet<EnvironmentId>,
  operate: ReadonlySet<EnvironmentId>,
) {
  return machines.filter(({ environmentId, host }) => {
    if (environmentId === primary || !read.has(environmentId) || !operate.has(environmentId))
      return false;
    const env = environments.find((e) => e.environmentId === environmentId);
    return (
      env?.connection.phase === "connected" &&
      env.entry.enabled &&
      env.serverConfig?.settings.enableDeviceSupport &&
      connectionRoutes(env.entry).some((route) => {
        const url = routeHttpBaseUrl(route);
        return url !== null && normalizeSecureRelayUrl(url) === host;
      })
    );
  });
}

export function connectSimulators(state: DeviceServiceState) {
  if (
    state.hostStatus === "disabled" ||
    !state.hosts.some((host) => host.id === LOCAL_DEVICE_HOST_ID && host.kind === "local")
  )
    return [];
  return state.devices.filter(
    (device) => device.hostId === LOCAL_DEVICE_HOST_ID && !device.physical,
  );
}
