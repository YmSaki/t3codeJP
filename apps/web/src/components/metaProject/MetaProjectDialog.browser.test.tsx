import { EnvironmentId, IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { MetaProjectId, type MetaProject } from "@t3tools/contracts/metaProject";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  mutate: vi.fn(),
  setup() {
    this.mutate.mockReset();
  },
}));

vi.mock("../../state/entities", () => ({ useProjects: () => [] }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "env-local",
        label: "Local",
        serverConfig: { environment: { capabilities: { metaProjectAppearance: true } } },
      },
    ],
  }),
}));
vi.mock("../../state/metaProjects", () => ({
  metaProjectEnvironment: { create: {}, update: {}, addMember: {}, removeMember: {} },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.mutate }));

import { MetaProjectDialog } from "./MetaProjectDialog";

it("does not submit untouched appearance after the open record refreshes", async () => {
  state.setup();
  const environmentId = EnvironmentId.make("env-local");
  const initial: MetaProject = {
    id: MetaProjectId.make("mp-edit"),
    title: "Before",
    description: null,
    instructionsMd: "",
    appearance: { icon: "cpu", color: "info" },
    members: [],
    threadLinks: [],
    pinnedAt: null,
    archivedAt: null,
    deletedAt: null,
    createdAt: IsoDateTime.make("2026-11-29T00:00:00Z"),
    updatedAt: IsoDateTime.make("2026-11-29T00:00:00Z"),
  };
  const refreshed: MetaProject = {
    ...initial,
    appearance: { icon: "globe", color: "success" },
  };
  state.mutate.mockResolvedValue({ _tag: "Success", value: { metaProject: refreshed } });
  const onOpenChange = vi.fn();
  await using screen = await render(
    <MetaProjectDialog
      open
      environmentId={environmentId}
      initialMetaProject={initial}
      onOpenChange={onOpenChange}
    />,
  );
  await expect
    .element(page.getByRole("textbox", { name: "Name", exact: true }))
    .toHaveValue("Before");
  await screen.rerender(
    <MetaProjectDialog
      open
      environmentId={environmentId}
      initialMetaProject={refreshed}
      onOpenChange={onOpenChange}
    />,
  );
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("After");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(state.mutate).toHaveBeenCalledOnce());
  expect(state.mutate.mock.calls[0]?.[0]).toEqual({
    environmentId,
    input: { metaProjectId: initial.id, title: "After", description: null, instructionsMd: "" },
  });
});
