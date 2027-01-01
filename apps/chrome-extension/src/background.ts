// oxlint-disable effecttsgo/global-timers, effecttsgo/global-fetch -- Chrome service workers run outside Effect fibers.
import type {
  ChromeExtensionMessage,
  ChromeExtensionServerMessage,
} from "@t3tools/contracts/chromeExtension";

import {
  browserFromBrands,
  decodeConnectionCode,
  retryDelaySeconds,
  socketUrl,
  type ExtensionState,
} from "./connection.ts";
import {
  CHROME_EXTENSION_INCOMPATIBLE_CLOSE_CODE,
  CHROME_EXTENSION_PROTOCOL_VERSION,
  CHROME_EXTENSION_REPLACED_CLOSE_CODE,
  CHROME_EXTENSION_ROUTE,
  CHROME_EXTENSION_PAIRING_LABEL,
  isChromeExtensionServer,
} from "@t3tools/contracts/chromeExtensionProtocol";
import { PreviewSession } from "./preview.ts";

const PING_INTERVAL_MS = 20_000;
// The web app may run in this same browser; its session cookie would outrank the extension's
// token and fail the server's origin check, so requests never carry cookies.
const NO_COOKIES = { credentials: "omit", redirect: "error" } as const;
const KEEPALIVE_ALARM = "t3-keepalive";
const BOOTSTRAP_TOKEN_TYPE = "urn:t3:params:oauth:token-type:environment-bootstrap";
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";

interface Pairing {
  readonly serverUrl: string;
  readonly accessToken: string;
  readonly replaced: boolean;
}

let state: ExtensionState = { state: "unpaired" };
let socket: WebSocket | null = null;
let previews: PreviewSession | null = null;
let generation = 0;
let attempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
const setState = (next: ExtensionState) => {
  state = next;
  void chrome.runtime.sendMessage({ type: "state", state }).catch(() => {});
};

const readPairing = async (): Promise<Pairing | null> => {
  const stored = await chrome.storage.local.get(["serverUrl", "accessToken", "replaced"]);
  const { serverUrl, accessToken } = stored;
  return typeof serverUrl === "string" && typeof accessToken === "string"
    ? { serverUrl, accessToken, replaced: stored.replaced === true }
    : null;
};

const isCurrent = (ws: WebSocket) => socket === ws && ws.readyState === WebSocket.OPEN;

const send = (ws: WebSocket, message: ChromeExtensionMessage) => {
  if (isCurrent(ws)) ws.send(JSON.stringify(message));
};

const clearConnection = () => {
  previews?.dispose();
  previews = null;
  if (retryTimer !== null) clearTimeout(retryTimer);
  if (pingTimer !== null) clearInterval(pingTimer);
  retryTimer = null;
  pingTimer = null;
};

const scheduleRetry = (serverUrl: string) => {
  const seconds = retryDelaySeconds(attempt++);
  setState({ state: "disconnected", serverUrl, retryInSeconds: seconds });
  retryTimer = setTimeout(() => void connect(), seconds * 1000);
};

async function connect(): Promise<void> {
  if (socket !== null || state.state === "connecting") return;
  const active = ++generation;
  clearConnection();
  const pairing = await readPairing();
  if (active !== generation) return;
  if (pairing === null || !isChromeExtensionServer(new URL(pairing.serverUrl)))
    return setState({ state: "unpaired" });
  if (pairing.replaced) return setState({ state: "replaced", serverUrl: pairing.serverUrl });
  setState({ state: "connecting", serverUrl: pairing.serverUrl });
  let ticket: string;
  try {
    const response = await fetch(new URL("/api/auth/websocket-ticket/media", pairing.serverUrl), {
      ...NO_COOKIES,
      method: "POST",
      headers: { authorization: `Bearer ${pairing.accessToken}` },
    });
    if (active !== generation) return;
    if (response.status === 401 || response.status === 403) {
      return setState({ state: "unauthorized", serverUrl: pairing.serverUrl });
    }
    if (!response.ok) throw new Error(`ticket ${response.status}`);
    ticket = ((await response.json()) as { ticket: string }).ticket;
    if (typeof ticket !== "string" || !ticket) throw new Error("Missing ticket");
  } catch {
    if (active === generation) scheduleRetry(pairing.serverUrl);
    return;
  }
  if (active !== generation) return;
  const ws = new WebSocket(socketUrl(pairing.serverUrl, CHROME_EXTENSION_ROUTE, ticket));
  socket = ws;
  let helloSent = false;
  ws.addEventListener("open", () => {
    if (!isCurrent(ws) || helloSent) return;
    const data = (
      navigator as { userAgentData?: { brands?: Array<{ brand: string; version: string }> } }
    ).userAgentData;
    send(ws, {
      type: "hello",
      protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
      extensionVersion: chrome.runtime.getManifest().version,
      browser: browserFromBrands(data?.brands, navigator.userAgent),
    });
    helloSent = true;
    // A message every 20 seconds keeps the service worker alive while connected.
    pingTimer = setInterval(() => send(ws, { type: "ping" }), PING_INTERVAL_MS);
  });
  ws.addEventListener("message", (event) => {
    if (!isCurrent(ws) || !helloSent || typeof event.data !== "string") return;
    let message: ChromeExtensionServerMessage;
    try {
      message = JSON.parse(event.data) as ChromeExtensionServerMessage;
    } catch {
      return;
    }
    if (message?.type === "welcome") {
      if (
        message.protocolVersion !== CHROME_EXTENSION_PROTOCOL_VERSION ||
        typeof message.serverVersion !== "string" ||
        Object.keys(message).length !== 3
      ) {
        ws.close(CHROME_EXTENSION_INCOMPATIBLE_CLOSE_CODE);
        return;
      }
      if (previews) return;
      previews = new PreviewSession({
        isCurrent: () => isCurrent(ws),
        send: (result) => send(ws, result),
        close: () => ws.close(),
      });
      attempt = 0;
      setState({
        state: "connected",
        serverUrl: pairing.serverUrl,
        serverVersion: message.serverVersion,
      });
      return;
    }
    if (!previews || (message?.type !== "open" && message?.type !== "status")) return;
    void previews.handle(message);
  });
  ws.addEventListener("close", (event) => {
    if (socket !== ws) return;
    socket = null;
    clearConnection();
    if (event.code === CHROME_EXTENSION_INCOMPATIBLE_CLOSE_CODE)
      return setState({ state: "incompatible", serverUrl: pairing.serverUrl });
    // Another browser took over; reconnecting would take it back, so wait for the user.
    if (event.code === CHROME_EXTENSION_REPLACED_CLOSE_CODE) {
      void chrome.storage.local.set({ replaced: true });
      return setState({ state: "replaced", serverUrl: pairing.serverUrl });
    }
    scheduleRetry(pairing.serverUrl);
  });
}

const disconnect = () => {
  ++generation;
  state = { state: "unpaired" };
  clearConnection();
  const ws = socket;
  socket = null;
  ws?.close();
};

const pair = async (code: string): Promise<{ ok: boolean; error?: string }> => {
  const decoded = decodeConnectionCode(code);
  if (decoded === undefined) return { ok: false, error: "invalidCode" };
  try {
    const response = await fetch(new URL("/oauth/token", decoded.url), {
      ...NO_COOKIES,
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: TOKEN_EXCHANGE,
        subject_token: decoded.credential,
        subject_token_type: BOOTSTRAP_TOKEN_TYPE,
        requested_token_type: ACCESS_TOKEN_TYPE,
        client_label: CHROME_EXTENSION_PAIRING_LABEL,
      }),
    });
    if (!response.ok) return { ok: false, error: "rejected" };
    const { access_token: accessToken } = (await response.json()) as { access_token: string };
    if (typeof accessToken !== "string" || !accessToken) return { ok: false, error: "rejected" };
    await chrome.storage.local.set({ serverUrl: decoded.url, accessToken, replaced: false });
    disconnect();
    attempt = 0;
    void connect();
    return { ok: true };
  } catch {
    return { ok: false, error: "unreachable" };
  }
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const { type, code } = (message ?? {}) as { type?: string; code?: string };
  switch (type) {
    case "getState":
      sendResponse(state);
      return;
    case "pair":
      void pair(code ?? "").then(sendResponse);
      return true;
    case "reconnect":
      attempt = 0;
      disconnect();
      void chrome.storage.local.remove("replaced").then(connect);
      sendResponse({});
      return;
    case "forget":
      disconnect();
      void chrome.storage.local
        .remove(["serverUrl", "accessToken", "replaced"])
        .then(() => setState({ state: "unpaired" }));
      sendResponse({});
      return;
  }
});

// Chrome may stop an idle service worker; the alarm wakes it to reconnect.
void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM && state.state === "disconnected" && retryTimer === null)
    void connect();
});
chrome.runtime.onStartup.addListener(() => void connect());
chrome.runtime.onInstalled.addListener(() => void connect());
void connect();
