import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { BrowserWindow } from "electron";
import { vi } from "vite-plus/test";

import * as WindowRendering from "./WindowRendering.ts";

it.effect.each([true, false])(
  "restores the current window policy after overlapping operations (initial %s)",
  (initial) =>
    Effect.gen(function* () {
      const rendering = yield* WindowRendering.WindowRendering;
      let throttled = initial;
      const set = vi.fn((value: boolean) => {
        throttled = value;
      });
      const window = {
        isDestroyed: () => false,
        webContents: { getBackgroundThrottling: () => throttled, setBackgroundThrottling: set },
      } as unknown as BrowserWindow;
      const finishInput = rendering.keepRendering(window);
      const finishImage = rendering.keepRendering(window);
      expect(throttled).toBe(false);
      finishInput();
      finishInput();
      expect(throttled).toBe(false);
      finishImage();
      expect(throttled).toBe(initial);

      const finishObservation = rendering.keepRendering(window);
      rendering.setBackgroundThrottling(window, !initial);
      expect(throttled).toBe(false);
      finishObservation();
      expect(throttled).toBe(!initial);
    }).pipe(Effect.provide(WindowRendering.layer)),
);
