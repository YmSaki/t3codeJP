import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { findAppBarMenuItem } from "../../components/ui/menuActionItems";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import { buildHomeListFilterMenuItems, homeListFilterEnvironments } from "./home-list-filter-menu";

function environment(
  environmentId: string,
  environmentLabel: string,
  isEnabled: boolean,
): WorkspaceEnvironment {
  return {
    environmentId: environmentId as EnvironmentId,
    environmentLabel,
    displayUrl: "",
    isRelayManaged: false,
    isPinned: false,
    isEnabled,
    connectionState: isEnabled ? "connected" : "available",
    connectionError: null,
    connectionErrorTraceId: null,
  };
}

it("offers only switched-on environments, pinned first and then sorted by label", () => {
  expect(
    homeListFilterEnvironments(
      [
        { ...environment("env-studio", "Studio", true), isPinned: true },
        environment("env-office", "Office", true),
        environment("env-laptop", "Laptop", false),
        environment("env-desk", "Desk", true),
      ],
      new Map(),
    ),
  ).toMatchObject([
    { environmentId: "env-studio", label: "Studio", connectionState: "connected", isPinned: true },
    { environmentId: "env-desk", label: "Desk", connectionState: "connected", isPinned: false },
    { environmentId: "env-office", label: "Office", connectionState: "connected", isPinned: false },
  ]);
});

it("filters to an environment whose ID is all instead of resetting on Android", () => {
  const changes: (EnvironmentId | null)[] = [];
  const items = buildHomeListFilterMenuItems({
    environments: [
      { environmentId: "all" as EnvironmentId, label: "Alpha", icon: MACHINE_SYMBOLS.server },
    ],
    projects: [],
    selectedEnvironmentId: null,
    selectedProjectKey: null,
    onEnvironmentChange: (environmentId) => changes.push(environmentId),
    onProjectChange: () => {},
  });
  findAppBarMenuItem(items, "environment:all")?.onPress();
  expect(changes).toEqual(["all"]);
});
