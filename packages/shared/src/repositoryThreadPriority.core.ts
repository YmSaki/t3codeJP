import * as DateTime from "effect/DateTime";

interface RepositoryThreadPriority {
  readonly id: string;
  readonly settledAt: string | DateTime.Utc | null;
  readonly updatedAt: string | DateTime.Utc;
}

export function compareRepositoryThreadPriority(
  left: RepositoryThreadPriority,
  right: RepositoryThreadPriority,
): number {
  return (
    Number(left.settledAt !== null) - Number(right.settledAt !== null) ||
    DateTime.toEpochMillis(DateTime.makeUnsafe(right.updatedAt)) -
      DateTime.toEpochMillis(DateTime.makeUnsafe(left.updatedAt)) ||
    left.id.localeCompare(right.id)
  );
}
