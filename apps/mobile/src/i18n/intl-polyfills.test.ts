import { expect, it } from "vite-plus/test";

const native = { DisplayNames: Intl.DisplayNames, PluralRules: Intl.PluralRules };
const installed = await import("./intl-polyfills")
  .then(() => ({ DisplayNames: Intl.DisplayNames, PluralRules: Intl.PluralRules }))
  .finally(() => Object.assign(Intl, native));

it("installs display names and plural rules with locale data on startup", () => {
  expect(installed.DisplayNames).not.toBe(native.DisplayNames);
  expect(installed.PluralRules).not.toBe(native.PluralRules);
  expect(new installed.DisplayNames(["en"], { type: "language" }).of("fr")).toBe("French");
  expect(new installed.PluralRules("pl").select(2)).toBe("few");
  expect(new installed.PluralRules("ja").select(1)).toBe("other");
});
