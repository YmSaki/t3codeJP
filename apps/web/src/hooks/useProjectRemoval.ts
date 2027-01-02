import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { mapAtomCommandResult, settlePromise } from "@t3tools/client-runtime/state/runtime";
import { planProjectRemoval } from "@t3tools/client-runtime/state/projects";
import { useGT, useMessages } from "gt-react";

import { DraftId, isCheckoutDraft, useComposerDraftStore } from "../composerDraftStore";

import { releaseProjectDraftUploads } from "../lib/composerDraftUploads";
import { readLocalApi } from "../localApi";
import type { SidebarProjectGroupMember } from "../sidebarProjectGrouping";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  readShellSnapshotSequence,
  readThreadShells,
  waitForProjectRemoval,
} from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import { metaProjectEnvironment } from "../state/metaProjects";
import { readProjectThreadCount } from "../state/olderSettledShelf";
import { projectEnvironment } from "../state/projects";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import {
  checkProjectConnection,
  checkProjectAccess,
  reportProjectFailure,
} from "./useProjectGroupUpdate";

export interface ProjectRemovalTarget {
  /** The checkouts to remove. */
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
  /** Checkouts in the scope the removal was started from; equal to `members` removes all of it. */
  readonly scopeMemberCount: number;
  /** Every checkout of the project, so a draft can move to one that stays. */
  readonly allMembers: ReadonlyArray<SidebarProjectGroupMember>;
  readonly displayName: string;
}

export type ProjectRemovalOutcome =
  | { readonly _tag: "Removed"; readonly isWholeGroup: boolean }
  | { readonly _tag: "NotRemoved" };

/** Confirms and removes project checkouts. Files on disk are never touched. */
export function useProjectRemoval() {
  const gt = useGT();
  const resolveMessage = useMessages();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const deleteProject = useOrchestrationCommand(projectEnvironment.delete, {
    reportFailure: false,
  });
  const notRemoved: ProjectRemovalOutcome = { _tag: "NotRemoved" };

  const removeProjectMembers = async (
    target: ProjectRemovalTarget,
  ): Promise<ProjectRemovalOutcome> => {
    const { members, allMembers } = target;
    if (checkProjectAccess(members, gt`Failed to remove workspace`, resolveMessage))
      return notRemoved;
    const api = readLocalApi();
    if (!api) return notRemoved;

    const threads = readThreadShells();
    const hasOtherMembers = members.length < allMembers.length;
    const { projectThreads, isWholeGroup, confirmationMessage, confirmedThreads, draftMoves } =
      planProjectRemoval(
        {
          members,
          checkouts: allMembers,
          snapshotSequence: readShellSnapshotSequence,
          groupMemberCount: target.scopeMemberCount,
          hasOtherMembers,
          displayName: target.displayName,
          threads,
          threadCount: readProjectThreadCount(members, threads),
        },
        resolveMessage,
      );
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(confirmationMessage, { variant: "destructive" }),
    );
    if (confirmed._tag === "Failure" || !confirmed.value) return notRemoved;
    if (checkProjectAccess(members, gt`Failed to remove workspace`, resolveMessage))
      return notRemoved;

    if (checkProjectConnection(members, gt`Failed to remove workspace`, resolveMessage))
      return notRemoved;
    const draftStore = useComposerDraftStore.getState();
    const removed: Array<SidebarProjectGroupMember> = [];
    const deleteMembers = async () => {
      for (const member of members) {
        if (checkProjectAccess([member], gt`Failed to remove workspace`, resolveMessage))
          return false;
        const result = mapAtomCommandResult(
          await deleteProject({
            environmentId: member.environmentId,
            input: {
              projectId: member.id,
              force: true,
              ...confirmedThreads(member),
            },
          }),
          () => undefined,
        );
        if (result._tag === "Failure") {
          reportProjectFailure(
            gt`Failed to remove "${{ title: member.title }}"`,
            result,
            resolveMessage,
          );
          return false;
        }
        removed.push(member);
        await waitForProjectRemoval(scopeProjectRef(member.environmentId, member.id));
      }
      return true;
    };
    const allRemoved = await deleteMembers();
    for (const { from: member, to: remainingMember } of draftMoves(removed)) {
      const projectRef = scopeProjectRef(member.environmentId, member.id);
      const memberThreads = projectThreads.filter(
        (thread) => thread.environmentId === member.environmentId && thread.projectId === member.id,
      );
      // A draft opened for this checkout must not reach one the user never chose: it keeps
      // its text, attachments and uploads, and the missing project stops its send until
      // another is picked.
      const projectDrafts = Object.entries(
        useComposerDraftStore.getState().draftThreadsByThreadKey,
      ).filter(
        ([, draft]) =>
          draft.environmentId === projectRef.environmentId &&
          draft.projectId === projectRef.projectId,
      );
      const movableDrafts = projectDrafts.filter(([, draft]) => !isCheckoutDraft(draft));

      // Uploads stay on their original machine, even if the folder draft changes machines.
      const keptUploads = projectDrafts.filter(
        ([, draft]) =>
          isCheckoutDraft(draft) ||
          (!draft.promotedTo && remainingMember?.environmentId === projectRef.environmentId),
      );
      releaseProjectDraftUploads(
        projectRef,
        memberThreads.map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
        new Set(keptUploads.map(([id]) => id)),
      );
      for (const [draftId, draft] of movableDrafts) {
        if (remainingMember && !draft.promotedTo) {
          draftStore.setDraftThreadContext(DraftId.make(draftId), {
            projectRef: scopeProjectRef(remainingMember.environmentId, remainingMember.id),
            environmentSelection: "manual",
            loadBalancedEnvironmentId: null,
          });
        } else draftStore.clearDraftThread(DraftId.make(draftId));
      }
    }
    if (removed.length > 0 && primaryEnvironmentId !== null)
      metaProjectEnvironment.refresh(appAtomRegistry, primaryEnvironmentId);
    return allRemoved ? { _tag: "Removed", isWholeGroup } : notRemoved;
  };
  return { removeProjectMembers };
}
