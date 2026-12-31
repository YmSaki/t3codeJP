import type { DesktopWindowCaptureBridge } from "@t3tools/contracts/desktopWindowCapture";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { AppRouteModal } from "../AppRouteModal";
import { ThemeEditorPanel } from "../settings/ThemeEditorPanel";
import { WindowSharingStatusHost } from "./WindowSharingStatus";

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

it.each([
  { settings: false, inspect: false },
  { settings: false, inspect: true },
  { settings: true, inspect: false },
  { settings: true, inspect: true },
])(
  "lets the user stop an active share while editing themes (settings=$settings, inspector=$inspect)",
  async ({ settings, inspect }) => {
    await page.viewport(1280, 900);
    using cleanup = new DisposableStack();
    let onChanged: Parameters<DesktopWindowCaptureBridge["onChanged"]>[0] | undefined;
    const windowCapture = {
      list: async () => [
        {
          id: "theme-sharing-test",
          approvalCode: "123456",
          clientLabel: "External MCP client",
          windowTitle: "T3CodeJP",
          status: "active",
          input: "idle",
          expiresAt: Number.POSITIVE_INFINITY,
        },
      ],
      approve: async () => {},
      stop: vi.fn(async () => onChanged?.([])),
      onChanged: (listener) => {
        onChanged = listener;
        return () => {
          onChanged = undefined;
        };
      },
    } satisfies Pick<DesktopWindowCaptureBridge, "list" | "approve" | "stop" | "onChanged">;
    vi.stubGlobal("desktopBridge", { windowCapture });
    cleanup.defer(() => vi.unstubAllGlobals());
    await using screen = await render(
      <WindowSharingStatusHost>
        {settings ? <AppRouteModal label="Settings">Appearance</AppRouteModal> : null}
        <ThemeEditorPanel
          open
          onOpenChange={() => {}}
          onSaved={() => true}
          editingTheme={null}
          initialAppearance="dark"
          restoreTheme={() => {}}
        />
      </WindowSharingStatusHost>,
      { router: settings ? "/settings/appearance" : "/" },
    );
    const settingsDialog = page.getByRole("dialog", { name: "Settings" });
    if (settings) await expect.element(settingsDialog).toHaveFocus();
    const editor = screen.getByRole("dialog", { name: "Create theme", includeHidden: true });
    const cancelInspect = editor.getByRole("button", {
      name: "Cancel inspecting app colors",
      includeHidden: true,
    });
    if (inspect) {
      await userEvent.click(
        editor.getByRole("button", { name: "Inspect app colors", includeHidden: true }),
      );
      await expect.element(cancelInspect).toBeVisible();
    }
    const surface = settings ? settingsDialog : page;
    await expect
      .element(surface.getByRole("status").filter({ hasText: "Window shared for viewing" }))
      .toBeVisible();
    const stop = surface.getByRole("button", { name: "Stop sharing" });
    const panel = editor.element();
    await expect.element(stop).toBeVisible();
    const { left, top, width, height } = stop.element().getBoundingClientRect();
    const x = left + width / 2;
    const y = top + height / 2;
    const panelBounds = panel.getBoundingClientRect();
    expect(x).toBeGreaterThan(panelBounds.left);
    expect(x).toBeLessThan(panelBounds.right);
    expect(y).toBeGreaterThan(panelBounds.top);
    expect(y).toBeLessThan(panelBounds.bottom);
    expect(stop.element().contains(document.elementFromPoint(x, y))).toBe(true);
    if (settings && !inspect) {
      await userEvent.keyboard("{Tab}");
      await expect.element(stop).toHaveFocus();
      await userEvent.keyboard("{Enter}");
    } else {
      await userEvent.click(stop);
    }
    expect(windowCapture.stop).toHaveBeenCalledWith("theme-sharing-test");
    await expect.element(stop).not.toBeInTheDocument();
    if (inspect) await expect.element(cancelInspect).toBeVisible();
  },
);
