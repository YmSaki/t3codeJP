import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ComposerAddMenu } from "./ComposerAddMenu";

it("opens the Files and Folder menu with a mouse click and picks a folder", async () => {
  const onOpenPicker = vi.fn();
  const onAddSecret = vi.fn();
  const onPickFolder = vi.fn();
  await using _screen = await render(
    <ComposerAddMenu
      composerAnchor={undefined}
      environmentId={EnvironmentId.make("local")}
      cwd={null}
      plugins={[]}
      onOpenPicker={onOpenPicker}
      onFolder={vi.fn()}
      onPlugin={vi.fn()}
      onAddSecret={onAddSecret}
      onPickFolder={onPickFolder}
    />,
  );

  await userEvent.click(page.getByRole("button", { name: "Add" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Folder…" }));

  expect(onPickFolder).toHaveBeenCalledOnce();
  expect(onOpenPicker).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("button", { name: "Add" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Secret…" }));
  expect(onAddSecret).toHaveBeenCalledOnce();
  expect(onOpenPicker).not.toHaveBeenCalled();
});
