import { useEffect } from "react";
import { WINDOW_PALETTE_CLOSE_ID, type DesktopWindowInputRequest } from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { useRouter } from "@tanstack/react-router";
import {
  createNewThreadHandler,
  readLastUsedProjectKey,
  resolveDefaultProjectRef,
} from "../../hooks/useHandleNewThread";
import { useStableCallback } from "../../hooks/useStableCallback";
import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProjects, readThreadShell } from "../../state/entities";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { resolveThreadRouteTarget } from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import { isCommandPaletteOpen, openCommandPalette } from "../../commandPaletteBus";
import {
  dispatchCommandPalette,
  isCommandPaletteMounted,
  useCommandPaletteStore,
} from "../../commandPaletteStore";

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
    const { x, y, width, height } = button.getBoundingClientRect();
    if (!button.contains(document.elementFromPoint(x + width / 2, y + height / 2))) return;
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
      .filter((element) => element?.checkVisibility() && element.clientHeight > 0);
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

export function WindowInputCoordinator() {
  const router = useRouter();
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.windowCapture;
  const run = useStableCallback(async ({ id, draftId, action }: DesktopWindowInputRequest) => {
    if (!bridge) return;
    const route = () => resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
    const claim = async () =>
      !document.hasFocus() && (await bridge.claimInputAction(id)) && !document.hasFocus();
    if (action._tag !== "openDraft" && action._tag !== "fillDraft") {
      const controlApplied =
        currentControl(action) !== undefined &&
        (await claim()) &&
        currentControl(action)?.() === true;
      await bridge.finishInputAction({ id, controlApplied });
      return;
    }
    const environment = appAtomRegistry.get(primaryEnvironmentIdAtom);
    let completedDraft: string | undefined;
    try {
      const target = route();
      const store = useComposerDraftStore.getState();
      if (action._tag === "openDraft") {
        const selection =
          target?.kind === "draft"
            ? store.getDraftSession(target.draftId)
            : target?.kind === "server"
              ? readThreadShell(target.threadRef)
              : null;
        const project = selection?.projectId
          ? scopeProjectRef(selection.environmentId, selection.projectId)
          : resolveDefaultProjectRef(
              readProjects().filter((project) => project.environmentId === environment),
              useUiStateStore.getState().projectOrder,
              readLastUsedProjectKey(),
            );
        if (environment && project?.environmentId === environment) {
          const opened = await createNewThreadHandler(router)(project, { beforeCommit: claim });
          completedDraft = opened?.draftId;
        }
      } else if (target?.kind === "draft" && target.draftId === draftId) {
        const targetId = target.draftId;
        if (
          environment &&
          store.getDraftSession(targetId)?.environmentId === environment &&
          !composerDraftHasUserContent(store.getComposerDraft(targetId)) &&
          (await claim())
        ) {
          const current = route();
          if (
            current?.kind === "draft" &&
            current.draftId === targetId &&
            !composerDraftHasUserContent(store.getComposerDraft(targetId))
          ) {
            store.setPrompt(targetId, action.text);
            completedDraft = targetId;
          }
        }
      }
    } catch {
      completedDraft = undefined;
    }
    await bridge.finishInputAction({
      id,
      ...(completedDraft ? { draftId: completedDraft } : {}),
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribe to requests from the desktop owner.
  useEffect(
    () => bridge?.onInputAction((request) => void run(request).catch(() => undefined)),
    [bridge, run],
  );
  return null;
}
