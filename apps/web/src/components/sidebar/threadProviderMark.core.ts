import {
  type EnvironmentThreadShell,
  resolveThreadProviderStack,
} from "@t3tools/client-runtime/state/models";
import type { ProviderInstanceId } from "@t3tools/contracts";

import type { ProviderInstanceEntry } from "../../providerInstances";

type ProviderMarkEntry = Pick<ProviderInstanceEntry, "displayName" | "driverKind" | "models">;

export interface ThreadProviderMark<TEntry extends ProviderMarkEntry> {
  readonly instanceId: ProviderInstanceId;
  readonly entry: TEntry | null;
  readonly providerName: string;
  /** Null when the thread's record does not name the model its provider ran. */
  readonly modelName: string | null;
}

/** Names the current provider without presenting the next-turn selection as executed history. */
export function resolveThreadProviderMark<TEntry extends ProviderMarkEntry>(
  thread: Pick<EnvironmentThreadShell, "runtime" | "modelSelection" | "providerInstanceHistory">,
  entries: ReadonlyMap<string, TEntry>,
): ThreadProviderMark<TEntry> {
  // The logo stack's current provider, so the label always names the logo it describes.
  const instanceId = resolveThreadProviderStack(thread).at(-1)!;
  const entry = entries.get(instanceId) ?? null;
  const providerName = entry?.displayName ?? thread.runtime?.providerName ?? instanceId;
  // Shells expose the next-turn selection, not a confirmed executed model (including imports).
  return { instanceId, entry, providerName, modelName: null };
}
