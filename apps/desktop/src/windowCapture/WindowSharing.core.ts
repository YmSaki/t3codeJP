import type {
  DesktopWindowShare,
  WindowShareConnection,
} from "@t3tools/contracts/desktopWindowCapture";

const SHARE_MILLIS = 5 * 60 * 1000;

interface WindowShare extends DesktopWindowShare {
  readonly connection: WindowShareConnection;
  readonly windowId: number;
}

export type WindowShares = ReadonlyArray<WindowShare>;

export function sameConnection(left: WindowShareConnection, right: WindowShareConnection) {
  return left.authSessionId === right.authSessionId && left.mcpSessionId === right.mcpSessionId;
}

export function requestWindowShare(
  shares: WindowShares,
  request: Pick<WindowShare, "connection" | "windowId" | "windowTitle" | "clientLabel" | "id">,
  now: number,
  firstCode: number,
): WindowShares {
  const current = liveWindowShares(shares, now);
  if (current.some((share) => sameConnection(share.connection, request.connection))) return current;
  const usedCodes = new Set(current.map((share) => share.approvalCode));
  let code = firstCode;
  while (usedCodes.has(formatApprovalCode(code))) {
    code = (code + 1) % 1_000_000;
  }
  return [
    ...current,
    {
      ...request,
      approvalCode: formatApprovalCode(code),
      status: "pending",
      input: "idle",
      expiresAt: now + SHARE_MILLIS,
    },
  ];
}

function formatApprovalCode(code: number): string {
  return String(code).padStart(6, "0");
}

export function liveWindowShares(shares: WindowShares, now: number): WindowShares {
  return shares.filter((share) => share.expiresAt > now);
}

export function approveWindowShare(
  shares: WindowShares,
  id: string,
  windowId: number,
  now: number,
): WindowShares {
  return liveWindowShares(shares, now).map((share) =>
    share.id === id && share.status === "pending" && share.windowId === windowId
      ? { ...share, status: "active", expiresAt: now + SHARE_MILLIS }
      : share,
  );
}

export function canReleaseWindowObservation(
  shares: WindowShares,
  captured: WindowShares[number],
  now: number,
): boolean {
  return liveWindowShares(shares, now).some(
    (share) =>
      share.id === captured.id && share.windowId === captured.windowId && share.status === "active",
  );
}

export function requestWindowInput(shares: WindowShares, id: string): WindowShares {
  return shares.map((share) =>
    share.id === id && share.status === "active" && share.input === "idle"
      ? { ...share, input: "pending" }
      : share,
  );
}

export function approveWindowInput(
  shares: WindowShares,
  id: string,
  windowId: number,
  now: number,
): WindowShares {
  return liveWindowShares(shares, now).map((share) =>
    share.id === id &&
    share.windowId === windowId &&
    share.status === "active" &&
    share.input === "pending"
      ? { ...share, input: "active" }
      : share,
  );
}
