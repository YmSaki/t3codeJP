import { useAtomMount, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type ProviderInstanceId } from "@t3tools/contracts";
import {
  createProviderWorkspaceSnapshotRefreshAtomFamily,
  isProviderWorkspaceSnapshotScanning,
  type ProviderWorkspaceSnapshotRefreshState,
} from "@t3tools/client-runtime/providerSkills";
import { Atom } from "effect/reactivity";

import { serverEnvironment } from "../../state/server";

const providerWorkspaceSnapshotRefresh = createProviderWorkspaceSnapshotRefreshAtomFamily({
  providers: serverEnvironment.providersValueAtom,
  refreshProviders: serverEnvironment.refreshProviders,
});

export function ProviderSkillWorkspaceSnapshotRefresh(input: {
  readonly environmentId: EnvironmentId;
  readonly gitCwd: string | null;
  readonly instanceId: ProviderInstanceId;
}) {
  useAtomMount(
    input.gitCwd
      ? providerWorkspaceSnapshotRefresh({
          environmentId: input.environmentId,
          instanceId: input.instanceId,
          cwd: input.gitCwd,
        })
      : idleRefreshAtom,
  );
  return null;
}

const idleRefreshAtom: Atom.Atom<ProviderWorkspaceSnapshotRefreshState | undefined> = Atom.make<
  ProviderWorkspaceSnapshotRefreshState | undefined
>(undefined).pipe(Atom.withLabel("provider-workspace-snapshot-refresh:idle"));

const workspaceSnapshotsScanning = Atom.family(
  (target: {
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
    // Joined so the family key stays a plain struct of strings.
    readonly instanceIds: string;
  }) =>
    Atom.make((get) =>
      target.instanceIds
        .split("\n")
        .filter((instanceId) => instanceId !== "")
        .map((instanceId) =>
          get(
            providerWorkspaceSnapshotRefresh({
              environmentId: target.environmentId,
              instanceId: instanceId as ProviderInstanceId,
              cwd: target.cwd,
            }),
          ),
        )
        .some(isProviderWorkspaceSnapshotScanning),
    ),
);

/** Keeps several providers' snapshots of `cwd` fresh while mounted; true while any still scans. */
export function useProviderWorkspaceSnapshotsScanning(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
}): boolean {
  return useAtomValue(
    workspaceSnapshotsScanning({
      environmentId: input.environmentId,
      cwd: input.cwd,
      instanceIds: input.instanceIds.join("\n"),
    }),
  );
}

/**
 * Keeps a provider's workspace snapshot fresh for the composer's cwd while
 * mounted. Returns a check to run when the user types, and whether the cwd's
 * skills are still being scanned.
 */
export function useProviderWorkspaceSnapshotRefresh(input: {
  readonly environmentId: EnvironmentId | null;
  readonly gitCwd: string | null;
  readonly instanceId: ProviderInstanceId | undefined;
}): { readonly refresh: () => void; readonly scanning: boolean } {
  const { environmentId, gitCwd, instanceId } = input;
  const atom =
    environmentId && gitCwd && instanceId
      ? providerWorkspaceSnapshotRefresh({ environmentId, instanceId, cwd: gitCwd })
      : idleRefreshAtom;
  return {
    refresh: useAtomRefresh(atom),
    scanning: isProviderWorkspaceSnapshotScanning(useAtomValue(atom)),
  };
}
