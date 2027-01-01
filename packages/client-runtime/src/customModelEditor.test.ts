import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ModelCapabilities } from "@t3tools/contracts/model";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  emptyEditorChoice,
  optionPresets,
  withNewOption,
  withOption,
  withOptionPreset,
  withoutOption,
  withCopiedOptions,
  validateDraft,
  definitionFromDraft,
  draftFromDefinition,
  settleCustomModel,
  type CustomModelDraft,
} from "./customModelEditor.ts";

const draft = (overrides: Partial<CustomModelDraft>): CustomModelDraft => ({
  slug: "my-model",
  name: "",
  descriptors: [],
  ...overrides,
});

const copyOptions = (capabilities: ModelCapabilities, driver: ProviderDriverKind) =>
  withCopiedOptions(
    draft({}),
    { name: "Test", slug: "test", isCustom: false, capabilities },
    driver,
  ).descriptors;
describe("custom model editor", () => {
  it("round-trips a definition through the draft, marking the current value as default", () => {
    const definition = definitionFromDraft(
      draft({
        name: " My Model ",
        descriptors: [
          {
            key: "a",
            type: "select",
            id: "reasoningEffort",
            label: "Reasoning",
            choices: [
              { key: "a1", id: "low", label: "Low", isDefault: false },
              { key: "a2", id: "high", label: "", isDefault: true },
            ],
          },
          { key: "b", type: "boolean", id: "fastMode", label: "Fast Mode", choices: [] },
        ],
      }),
    );

    expect(definition).toEqual({
      slug: "my-model",
      name: "My Model",
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "low", label: "Low" },
              { id: "high", label: "high", isDefault: true },
            ],
            currentValue: "high",
          },
          { id: "fastMode", label: "Fast Mode", type: "boolean" },
        ],
      },
    });

    const reopened = draftFromDefinition(definition);
    expect(draftFromDefinition(definition)).toEqual(reopened);
    expect(reopened.name).toBe("My Model");
    expect(reopened.descriptors.map((descriptor) => descriptor.id)).toEqual([
      "reasoningEffort",
      "fastMode",
    ]);
    expect(reopened.descriptors[0]!.choices.map((choice) => choice.isDefault)).toEqual([
      false,
      true,
    ]);
  });

  it("keeps editing the model a lost reply had added", () => {
    const sent = definitionFromDraft(draft({}));
    const settle = (next: CustomModelDraft, stored = [sent]) =>
      settleCustomModel({ kind: "add" }, next, [], stored, sent, mSource);
    const option = { key: "a", type: "select", id: "", label: "", choices: [] } as const;

    expect(settle(draft({}))).toEqual({ kind: "saved" });
    expect(settle(draft({ descriptors: [option] }))).toMatchObject({ field: "options" });
    expect(settle(draft({ name: "Renamed" }))).toMatchObject({
      kind: "write",
      customModels: [{ slug: "my-model", name: "Renamed" }],
    });
    // Someone else's model of that name is still a duplicate.
    expect(settle(draft({}), [{ ...sent, name: "Theirs" }])).toMatchObject({ field: "slug" });
  });
  it("preserves the current choice when it differs from the built-in default", () => {
    const descriptors = copyOptions(
      {
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            currentValue: "high",
            options: [
              { id: "low", label: "Low", isDefault: true },
              { id: "high", label: "High" },
            ],
          },
        ],
      },
      ProviderDriverKind.make("claudeAgent"),
    );
    expect(descriptors[0]!.choices.map((choice) => choice.isDefault)).toEqual([false, true]);
    expect(
      definitionFromDraft(draft({ descriptors })).capabilities?.optionDescriptors?.[0],
    ).toMatchObject({ currentValue: "high" });
  });

  it("drops prompt-injected choices when copying a built-in's descriptors", () => {
    const [copied] = copyOptions(
      {
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "high", label: "High", isDefault: true },
              { id: "ultrathink", label: "Ultrathink" },
            ],
            promptInjectedValues: ["ultrathink"],
          },
        ],
      },
      ProviderDriverKind.make("claudeAgent"),
    );
    expect(copied!.choices.map((choice) => choice.id)).toEqual(["high"]);
  });

  it("excludes Claude context choices from presets and copies without changing other providers or authored entries", () => {
    const capabilities: ModelCapabilities = {
      optionDescriptors: [
        {
          id: "contextWindow",
          label: "Context",
          type: "select",
          options: [{ id: "1m", label: "1M", isDefault: true }],
        },
        { id: "thinking", label: "Thinking", type: "boolean", currentValue: true },
      ],
    };
    const claude = ProviderDriverKind.make("claudeAgent");
    const copied = definitionFromDraft(draft({ descriptors: copyOptions(capabilities, claude) }));
    expect(copied.capabilities?.optionDescriptors).toEqual([capabilities.optionDescriptors![1]]);
    expect(optionPresets(claude, mSource).some((preset) => preset.id === "contextWindow")).toBe(
      false,
    );
    const cursorCopy = copyOptions(capabilities, ProviderDriverKind.make("cursor"));
    expect(copyOptions(capabilities, ProviderDriverKind.make("cursor"))).toEqual(cursorCopy);
    expect(cursorCopy.map((option) => option.id)).toEqual(["contextWindow", "thinking"]);
    const authored = { slug: "custom", name: "Custom", capabilities };
    expect(
      definitionFromDraft(draftFromDefinition(authored)).capabilities?.optionDescriptors?.[0],
    ).toMatchObject(capabilities.optionDescriptors![0]!);
  });

  it("saves a new option after removing a preset without sharing keys", () => {
    const preset = optionPresets(ProviderDriverKind.make("codex"), mSource)[0]!;
    const initial = withNewOption(draft({}), preset);
    const added = withNewOption(initial.draft, null);
    expect(withNewOption(initial.draft, null)).toEqual(added);
    const choice = { ...emptyEditorChoice(added.draft), id: "on", label: "On" };
    const edited = withOption(added.draft, added.key, {
      id: "custom",
      label: "Custom",
      choices: [choice],
    });
    const keys = edited.descriptors.flatMap((row) => [
      row.key,
      ...row.choices.map((item) => item.key),
    ]);
    expect(new Set(keys).size).toBe(keys.length);
    const remaining = withoutOption(edited, initial.key);
    const replacement = withOptionPreset(remaining, added.key, preset);
    expect(withOptionPreset(remaining, added.key, preset)).toEqual(replacement);
    expect(
      replacement.descriptors[0]!.choices.every(
        ({ key }) => key !== choice.key && key !== added.key,
      ),
    ).toBe(true);
    const next = emptyEditorChoice(replacement);
    expect(emptyEditorChoice(replacement)).toEqual(next);
    expect(replacement.descriptors[0]!.choices.map(({ key }) => key)).not.toContain(next.key);
    const saved = definitionFromDraft(remaining);
    expect(saved.capabilities?.optionDescriptors).toEqual([
      { id: "custom", label: "Custom", type: "select", options: [{ id: "on", label: "On" }] },
    ]);
  });

  it("rejects duplicate ids, blank ids, and selects without choices", () => {
    const select = (id: string, choices: Array<{ id: string }>) => ({
      key: id,
      type: "select" as const,
      id,
      label: "Label",
      choices: choices.map((choice) => ({
        key: choice.id,
        label: "",
        isDefault: false,
        ...choice,
      })),
    });

    expect(validateDraft(draft({ descriptors: [select("", [{ id: "a" }])] }))).toBe(
      "Option 1 needs an id.",
    );
    expect(
      validateDraft(
        draft({ descriptors: [select("effort", [{ id: "a" }]), select("effort", [{ id: "b" }])] }),
      ),
    ).toBe('Option 2: id "effort" is used twice.');
    expect(validateDraft(draft({ descriptors: [select("effort", [])] }))).toBe(
      "Option 1 needs at least one choice.",
    );
    expect(
      validateDraft(draft({ descriptors: [select("effort", [{ id: "a" }, { id: "a" }])] })),
    ).toBe('Option 1: choice "a" is used twice.');
    expect(validateDraft(draft({ descriptors: [select("effort", [{ id: "a" }])] }))).toBeNull();
  });
});
