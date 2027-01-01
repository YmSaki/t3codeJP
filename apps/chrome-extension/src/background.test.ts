import { expect, it, vi } from "vite-plus/test";
import { CHROME_EXTENSION_REPLACED_CLOSE_CODE } from "@t3tools/contracts/chromeExtensionProtocol";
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
