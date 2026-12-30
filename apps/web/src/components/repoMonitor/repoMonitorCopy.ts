import type { RepoMonitorRule } from "@t3tools/contracts/repoMonitor";
import { getRepoMonitorPreset } from "@t3tools/shared/repoMonitorPresets.core";
import {
  repoMonitorPresetName,
  repoMonitorPresetDescription,
} from "@t3tools/shared/repoMonitorPresetsCopy";
import type { MessageResolver } from "../../i18n/messages";

export function repoMonitorPresetCopy(
  preset: { readonly id: string; readonly name: string; readonly description: string },
  resolve: MessageResolver,
) {
  return {
    name: repoMonitorPresetName(preset, resolve),
    description: repoMonitorPresetDescription(preset, resolve),
  };
}

export function repoMonitorRuleCopy(
  rule: Pick<RepoMonitorRule, "presetId" | "name" | "description">,
  resolve: MessageResolver,
) {
  const preset = rule.presetId === undefined ? undefined : getRepoMonitorPreset(rule.presetId);
  if (!preset) return { name: rule.name, description: rule.description };

  const copy = repoMonitorPresetCopy(preset, resolve);
  return {
    name: rule.name === preset.name ? copy.name : rule.name,
    description: rule.description === preset.description ? copy.description : rule.description,
  };
}
