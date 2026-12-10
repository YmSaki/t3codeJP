import * as DateTime from "effect/DateTime";

interface RepositoryThreadPriority {
  readonly id: string;
  readonly settledAt: string | DateTime.Utc | null;
  readonly updatedAt: string | DateTime.Utc;
}

// SQLite's UTF-8 binding replaces lone surrogates; scalar order then matches BINARY.
function compareThreadIds(left: string, right: string): number {
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const a = left.codePointAt(i)!;
    const b = right.codePointAt(j)!;
    const x = a >= 0xd800 && a <= 0xdfff ? 0xfffd : a;
    const y = b >= 0xd800 && b <= 0xdfff ? 0xfffd : b;
    if (x !== y) return x - y;
    i += x > 0xffff ? 2 : 1;
    j += y > 0xffff ? 2 : 1;
  }
  return left.length - right.length;
}

export function compareRepositoryThreadPriority(
  left: RepositoryThreadPriority,
  right: RepositoryThreadPriority,
): number {
  return (
    Number(left.settledAt !== null) - Number(right.settledAt !== null) ||
    DateTime.toEpochMillis(DateTime.makeUnsafe(right.updatedAt)) -
      DateTime.toEpochMillis(DateTime.makeUnsafe(left.updatedAt)) ||
    compareThreadIds(left.id, right.id)
  );
}
