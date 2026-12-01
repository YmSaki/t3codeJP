import { RunId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { ChangedFilesCard } from "./ChangedFilesTree";

vi.mock("@legendapp/list/react", () => ({ useSyncLayout: () => () => undefined }));

it("keeps turn review available while its file list is collapsed", async () => {
  const open = vi.fn();
  const runId = RunId.make("run-review");
  await using screen = await render(
    <ChangedFilesCard
      runId={runId}
      files={[{ path: "example.ts", kind: "modified", additions: 2, deletions: 1 }]}
      totals={{ count: 1, additions: 2, deletions: 1 }}
      allDirectoriesExpanded={false}
      resolvedTheme="light"
      onToggleAllDirectories={() => undefined}
      onOpenTurnDiff={open}
    />,
  );
  await screen.getByRole("button", { name: "Collapse changed files" }).click();
  await expect.element(screen.getByText("example.ts", { exact: true })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Open diff", exact: true }).click();
  expect(open).toHaveBeenCalledWith(runId, "example.ts");
  await screen.getByRole("button", { name: "Expand changed files" }).click();
  await expect.element(screen.getByText("example.ts", { exact: true })).toBeVisible();
});
