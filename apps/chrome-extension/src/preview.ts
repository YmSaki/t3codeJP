import type {
  ChromeExtensionAction,
  ChromeExtensionMessage,
} from "@t3tools/contracts/chromeExtension";

type Result = Extract<ChromeExtensionMessage, { type: "result" }>;
type Connection = {
  isCurrent(): boolean;
  send(result: Result): void;
  close(): void;
};

interface Preview {
  readonly url: string;
  outcome: "loading" | "ready";
  started: boolean;
}

const validKey = (key: unknown): key is string =>
  typeof key === "string" && key.length > 0 && key.length <= 256 && key.trim() === key;

const validUrl = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 4096 || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password &&
    url.href === value
  );
};

export class PreviewSession {
  private readonly connection: Connection;
  private readonly requests = new Set<string>();
  private readonly tabs = new Map<string, Preview | null>();
  private readonly keys = new Map<number, string>();

  constructor(connection: Connection) {
    this.connection = connection;
  }

  private stopWatching() {
    chrome.tabs.onRemoved.removeListener(this.remove);
    chrome.tabs.onReplaced.removeListener(this.replace);
    chrome.tabs.onUpdated.removeListener(this.update);
  }

  dispose() {
    if (this.keys.size) this.stopWatching();
    this.keys.clear();
    this.tabs.clear();
    this.requests.clear();
  }

  private readonly replace = (_added: number, removed: number) => this.remove(removed);

  private readonly remove = (id: number) => {
    const key = this.keys.get(id);
    if (key === undefined) return;
    this.keys.delete(id);
    this.tabs.set(key, null);
    if (!this.keys.size) this.stopWatching();
  };

  private readonly update = (id: number, change: { status?: string }) => {
    const key = this.keys.get(id);
    if (key === undefined) return;
    const tab = this.tabs.get(key);
    if (!tab) return;
    // Chrome can emit the initial loading event after create resolves.
    if (change.status === "loading" && !tab.started && tab.outcome === "loading") {
      tab.started = true;
    } else if (Object.hasOwn(change, "url") || (change.status && change.status !== "complete")) {
      this.remove(id);
    } else if (change.status === "complete") {
      tab.outcome = "ready";
    }
  };

  async handle(action: ChromeExtensionAction) {
    const { requestId, tabKey, url } = action;
    if (!validKey(requestId) || this.requests.has(requestId)) return;
    // End the session instead of evicting IDs that could then be replayed.
    if (this.requests.size >= 4096) return this.connection.close();
    this.requests.add(requestId);
    const reply = (outcome: Result["outcome"]) =>
      this.connection.send({ type: "result", requestId, outcome });

    if (Object.keys(action).length !== 4 || !validKey(tabKey) || !validUrl(url))
      return reply("failed");
    if (action.type === "status") {
      const tab = this.tabs.get(tabKey);
      return reply(tab?.url === url ? tab.outcome : "failed");
    }
    if (this.tabs.has(tabKey)) return reply("failed");
    this.tabs.set(tabKey, null);
    let tab;
    try {
      tab = await chrome.tabs.create({ active: false, url });
    } catch {
      return reply("failed");
    }
    if (!this.connection.isCurrent()) return;
    const { id, status } = tab;
    if (
      id === undefined ||
      !Number.isSafeInteger(id) ||
      id < 0 ||
      this.keys.has(id) ||
      (status !== "complete" && status !== "loading")
    )
      return reply("failed");
    const outcome = status === "complete" ? "ready" : "loading";
    if (!this.keys.size) {
      chrome.tabs.onRemoved.addListener(this.remove);
      chrome.tabs.onReplaced.addListener(this.replace);
      chrome.tabs.onUpdated.addListener(this.update);
    }
    this.keys.set(id, tabKey);
    this.tabs.set(tabKey, { url, outcome, started: false });
    reply(outcome);
  }
}
