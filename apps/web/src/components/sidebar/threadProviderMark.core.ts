import {
  type EnvironmentThreadShell,
  resolveThreadProviderStack,
} from "@t3tools/client-runtime/state/models";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import type { ProviderInstanceEntry } from "../../providerInstances";

type ProviderMarkEntry = Pick<ProviderInstanceEntry, "displayName" | "driverKind" | "models">;

export interface ThreadProviderMark<TEntry extends ProviderMarkEntry> {
  readonly instanceId: ProviderInstanceId;
  readonly entry: TEntry | null;
  readonly providerName: string;
  /** Null when the server's execution record does not name a model this provider ran. */
  readonly modelName: string | null;
}

/** Uses the server's execution record for history, never a next-turn pick when that record exists. */
export function resolveThreadProviderMark<TEntry extends ProviderMarkEntry>(
  thread: Pick<
    EnvironmentThreadShell,
    "runtime" | "modelSelection" | "providerInstanceHistory" | "lastExecution"
  >,
  entries: ReadonlyMap<string, TEntry>,
): ThreadProviderMark<TEntry> {
  // The logo stack's current provider, so the label always names the logo it describes.
  const instanceId = resolveThreadProviderStack(thread).at(-1)!;
  const entry = entries.get(instanceId) ?? null;
  const providerName =
    entry?.displayName ??
    (thread.runtime?.providerInstanceId === instanceId ? thread.runtime.providerName : null) ??
    instanceId;
  const execution = thread.lastExecution;
  const modelSlug =
    execution !== null && execution.providerInstanceId === instanceId ? execution.model : null;
  const modelName =
    modelSlug === null
      ? null
      : (entry?.models.find((model) => model.slug === modelSlug)?.name ?? modelSlug);
  return { instanceId, entry, providerName, modelName };
}
