import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { getProviderOptionDescriptors } from "@t3tools/shared/model";

import type { ModelOption } from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { modelOptionMemoryAtom } from "../../state/use-composer-drafts";
import {
  rememberModelOptions,
  withRememberedModelOptions,
} from "../../state/use-model-option-memory";
import {
  canCommitPendingModel,
  threadSettingsInitialRoute,
  effortStepAt,
  favoriteCatalogModels,
  visibleCatalogModels,
  pendingModelAfterPress,
} from "./thread-settings-sheet-state";

function modelOption(
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> = [],
): ModelOption {
  return {
    key: `codex:${model}`,
    slug: model,
    label: model,
    subtitle: "",
    providerKey: "codex",
    providerLabel: "Codex",
    providerDriver: "codex",
    isDefault: false,
    isLegacy: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "effort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
          currentValue: "medium",
        },
        {
          id: "serviceTier",
          label: "Service Tier",
          type: "select",
          options: [
            { id: "default", label: "Standard", isDefault: true },
            { id: "priority", label: "Fast" },
          ],
          currentValue: "default",
        },
      ],
    },
    selection: {
      instanceId: ProviderInstanceId.make("codex"),
      model,
      options,
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  appAtomRegistry.set(modelOptionMemoryAtom, {});
});

describe("thread settings sheet state", () => {
  it("opens the reasoning panel from the model chip and the model list otherwise", () => {
    expect(threadSettingsInitialRoute(true)).toBe("ThreadSettingsQuick");
    expect(threadSettingsInitialRoute(false)).toBe("ThreadSettingsModels");
    expect(threadSettingsInitialRoute(undefined)).toBe("ThreadSettingsModels");
  });

  it("snaps a touch on the reasoning track to the nearest step, clamped to the ends", () => {
    // 5 steps on a 300pt track: the thumb centre travels from 28 to 272, 61pt per step.
    const at = (x: number) => effortStepAt({ x, width: 300, inset: 6, thumb: 44, steps: 5 });
    expect([0, 28, 58, 89, 150, 272, 300].map(at)).toEqual([0, 0, 0, 1, 2, 4, 4]);
    expect(effortStepAt({ x: 150, width: 0, inset: 6, thumb: 44, steps: 5 })).toBe(0);
    expect(effortStepAt({ x: 150, width: 300, inset: 6, thumb: 44, steps: 1 })).toBe(0);
  });

  it("preserves in-progress edits when the staged model is pressed again", () => {
    const pending = modelOption("gpt-next", [{ id: "effort", value: "high" }]);

    expect(
      pendingModelAfterPress({
        current: pending,
        pressed: modelOption("gpt-next"),
        pressedIsApplied: false,
        restoreSelection: withRememberedModelOptions,
      })?.selection.options,
    ).toEqual([{ id: "effort", value: "high" }]);
  });

  it("finds legacy models by search without enabling Show legacy models", () => {
    const current = modelOption("gpt-next");
    const legacy = { ...modelOption("claude-opus-4-8"), label: "Claude Opus 4.8", isLegacy: true };
    const visible = (query: string) =>
      visibleCatalogModels({
        models: [current, legacy],
        providerLabel: "Codex",
        query,
        favoriteKeys: new Set(),
        favoritesOnly: false,
        showLegacy: false,
        isDisplayed: () => false,
      }).map((model) => model.label);

    expect(visible("")).toEqual(["gpt-next"]);
    expect(visible("   ")).toEqual(["gpt-next"]);
    expect(visible("Claude Opus 4.8")).toEqual(["Claude Opus 4.8"]);
  });

  it("excludes a retired selection from the visible favorites", () => {
    const retired = { ...modelOption("old"), isRetired: true };
    expect(
      favoriteCatalogModels(
        [{ providerKey: "codex", providerLabel: "Codex", models: [retired, modelOption("new")] }],
        new Set([retired.key]),
      ),
    ).toEqual([]);
  });

  it("restores remembered options when switching models", () => {
    const remembered = [
      { id: "effort", value: "high" },
      { id: "serviceTier", value: "priority" },
    ];
    const pressed = modelOption("gpt-other");
    rememberModelOptions({ ...pressed.selection, options: remembered });

    const pending = pendingModelAfterPress({
      pressed,
      pressedIsApplied: false,
      restoreSelection: withRememberedModelOptions,
    });

    expect(pending?.selection).toEqual({ ...pressed.selection, options: remembered });
    const preview = getProviderOptionDescriptors({
      caps: pressed.capabilities!,
      selections: pending?.selection.options,
    });
    expect(preview.map(({ id, currentValue }) => ({ id, value: currentValue }))).toEqual(
      remembered,
    );
    expect(pending?.selection).toEqual(withRememberedModelOptions(pressed.selection));
  });

  it("cannot select a model after sign-out removes it from the catalog", () => {
    const pending = modelOption("gemini-native");
    const group = { providerKey: "codex", providerLabel: "Codex", models: [pending] };

    expect(canCommitPendingModel(pending, [group])).toBe(true);
    expect(canCommitPendingModel(pending, [])).toBe(false);
    expect(
      canCommitPendingModel(pending, [{ ...group, models: [{ ...pending, isHidden: true }] }]),
    ).toBe(false);
    expect(
      canCommitPendingModel(pending, [
        {
          ...group,
          models: [{ ...pending, isUnavailable: true }],
        },
      ]),
    ).toBe(false);
  });
});
