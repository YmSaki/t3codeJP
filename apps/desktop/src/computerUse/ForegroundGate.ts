// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- The notice runs in Electron callbacks outside any Effect fiber.
// Shows the user which window an agent is about to bring to the front, and lets them stop it.
import * as Electron from "electron";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";

/** Input must have stopped this long before the target comes to the front. */
export const IDLE_BEFORE_FOREGROUND_MS = 5_000;
/** The notice, the wait for idle and the action together end by then. */
const FOREGROUND_LIMIT_MS = 60_000;
const IDLE_POLL_MS = 250;
// A cold overlay renderer can take a few seconds to load in a busy app.
const SHOW_TIMEOUT_MS = 10_000;
const STOP_TITLE = "t3-computer-use-stop";

export interface ScreenRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

type EndReason = "stopped" | "timed-out" | "cancelled";

export type ForegroundOutcome<A> =
  | { readonly kind: "done"; readonly value: A }
  /** Nothing reached the target. */
  | { readonly kind: "declined"; readonly reason: EndReason | "not-shown" | "target-changed" }
  /** Ended while the driver was delivering, so part of the action may have happened. */
  | { readonly kind: "interrupted"; readonly reason: EndReason };

export interface IdleWaitOptions {
  readonly idleMs: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly signal: AbortSignal;
}

/** Resolves true once input has been idle long enough, false when the signal aborts first. */
export const waitForIdle = async ({ idleMs, sleep, signal }: IdleWaitOptions): Promise<boolean> => {
  while (!signal.aborted) {
    const idle = idleMs();
    if (idle >= IDLE_BEFORE_FOREGROUND_MS) return true;
    await sleep(Math.min(IDLE_POLL_MS, IDLE_BEFORE_FOREGROUND_MS - idle));
  }
  return false;
};

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const panelHtml = (
  label: string,
  stop: string,
) => `<!doctype html><html><head><meta charset="utf-8">
<style>
html,body{margin:0;height:100%;background:transparent;font:13px system-ui,-apple-system,"Segoe UI",sans-serif}
.p{box-sizing:border-box;height:100%;display:flex;align-items:center;gap:10px;padding:0 6px 0 14px;
background:#7c2d12;color:#fff;border-radius:10px;border:2px solid #fb923c}
#l{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:600}
button{font:inherit;font-weight:600;border:0;border-radius:6px;padding:6px 12px;background:#fff;color:#7c2d12;cursor:pointer}
</style></head><body><div class="p"><span id="l">${escapeHtml(label)}</span>
<button onclick="document.title='${STOP_TITLE}'">${escapeHtml(stop)}</button></div></body></html>`;

const frameHtml = `<!doctype html><html><body style="margin:0;height:100vh;box-sizing:border-box;border:4px solid #fb923c;border-radius:8px;background:transparent"></body></html>`;

const toDip = (rect: ScreenRect, platform: NodeJS.Platform): Electron.Rectangle => {
  const bounds = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  // The driver reports physical pixels on Windows; Electron places windows in DIPs.
  return platform === "win32" ? Electron.screen.screenToDipRect(null, bounds) : bounds;
};

const overlayOptions = (
  bounds: Electron.Rectangle,
  platform: NodeJS.Platform,
): Electron.BrowserWindowConstructorOptions => ({
  ...bounds,
  show: false,
  frame: false,
  transparent: true,
  resizable: false,
  movable: false,
  minimizable: false,
  maximizable: false,
  fullscreenable: false,
  skipTaskbar: true,
  hasShadow: false,
  // Never takes focus, so the user's app keeps it until the driver fronts the target.
  focusable: false,
  alwaysOnTop: true,
  ...(platform === "darwin" ? { type: "panel" as const } : {}),
  webPreferences: {
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    javascript: true,
  },
});

const showOverlay = async (
  window: Electron.BrowserWindow,
  html: string,
  platform: NodeJS.Platform,
): Promise<boolean> => {
  window.setAlwaysOnTop(true, "screen-saver");
  if (platform === "darwin") {
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }
  const loaded = window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  const settled = await Promise.race([
    loaded.then(
      () => true,
      () => false,
    ),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), SHOW_TIMEOUT_MS)),
  ]);
  if (!settled || window.isDestroyed()) return false;
  window.showInactive();
  return window.isVisible();
};

/**
 * Runs `action` with the target in front, after a notice on the target window and an idle wait.
 * A notice that fails to show, a stop, an abort, the time limit or a failed `confirm` leaves the
 * target in the background. Ending while `action` runs aborts its signal and returns at once.
 */
export const runInForeground = async <A>(input: {
  readonly target: ScreenRect;
  readonly platform: NodeJS.Platform;
  readonly signal: AbortSignal;
  /** Checked right before delivery: the target is still the window the notice frames. */
  readonly confirm: (signal: AbortSignal) => Promise<boolean>;
  readonly action: (signal: AbortSignal) => Promise<A>;
}): Promise<ForegroundOutcome<A>> => {
  if (input.signal.aborted) return { kind: "declined", reason: "cancelled" };
  const stop = new AbortController();
  let reason: EndReason = "cancelled";
  const end = (why: EndReason) => {
    if (stop.signal.aborted) return;
    reason = why;
    stop.abort();
  };
  const cancel = () => end("cancelled");
  input.signal.addEventListener("abort", cancel, { once: true });
  const limit = setTimeout(() => end("timed-out"), FOREGROUND_LIMIT_MS);
  const target = toDip(input.target, input.platform);
  const panelWidth = Math.min(420, Math.max(260, target.width - 24));
  const frame = new Electron.BrowserWindow(overlayOptions(target, input.platform));
  const panel = new Electron.BrowserWindow(
    overlayOptions(
      {
        x: Math.round(target.x + (target.width - panelWidth) / 2),
        y: target.y + 12,
        width: panelWidth,
        height: 44,
      },
      input.platform,
    ),
  );
  frame.setIgnoreMouseEvents(true);
  panel.webContents.on("page-title-updated", (event, title) => {
    event.preventDefault();
    if (title === STOP_TITLE) end("stopped");
  });
  try {
    const shown = await Promise.all([
      showOverlay(frame, frameHtml, input.platform),
      showOverlay(
        panel,
        panelHtml(m(msg("An agent will operate this window")), m(msg("Stop"))),
        input.platform,
      ),
    ]);
    if (!shown.every(Boolean)) return { kind: "declined", reason: "not-shown" };
    const shownAt = Date.now();
    const idle = await waitForIdle({
      // Idle time counts only while the notice is up, so the user always gets the full wait to see it.
      idleMs: () =>
        Math.min(Electron.powerMonitor.getSystemIdleTime() * 1000, Date.now() - shownAt),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      signal: stop.signal,
    });
    if (!idle || stop.signal.aborted) return { kind: "declined", reason };
    // Listening before confirmation starts lets an abort win the race over the driver's own rejection.
    const ended = new Promise<undefined>((resolve) =>
      stop.signal.addEventListener("abort", () => resolve(undefined), { once: true }),
    );
    const confirmed = await Promise.race([input.confirm(stop.signal), ended]);
    if (stop.signal.aborted) return { kind: "declined", reason };
    if (!confirmed) return { kind: "declined", reason: "target-changed" };
    if (!panel.isDestroyed()) {
      await Promise.race([
        ended,
        panel.webContents
          .executeJavaScript(
            `document.getElementById("l").textContent=${JSON.stringify(m(msg("An agent is operating this window")))}`,
          )
          .catch(() => undefined),
      ]);
    }
    if (stop.signal.aborted) return { kind: "declined", reason };
    const action = input.action(stop.signal);
    const settled = await Promise.race([action.then((value) => ({ value })), ended]);
    if (settled === undefined) {
      action.catch(() => undefined);
      return { kind: "interrupted", reason };
    }
    return { kind: "done", value: settled.value };
  } finally {
    clearTimeout(limit);
    input.signal.removeEventListener("abort", cancel);
    if (!frame.isDestroyed()) frame.destroy();
    if (!panel.isDestroyed()) panel.destroy();
  }
};
