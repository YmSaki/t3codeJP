import { useAtomMount } from "@effect/atom-react";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type DesktopConnectMachine } from "@t3tools/contracts/environmentHttp";
import { type DeviceSummary } from "@t3tools/contracts/device";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { Laptop, Smartphone, Play, ArrowUpRight } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useDesktopConnectDiscovery } from "../settings/useDesktopConnectDiscovery";
import { Button } from "../ui/button";
import { DiscoveryList } from "../ui/discovery-list";
import { useEnvironments, usePrimaryEnvironment } from "~/state/environments";
import { useEnvironmentsWithScope } from "~/state/session";
import {
  deviceEnvironment,
  deviceHostProbeAtom,
  NO_DEVICE_PROBE_ATOM,
  useDeviceState,
} from "~/state/device";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatEnvironmentQueryError } from "~/state/query";
import { isLocalEnvironmentDisabled } from "~/localEnvironment";
import { useRightPanelStore, type DeviceTabTarget } from "~/rightPanelStore";
import { connectedDeviceSources, connectSimulators } from "./connectDevices.logic";

function useSources(owner?: ScopedThreadRef["environmentId"]) {
  const primary = usePrimaryEnvironment();
  const { environments } = useEnvironments();
  const m = useMessages();
  const id =
    primary?.connection.phase === "connected" &&
    (!owner || primary.environmentId === owner) &&
    !isLocalEnvironmentDisabled() &&
    !managedCapabilityDenial(primary.serverConfig?.managedPolicy, "connect", m)
      ? primary.environmentId
      : null;
  const discovery = useDesktopConnectDiscovery(id);
  const read = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const operate = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  return {
    ...discovery,
    sources: id ? connectedDeviceSources(discovery.machines, environments, id, read, operate) : [],
  };
}

export function ConnectDeviceBoundary({
  remote,
  threadRef,
  children,
}: {
  remote: NonNullable<DeviceTabTarget["remote"]>;
  threadRef: ScopedThreadRef;
  children: ReactNode;
}) {
  const { sources, refresh, loading } = useSources(threadRef.environmentId);
  const gt = useGT();
  if (sources.some((machine) => machine.environmentId === remote.environmentId)) return children;
  return (
    <div className="flex flex-col items-center gap-2 p-4 text-sm text-muted-foreground">
      <span>
        {remote.label} · {loading ? gt`Finding devices…` : gt`Not connected`}
      </span>
      {!loading && (
        <Button size="sm" variant="outline" onClick={refresh}>
          <T>Retry</T>
        </Button>
      )}
    </div>
  );
}

export function ConnectDevices({ threadRef }: { threadRef?: ScopedThreadRef }) {
  const { sources, failed, refresh, loading } = useSources(threadRef?.environmentId);
  const gt = useGT();
  if (loading)
    return <p className="text-xs text-muted-foreground">T3 Connect · {gt`Finding devices…`}</p>;
  if (failed)
    return (
      <div className="flex items-center justify-between gap-2 p-3 text-xs">
        <T>Could not load T3 Connect environments</T>
        <Button size="sm" variant="outline" onClick={refresh}>
          <T>Retry</T>
        </Button>
      </div>
    );
  if (!sources.length) return null;
  return (
    <div className="w-full space-y-2 text-left">
      {sources.map((machine) => (
        <ConnectSource key={machine.environmentId} machine={machine} threadRef={threadRef} />
      ))}
    </div>
  );
}

function ConnectSource({
  machine,
  threadRef,
}: {
  machine: DesktopConnectMachine;
  threadRef: ScopedThreadRef | undefined;
}) {
  const { environmentId } = machine;
  const { state, loaded, error, refresh } = useDeviceState(environmentId);
  const gt = useGT();
  const m = useMessages();
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const open = useAtomCommand(deviceEnvironment.open);
  const list = useAtomCommand(deviceEnvironment.list, { reportFailure: false });
  useAtomMount(
    threadRef && loaded && state.hostStatus !== "disabled"
      ? deviceHostProbeAtom(environmentId)
      : NO_DEVICE_PROBE_ATOM,
  );
  const devices = connectSimulators(state);
  const select = async (device: DeviceSummary) => {
    if (!threadRef || pending) return;
    setPending(device.id);
    setFailure(null);
    // Reopening a tab reuses its device session without publishing the Windows thread ID on the Mac.
    const key = new TextEncoder().encode(
      JSON.stringify([threadRef.environmentId, threadRef.threadId, environmentId]),
    );
    const digest = await crypto.subtle.digest("SHA-256", key);
    const sessionId = ThreadId.make(
      "connect-device-" +
        Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join(""),
    );
    const result = await open({
      environmentId,
      input: {
        threadId: sessionId,
        hostId: device.hostId,
        deviceId: device.id,
        platform: device.platform,
      },
    });
    setPending(null);
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    useRightPanelStore.getState().openDevice(threadRef, {
      remote: { environmentId, sessionId, label: machine.label },
      hostId: result.value.hostId,
      deviceId: result.value.deviceId,
      platform: device.platform,
      name: device.name,
    });
  };
  return (
    <section className={threadRef ? "space-y-2 text-sm" : "space-y-2 p-3 text-sm"}>
      <div className="flex items-center justify-between gap-2">
        <Laptop aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-medium text-foreground">{machine.label} · T3 Connect</h3>
          <p className="truncate text-xs text-muted-foreground">{machine.host}</p>
        </div>
        {threadRef && (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => (error ? refresh() : void list({ environmentId, input: {} }))}
          >
            <T>Refresh devices</T>
          </Button>
        )}
      </div>
      {failure || error ? (
        <p role="alert" className="text-xs text-destructive">
          {failure ?? error}
        </p>
      ) : null}
      {threadRef ? (
        devices.length ? (
          <DiscoveryList>
            {devices.map((device) => (
              <div key={device.id} className="flex items-center gap-3 p-3">
                <span className="grid size-8 shrink-0 place-items-center rounded-md border border-border/60">
                  <Smartphone aria-hidden className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-foreground">{device.name}</span>
                  <span className="text-xs">
                    {device.version} ·{" "}
                    {device.booted
                      ? gt({ context: "device state" })`Running`
                      : gt({ context: "device state" })`Stopped`}
                  </span>
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending !== null}
                  onClick={() => void select(device)}
                  aria-label={
                    device.booted
                      ? gt`Open ${{ name: machine.label + " · " + device.name }}`
                      : gt`Start ${{ name: machine.label + " · " + device.name }}`
                  }
                >
                  {device.booted ? <ArrowUpRight /> : <Play />}
                  {pending === device.id
                    ? gt`Opening device…`
                    : device.booted
                      ? gt({ context: "verb, opens a running device" })`Open`
                      : gt({ context: "verb, boots a device" })`Start`}
                </Button>
              </div>
            ))}
          </DiscoveryList>
        ) : (
          !error && (
            <p className="text-xs">
              {state.hostStatus === "ready"
                ? gt`No simulators or emulators were found on this environment.`
                : (state.hostStatusDetail ?? gt`Finding devices…`)}
            </p>
          )
        )
      ) : (
        <div className="text-xs text-muted-foreground">
          {devices.map((device) => device.name).join(" · ") ||
            state.hosts
              .find((host) => host.kind === "local")
              ?.platforms.filter((p) => p.available)
              .map((p) => (p.platform === "ios" ? "iOS" : "Android"))
              .join(" · ")}
        </div>
      )}
    </section>
  );
}
