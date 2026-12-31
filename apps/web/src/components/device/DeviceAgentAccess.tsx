import type { ConnectDeviceExchange } from "@t3tools/contracts/device";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect, useEffectEvent, useState } from "react";
import { useGT } from "gt-react";
import { exchangeDeviceControl } from "~/cloud/linkEnvironmentAtoms";
import { useAtomCommand } from "~/state/use-atom-command";
import { useDeviceState } from "~/state/device";
import { randomUUID } from "~/lib/utils";
import { Button } from "../ui/button";
import type { DeviceStreamSession } from "./deviceStreamSession";
import { deviceFrame, sendDeviceOperation } from "./connectedDeviceInput";

interface Props {
  thread: ScopedThreadRef;
  environmentId: EnvironmentId;
  session: {
    canvas: HTMLCanvasElement;
    stream: Pick<DeviceStreamSession["stream"], "sendTouch" | "sendText">;
  };
  rotation: number;
}

export function DeviceAgentAccess(props: Props) {
  const local = useDeviceState(props.thread.environmentId);
  const remote = useDeviceState(props.environmentId);
  if (
    ![local, remote].every(
      (s) =>
        s.loaded && !s.error && s.state.hostStatus !== "disabled" && s.state.agentAccessEnabled,
    )
  )
    return null;
  return <AgentGrant key={props.thread.threadId} {...props} />;
}

function AgentGrant({ thread, session, rotation }: Props) {
  const gt = useGT();
  const [grant, setGrant] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const exchange = useAtomCommand(exchangeDeviceControl, { reportFailure: false });
  const run = useEffectEvent(async (grantId: string, signal: AbortSignal) => {
    let reply: ConnectDeviceExchange["reply"];
    while (!signal.aborted && !document.hidden) {
      const result = await exchange(
        {
          target: { environmentId: thread.environmentId },
          payload: { threadId: thread.threadId, grantId, ...(reply && { reply }) },
        },
        { signal },
      );
      if (signal.aborted || document.hidden) return;
      if (result._tag === "Failure") throw new Error("Device control unavailable");
      reply = undefined;
      const request = result.value.request;
      if (!request) continue;
      await sendDeviceOperation(session.stream, request.operation, grantId, signal);
      if (signal.aborted || document.hidden) return;
      reply = {
        requestId: request.requestId,
        frame: deviceFrame(session.canvas, rotation, grantId),
      };
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Permission only lives while this visible stream owns the pending desktop request.
  useEffect(() => {
    if (!grant) return;
    const controller = new AbortController();
    const stop = () => {
      controller.abort();
      setGrant(null);
    };
    document.addEventListener("visibilitychange", stop);
    void run(grant, controller.signal).catch(() => {
      if (!controller.signal.aborted) {
        stop();
        setFailed(true);
      }
    });
    return () => {
      controller.abort();
      document.removeEventListener("visibilitychange", stop);
    };
  }, [grant]);
  return (
    <div className="absolute top-1 left-1 z-20">
      <Button
        variant={grant ? "destructive" : "outline"}
        size="xs"
        aria-pressed={!!grant}
        onClick={() => {
          setFailed(false);
          setGrant(grant ? null : randomUUID());
        }}
      >
        {grant ? gt`Stop sharing` : failed ? gt`Retry` : gt`Allow agents to control devices`}
      </Button>
    </div>
  );
}
