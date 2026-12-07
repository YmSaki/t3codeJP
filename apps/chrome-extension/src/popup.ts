import type { ExtensionState } from "./connection.ts";

const t = (name: string, substitutions?: string | string[]) =>
  chrome.i18n.getMessage(name, substitutions);
const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const status = element<HTMLParagraphElement>("status");
const error = element<HTMLParagraphElement>("error");
const code = element<HTMLTextAreaElement>("code");
const connect = element<HTMLButtonElement>("connect");
const reconnect = element<HTMLButtonElement>("reconnect");
const forget = element<HTMLButtonElement>("forget");

code.placeholder = t("codePlaceholder");
connect.textContent = t("connect");
reconnect.textContent = t("reconnect");
forget.textContent = t("forget");

const host = (serverUrl: string) => new URL(serverUrl).host;

const statusText = (state: ExtensionState) => {
  switch (state.state) {
    case "unpaired":
      return t("statusUnpaired");
    case "connecting":
      return t("statusConnecting", host(state.serverUrl));
    case "connected":
      return t("statusConnected", host(state.serverUrl));
    case "disconnected":
      return t("statusDisconnected", [host(state.serverUrl), String(state.retryInSeconds)]);
    case "unauthorized":
      return t("statusUnauthorized", host(state.serverUrl));
    case "incompatible":
      return t("statusIncompatible", host(state.serverUrl));
    case "replaced":
      return t("statusReplaced", host(state.serverUrl));
  }
};

const render = (state: ExtensionState) => {
  status.textContent = statusText(state);
  const paired = state.state !== "unpaired";
  reconnect.hidden = !paired || state.state === "connected" || state.state === "connecting";
  forget.hidden = !paired;
};

chrome.runtime.onMessage.addListener((message) => {
  const { type, state } = (message ?? {}) as { type?: string; state?: ExtensionState };
  if (type === "state" && state) render(state);
});

connect.addEventListener("click", async () => {
  error.hidden = true;
  connect.disabled = true;
  const result = await chrome.runtime.sendMessage<{ ok: boolean; error?: string }>({
    type: "pair",
    code: code.value,
  });
  connect.disabled = false;
  if (result.ok) {
    code.value = "";
    return;
  }
  error.textContent = t(
    result.error === "invalidCode"
      ? "errorInvalidCode"
      : result.error === "rejected"
        ? "errorRejected"
        : "errorUnreachable",
  );
  error.hidden = false;
});
reconnect.addEventListener("click", () => void chrome.runtime.sendMessage({ type: "reconnect" }));
forget.addEventListener("click", () => void chrome.runtime.sendMessage({ type: "forget" }));

void chrome.runtime.sendMessage<ExtensionState>({ type: "getState" }).then(render);
