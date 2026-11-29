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
    readonly currentHref: () => string;
  },
): Promise<void> {
  const shellState = AsyncResult.getOrElse(
    appAtomRegistry.get(environmentShell.stateAtom(ref.environmentId)),
    () => null,
  );
  const live = appAtomRegistry.get(environmentShell.statusAtom(ref.environmentId)) === "live";
  const snapshot = shellState === null ? null : Option.getOrNull(shellState.snapshot);
  const plan = (olderSettled?: ThreadId | null) =>
    planRepositoryOpen({
      threads: readThreadShells(),
      target: ref,
      project:
        readProjects().find(
          (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
        ) ?? null,
      // A cached shell or a resync in flight cannot confirm the project has no thread.
      shellLive: live,
      olderSettledBefore: snapshot?.olderSettled?.before ?? null,
      olderSettled,
    });

  let step = plan();
  if (step.kind === "find-older-settled") {
    const requestedHref = actions.currentHref();
    const read = await executeAtomQuery(
      appAtomRegistry,
      olderSettledThreads.newestAtom(ref.environmentId, ref.projectId, step.before),
      { refresh: true, reportFailure: false },
    );
    // A failed read is not "no thread", and a click the user has moved on from opens nothing.
    if (read._tag !== "Success" || actions.currentHref() !== requestedHref) return;
    step = plan(read.value);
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
