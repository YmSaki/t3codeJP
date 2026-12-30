import { rankModelPickerSearch } from "@t3tools/client-runtime/model-search";
import type { ModelOption, ProviderGroup } from "../../lib/modelOptions";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

export function modelFavoriteKey(provider: ProviderInstanceId, model: string): string {
  return `${provider}:${model}`;
}

export function isCatalogModelVisible(model: ModelOption): boolean {
  return !model.isRetired || model.isUnavailable === true;
}

export function favoriteCatalogModels(
  providerGroups: ReadonlyArray<ProviderGroup>,
  favoriteKeys: ReadonlySet<string>,
): ReadonlyArray<ModelOption> {
  if (favoriteKeys.size === 0) {
    return [];
  }
  return providerGroups.flatMap((group) =>
    group.models.filter(
      (model) =>
        favoriteKeys.has(model.key) &&
        isCatalogModelVisible(model) &&
        !group.subProviders?.some(
          (subProvider) =>
            subProvider.name === model.subtitle && subProvider.unavailableReason !== undefined,
        ),
    ),
  );
}

function favoritesFirst(
  models: ReadonlyArray<ModelOption>,
  favoriteKeys: ReadonlySet<string>,
): ReadonlyArray<ModelOption> {
  const favorites: ModelOption[] = [];
  const others: ModelOption[] = [];
  for (const model of models) {
    (favoriteKeys.has(model.key) ? favorites : others).push(model);
  }
  return [...favorites, ...others];
}

export function visibleCatalogModels(input: {
  readonly models: ReadonlyArray<ModelOption>;
  readonly providerLabel: string;
  readonly query: string;
  readonly favoriteKeys: ReadonlySet<string>;
  readonly favoritesOnly: boolean;
  readonly showLegacy: boolean;
  readonly isDisplayed: (model: ModelOption) => boolean;
}): ReadonlyArray<ModelOption> {
  const catalogModels =
    input.showLegacy || input.favoritesOnly || input.query.trim().length > 0
      ? input.models
      : input.models.filter(
          (model) =>
            !model.isLegacy || input.isDisplayed(model) || input.favoriteKeys.has(model.key),
        );
  const models = catalogModels.filter(
    (model) =>
      isCatalogModelVisible(model) && (!input.favoritesOnly || input.favoriteKeys.has(model.key)),
  );
  if (!input.query.trim()) return favoritesFirst(models, input.favoriteKeys);
  return rankModelPickerSearch(models, input.query, (option) => ({
    driverKind: option.providerDriver,
    providerDisplayName: input.providerLabel,
    name: option.label,
    slug: option.slug,
    shortName: option.shortName ?? "",
    subProvider: option.subtitle,
    isFavorite: input.favoriteKeys.has(option.key),
  }));
}

export function pendingModelAfterPress(input: {
  readonly current?: ModelOption | null;
  readonly pressed: ModelOption;
  readonly pressedIsApplied: boolean;
  readonly restoreSelection?: (selection: ModelSelection) => ModelSelection;
}): ModelOption | null {
  if (input.pressedIsApplied) {
    return null;
  }
  if (input.current?.key === input.pressed.key) return input.current;
  return input.restoreSelection
    ? { ...input.pressed, selection: input.restoreSelection(input.pressed.selection) }
    : input.pressed;
}

export function canCommitPendingModel(
  pending: ModelOption,
  groups: ReadonlyArray<ProviderGroup>,
): boolean {
  return groups.some((group) =>
    group.models.some(
      (model) => model.key === pending.key && !model.isUnavailable && !model.isHidden,
    ),
  );
}

export function providerSectionIsCollapsed(input: {
  readonly isNarrowed?: boolean;
  readonly defaultExpanded: boolean;
  readonly hasExpansionOverride: boolean;
}): boolean {
  if (input.isNarrowed) return false;
  return input.defaultExpanded ? input.hasExpansionOverride : !input.hasExpansionOverride;
}

/** The composer's model chip opens the reasoning panel first; the settings button opens models. */
export function threadSettingsInitialRoute(quickSettings: boolean | undefined) {
  return quickSettings ? ("ThreadSettingsQuick" as const) : ("ThreadSettingsModels" as const);
}

/** The reasoning step under a touch at `x` on a pill track whose thumb travels between its insets. */
export function effortStepAt(input: {
  readonly x: number;
  readonly width: number;
  readonly inset: number;
  readonly thumb: number;
  readonly steps: number;
}): number {
  const last = input.steps - 1;
  const travel = input.width - 2 * input.inset - input.thumb;
  if (last <= 0 || travel <= 0) return 0;
  const step = Math.round(((input.x - input.inset - input.thumb / 2) / travel) * last);
  return Math.min(last, Math.max(0, step));
}
