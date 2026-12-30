import { WINDOW_PALETTE_CLOSE_ID } from "@t3tools/contracts/desktopWindowCapture";
import { expect, it, vi } from "vite-plus/test";
import { dispatchCommandPalette, useCommandPaletteStore } from "../../commandPaletteStore";
import { runWindowControl } from "./WindowInputCoordinator";

it.each([
  { nativeTopOffset: 0, moveBy: 100, applied: false },
  { nativeTopOffset: 0, moveBy: 1, applied: false },
  { nativeTopOffset: 0, moveBy: 0, applied: true },
  { nativeTopOffset: -4, moveBy: 0, applied: true },
])(
  "checks the original screenshot point (native offset $nativeTopOffset, movement $moveBy)",
  ({ nativeTopOffset, moveBy, applied }) => {
    using cleanup = new DisposableStack();
    const palette = document.createElement("div");
    palette.dataset.commandPalette = "";
    const close = document.createElement("button");
    close.id = WINDOW_PALETTE_CLOSE_ID;
    close.textContent = "Close";
    close.style.cssText = "position:fixed;left:80px;top:90px;width:40px;height:40px;z-index:9999";
    palette.append(close);
    document.body.append(palette);
    cleanup.defer(() => palette.remove());
    dispatchCommandPalette({ _tag: "SetOpen", open: true });
    cleanup.defer(() => dispatchCommandPalette({ _tag: "SetOpen", open: false }));

    const { left, top, right, bottom } = close.getBoundingClientRect();
    const action = {
      _tag: "paletteClose",
      target: {
        x: Math.floor((left + right) / 2),
        y: Math.floor((top + bottom) / 2),
        contentBounds: { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight },
        elementBounds: {
          left,
          top: top + nativeTopOffset,
          right,
          bottom: bottom + nativeTopOffset,
        },
      },
    } as const;
    const requestClaim = vi.fn(() => {
      if (moveBy) close.style.top = `${top + moveBy}px`;
      return true;
    });
    const result = runWindowControl(action, requestClaim);
    expect(requestClaim).toHaveBeenCalledOnce();

    expect(result).toBe(applied);
    expect(useCommandPaletteStore.getState().open).toBe(!applied);
  },
);
