import { expect, it, vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import { IDLE_BEFORE_FOREGROUND_MS, waitForIdle } from "./ForegroundGate.ts";

it("waits until input has been idle for the full delay", async () => {
  let idle = 0;
  const sleeps: number[] = [];
  const ready = await waitForIdle({
    idleMs: () => idle,
    sleep: async (ms) => {
      sleeps.push(ms);
      // The user types again once, then stops.
      idle = sleeps.length === 2 ? 0 : idle + ms;
    },
    signal: new AbortController().signal,
  });
  expect(ready).toBe(true);
  expect(idle).toBeGreaterThanOrEqual(IDLE_BEFORE_FOREGROUND_MS);
  expect(sleeps.length).toBeGreaterThan(IDLE_BEFORE_FOREGROUND_MS / 250);
});

it("gives up when stopped while waiting", async () => {
  const controller = new AbortController();
  const ready = await waitForIdle({
    idleMs: () => 0,
    sleep: async () => controller.abort(),
    signal: controller.signal,
  });
  expect(ready).toBe(false);
});
