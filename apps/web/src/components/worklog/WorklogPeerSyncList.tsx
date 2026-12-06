import type { WorklogPeerSyncStatus } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { formatRelativeTimeLabel } from "~/timestampFormat";

/** Freshness of each linked environment this client sees only through a cached copy. */
export function WorklogPeerSyncList(props: {
  readonly peers: ReadonlyArray<WorklogPeerSyncStatus>;
  readonly nowMs: number;
}) {
  const gt = useGT();
  if (props.peers.length === 0) return null;

  const describe = (peer: WorklogPeerSyncStatus) => {
    const synced =
      peer.lastSyncedAt !== null ? formatRelativeTimeLabel(peer.lastSyncedAt, props.nowMs) : null;
    switch (peer.state) {
      case "synced":
        return synced !== null ? gt("Synced {time}", { time: synced }) : gt("Synced");
      case "pending":
        return gt("Waiting for the first sync");
      case "failed":
        return synced !== null
          ? gt("Sync failed. Last synced {time}", { time: synced })
          : gt("Sync failed");
      case "unsupported":
        return gt("Update this environment to sync its worklog");
    }
  };

  return (
    <div className="space-y-1.5">
      <div className="text-xs font-medium text-muted-foreground">{gt("Linked environments")}</div>
      <ul className="space-y-1">
        {props.peers.map((peer) => (
          <li key={peer.environmentId} className="flex min-w-0 flex-col text-xs">
            <span className="truncate">{peer.label ?? peer.environmentId}</span>
            <span
              className={
                peer.state === "failed" || peer.state === "unsupported"
                  ? "text-destructive"
                  : "text-muted-foreground"
              }
            >
              {describe(peer)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
