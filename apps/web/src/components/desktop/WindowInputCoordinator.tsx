import { useEffect } from "react";
import { WINDOW_PALETTE_CLOSE_ID, type DesktopWindowInputRequest } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useStableCallback } from "../../hooks/useStableCallback";
import { runWindowDraftAction } from "./WindowDraftCoordinator";
import { isCommandPaletteOpen, openCommandPalette } from "../../commandPaletteBus";
import {
  dispatchCommandPalette,
  isCommandPaletteMounted,
  useCommandPaletteStore,
} from "../../commandPaletteStore";

type PaletteCloseAction = Extract<DesktopWindowInputRequest["action"], { _tag: "paletteClose" }>;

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
  // UI Automation reports integral physical pixels, while DOM bounds can be fractional.
  const edgeMatches = (a: number, b: number) => Math.abs(a - b) <= 2;
  return (
    edgeMatches(rect.left, viewportX(elementBounds.left)) &&
    edgeMatches(rect.top, viewportY(elementBounds.top)) &&
    edgeMatches(rect.right, viewportX(elementBounds.right)) &&
    edgeMatches(rect.bottom, viewportY(elementBounds.bottom)) &&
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
    const button = document.querySelector<HTMLButtonElement>(
      `[data-command-palette] button#${WINDOW_PALETTE_CLOSE_ID}:not(:disabled)`,
    );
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

export async function runWindowControl(
  action: DesktopWindowInputRequest["action"],
  claim: () => Promise<boolean>,
): Promise<boolean> {
  if (!currentControl(action)) return false;
  const viewport = () => [
    window.screenX,
    window.screenY,
    window.innerWidth,
    window.innerHeight,
    window.devicePixelRatio,
  ];
  const before = action._tag === "paletteClose" && action.target ? viewport() : undefined;
  if (!(await claim())) return false;
  if (before && viewport().some((value, index) => value !== before[index])) return false;
  return currentControl(action)?.() === true;
}

export function WindowInputCoordinator() {
  const router = useRouter();
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.windowCapture;
  const run = useStableCallback(async ({ id, draftId, action }: DesktopWindowInputRequest) => {
    if (!bridge) return;
    const claim = async () =>
      !document.hasFocus() && (await bridge.claimInputAction(id)) && !document.hasFocus();
    if (action._tag !== "openDraft" && action._tag !== "fillDraft") {
      const controlApplied = await runWindowControl(action, claim);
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
