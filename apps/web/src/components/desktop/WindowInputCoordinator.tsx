import { useEffect } from "react";
import {
  WINDOW_PALETTE_CLOSE_ID,
  type DesktopWindowInputRequest,
} from "@t3tools/contracts/desktopWindowCapture";
import { useRouter } from "@tanstack/react-router";
import { useStableCallback } from "../../hooks/useStableCallback";
import { claimBackgroundWindowInput, runWindowDraftAction } from "./WindowDraftCoordinator";
import { isCommandPaletteOpen, openCommandPalette } from "../../commandPaletteBus";
import {
  dispatchCommandPalette,
  isCommandPaletteMounted,
  useCommandPaletteStore,
} from "../../commandPaletteStore";

type PaletteCloseAction = Extract<DesktopWindowInputRequest["action"], { _tag: "paletteClose" }>;

function paletteCloseButton() {
  return document.querySelector<HTMLButtonElement>(
    `[data-command-palette] button#${WINDOW_PALETTE_CLOSE_ID}:not(:disabled)`,
  );
}

function paletteCloseLayout() {
  const button = paletteCloseButton();
  if (!button) return;
  const { left, top, right, bottom } = button.getBoundingClientRect();
  return {
    button,
    bounds: [
      window.screenX,
      window.screenY,
      window.innerWidth,
      window.innerHeight,
      window.devicePixelRatio,
      left,
      top,
      right,
      bottom,
    ],
  };
}

function hitsObservedCloseButton(
  button: HTMLButtonElement,
  target: NonNullable<PaletteCloseAction["target"]>,
): boolean {
  const { contentBounds, elementBounds, x, y } = target;
  const width = contentBounds.right - contentBounds.left;
  const height = contentBounds.bottom - contentBounds.top;
  if (width <= 0 || height <= 0) return false;
  const viewportX = (pixel: number) => ((pixel - contentBounds.left) * window.innerWidth) / width;
  const viewportY = (pixel: number) => ((pixel - contentBounds.top) * window.innerHeight) / height;
  const rect = button.getBoundingClientRect();
  // Chromium's Windows UI Automation text-button bounds can be offset vertically by four CSS pixels.
  const edgeMatches = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= tolerance;
  return (
    edgeMatches(rect.left, viewportX(elementBounds.left), 2) &&
    edgeMatches(rect.top, viewportY(elementBounds.top), 4) &&
    edgeMatches(rect.right, viewportX(elementBounds.right), 2) &&
    edgeMatches(rect.bottom, viewportY(elementBounds.bottom), 4) &&
    button.contains(document.elementFromPoint(viewportX(x + 0.5), viewportY(y + 0.5)))
  );
}

function currentControl(action: DesktopWindowInputRequest["action"]): (() => boolean) | undefined {
  if (action._tag === "paletteOpen") {
    if (
      !isCommandPaletteMounted() ||
      isCommandPaletteOpen() ||
      document.querySelector('[role="dialog"], [role="alertdialog"]')
    )
      return;
    return () => {
      openCommandPalette();
      return useCommandPaletteStore.getState().open;
    };
  }
  if (action._tag === "paletteClose") {
    const palette = useCommandPaletteStore.getState();
    const button = paletteCloseButton();
    if (!palette.open || palette.mode !== "command" || !button?.checkVisibility()) return;
    if (action.target) {
      if (!hitsObservedCloseButton(button, action.target)) return;
    } else {
      const { x, y, width, height } = button.getBoundingClientRect();
      if (!button.contains(document.elementFromPoint(x + width / 2, y + height / 2))) return;
    }
    return () => {
      dispatchCommandPalette({ _tag: "SetOpen", open: false });
      return !useCommandPaletteStore.getState().open;
    };
  }
  if (action._tag === "scroll") {
    if (isCommandPaletteOpen() || document.querySelector('[role="dialog"], [role="alertdialog"]'))
      return;
    const viewports = [...document.querySelectorAll("[data-thread-sidebar-list]")]
      .map((element) => element.closest<HTMLElement>('[data-slot="scroll-area-viewport"]'))
      .filter(
        (element) =>
          element?.checkVisibility() && element.clientHeight > 0 && !element.closest("[inert]"),
      );
    const [viewport] = viewports;
    if (viewports.length !== 1 || !viewport) return;
    return () => {
      const before = viewport.scrollTop;
      viewport.scrollBy({
        top: action.direction === "down" ? action.pixels : -action.pixels,
        behavior: "instant",
      });
      return before !== viewport.scrollTop;
    };
  }
}

export function runWindowControl(
  action: DesktopWindowInputRequest["action"],
  claim: () => boolean,
): boolean {
  if (!currentControl(action)) return false;
  const before = action._tag === "paletteClose" && action.target ? paletteCloseLayout() : undefined;
  if (!claim()) return false;
  if (before) {
    const after = paletteCloseLayout();
    if (
      after?.button !== before.button ||
      after.bounds.some((value, index) => value !== before.bounds[index])
    )
      return false;
  }
  return currentControl(action)?.() === true;
}

export function WindowInputCoordinator() {
  const router = useRouter();
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.windowCapture;
  const run = useStableCallback(async ({ id, draftId, action }: DesktopWindowInputRequest) => {
    if (!bridge) return;
    if (action._tag !== "openDraft" && action._tag !== "fillDraft") {
      const controlApplied = runWindowControl(action, () =>
        claimBackgroundWindowInput(bridge, id, () => document.hasFocus()),
      );
      await bridge.finishInputAction({ id, controlApplied });
      return;
    }
    await runWindowDraftAction(router, bridge, () => document.hasFocus(), {
      id,
      action,
      ...(draftId ? { draftId } : {}),
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribe to requests from the desktop owner.
  useEffect(
    () => bridge?.onInputAction((request) => void run(request).catch(() => undefined)),
    [bridge, run],
  );
  return null;
}
