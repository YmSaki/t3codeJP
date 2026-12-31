import type { ComputerUseToolResult } from "@t3tools/contracts/desktopComputer";

import {
  isRecord,
  textResult,
  toToolResult,
  withDelivery,
  type DriverCallResult,
} from "./computerUsePolicy.ts";
import type { ForegroundOutcome, ScreenRect } from "./ForegroundGate.ts";

export interface ForegroundTarget {
  readonly windowId: number;
  readonly bounds: ScreenRect;
}

const toRect = (bounds: unknown): ScreenRect | undefined => {
  if (!isRecord(bounds)) return undefined;
  const { x, y, width, height } = bounds;
  if (typeof x !== "number" || typeof y !== "number") return undefined;
  if (typeof width !== "number" || typeof height !== "number") return undefined;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
};

/** The named window while it is on screen. No fallback, so the notice frames the window the action reaches. */
const findTarget = (listed: unknown, windowId: number): ForegroundTarget | undefined => {
  const windows = isRecord(listed) && Array.isArray(listed.windows) ? listed.windows : [];
  const match = windows.find((window) => isRecord(window) && window.window_id === windowId);
  if (!isRecord(match) || match.is_on_screen !== true) return undefined;
  const bounds = toRect(match.bounds);
  return bounds && { windowId, bounds };
};

const sameTarget = (shown: ForegroundTarget, now: ForegroundTarget | undefined): boolean =>
  now !== undefined &&
  now.windowId === shown.windowId &&
  now.bounds.x === shown.bounds.x &&
  now.bounds.y === shown.bounds.y &&
  now.bounds.width === shown.bounds.width &&
  now.bounds.height === shown.bounds.height;

export interface ForegroundCallInput {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  /** Aborts on cancel, and when the user withdraws foreground actions. */
  readonly signal: AbortSignal;
  /** Whether the user still lets actions come to the front. */
  readonly allowed: () => boolean;
  readonly listWindows: (pid: number, signal: AbortSignal) => Promise<DriverCallResult>;
  readonly call: (
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<DriverCallResult>;
  readonly runInForeground: (gate: {
    readonly target: ScreenRect;
    readonly signal: AbortSignal;
    readonly confirm: (signal: AbortSignal) => Promise<boolean>;
    readonly action: (signal: AbortSignal) => Promise<DriverCallResult>;
  }) => Promise<ForegroundOutcome<DriverCallResult>>;
  /** The driver may still be delivering an interrupted action; this must stop its input. */
  readonly onInterrupted: () => void;
}

const WITHDRAWN =
  "The user no longer allows Computer Use to bring windows to the front, so this action was not run.";

/** Runs one action in front of its own window, once the queue reaches it. */
export const callInForeground = async (
  input: ForegroundCallInput,
): Promise<ComputerUseToolResult> => {
  if (!input.allowed()) return textResult(WITHDRAWN);
  if (input.signal.aborted) return textResult("This action was cancelled before it ran.");
  const { pid, window_id: windowId } = input.args;
  if (typeof pid !== "number" || typeof windowId !== "number") {
    return textResult(
      "This action needs its window in front. Pass the target's pid and window_id so the user can see which window it is.",
    );
  }
  const locate = async (signal: AbortSignal) =>
    findTarget((await input.listWindows(pid, signal)).structuredContent, windowId);
  const target = await locate(input.signal);
  if (target === undefined) {
    return textResult(
      "The target window is not on screen, so this action was not run. Read the windows again and retry.",
    );
  }
  const outcome = await input.runInForeground({
    target: target.bounds,
    signal: input.signal,
    confirm: async (signal) => {
      if (!input.allowed()) return false;
      const pending = locate(signal);
      signal.addEventListener("abort", input.onInterrupted, { once: true });
      try {
        return sameTarget(target, await pending);
      } finally {
        signal.removeEventListener("abort", input.onInterrupted);
      }
    },
    action: (signal) => input.call(input.tool, withDelivery(input.args, "foreground"), signal),
  });
  switch (outcome.kind) {
    case "done":
      return toToolResult(outcome.value);
    case "interrupted":
      input.onInterrupted();
      return textResult(
        outcome.reason === "timed-out"
          ? "This action hit its time limit while running and was stopped. Part of it may have happened: read the window before doing anything else."
          : outcome.reason === "stopped"
            ? "The user stopped this action while it was running. Part of it may have happened: read the window before doing anything else, and do not retry unless the user asks."
            : input.allowed()
              ? "This action was cancelled while running. Part of it may have happened: read the window before doing anything else."
              : "The user no longer allows Computer Use to bring windows to the front, so this action was stopped while running. Part of it may have happened: read the window before doing anything else.",
      );
    case "declined":
      switch (outcome.reason) {
        case "stopped":
          return textResult(
            "The user stopped this action before it ran. Do not retry it unless the user asks.",
          );
        case "timed-out":
          return textResult(
            "The user kept working, so this action did not run within its time limit. Try again later or ask the user.",
          );
        case "not-shown":
          return textResult("The notice for this action could not be shown, so it did not run.");
        case "target-changed":
          return textResult(
            input.allowed()
              ? "The target window moved or closed before the action ran, so it was not run. Read the window again and retry."
              : WITHDRAWN,
          );
        case "cancelled":
          return textResult(
            input.allowed() ? "This action was cancelled before it ran." : WITHDRAWN,
          );
      }
  }
};
