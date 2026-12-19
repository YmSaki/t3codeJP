import { TrimmedNonEmptyString } from "@t3tools/contracts";
import { listRepoMonitorPresets } from "@t3tools/shared/repoMonitorPresets.core";
import { describe, expect, it } from "vite-plus/test";

import { m as english, type MessageResolver } from "../../i18n/messages";
import { repoMonitorPresetCopy, repoMonitorRuleCopy } from "./repoMonitorCopy";

const japanese = ((message: string) => `日本語: ${english(message)}`) as MessageResolver;

describe("repoMonitorRuleCopy", () => {
  it.each(listRepoMonitorPresets())(
    "renders the current locale for the defaults of $id",
    (preset) => {
      const rule = {
        presetId: TrimmedNonEmptyString.make(preset.id),
        name: TrimmedNonEmptyString.make(preset.name),
        description: preset.description,
      };

      const englishCopy = repoMonitorPresetCopy(preset, english);
      expect(englishCopy.name).not.toBe(rule.name);
      expect(englishCopy.description).not.toBe(rule.description);
      expect(repoMonitorRuleCopy(rule, english)).toEqual(englishCopy);
      expect(repoMonitorRuleCopy(rule, japanese)).toEqual(repoMonitorPresetCopy(preset, japanese));
    },
  );

  it("keeps edits to each field and preserves a cleared description", () => {
    const [preset] = listRepoMonitorPresets();
    if (!preset) throw new Error("Expected a built-in preset");
    const rule = {
      presetId: TrimmedNonEmptyString.make(preset.id),
      name: TrimmedNonEmptyString.make(preset.name),
      description: preset.description,
    };
    const name = TrimmedNonEmptyString.make("My review monitor");
    const description = "My custom description";
    const defaults = repoMonitorPresetCopy(preset, english);

    expect(repoMonitorRuleCopy({ ...rule, name }, english)).toEqual({ ...defaults, name });
    expect(repoMonitorRuleCopy({ ...rule, description }, english)).toEqual({
      ...defaults,
      description,
    });
    expect(repoMonitorRuleCopy({ presetId: rule.presetId, name: rule.name }, english)).toEqual({
      name: defaults.name,
      description: undefined,
    });
    expect(repoMonitorRuleCopy({ name, description }, japanese)).toEqual({ name, description });
  });
});
