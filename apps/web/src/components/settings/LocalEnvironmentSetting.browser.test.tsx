import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { OfficialConnectSetting } from "./LocalEnvironmentSetting";

it("requires confirmation before enabling official Connect and allows retry after a failed save", async () => {
  const setEnabled = vi
    .fn(async (_enabled: boolean) => {})
    .mockRejectedValueOnce(new Error("Restart failed"));
  using _bridge = stubGlobal("desktopBridge", {
    getOfficialConnectEnabled: () => false,
    setOfficialConnectEnabled: setEnabled,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
  });
  await using screen = await render(<OfficialConnectSetting />);
  const toggle = screen.getByRole("switch", { name: "Official T3 Connect" });
  await expect.element(toggle).not.toBeChecked();
  await toggle.click();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(setEnabled).not.toHaveBeenCalled();
  await toggle.click();
  const confirm = page.getByRole("button", { name: "Restart and turn on" });
  await confirm.click();
  await expect.element(page.getByText("Restart failed")).toBeVisible();
  await confirm.click();
  await expect.element(page.getByText("Restarting…")).toBeVisible();
  expect(setEnabled).toHaveBeenLastCalledWith(true);
});

it("keeps opt-out available when policy disallows enabling Connect", async () => {
  const setEnabled = vi.fn(async (_enabled: boolean) => {});
  const getEnabled = vi.fn(() => false);
  using _bridge = stubGlobal("desktopBridge", {
    getOfficialConnectEnabled: getEnabled,
    setOfficialConnectEnabled: setEnabled,
    getLocalEnvironmentEnabled: () => false,
    getLocalEnvironmentBootstraps: () => [],
  });
  await using screen = await render(<OfficialConnectSetting denial="Managed" />);
  const toggle = screen.getByRole("switch", { name: "Official T3 Connect" });
  await expect.element(toggle).toBeDisabled();
  getEnabled.mockReturnValue(true);
  await screen.rerender(<OfficialConnectSetting key="restarted" denial="Managed" />);
  await expect.element(toggle).toBeChecked();
  await toggle.click();
  await page.getByRole("button", { name: "Restart and turn off" }).click();
  await expect.element(page.getByText("Restarting…")).toBeVisible();
  expect(setEnabled).toHaveBeenCalledWith(false);
});
