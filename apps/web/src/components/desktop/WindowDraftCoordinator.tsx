import { useEffect } from "react";
import type { DesktopWindowDraftRequest } from "@t3tools/contracts";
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

export function WindowDraftCoordinator() {
  const router = useRouter();
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.windowCapture;
  const run = useStableCallback(async ({ id, draftId, action }: DesktopWindowDraftRequest) => {
    if (!bridge) return;
    const route = () => resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
    const claim = async () =>
      !document.hasFocus() && (await bridge.claimDraftAction(id)) && !document.hasFocus();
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
    await bridge.finishDraftAction({
      id,
      ...(completedDraft ? { draftId: completedDraft } : {}),
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribe to requests from the desktop owner.
  useEffect(
    () => bridge?.onDraftAction((request) => void run(request).catch(() => undefined)),
    [bridge, run],
  );
  return null;
}
