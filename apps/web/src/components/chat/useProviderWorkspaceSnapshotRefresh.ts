import { useAtomMount } from "@effect/atom-react";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  createProviderWorkspaceSnapshotRefreshAtomFamily,
  createProviderWorkspaceSnapshotsScanningAtomFamily,
  isProviderWorkspaceSnapshotScanning,
  type ProviderWorkspaceSnapshotRefreshState,
} from "@t3tools/client-runtime/providerSkills";
import * as Atom from "effect/reactivity/Atom";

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

const workspaceSnapshotsScanning = createProviderWorkspaceSnapshotsScanningAtomFamily(
  providerWorkspaceSnapshotRefresh,
);

/** Keeps several providers' snapshots of `cwd` fresh while mounted; true while any still scans. */
export function useProviderWorkspaceSnapshotsScanning(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
}): boolean {
  return useAtomValue(workspaceSnapshotsScanning(input));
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
