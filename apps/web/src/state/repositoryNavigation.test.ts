import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { openRepository } from "./repositoryNavigation";

it("opens the explicitly selected workspace without creating or selecting a thread", async () => {
  const ref = { environmentId: "remote" as EnvironmentId, projectId: "same-id" as ProjectId };
  const navigate = vi.fn();
  await openRepository(ref, { navigate } as never);
  expect(navigate).toHaveBeenCalledExactlyOnceWith({
    to: "/workspaces/$environmentId/$projectId",
    params: ref,
  });
});
