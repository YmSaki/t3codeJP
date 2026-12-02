import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type { BrowserWindow } from "electron";

export class WindowRendering extends Context.Service<
  WindowRendering,
  {
    readonly setBackgroundThrottling: (window: BrowserWindow, enabled: boolean) => void;
    readonly keepRendering: (window: BrowserWindow) => () => void;
  }
>()("@t3tools/desktop/electron/WindowRendering") {}

export const layer = Layer.sync(WindowRendering, () => {
  const active = new WeakMap<BrowserWindow, { operations: number; restore: boolean }>();
  return WindowRendering.of({
    setBackgroundThrottling(window, enabled) {
      const current = active.get(window);
      if (current) current.restore = enabled;
      else window.webContents.setBackgroundThrottling(enabled);
    },
    keepRendering(window) {
      let current = active.get(window);
      if (!current) {
        const restore = window.webContents.getBackgroundThrottling();
        if (restore) window.webContents.setBackgroundThrottling(false);
        current = { operations: 0, restore };
        active.set(window, current);
      }
      current.operations++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (--current.operations > 0) return;
        active.delete(window);
        if (current.restore && !window.isDestroyed()) {
          window.webContents.setBackgroundThrottling(true);
        }
      };
    },
  });
});
