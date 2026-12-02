import { useAtomValue } from "@effect/atom-react";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import { compareRepositoryThreadPriority } from "@t3tools/shared/repositoryThreadPriority.core";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { T } from "gt-react";
import { useState } from "react";

import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useDelegatedUnderParent, useProject, useQuietThreadShells } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../../state/olderSettledShelf";
import { environmentShell } from "../../state/shell";
import { filterSidebarV2VisibleThreads } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { workspaceThreadListState } from "./WorkspaceProjectPage.logic";

export function WorkspaceProjectPage({ projectRef }: { readonly projectRef: ScopedProjectRef }) {
  const project = useProject(projectRef);
  const environment = useEnvironment(projectRef.environmentId);
  const shell = useAtomValue(environmentShell.stateValueAtom(projectRef.environmentId));
  const threads = useQuietThreadShells();
  const delegated = useDelegatedUnderParent();
  const navigate = useNavigate();
  const newThread = useNewThreadHandler();
  const [history, setHistory] = useState({ key: scopedProjectKey(projectRef), count: 0 });
  const key = scopedProjectKey(projectRef);
  const count = history.key === key ? history.count : 0;
  const live = shell.status === "live";
  const available =
    live &&
    environment?.connection.phase === "connected" &&
    Option.isNone(shell.error) &&
    project !== null &&
    project.archivedAt == null;
  const scoped = filterSidebarV2VisibleThreads(threads, new Set([key]), delegated);
  const shelf = useOlderSettledShelf({
    scopes: available
      ? [{ environmentId: projectRef.environmentId, projectIds: [projectRef.projectId] }]
      : [],
    expanded: count > 0,
    visibleCount: count,
  });
  const settled = scoped.filter((thread) => thread.settledAt !== null && shelf.isListed(thread));
  useOlderSettledShelfGrowth(shelf, settled);
  const current = scoped.filter((thread) => thread.settledAt === null);
  const listed = [...current, ...settled].sort(compareRepositoryThreadPriority);
  const remaining = shelf.unloadedCount(scoped);
  const listState = workspaceThreadListState({
    available,
    listedCount: listed.length,
    remaining,
    loading: shelf.loading,
    failed: shelf.failed,
  });

  return (
    <main className="flex h-full min-h-0 flex-col overflow-y-auto scrollbar-gutter-both p-6">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="truncate text-xl font-semibold">
              {project?.title ?? projectRef.projectId}
            </h1>
            <p className="break-all text-sm text-muted-foreground">
              {environment?.label ?? projectRef.environmentId}
            </p>
            {project && (
              <p className="break-all text-sm text-muted-foreground">{project.workspaceRoot}</p>
            )}
          </div>
          <Button
            disabled={!available}
            onClick={() => void newThread(projectRef, { environmentSelection: "manual" })}
          >
            <T>New thread</T>
          </Button>
        </header>
        {environment?.connection.phase !== "connected" ? (
          <p role="status">
            <T>Disconnected</T>
          </p>
        ) : Option.isSome(shell.error) ? (
          <p role="alert">
            <T>Could not synchronize environment data.</T>
          </p>
        ) : !live ? (
          <p role="status">
            <T>Loading...</T>
          </p>
        ) : !available ? (
          <p role="status">
            <T>Project unavailable</T>
          </p>
        ) : null}
        <h2 className="text-sm font-medium">
          <T>Threads</T>
        </h2>
        {listState === "empty" && (
          <p className="text-sm text-muted-foreground">
            <T>No threads yet.</T>
          </p>
        )}
        <ul className="divide-y divide-border">
          {listed.map((thread) => (
            <li key={thread.id}>
              <button
                type="button"
                className="flex w-full items-center justify-between gap-4 py-3 text-left hover:text-primary"
                disabled={!available}
                onClick={() =>
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: { environmentId: projectRef.environmentId, threadId: thread.id },
                  })
                }
              >
                <span className="truncate">{thread.title}</span>
                {thread.settledAt !== null && (
                  <span className="text-xs text-muted-foreground">
                    <T>Settled</T>
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
        {available && (remaining > 0 || shelf.loading || shelf.failed) && (
          <div className="flex flex-col items-start gap-2">
            {count === 0 && (
              <p className="text-sm text-muted-foreground">
                <T>Older conversations have not been loaded.</T>
              </p>
            )}
            {shelf.failed && (
              <p role="alert">
                <T>Failed to load older conversations.</T>
              </p>
            )}
            <Button
              variant="outline"
              disabled={shelf.loading}
              onClick={() => {
                if (shelf.failed) shelf.retry();
                else setHistory({ key, count: settled.length + 20 });
              }}
            >
              {shelf.loading ? (
                <T>Loading...</T>
              ) : shelf.failed ? (
                <T>Retry</T>
              ) : (
                <T>Load older conversations</T>
              )}
            </Button>
          </div>
        )}
      </div>
    </main>
  );
}
