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
