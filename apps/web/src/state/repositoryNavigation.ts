import type { ScopedProjectRef } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";

export function openRepository(ref: ScopedProjectRef, router: Pick<AnyRouter, "navigate">) {
  return router.navigate({ to: "/workspaces/$environmentId/$projectId", params: ref });
}
