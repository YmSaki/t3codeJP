import { useEffect } from "react";
import type { DesktopWindowCaptureBridge, DesktopWindowDraftRequest } from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { type AnyRouter, useRouter } from "@tanstack/react-router";
import {
  createNewThreadHandler,
  readDefaultNewThreadProjectRef,
} from "../../hooks/useHandleNewThread";
import { useStableCallback } from "../../hooks/useStableCallback";
import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { resolveThreadRouteTarget } from "../../threadRoutes";

export async function runWindowDraftAction(
  router: AnyRouter,
  bridge: Pick<DesktopWindowCaptureBridge, "claimDraftAction" | "finishDraftAction">,
  hasFocus: () => boolean,
  { id, draftId, action }: DesktopWindowDraftRequest,
) {
  const route = () => resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const claim = () => {
    if (hasFocus()) return false;
    const expiresAt = bridge.claimDraftAction(id);
    return typeof expiresAt === "number" && Date.now() < expiresAt && !hasFocus();
  };
  const environment = appAtomRegistry.get(primaryEnvironmentIdAtom);
  let completedDraft: string | undefined;
  try {
    const target = route();
    const store = useComposerDraftStore.getState();
    if (action._tag === "openDraft") {
      const readSelectedProject = () => {
        const current = route();
        if (!current) {
          return router.state.location.pathname === "/" ? readDefaultNewThreadProjectRef() : null;
        }
        const selection =
          current.kind === "draft"
            ? store.getDraftSession(current.draftId)
            : readThreadShell(current.threadRef);
        return selection?.projectId
          ? scopeProjectRef(selection.environmentId, selection.projectId)
          : null;
      };
      const project = readSelectedProject();
      if (environment && project?.environmentId === environment) {
        const opened = await createNewThreadHandler(router)(project, {
          beforeCommit: () => {
            if (environment !== appAtomRegistry.get(primaryEnvironmentIdAtom)) {
              return false;
            }
            const currentProject = readSelectedProject();
            return (
              currentProject?.environmentId === environment &&
              currentProject.projectId === project.projectId &&
              claim()
            );
          },
        });
        completedDraft = opened?.draftId;
      }
    } else if (target?.kind === "draft" && target.draftId === draftId) {
      const targetId = target.draftId;
      const canFill = () => {
        const current = route();
        const draft = store.getComposerDraft(targetId);
        return (
          environment !== null &&
          environment === appAtomRegistry.get(primaryEnvironmentIdAtom) &&
          store.getDraftSession(targetId)?.environmentId === environment &&
          current?.kind === "draft" &&
          current.draftId === targetId &&
          !composerDraftHasUserContent(draft, { preserveWhitespace: true })
        );
      };
      if (canFill() && claim() && canFill()) {
        store.setPrompt(targetId, action.text);
        completedDraft = targetId;
      }
    }
  } catch {
    completedDraft = undefined;
  }
  await bridge.finishDraftAction({
    id,
    ...(completedDraft ? { draftId: completedDraft } : {}),
  });
}

export function WindowDraftCoordinator() {
  const router = useRouter();
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.windowCapture;
  const run = useStableCallback(
    (request: DesktopWindowDraftRequest) =>
      bridge && runWindowDraftAction(router, bridge, () => document.hasFocus(), request),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribe to requests from the desktop owner.
  useEffect(
    () => bridge?.onDraftAction((request) => void run(request)?.catch(() => undefined)),
    [bridge, run],
  );
  return null;
}
