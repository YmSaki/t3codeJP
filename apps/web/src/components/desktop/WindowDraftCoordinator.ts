import type {
  DesktopWindowCaptureBridge,
  DesktopWindowInputRequest,
  WindowDraftAction,
} from "@t3tools/contracts/desktopWindowCapture";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { AnyRouter } from "@tanstack/react-router";
import {
  createNewThreadHandler,
  readDefaultNewThreadProjectRef,
} from "../../hooks/useHandleNewThread";
import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { resolveThreadRouteTarget } from "../../threadRoutes";

export type WindowDraftRequest = Omit<DesktopWindowInputRequest, "action"> & {
  readonly action: WindowDraftAction;
};

export function claimBackgroundWindowInput(
  bridge: Pick<DesktopWindowCaptureBridge, "claimInputAction">,
  id: string,
  hasFocus: () => boolean,
): boolean {
  if (hasFocus()) return false;
  const expiresAt = bridge.claimInputAction(id);
  return typeof expiresAt === "number" && Date.now() < expiresAt && !hasFocus();
}

export async function runWindowDraftAction(
  router: AnyRouter,
  bridge: Pick<DesktopWindowCaptureBridge, "claimInputAction" | "finishInputAction">,
  hasFocus: () => boolean,
  { id, draftId, action }: WindowDraftRequest,
) {
  const route = () => resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  const claim = () => claimBackgroundWindowInput(bridge, id, hasFocus);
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
  await bridge.finishInputAction({
    id,
    ...(completedDraft ? { draftId: completedDraft } : {}),
  });
}
