import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { expandHomeVariable } from "./pathExpansion.ts";

export function isReservedProviderEnvironmentName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    upper.startsWith("T3CODE_") ||
    upper.startsWith("VITE_") ||
    upper.startsWith("T3_ACP_MCP_") ||
    upper === "T3_ACP_CGROUP_WRAPPER" ||
    upper === "ELECTRON_RUN_AS_NODE"
  );
}

export function withoutReservedProviderEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.keys(env)
      .filter((name) => !isReservedProviderEnvironmentName(name))
      .map((name) => [name, env[name]]),
  );
}

export const mergeProviderInstanceEnvironment = Effect.fn("mergeProviderInstanceEnvironment")(
  function* (environment: ProviderInstanceEnvironment | undefined, baseEnv?: NodeJS.ProcessEnv) {
    const next = withoutReservedProviderEnvironment(baseEnv ?? (yield* HostProcess.Environment));
    if (!environment || environment.length === 0) {
      return next;
    }

    const home = yield* HostProcess.HomeDirectory;
    const windows = (yield* HostProcess.Platform) === "win32";
    for (const variable of environment) {
      // An unresolved secret reference carries no value; the registry resolves it for the provider.
      if (typeof variable.value !== "string" || isReservedProviderEnvironmentName(variable.name)) {
        continue;
      }
      // Node uses the first case-insensitive match on Windows, so keep only the configured spelling.
      const name = windows ? variable.name.toUpperCase() : variable.name;
      if (windows) {
        for (const existing of Object.keys(next)) {
          if (existing.toUpperCase() === name) delete next[existing];
        }
      }
      next[name] = expandHomeVariable(name, variable.value, home);
    }
    return next;
  },
);
