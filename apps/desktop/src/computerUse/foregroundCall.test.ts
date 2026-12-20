import { describe, expect, it, vi } from "vite-plus/test";

import type { DriverCallResult } from "./computerUsePolicy.ts";
import { callInForeground, type ForegroundCallInput } from "./foregroundCall.ts";

const at = (x: number) => ({ x, y: 0, width: 400, height: 300 });
const windowsResult = (...windows: Array<Record<string, unknown>>): DriverCallResult => ({
  structuredContent: { windows },
});
const onScreen = (windowId: number, x = 0) => ({
  window_id: windowId,
  is_on_screen: true,
  bounds: at(x),
});

/** Mirrors the real gate's order: cancel check, the final target check, then delivery. */
const gate =
  (whileShown: () => void = () => undefined): ForegroundCallInput["runInForeground"] =>
  async ({ signal, confirm, action }) => {
    whileShown();
    if (signal.aborted) return { kind: "declined", reason: "cancelled" };
    if (!(await confirm(signal))) return { kind: "declined", reason: "target-changed" };
    return { kind: "done", value: await action(signal) };
  };

const setup = (overrides: Partial<ForegroundCallInput> = {}) => {
  const call = vi.fn<ForegroundCallInput["call"]>(async () => ({ content: [] }));
  const input: ForegroundCallInput = {
    tool: "hotkey",
    args: { pid: 7, window_id: 2, keys: ["cmd", "f"] },
    signal: new AbortController().signal,
    allowed: () => true,
    listWindows: async () => windowsResult(onScreen(1), onScreen(2)),
    call,
    runInForeground: gate(),
    onInterrupted: () => undefined,
    ...overrides,
  };
  return { call, run: () => callInForeground(input) };
};

describe("callInForeground", () => {
  it("delivers to the framed window in the foreground", async () => {
    const { call, run } = setup();
    await expect(run()).resolves.toMatchObject({ isError: false });
    expect(call).toHaveBeenCalledWith(
      "hotkey",
      { pid: 7, window_id: 2, keys: ["cmd", "f"], delivery_mode: "foreground" },
      expect.any(AbortSignal),
    );
  });

  it("sends nothing when foreground actions were withdrawn or the call cancelled in the queue", async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    for (const overrides of [{ allowed: () => false }, { signal: cancelled.signal }]) {
      const { call, run } = setup(overrides);
      await expect(run()).resolves.toMatchObject({ isError: true });
      expect(call).not.toHaveBeenCalled();
    }
  });

  it("sends nothing when foreground actions are withdrawn while the notice is up", async () => {
    let allowed = true;
    const { call, run } = setup({
      allowed: () => allowed,
      runInForeground: gate(() => {
        allowed = false;
      }),
    });
    const result = await run();
    expect(result.content).toEqual([
      { type: "text", text: expect.stringContaining("no longer allows") },
    ]);
    expect(call).not.toHaveBeenCalled();
  });

  it("frames no other window when the named one is missing, closed or moved", async () => {
    const lists = [
      // No window_id, so there is nothing to frame.
      { args: { pid: 7, keys: ["cmd", "f"] }, before: windowsResult(onScreen(1)) },
      { before: windowsResult(onScreen(1)) },
      { before: windowsResult(onScreen(1), onScreen(2)), after: windowsResult(onScreen(1)) },
      {
        before: windowsResult(onScreen(1), onScreen(2)),
        after: windowsResult(onScreen(1), onScreen(2, 50)),
      },
    ];
    for (const { args, before, after } of lists) {
      let listed = 0;
      const { call, run } = setup({
        ...(args ? { args } : {}),
        listWindows: async () => (listed++ === 0 ? before : (after ?? before)),
      });
      await expect(run()).resolves.toMatchObject({ isError: true });
      expect(call).not.toHaveBeenCalled();
    }
  });

  it("stops the driver's input when a running action is interrupted", async () => {
    const onInterrupted = vi.fn();
    const { run } = setup({
      onInterrupted,
      runInForeground: async () => ({ kind: "interrupted", reason: "stopped" }),
    });
    await expect(run()).resolves.toMatchObject({ isError: true });
    expect(onInterrupted).toHaveBeenCalledOnce();
  });
});
