import type { DesktopWindowCaptureBridge } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { ThemeEditorPanel } from "../settings/ThemeEditorPanel";
import { WindowSharingStatus } from "./WindowSharingStatus";

it.each([false, true])(
  "lets the user stop an active share while editing themes (inspector=%s)",
  async (inspect) => {
    await page.viewport(1280, 900);
    using cleanup = new DisposableStack();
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
      stop: vi.fn(async () => {}),
      onChanged: () => () => {},
    } satisfies Pick<DesktopWindowCaptureBridge, "list" | "approve" | "stop" | "onChanged">;
    vi.stubGlobal("desktopBridge", { windowCapture });
    cleanup.defer(() => vi.unstubAllGlobals());
    await using screen = await render(
      <>
        <WindowSharingStatus />
        <ThemeEditorPanel
          open
          onOpenChange={() => {}}
          onSaved={() => true}
          editingTheme={null}
          initialAppearance="dark"
          restoreTheme={() => {}}
        />
      </>,
    );
    if (inspect) {
      await userEvent.click(screen.getByRole("button", { name: "Inspect app colors" }));
      await expect
        .element(screen.getByRole("button", { name: "Cancel inspecting app colors" }))
        .toBeVisible();
    }
    const stop = screen.getByRole("button", { name: "Stop sharing" });
    const panel = screen.getByRole("dialog", { name: "Create theme" }).element();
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
    await userEvent.click(stop);
    expect(windowCapture.stop).toHaveBeenCalledWith("theme-sharing-test");
  },
);
