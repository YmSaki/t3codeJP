import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { compareRepositoryThreadPriority } from "@t3tools/shared/repositoryThreadPriority.core";

export function workspaceThreadHistory(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  shelf: {
    isListed: (thread: EnvironmentThreadShell) => boolean;
    unloadedCount: (threads: ReadonlyArray<EnvironmentThreadShell>) => number;
  },
) {
  const settled = threads.filter((thread) => thread.settledAt !== null && shelf.isListed(thread));
  const current = threads.filter((thread) => thread.settledAt === null);
  const listed = [...current, ...settled].sort(compareRepositoryThreadPriority);
  const heldUnlisted = threads.filter(
    (thread) => thread.settledAt !== null && !shelf.isListed(thread),
  ).length;
  return { settled, listed, remaining: shelf.unloadedCount(threads) + heldUnlisted };
}

export function workspaceThreadListState({
  available,
  listedCount,
  remaining,
  loading,
  failed,
}: {
  available: boolean;
  listedCount: number;
  remaining: number;
  loading: boolean;
  failed: boolean;
}) {
  if (!available) return "unavailable";
  if (listedCount > 0) return "populated";
  if (loading) return "loading";
  if (failed) return "failed";
  if (remaining > 0) return "unloaded";
  return "empty";
}
