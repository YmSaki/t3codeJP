import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export function resolveWorklogEnvironmentSelection<
  T extends { readonly environmentId: EnvironmentId },
>(statuses: ReadonlyArray<T>, selectedIds: ReadonlyArray<EnvironmentId>) {
  const available = new Set(statuses.map((status) => status.environmentId));
  const environmentIds = selectedIds.filter((id) => available.has(id));
  return {
    environmentIds,
    statuses:
      environmentIds.length === 0
        ? statuses
        : statuses.filter((status) => environmentIds.includes(status.environmentId)),
  };
}

export function isWorklogHistoryEmpty(
  statuses: ReadonlyArray<{
    readonly entries: ReadonlyArray<unknown>;
    readonly error: string | null;
    readonly isPending: boolean;
  }>,
  backfilling: boolean,
) {
  return (
    statuses.length > 0 &&
    statuses.every(
      (env) => env.error === null && env.entries.length === 0 && (backfilling || !env.isPending),
    )
  );
}
