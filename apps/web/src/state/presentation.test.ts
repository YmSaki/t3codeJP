import { CALM_HOST_PRESSURE, EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { environmentPresentations, environmentHostPressureAtom } from "./presentation";

const id = EnvironmentId.make("primary");
const config = Atom.make<ServerConfig | null>(null);

vi.mock("../connection/catalog", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const state = Atom.make(AsyncResult.initial());
  return {
    environmentCatalog: {
      catalogValueAtom: Atom.make(() => ({
        isReady: true,
        entries: new Map([[id, { enabled: true }]]),
      })),
      stateAtom: () => state,
    },
  };
});

vi.mock("./server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    serverEnvironment: { configValueAtom: () => config },
    environmentServerConfigsAtom: Atom.make((get) => {
      const value = get(config);
      return value === null ? new Map() : new Map([[id, value]]);
    }),
  };
});

it("updates pressure widgets without invalidating unrelated environment subscribers", () => {
  const registry = AtomRegistry.make();
  const pressure = { ...CALM_HOST_PRESSURE, cpu: "severe" } as const;
  const initial = { cwd: "/workspace", providers: [] } as unknown as ServerConfig;
  const configs = environmentPresentations.serverConfigsAtom;
  try {
    registry.set(config, initial);
    const before = registry.get(configs);
    expect(before.get(id)?.cwd).toBe(initial.cwd);
    registry.set(config, { ...initial, hostPressure: pressure });
    expect(registry.get(configs)).toBe(before);
    expect(registry.get(environmentHostPressureAtom).get(id)).toBe(pressure);
    registry.set(config, { ...initial, cwd: "/changed" });
    expect(registry.get(configs).get(id)?.cwd).toBe("/changed");
    expect(registry.get(environmentHostPressureAtom).has(id)).toBe(false);
    registry.set(config, null);
    expect(registry.get(configs).has(id)).toBe(false);
  } finally {
    registry.dispose();
  }
});
