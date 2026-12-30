import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { DEFAULT_PM_WORKER_POLICY } from "./PmStore.ts";
import { delegationIsolation, PmService } from "./PmService.ts";

/** PmService for delegation tests: the threads in `pmThreads` are PMs with that policy, others standard. */
export const layerDelegationIsolation = (
  pmThreads: ReadonlyMap<ThreadId, { readonly requireWorktreeIsolation: boolean }> = new Map(),
) =>
  Layer.mock(PmService)({
    resolveDelegationIsolation: ({ threadId, isolation }) => {
      const pm = pmThreads.get(threadId);
      return Effect.succeed(
        delegationIsolation(
          pm === undefined
            ? { role: "standard", policy: DEFAULT_PM_WORKER_POLICY }
            : { role: "pm", policy: { ...DEFAULT_PM_WORKER_POLICY, ...pm } },
          isolation,
        ),
      );
    },
  });
