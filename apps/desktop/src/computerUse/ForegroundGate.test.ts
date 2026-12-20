import { describe, expect, it, vi } from "vite-plus/test";

const fake = vi.hoisted(() => {
  class FakeWindow {
    destroyed = false;
    onTitle: ((event: { preventDefault: () => void }, title: string) => void) | undefined;
    readonly webContents = {
      on: (_event: string, handler: FakeWindow["onTitle"]) => {
        this.onTitle = handler;
      },
      executeJavaScript: async () => undefined,
    };
    constructor() {
      fake.windows.push(this);
    }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents() {}
    async loadURL() {}
    showInactive() {}
    isVisible() {
      return true;
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
  }
  return { FakeWindow, windows: [] as FakeWindow[] };
});

vi.mock("electron", () => ({
  BrowserWindow: fake.FakeWindow,
  // Idle for an hour, so only the notice's own wait holds the action back.
  powerMonitor: { getSystemIdleTime: () => 3_600 },
  screen: { screenToDipRect: (_: unknown, rect: unknown) => rect },
}));
vi.mock("../i18n/messages.ts", () => ({ m: (text: string) => text }));

import { IDLE_BEFORE_FOREGROUND_MS, runInForeground, waitForIdle } from "./ForegroundGate.ts";

import { callInForeground, type ForegroundCallInput } from "./foregroundCall.ts";

const setup = () => {
  fake.windows.length = 0;
  vi.useFakeTimers();
  return { [Symbol.dispose]: () => vi.useRealTimers() };
};

const pressStop = () =>
  fake.windows[1]?.onTitle?.({ preventDefault: () => undefined }, "t3-computer-use-stop");

const start = (options: { confirm?: () => Promise<boolean>; signal?: AbortSignal } = {}) => {
  const action = { signal: undefined as AbortSignal | undefined, calls: 0 };
  const outcome = runInForeground({
    target: { x: 10, y: 10, width: 400, height: 300 },
    platform: "darwin",
    signal: options.signal ?? new AbortController().signal,
    confirm: options.confirm ?? (async () => true),
    action: (signal) => {
      action.calls++;
      action.signal = signal;
      // A driver that never answers.
      return new Promise<never>(() => undefined);
    },
  });
  return { action, outcome };
};

describe("runInForeground", () => {
  it.each(["stopped", "timed-out", "cancelled"] as const)(
    "ends a stalled confirmation when %s",
    async (reason) => {
      using _timers = setup();
      const controller = new AbortController();
      const call = vi.fn<ForegroundCallInput["call"]>();
      const onInterrupted = vi.fn();
      const listWindows = vi
        .fn<ForegroundCallInput["listWindows"]>()
        .mockResolvedValueOnce({
          structuredContent: {
            windows: [
              { window_id: 2, is_on_screen: true, bounds: { x: 0, y: 0, width: 400, height: 300 } },
            ],
          },
        })
        .mockImplementation(() => new Promise<never>(() => undefined));
      const outcome = callInForeground({
        tool: "hotkey",
        args: { pid: 7, window_id: 2 },
        signal: controller.signal,
        allowed: () => true,
        listWindows,
        call,
        onInterrupted,
        runInForeground: (gate) => runInForeground({ ...gate, platform: "darwin" }),
      });
      await vi.advanceTimersByTimeAsync(IDLE_BEFORE_FOREGROUND_MS);
      expect(listWindows).toHaveBeenCalledTimes(2);
      if (reason === "stopped") pressStop();
      if (reason === "cancelled") controller.abort();
      await vi.advanceTimersByTimeAsync(
        reason === "timed-out" ? 60_000 - IDLE_BEFORE_FOREGROUND_MS : 0,
      );
      expect(fake.windows.map((window) => window.destroyed)).toEqual([true, true]);
      await expect(outcome).resolves.toMatchObject({ isError: true });
      expect(call).not.toHaveBeenCalled();
      expect(onInterrupted).toHaveBeenCalledOnce();
      expect(listWindows).toHaveBeenLastCalledWith(7, expect.objectContaining({ aborted: true }));
    },
  );

  it("stops while the panel update is stalled", async () => {
    using _timers = setup();
    const { action, outcome } = start();
    const update = vi.fn(() => new Promise<never>(() => undefined));
    fake.windows[1]!.webContents.executeJavaScript = update;
    await vi.advanceTimersByTimeAsync(IDLE_BEFORE_FOREGROUND_MS);
    expect(update).toHaveBeenCalledOnce();
    pressStop();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.windows.map((window) => window.destroyed)).toEqual([true, true]);
    await expect(outcome).resolves.toEqual({ kind: "declined", reason: "stopped" });
    expect(action.calls).toBe(0);
  });
  it("ends a running action on Stop and removes the notice", async () => {
    using _timers = setup();
    const { action, outcome } = start();
    await vi.advanceTimersByTimeAsync(IDLE_BEFORE_FOREGROUND_MS);
    expect(action.calls).toBe(1);
    pressStop();
    await expect(outcome).resolves.toEqual({ kind: "interrupted", reason: "stopped" });
    expect(action.signal?.aborted).toBe(true);
    expect(fake.windows.every((window) => window.destroyed)).toBe(true);
  });

  it("ends a running action at the time limit", async () => {
    using _timers = setup();
    const { action, outcome } = start();
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(outcome).resolves.toEqual({ kind: "interrupted", reason: "timed-out" });
    expect(action.signal?.aborted).toBe(true);
    expect(fake.windows.every((window) => window.destroyed)).toBe(true);
  });

  it("sends nothing when the target no longer matches the notice", async () => {
    using _timers = setup();
    const { action, outcome } = start({ confirm: async () => false });
    await vi.advanceTimersByTimeAsync(IDLE_BEFORE_FOREGROUND_MS);
    await expect(outcome).resolves.toEqual({ kind: "declined", reason: "target-changed" });
    expect(action.calls).toBe(0);
  });

  it("sends nothing for a call cancelled while it waited in the queue", async () => {
    using _timers = setup();
    const cancelled = new AbortController();
    cancelled.abort();
    const { action, outcome } = start({ signal: cancelled.signal });
    await expect(outcome).resolves.toEqual({ kind: "declined", reason: "cancelled" });
    expect(action.calls).toBe(0);
    expect(fake.windows).toHaveLength(0);
  });
});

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
