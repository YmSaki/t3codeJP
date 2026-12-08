// @effect-diagnostics globalTimers:off globalFetch:off - A plain service worker; Effect would only add bundle weight.
import type {
  ChromeExtensionMessage,
  ChromeExtensionRequest,
  ChromeExtensionServerMessage,
} from "@t3tools/contracts";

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
} from "./protocol.ts";

const PING_INTERVAL_MS = 20_000;
// The web app may run in this same browser; its session cookie would outrank the extension's
// token and fail the server's origin check, so requests never carry cookies.
const NO_COOKIES = { credentials: "omit" } as const;
const KEEPALIVE_ALARM = "t3-keepalive";
const GROUP_TITLE = "T3 Code";
const BOOTSTRAP_TOKEN_TYPE = "urn:t3:params:oauth:token-type:environment-bootstrap";
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";

interface Pairing {
  readonly serverUrl: string;
  readonly accessToken: string;
}

let state: ExtensionState = { state: "unpaired" };
let socket: WebSocket | null = null;
let attempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
/** Tabs this extension holds the debugger of, for the server. */
const attached = new Set<number>();
let groupId: number | null = null;

const setState = (next: ExtensionState) => {
  state = next;
  void chrome.runtime.sendMessage({ type: "state", state }).catch(() => {});
};

const readPairing = async (): Promise<Pairing | null> => {
  const stored = await chrome.storage.local.get(["serverUrl", "accessToken"]);
  const { serverUrl, accessToken } = stored;
  return typeof serverUrl === "string" && typeof accessToken === "string"
    ? { serverUrl, accessToken }
    : null;
};

const send = (message: ChromeExtensionMessage) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
};

const stopTimers = () => {
  if (retryTimer !== null) clearTimeout(retryTimer);
  if (pingTimer !== null) clearInterval(pingTimer);
  retryTimer = null;
  pingTimer = null;
};

const detachAll = async () => {
  for (const tabId of attached) {
    attached.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }
};

const scheduleRetry = (serverUrl: string) => {
  const seconds = retryDelaySeconds(attempt++);
  setState({ state: "disconnected", serverUrl, retryInSeconds: seconds });
  retryTimer = setTimeout(() => void connect(), seconds * 1000);
};

async function connect(): Promise<void> {
  if (socket !== null) return;
  stopTimers();
  const pairing = await readPairing();
  if (pairing === null) return setState({ state: "unpaired" });
  setState({ state: "connecting", serverUrl: pairing.serverUrl });
  let ticket: string;
  try {
    const response = await fetch(new URL("/api/auth/websocket-ticket/media", pairing.serverUrl), {
      ...NO_COOKIES,
      method: "POST",
      headers: { authorization: `Bearer ${pairing.accessToken}` },
    });
    if (response.status === 401 || response.status === 403) {
      return setState({ state: "unauthorized", serverUrl: pairing.serverUrl });
    }
    if (!response.ok) throw new Error(`ticket ${response.status}`);
    ticket = ((await response.json()) as { ticket: string }).ticket;
  } catch {
    return scheduleRetry(pairing.serverUrl);
  }
  const ws = new WebSocket(socketUrl(pairing.serverUrl, CHROME_EXTENSION_ROUTE, ticket));
  socket = ws;
  ws.addEventListener("open", () => {
    const data = (
      navigator as { userAgentData?: { brands?: Array<{ brand: string; version: string }> } }
    ).userAgentData;
    send({
      type: "hello",
      protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
      extensionVersion: chrome.runtime.getManifest().version,
      browser: browserFromBrands(data?.brands, navigator.userAgent),
    });
    // A message every 20 seconds keeps the service worker alive while connected.
    pingTimer = setInterval(() => send({ type: "ping" }), PING_INTERVAL_MS);
  });
  ws.addEventListener("message", (event) => {
    let message: ChromeExtensionServerMessage;
    try {
      message = JSON.parse(String(event.data)) as ChromeExtensionServerMessage;
    } catch {
      return;
    }
    if (message.type === "welcome") {
      attempt = 0;
      setState({
        state: "connected",
        serverUrl: pairing.serverUrl,
        serverVersion: message.serverVersion,
      });
      return;
    }
    if (message.type === "request") void handle(message.request);
  });
  ws.addEventListener("close", (event) => {
    if (socket !== ws) return;
    socket = null;
    stopTimers();
    void detachAll();
    if (event.code === CHROME_EXTENSION_INCOMPATIBLE_CLOSE_CODE)
      return setState({ state: "incompatible", serverUrl: pairing.serverUrl });
    // Another browser took over; reconnecting would take it back, so wait for the user.
    if (event.code === CHROME_EXTENSION_REPLACED_CLOSE_CODE)
      return setState({ state: "replaced", serverUrl: pairing.serverUrl });
    scheduleRetry(pairing.serverUrl);
  });
}

const disconnect = async () => {
  stopTimers();
  const ws = socket;
  socket = null;
  ws?.close();
  await detachAll();
};

/** Agent tabs open in the background and share one tab group, so they stay out of the way. */
const openTab = async (url: string) => {
  const tab = await chrome.tabs.create({ url, active: false });
  if (tab.id === undefined) throw new Error("Chrome did not open the tab.");
  try {
    const group = await chrome.tabs.group({
      tabIds: [tab.id],
      ...(groupId === null ? {} : { groupId }),
    });
    if (group !== groupId) {
      groupId = group;
      await chrome.tabGroups.update(group, { title: GROUP_TITLE, color: "grey" });
    }
  } catch {
    // The group was closed or lives in another window; a fresh one is made next time.
    groupId = null;
  }
  return { tabId: tab.id };
};

const run = async (request: ChromeExtensionRequest): Promise<unknown> => {
  switch (request.type) {
    case "openTab":
      return openTab(request.url);
    case "closeTab":
      attached.delete(request.tabId);
      await chrome.tabs.remove(request.tabId).catch(() => {});
      return {};
    case "attach":
      await chrome.debugger.attach({ tabId: request.tabId }, "1.3");
      attached.add(request.tabId);
      return {};
    case "detach":
      attached.delete(request.tabId);
      await chrome.debugger.detach({ tabId: request.tabId }).catch(() => {});
      return {};
    case "tabInfo": {
      const tab = await chrome.tabs.get(request.tabId);
      return {
        tabId: request.tabId,
        url: tab.url ?? tab.pendingUrl ?? "",
        title: tab.title ?? "",
        userAgent: navigator.userAgent,
      };
    }
    case "cdp":
      return chrome.debugger.sendCommand(
        {
          tabId: request.tabId,
          ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        },
        request.method,
        request.params,
      );
  }
};

async function handle(request: ChromeExtensionRequest) {
  try {
    const result = await run(request);
    send({ type: "result", id: request.id, result: result ?? {} });
  } catch (cause) {
    send({
      type: "result",
      id: request.id,
      error: cause instanceof Error ? cause.message : String(cause),
    });
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined || !attached.has(source.tabId)) return;
  send({
    type: "cdpEvent",
    tabId: source.tabId,
    method,
    ...(params === undefined ? {} : { params }),
    ...(source.sessionId === undefined ? {} : { sessionId: source.sessionId }),
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined || !attached.delete(source.tabId)) return;
  send({ type: "detached", tabId: source.tabId, reason });
});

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
        client_label: "Chrome extension",
      }),
    });
    if (!response.ok) return { ok: false, error: "rejected" };
    const { access_token: accessToken } = (await response.json()) as { access_token: string };
    await disconnect();
    await chrome.storage.local.set({ serverUrl: decoded.url, accessToken });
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
      void disconnect().then(connect);
      sendResponse({});
      return;
    case "forget":
      void disconnect()
        .then(() => chrome.storage.local.remove(["serverUrl", "accessToken"]))
        .then(() => setState({ state: "unpaired" }));
      sendResponse({});
      return;
  }
});

// Chrome may stop an idle service worker; the alarm wakes it to reconnect.
void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM && socket === null && retryTimer === null) void connect();
});
chrome.runtime.onStartup.addListener(() => void connect());
chrome.runtime.onInstalled.addListener(() => void connect());
void connect();
