import {
  type EnvironmentThreadShell,
  resolveThreadProviderStack,
} from "@t3tools/client-runtime/state/models";
import type { ProviderInstanceId } from "@t3tools/contracts";

import type { ProviderInstanceEntry } from "../../providerInstances";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";

type ProviderMarkEntry = Pick<ProviderInstanceEntry, "displayName" | "driverKind" | "models">;

export interface ThreadProviderMark<TEntry extends ProviderMarkEntry> {
  readonly instanceId: ProviderInstanceId;
  readonly entry: TEntry | null;
  readonly providerName: string;
  /** Null when the thread's record does not name the model its provider ran. */
  readonly modelName: string | null;
}

/** The provider a thread last ran on, and the model it ran there when the record names one. */
export function resolveThreadProviderMark<TEntry extends ProviderMarkEntry>(
  thread: Pick<EnvironmentThreadShell, "runtime" | "modelSelection" | "providerInstanceHistory">,
  entries: ReadonlyMap<string, TEntry>,
): ThreadProviderMark<TEntry> {
  // The logo stack's current provider, so the label always names the logo it describes.
  const instanceId = resolveThreadProviderStack(thread).at(-1)!;
  const entry = entries.get(instanceId) ?? null;
  const providerName = entry?.displayName ?? thread.runtime?.providerName ?? instanceId;
  // A selection on another provider is the next turn's choice, not what this one ran.
  const slug =
    thread.modelSelection.instanceId === instanceId ? thread.modelSelection.model.trim() : "";
  if (slug === "") return { instanceId, entry, providerName, modelName: null };
  const model = entry?.models.find((candidate) => candidate.slug === slug);
  return {
    instanceId,
    entry,
    providerName,
    modelName: model ? getTriggerDisplayModelName(model, entry?.driverKind) : slug,
  };
}
