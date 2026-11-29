import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { ScopedProjectRef, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { planRepositoryOpen } from "../sidebarMetaProject.logic";
import { readProjects, readThreadShells } from "./entities";
import { environmentShell } from "./shell";
import { olderSettledThreads } from "./threads";

/**
 * Opens a repository row from the sidebar or a workspace dashboard: its latest listed thread,
 * loaded or not, else a new draft once its environment confirms it has none.
 */
export async function openRepository(
  ref: ScopedProjectRef,
  actions: {
    readonly openThread: (threadRef: ScopedThreadRef) => void;
    readonly newThread: (projectRef: ScopedProjectRef) => void;
    readonly subscribeNavigation: (invalidate: () => void) => () => void;
  },
): Promise<void> {
  const readSnapshot = () => {
    const state = AsyncResult.getOrElse(
      appAtomRegistry.get(environmentShell.stateAtom(ref.environmentId)),
      () => null,
    );
    return state === null ? null : Option.getOrNull(state.snapshot);
  };
  const plan = (olderSettled?: ThreadId | null) =>
    planRepositoryOpen({
      threads: readThreadShells(),
      target: ref,
      project:
        readProjects().find(
          (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
        ) ?? null,
      // A cached shell or a resync in flight cannot confirm the project has no thread.
      shellLive: appAtomRegistry.get(environmentShell.statusAtom(ref.environmentId)) === "live",
      olderSettledBefore: readSnapshot()?.olderSettled?.before ?? null,
      olderSettled,
    });

  let step = plan();
  if (step.kind === "find-older-settled") {
    const snapshot = readSnapshot();
    let invalidated = false;
    const invalidate = () => {
      invalidated = true;
    };
    const stopNavigation = actions.subscribeNavigation(invalidate);
    const stopStatus = appAtomRegistry.subscribe(
      environmentShell.statusAtom(ref.environmentId),
      (status) => {
        if (status !== "live") invalidate();
      },
    );
    const stopShell = appAtomRegistry.subscribe(
      environmentShell.stateAtom(ref.environmentId),
      () => {
        if (readSnapshot() !== snapshot) invalidate();
      },
    );
    try {
      const read = await executeAtomQuery(
        appAtomRegistry,
        olderSettledThreads.newestAtom(ref.environmentId, ref.projectId, step.before),
        { refresh: true, reportFailure: false },
      );
      if (invalidated || read._tag !== "Success" || readSnapshot() !== snapshot) return;
      step = plan(read.value);
    } finally {
      stopNavigation();
      stopStatus();
      stopShell();
    }
  }
  switch (step.kind) {
    case "open-thread":
      actions.openThread(scopeThreadRef(ref.environmentId, step.threadId));
      return;
    case "new-thread":
      actions.newThread(ref);
      return;
    case "find-older-settled":
    case "unavailable":
      return;
  }
}
