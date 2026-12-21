import { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { FleetCanvas } from "./EnvironmentsMap";
import {
  buildFleetGraph,
  fleetEnvironmentNodeId,
  fleetShapeKey,
  fleetStacks,
  type FleetEnvironmentInput,
} from "./environmentsMap.logic";

const environment = (name: string): FleetEnvironmentInput => ({
  environmentId: EnvironmentId.make(name),
  label: name,
  machine: "server",
  phase: "connected",
  enabled: true,
  routes: [{ id: "tailnet", kind: "tailnet" }],
  activeRouteId: "tailnet",
  refusedRouteIds: [],
  offersLinks: true,
  canWriteAccess: true,
  hasLinkAddress: true,
  outgoing: { state: "loaded", links: [] },
});

it("leaves Enter and Escape that confirm an IME conversion in the machine search to the IME", async () => {
  const graph = buildFleetGraph({
    clientLabel: "This browser",
    environments: [environment("alpha"), environment("beta")],
    now: DateTime.makeUnsafe("2026-11-19T12:00:00.000Z"),
  });
  const stacks = fleetStacks(graph, new Set());
  const onSelect = vi.fn();
  await using _screen = await render(
    <FleetCanvas
      graph={graph}
      stacks={stacks}
      shapeKey={fleetShapeKey(graph, stacks)}
      environments={[]}
      selection={null}
      selected={new Set()}
      onSelect={onSelect}
      onTick={() => {}}
      onClearTicked={() => {}}
      onLink={() => {}}
      onLinkSeveral={() => {}}
      dropped={null}
      onLinkOne={() => {}}
      onDismissDropped={() => {}}
      onToggleStack={() => {}}
      onFind={() => {}}
    />,
  );
  const search = page.getByRole("searchbox", { name: "Find a machine on the map" });
  await userEvent.type(search, "alpha");
  const input = search.element();

  for (const key of ["Enter", "Escape"]) {
    for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
      const event = new KeyboardEvent("keydown", {
        key,
        ...composition,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        input.dispatchEvent(event);
      });
      expect(event.defaultPrevented, key).toBe(false);
    }
  }
  expect(onSelect).not.toHaveBeenCalled();
  await expect.element(search).toHaveFocus();
  await expect.element(search).toHaveValue("alpha");

  await userEvent.keyboard("{Enter}");
  const alpha = fleetEnvironmentNodeId(EnvironmentId.make("alpha"));
  expect(onSelect).toHaveBeenCalledExactlyOnceWith({ kind: "node", id: alpha });
  expect(document.activeElement?.getAttribute("data-fleet-node")).toBe(alpha);

  await act(async () => (input as HTMLElement).focus());
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
});
