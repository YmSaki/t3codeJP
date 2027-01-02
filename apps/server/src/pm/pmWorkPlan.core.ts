import {
  type PmSaveWorkPlanInput,
  type PmWorkPlan,
  PmWorkPlanError,
  type PmWorkStage,
} from "@t3tools/contracts/pm";

export function reviseWorkPlan(
  input: PmSaveWorkPlanInput,
  previous: PmWorkPlan | null,
  ids: { readonly planId: string; readonly wpIds: readonly string[] },
  updatedAt: PmWorkPlan["updatedAt"],
): PmWorkPlan | PmWorkPlanError {
  if (
    input.planId !== (previous?.planId ?? null) ||
    input.expectedRevision !== (previous?.revision ?? 0) ||
    (previous && input.pmThreadId !== previous.pmThreadId)
  ) {
    return new PmWorkPlanError({ reason: "conflict" });
  }
  const prior = new Map(previous?.packages.map((wp) => [wp.wpId, wp]));
  const byKey = new Map(input.packages.map((wp) => [wp.key, wp]));
  const counts = new Map<PmWorkStage, number>();
  let total = 0;
  if (byKey.size !== input.packages.length) return new PmWorkPlanError({ reason: "invalid" });
  const packages = input.packages.map((wp, i) => ({
    ...wp,
    wpId: wp.wpId ?? ids.wpIds[i]!,
    // Older editors omit the field. Only an explicit null clears an estimate.
    plannedMinutes:
      wp.plannedMinutes === undefined && wp.wpId !== null
        ? (prior.get(wp.wpId)?.plannedMinutes ?? null)
        : (wp.plannedMinutes ?? null),
  }));
  for (const wp of input.packages) {
    if (wp.wpId !== null) {
      const old = prior.get(wp.wpId);
      if (
        !old ||
        old.key !== wp.key ||
        (old.stage === "merged" && wp.stage !== old.stage) ||
        (old.stage === "closed" && wp.stage !== "closed" && wp.stage !== "review")
      ) {
        return new PmWorkPlanError({ reason: "invalid" });
      }
      prior.delete(wp.wpId);
    }
    if (!wp.withdrawn) {
      counts.set(wp.stage, (counts.get(wp.stage) ?? 0) + 1);
      total++;
    }
  }
  // Removed work must remain traceable and can be restored by clearing withdrawn.
  if (prior.size > 0) return new PmWorkPlanError({ reason: "invalid" });
  const visiting = new Set<string>();
  const done = new Set<string>();
  function valid(key: string): boolean {
    if (done.has(key)) return true;
    const wp = byKey.get(key);
    if (!wp || visiting.has(key)) return false;
    visiting.add(key);
    for (const dep of wp.dependencies) {
      if ((!wp.withdrawn && byKey.get(dep)?.withdrawn) || !valid(dep)) return false;
    }
    visiting.delete(key);
    done.add(key);
    return true;
  }
  if (!input.packages.every((wp) => valid(wp.key)))
    return new PmWorkPlanError({ reason: "dependency" });
  return {
    pmThreadId: input.pmThreadId,
    planId: input.planId ?? ids.planId,
    revision: input.expectedRevision + 1,
    updatedAt,
    title: input.title,
    packages,
    total,
    counts: Array.from(counts, ([stage, count]) => ({ stage, count })),
  };
}
