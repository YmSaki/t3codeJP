import type { ConnectionTarget } from "@t3tools/client-runtime/connection";
import type { ChromeExtensionStatus } from "@t3tools/contracts/chromeExtension";
import { isChromeExtensionServer } from "@t3tools/contracts/chromeExtensionProtocol";
import type {
  ExecutionEnvironmentCapabilities,
  ScopedThreadRef,
} from "@t3tools/contracts/environment";

export function chromeExtensionAccess(
  target: ConnectionTarget,
  capabilities: Pick<
    ExecutionEnvironmentCapabilities,
    "chromeExtensionControl" | "chromeExtensionPairing"
  >,
  client: { desktop: boolean; canControl: boolean },
  thread?: ScopedThreadRef,
) {
  if (target._tag !== "PrimaryConnectionTarget") return null;
  if (thread && thread.environmentId !== target.environmentId) return null;
  const http = URL.parse(target.httpBaseUrl);
  const socket = URL.parse(target.wsBaseUrl);
  if (!http || !isChromeExtensionServer(http) || !socket) return null;
  if (socket.protocol !== "ws:" && socket.protocol !== "wss:") return null;
  socket.protocol = socket.protocol === "ws:" ? "http:" : "https:";
  if (!isChromeExtensionServer(socket)) return null;
  if (client.desktop && capabilities.chromeExtensionControl === true && client.canControl)
    return "control";
  return !thread && capabilities.chromeExtensionPairing === true ? "pairing" : null;
}

export type ChromeControlState = NonNullable<
  Extract<ChromeExtensionStatus, { state: "connected" }>["control"]
>;

export function chromeExtensionConsent(
  control: ChromeControlState | undefined,
  thread: ScopedThreadRef,
) {
  return control?.enabled && control.pending?.threadId === thread.threadId ? control.pending : null;
}
