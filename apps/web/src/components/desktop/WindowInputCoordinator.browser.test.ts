import { WINDOW_PALETTE_CLOSE_ID } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { dispatchCommandPalette, useCommandPaletteStore } from "../../commandPaletteStore";
import { runWindowControl } from "./WindowInputCoordinator";

it.each([true, false])(
  "checks the original screenshot point after claim (moved=%s)",
  async (moved) => {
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
        elementBounds: { left, top, right, bottom },
      },
    } as const;
    const claim = Promise.withResolvers<boolean>();
    const requestClaim = vi.fn(() => claim.promise);
    const result = runWindowControl(action, requestClaim);
    expect(requestClaim).toHaveBeenCalledOnce();
    if (moved) close.style.left = "180px";
    claim.resolve(true);

    expect(await result).toBe(!moved);
    expect(useCommandPaletteStore.getState().open).toBe(moved);
  },
);
