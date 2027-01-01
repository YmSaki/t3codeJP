import { expect, it, vi } from "vite-plus/test";
import {
  CHROME_EXTENSION_PROTOCOL_VERSION,
  CHROME_EXTENSION_REPLACED_CLOSE_CODE,
} from "@t3tools/contracts/chromeExtensionProtocol";
import type { ExtensionState } from "./connection.ts";

it("leaves the replacement browser in control when Chrome restarts the worker", async () => {
  const stored = { serverUrl: "http://127.0.0.1:3773", accessToken: "fixture", replaced: false };
  let sockets = 0;
  let notify: (state: ExtensionState) => void;
  const event = { addListener: () => {} };
  vi.stubGlobal("chrome", {
    alarms: { create: async () => {}, onAlarm: event },
    runtime: {
      onStartup: event,
      onInstalled: event,
      onMessage: event,
      sendMessage: async ({ state }: { state: ExtensionState }) => {
        if (state.state !== "connecting") notify(state);
      },
    },
    storage: {
      local: {
        get: async () => ({ ...stored }),
        set: async (patch: Partial<typeof stored>) => {
          Object.assign(stored, patch);
        },
      },
    },
  });
  vi.stubGlobal("fetch", async () => Response.json({ ticket: "fixture" }));
  vi.stubGlobal(
    "WebSocket",
    class extends EventTarget {
      constructor() {
        super();
        sockets++;
        queueMicrotask(() =>
          this.dispatchEvent(
            Object.assign(new Event("close"), {
              code: CHROME_EXTENSION_REPLACED_CLOSE_CODE,
            }),
          ),
        );
      }
    },
  );

  try {
    for (let boot = 0; boot < 2; boot++) {
      vi.resetModules();
      const next = new Promise<ExtensionState>((resolve) => {
        notify = resolve;
      });
      await import("./background.ts");
      expect((await next).state).toBe("replaced");
    }
    expect(sockets).toBe(1);
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});

function event<Args extends unknown[]>() {
  let handle: ((...args: Args) => void) | undefined;
  return {
    addListener(listener: typeof handle) {
      handle = listener;
    },
    removeListener(listener: typeof handle) {
      if (handle === listener) handle = undefined;
    },
    emit: (...args: Args) => handle?.(...args),
  };
}

const welcome = {
  type: "welcome",
  protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
  serverVersion: "1.0",
};
const open = { type: "open", requestId: "req-1", tabKey: "preview-1", url: "https://example.org/" };

async function setup() {
  const onUpdated = event<[number, { status?: string }]>();
  const onRemoved = event<[number]>();
  const onReplaced = event<[number, number]>();
  const onMessage = event<[unknown, unknown, () => void]>();
  const create = vi.fn(async (): Promise<{ id?: number; status: string }> => ({
    id: 42,
    status: "loading",
  }));
  const unused = { addListener: () => {} };
  vi.stubGlobal("chrome", {
    tabs: { create, onUpdated, onRemoved, onReplaced },
    alarms: { create: async () => {}, onAlarm: unused },
    runtime: {
      getManifest: () => ({ version: "1.0" }),
      onStartup: unused,
      onInstalled: unused,
      onMessage,
      sendMessage: async () => {},
    },
    storage: {
      local: {
        get: async () => ({ serverUrl: "http://127.0.0.1:3773", accessToken: "fixture" }),
        remove: async () => {},
        set: async () => {},
      },
    },
  });
  vi.stubGlobal("fetch", async () => Response.json({ ticket: "fixture" }));
  let latest: Socket;
  let connected: (ws: Socket) => void;
  const nextSocket = () =>
    new Promise<Socket>((resolve) => {
      connected = resolve;
    });
  class Socket extends EventTarget {
    static readonly OPEN = 1;
    readyState = Socket.OPEN;
    sent: unknown[] = [];
    constructor() {
      super();
      latest = this;
      connected(this);
    }
    send(data: string) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(
        Object.assign(new Event("close"), { code: CHROME_EXTENSION_REPLACED_CLOSE_CODE }),
      );
    }
    receive(message: unknown) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
    }
    start() {
      this.dispatchEvent(new Event("open"));
      this.receive(welcome);
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  const first = nextSocket();
  await import("./background.ts");
  const socket = await first;
  return {
    socket,
    create,
    onUpdated,
    onRemoved,
    onReplaced,
    reconnect() {
      const next = nextSocket();
      onMessage.emit({ type: "reconnect" }, {}, () => {});
      return next;
    },
    [Symbol.dispose]() {
      latest.close();
      vi.unstubAllGlobals();
      vi.resetModules();
    },
  };
}

it("opens only an inactive preview, reports only its state and rejects replay", async () => {
  using worker = await setup();
  const { socket, create, onUpdated } = worker;
  socket.receive(open);
  socket.dispatchEvent(new Event("open"));
  socket.receive(open);
  expect(create).not.toHaveBeenCalled();
  socket.receive(welcome);
  socket.receive(open);
  socket.receive(open);
  await create.mock.results[0]?.value;
  expect(create.mock.calls).toEqual([[{ active: false, url: open.url }]]);
  onUpdated.emit(42, { status: "loading" });
  const check = { ...open, type: "status", requestId: "check" };
  socket.receive(check);
  onUpdated.emit(99, { status: "complete" });
  socket.receive({ ...check, requestId: "other", tabKey: "99" });
  onUpdated.emit(42, { status: "complete" });
  socket.receive({ ...check, requestId: "done" });
  socket.receive({ ...check, requestId: "wrong-url", url: "https://example.net/" });
  socket.receive(welcome);
  socket.receive({ ...open, requestId: "duplicate" });
  socket.receive(open);
  expect(create).toHaveBeenCalledTimes(1);
  expect(socket.sent.slice(1)).toEqual([
    { type: "result", requestId: open.requestId, outcome: "loading" },
    { type: "result", requestId: "check", outcome: "loading" },
    { type: "result", requestId: "other", outcome: "failed" },
    { type: "result", requestId: "done", outcome: "ready" },
    { type: "result", requestId: "wrong-url", outcome: "failed" },
    { type: "result", requestId: "duplicate", outcome: "failed" },
  ]);
});

it.each(["closed", "replaced", "navigated", "URL-changed"])(
  "retires a %s tab without following it",
  async (reason) => {
    using worker = await setup();
    const { socket, create, onUpdated, onRemoved, onReplaced } = worker;
    socket.start();
    socket.receive(open);
    await create.mock.results[0]?.value;
    onUpdated.emit(42, { status: "complete" });
    if (reason === "closed") onRemoved.emit(42);
    if (reason === "replaced") onReplaced.emit(43, 42);
    if (reason === "navigated") onUpdated.emit(42, { status: "loading" });
    if (reason === "URL-changed") {
      const change = {
        status: "complete",
        get url() {
          throw new Error("Must not read the destination");
        },
      };
      onUpdated.emit(42, change);
    }
    onUpdated.emit(42, { status: "complete" });
    socket.receive({ ...open, type: "status", requestId: "again" });
    expect(socket.sent.at(-1)).toEqual({ type: "result", requestId: "again", outcome: "failed" });
  },
);

it("rejects malformed commands, credentials, noncanonical URLs and incompatible peers", async () => {
  using worker = await setup();
  const { socket, create } = worker;
  socket.dispatchEvent(new Event("open"));
  socket.receive({ ...welcome, protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION - 1 });
  socket.receive(open);
  const next = await worker.reconnect();
  next.start();
  for (const [index, patch] of [
    { url: "file:///private" },
    { url: "https://user:secret@example.org/" },
    { url: "https://EXAMPLE.org" },
    { url: "%" },
    { url: [open.url] },
    { tabKey: " " },
    { requestId: 1 },
    { type: "click" },
    { active: true },
  ].entries()) {
    next.receive({ ...open, requestId: String(index), tabKey: String(index), ...patch });
  }
  expect(create).not.toHaveBeenCalled();
});

it("drops stale socket commands, tab keys and in-flight results across reconnect", async () => {
  using worker = await setup();
  const { socket, create } = worker;
  socket.start();
  socket.receive(open);
  await create.mock.results[0]?.value;
  let finish!: (tab: { id: number; status: string }) => void;
  const pending = new Promise<{ id: number; status: string }>((resolve) => {
    finish = resolve;
  });
  create.mockReturnValueOnce(pending);
  socket.receive({ ...open, requestId: "pending", tabKey: "second" });
  const next = await worker.reconnect();
  next.start();
  socket.readyState = 1;
  socket.receive({ ...open, requestId: "late", tabKey: "third" });
  finish({ id: 43, status: "complete" });
  await pending;
  next.receive({ ...open, type: "status", requestId: "check" });
  next.receive({ ...open, type: "status", requestId: "check-late", tabKey: "second" });
  expect(create).toHaveBeenCalledTimes(2);
  expect(socket.sent).toHaveLength(2);
  expect(next.sent.slice(1)).toEqual([
    { type: "result", requestId: "check", outcome: "failed" },
    { type: "result", requestId: "check-late", outcome: "failed" },
  ]);
});
