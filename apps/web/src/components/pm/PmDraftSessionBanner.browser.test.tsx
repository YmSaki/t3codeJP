import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { MetaProjectId } from "@t3tools/contracts/metaProject";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { usePmDraftSessionBanner } from "./PmDraftSessionBanner";

const queries = vi.hoisted(() => ({ workspace: vi.fn() }));
vi.mock("~/state/pmBoard", () => ({
  usePmBoardActions: () => ({}),
  usePmRoleChangePending: () => false,
  pmBoardEnvironment: {},
}));
vi.mock("~/state/metaProjects", () => ({
  useMetaProject: (environmentId: unknown, metaProjectId: unknown) =>
    queries.workspace(environmentId, metaProjectId),
}));
vi.mock("~/state/environments", () => ({
  usePrimaryEnvironmentId: () => EnvironmentId.make("workspace-owner"),
}));

function setup() {
  queries.workspace.mockReset().mockImplementation((environmentId) => ({
    data: environmentId === "workspace-owner" ? { title: "Platform" } : null,
  }));
}

function DraftNotice() {
  const banner = usePmDraftSessionBanner({
    session: {
      record: scopeThreadRef(EnvironmentId.make("remote-member"), ThreadId.make("remote-pm-draft")),
      metaProjectId: "platform",
      policy: {
        maxConcurrentWorkers: 4,
        requireWorktreeIsolation: true,
        allowNestedDelegation: false,
        allowedTargets: [],
        maxDelegatedTurns: 32,
        directEditSuppressedProviders: [],
      },
    },
    project: null,
    environmentLabel: "Remote member",
    automaticEnvironment: false,
    multipleModels: false,
    sendBusy: false,
  });
  return <div>{banner?.title}</div>;
}

it("a PM draft on a remote member names the primary-owned workspace", async () => {
  setup();
  await using screen = await render(<DraftNotice />);
  await expect.element(screen.getByText("PM session for Platform")).toBeVisible();
  expect(queries.workspace).toHaveBeenLastCalledWith(
    EnvironmentId.make("workspace-owner"),
    MetaProjectId.make("platform"),
  );
});
