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

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
// One linked machine on the map, so a search can reach a node that is not this browser.
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments: [
      {
        environmentId: EnvironmentId.make("desk"),
        label: "Desk",
        displayUrl: "http://localhost:12345",
        relayManaged: false,
        pinned: false,
        entry: {
          target: new PrimaryConnectionTarget({
            environmentId: EnvironmentId.make("desk"),
            label: "Desk",
            httpBaseUrl: "http://localhost:12345",
            wsBaseUrl: "ws://localhost:12345/ws",
          }),
          profile: Option.none(),
          enabled: true,
        },
        connection: { phase: "connected", error: null, traceId: null },
        refusedRouteIds: [],
        serverConfig: null,
      },
    ],
    presentationById: new Map(),
  }),
}));

const linkedAt = DateTime.makeUnsafe("2026-11-19T12:00:00.000Z");
const hubLinks: ReadonlyArray<PeerLinkSummary> = Array.from({ length: 10 }, (_, index) => ({
  environmentId: EnvironmentId.make(`vm-${index + 1}`),
  label: `vm-${index + 1}`,
  urls: [],
  access: "approval-required",
  linkedAt,
  expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
}));
const hub: FleetEnvironmentInput = {
  environmentId: EnvironmentId.make("hub"),
  label: "hub",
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
