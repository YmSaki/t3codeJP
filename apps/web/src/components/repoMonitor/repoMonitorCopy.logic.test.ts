import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { listRepoMonitorPresets } from "@t3tools/shared/repoMonitorPresets.core";
import { describe, expect, it } from "vite-plus/test";

import { mSource as english, type M as MessageResolver } from "gt-react";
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

      const localizedCopy = repoMonitorPresetCopy(preset, japanese);
      expect(localizedCopy.name).not.toBe(rule.name);
      expect(localizedCopy.description).not.toBe(rule.description);
      expect(repoMonitorRuleCopy(rule, japanese)).toEqual(localizedCopy);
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
    const defaults = repoMonitorPresetCopy(preset, japanese);

    expect(repoMonitorRuleCopy({ ...rule, name }, japanese)).toEqual({ ...defaults, name });
    expect(repoMonitorRuleCopy({ ...rule, description }, japanese)).toEqual({
      ...defaults,
      description,
    });
    expect(repoMonitorRuleCopy({ presetId: rule.presetId, name: rule.name }, japanese)).toEqual({
      name: defaults.name,
      description: undefined,
    });
    expect(repoMonitorRuleCopy({ name, description }, japanese)).toEqual({ name, description });
  });
});
