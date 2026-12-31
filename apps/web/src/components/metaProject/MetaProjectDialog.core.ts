import type { MetaProjectAppearance } from "@t3tools/contracts/metaProject";

export function metaProjectAppearancePatch(
  supported: boolean,
  initial: MetaProjectAppearance | null,
  next: MetaProjectAppearance,
): { readonly appearance?: MetaProjectAppearance } {
  return supported &&
    (initial === null || initial.icon !== next.icon || initial.color !== next.color)
    ? { appearance: next }
    : {};
}
