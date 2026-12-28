import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { SharedTooltipProvider, SharedTooltipTrigger } from "./shared-tooltip";
import {
  Tooltip,
  TooltipPopup,
  TooltipProvider,
  TooltipScrollDismissArea,
  TooltipTrigger,
} from "./tooltip";

function TimelineAction({ shared }: { shared: boolean }) {
  if (shared) {
    return (
      <SharedTooltipProvider>
        <SharedTooltipTrigger label="Description" render={<button type="button" />}>
          Timeline action
        </SharedTooltipTrigger>
      </SharedTooltipProvider>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger>Timeline action</TooltipTrigger>
      <TooltipPopup>Description</TooltipPopup>
    </Tooltip>
  );
}

it.each([
  { shared: false, focus: "mouse", keptOpen: false },
  { shared: false, focus: "keyboard", keptOpen: true },
  { shared: true, focus: "mouse", keptOpen: false },
  { shared: true, focus: "keyboard", keptOpen: true },
])(
  "scrolling with a $focus-focused hovered trigger (shared: $shared) keeps it open: $keptOpen",
  async (c) => {
    const onScroll = vi.fn();
    await using screen = await render(
      <TooltipScrollDismissArea
        data-testid="timeline"
        onScrollCapture={onScroll}
        className="h-32 overflow-y-auto"
      >
        <TimelineAction shared={c.shared} />
        <div className="h-96" />
      </TooltipScrollDismissArea>,
    );
    const trigger = screen.getByRole("button", { name: "Timeline action" });
    if (c.focus === "mouse") {
      // A press closes the tooltip; hovering again reopens it with mouse focus kept.
      await userEvent.click(trigger);
      await userEvent.unhover(trigger);
    } else {
      await userEvent.keyboard("{Tab}");
    }
    await userEvent.hover(trigger);
    await expect.element(trigger).toHaveFocus();
    await expect.element(page.getByText("Description")).toBeVisible();

    // One pixel keeps the pointer over the trigger, so only the scroll can close it.
    screen.getByTestId("timeline").element().scrollTop = 1;
    await vi.waitFor(() => expect(onScroll).toHaveBeenCalledOnce());

    if (c.keptOpen) await expect.element(page.getByText("Description")).toBeVisible();
    else await expect.element(page.getByText("Description")).not.toBeInTheDocument();
  },
);

it("refreshes an open shared tooltip's label and links aria-describedby on focus", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Copy code" render={<button type="button" />}>
        Copy
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  const trigger = screen.getByRole("button", { name: "Copy" });
  await userEvent.keyboard("{Tab}");
  await expect.element(trigger).toHaveFocus();
  const popup = page.getByText("Copy code");
  await expect.element(popup).toBeVisible();
  const popupId = trigger.element().getAttribute("aria-describedby");
  expect(popupId).toBeTruthy();
  expect(document.getElementById(popupId!)?.textContent).toBe("Copy code");

  await screen.rerender(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Copied" render={<button type="button" />}>
        Copy
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  await expect.element(page.getByText("Copied")).toBeVisible();

  await userEvent.keyboard("{Tab}");
  await vi.waitFor(() => expect(trigger.element().getAttribute("aria-describedby")).toBeNull());
});

it("refreshes a pending shared tooltip if its label changes during the open delay", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Copied" render={<button type="button" />}>
        Copy
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  const trigger = screen.getByRole("button", { name: "Copy" });
  await userEvent.hover(trigger);
  await screen.rerender(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Copy code" render={<button type="button" />}>
        Copy
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  await expect.element(page.getByText("Copy code")).toBeVisible();
  expect(page.getByText("Copied").query()).toBeNull();
});

it("closes the shared tooltip when its open trigger is removed", async () => {
  const tree = (showReaction: boolean) => (
    <SharedTooltipProvider>
      {showReaction ? (
        <SharedTooltipTrigger label="Ada reacted" render={<button type="button" />}>
          Reaction
        </SharedTooltipTrigger>
      ) : null}
      <SharedTooltipTrigger label="Add reaction" render={<button type="button" />}>
        Add
      </SharedTooltipTrigger>
    </SharedTooltipProvider>
  );
  await using screen = await render(tree(true));
  await userEvent.keyboard("{Tab}");
  await expect.element(screen.getByRole("button", { name: "Reaction" })).toHaveFocus();
  await expect.element(page.getByText("Ada reacted")).toBeVisible();

  await screen.rerender(tree(false));
  await expect.element(page.getByText("Ada reacted")).not.toBeInTheDocument();
});

it("uses the trigger's local open and close delays for the shared popup", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <TooltipProvider delay={150} closeDelay={150}>
        <SharedTooltipTrigger label="Thread details" render={<button type="button" />}>
          Thread
        </SharedTooltipTrigger>
      </TooltipProvider>
    </SharedTooltipProvider>,
  );
  const trigger = screen.getByRole("button", { name: "Thread" }).element();
  using _timers = fakeTimers();
  const advance = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  await userEvent.hover(trigger);
  await advance(149);
  expect(trigger.hasAttribute("aria-describedby")).toBe(false);
  await advance(1);
  expect(trigger.hasAttribute("aria-describedby")).toBe(true);
  await userEvent.unhover(trigger);
  await advance(149);
  expect(trigger.hasAttribute("aria-describedby")).toBe(true);
  await advance(1);
  expect(trigger.hasAttribute("aria-describedby")).toBe(false);
});

it("closes the shared tooltip when its control becomes disabled", async () => {
  const tree = (disabled: boolean) => (
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="Refresh status"
        render={<button type="button" disabled={disabled} />}
      >
        Refresh
      </SharedTooltipTrigger>
    </SharedTooltipProvider>
  );
  await using screen = await render(tree(false));
  // Hover, not focus: disabling a focused button blurs it, which would close the tooltip anyway.
  await userEvent.hover(screen.getByRole("button", { name: "Refresh" }));
  await expect.element(page.getByText("Refresh status")).toBeVisible();

  await screen.rerender(tree(true));
  await expect.element(page.getByText("Refresh status")).not.toBeInTheDocument();
});

it("keeps another trigger's pending open when a trigger is disabled", async () => {
  const tree = (firstDisabled: boolean) => (
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="First tip"
        disabled={firstDisabled}
        render={<button type="button" />}
      >
        First
      </SharedTooltipTrigger>
      <SharedTooltipTrigger label="Second tip" render={<button type="button" />}>
        Second
      </SharedTooltipTrigger>
    </SharedTooltipProvider>
  );
  await using screen = await render(tree(false));
  await userEvent.hover(screen.getByRole("button", { name: "First" }));
  await userEvent.hover(screen.getByRole("button", { name: "Second" }));
  // The second tooltip is now waiting out its open delay when the first trigger is disabled.
  await screen.rerender(tree(true));
  await expect.element(page.getByText("Second tip")).toBeVisible();
});

it("shows the shared tooltip when keyboard focus lands on a control inside a wrapper", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Maximize panel" render={<span />}>
        <button type="button">Maximize</button>
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  await userEvent.keyboard("{Tab}");
  await expect.element(screen.getByRole("button", { name: "Maximize" })).toHaveFocus();
  await expect.element(page.getByText("Maximize panel")).toBeVisible();
});
