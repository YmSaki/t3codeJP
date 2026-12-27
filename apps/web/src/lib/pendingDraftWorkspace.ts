import { flushSync } from "react-dom";
import type { T3ProjectFile, ThreadEnvMode } from "@t3tools/contracts";
import { type DraftId, type DraftSessionState, useComposerDraftStore } from "../composerDraftStore";

const pendingDefaults = new Map<
  DraftId,
  {
    readonly initial: DraftSessionState;
    readonly settled: Promise<boolean>;
  }
>();

function stillUsesDefault(draftId: DraftId, initial: DraftSessionState) {
  const current = useComposerDraftStore.getState().getDraftSession(draftId);
  return (
    current !== null &&
    current.promotedTo == null &&
    current.threadId === initial.threadId &&
    current.environmentId === initial.environmentId &&
    current.projectId === initial.projectId &&
    current.environmentSelection === initial.environmentSelection &&
    current.envMode === initial.envMode &&
    current.startFromOrigin === initial.startFromOrigin &&
    current.branch === initial.branch &&
    current.worktreePath === null &&
    current.checkoutPullRequest === initial.checkoutPullRequest &&
    current.worktreeRepositories === initial.worktreeRepositories
  );
}

export function readPendingWorkspaceDefault(draftId: DraftId) {
  const pending = pendingDefaults.get(draftId);
  return pending && stillUsesDefault(draftId, pending.initial) ? pending.settled : null;
}

export function cancelPendingWorkspaceDefault(draftId: DraftId) {
  pendingDefaults.delete(draftId);
}

export function applyPendingWorkspaceDefault(
  draftId: DraftId,
  file: Promise<T3ProjectFile | null>,
  resolve: (projectFile: T3ProjectFile | null) => {
    envMode: ThreadEnvMode;
    startFromOrigin: boolean;
  },
) {
  const { getDraftSession, setDraftThreadContext } = useComposerDraftStore.getState();
  const initial = getDraftSession(draftId);
  if (!initial || initial.worktreePath !== null) return;
  const settled = file
    .then((projectFile) => {
      if (pendingDefaults.get(draftId)?.settled !== settled || !stillUsesDefault(draftId, initial))
        return false;
      const workspace = resolve(projectFile);
      if (initial.envMode !== workspace.envMode) {
        // A waiting send reads the committed composer's workspace before choosing its environment.
        flushSync(() => setDraftThreadContext(draftId, workspace));
      }
      return true;
    })
    .finally(() => {
      if (pendingDefaults.get(draftId)?.settled === settled) pendingDefaults.delete(draftId);
    });
  pendingDefaults.set(draftId, { initial, settled });
}
