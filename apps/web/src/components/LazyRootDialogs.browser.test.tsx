import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
// Let Vite transform the dialog graphs during file setup. React.lazy still mounts them on demand.
import "./CustomSnoozeDialog";
import "./mcp/UseInAnotherAppDialog";

import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { requestCustomSnooze } from "./customSnoozeDialogStore";
import { CustomSnoozeDialogHost, UseInAnotherAppDialogHost } from "./LazyRootDialogs";
import { openUseInAnotherApp } from "./mcp/useInAnotherAppDialogStore";

it("settles replaced snoozes and resets the form on reopening", async () => {
  await using _screen = await render(<CustomSnoozeDialogHost />);
  const first = requestCustomSnooze();
  const second = requestCustomSnooze();
  expect(await first).toBeNull();
  const dialog = page.getByRole("dialog", { name: "Custom snooze" });
  await expect.element(dialog).toBeVisible();
  await vi.waitFor(() => expect(dialog.element().contains(document.activeElement)).toBe(true));
  await userEvent.click(dialog.getByText("Duration", { exact: true }));
  await expect.element(dialog.getByLabelText("Increase duration")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  expect(await second).toBeNull();
  await expect.element(dialog).not.toBeInTheDocument();

  const reopened = requestCustomSnooze();
  await expect.element(dialog.getByLabelText("Time", { exact: true })).toBeVisible();
  await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(await reopened).toBeNull();
});

it("keeps the MCP connection gate on first open and after closing", async () => {
  await using screen = await render(
    <AppAtomRegistryProvider>
      <button type="button" onClick={() => openUseInAnotherApp(null)}>
        Open MCP
      </button>
      <UseInAnotherAppDialogHost />
    </AppAtomRegistryProvider>,
  );
  const trigger = screen.getByRole("button", { name: "Open MCP" });
  const dialog = page.getByRole("dialog");
  for (let i = 0; i < 2; i++) {
    await userEvent.click(trigger);
    await expect.element(dialog.getByText("Connect to an environment first.")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
  }
});
