import { expect, it } from "vite-plus/test";

it("installs display names and plural rules with locale data on startup", async () => {
  const displayNames = Intl.DisplayNames;
  const pluralRules = Intl.PluralRules;
  try {
    await import("./intl-polyfills");
    expect(Intl.DisplayNames).not.toBe(displayNames);
    expect(Intl.PluralRules).not.toBe(pluralRules);
    expect(new Intl.DisplayNames(["en"], { type: "language" }).of("fr")).toBe("French");
    expect(new Intl.PluralRules("pl").select(2)).toBe("few");
    expect(new Intl.PluralRules("ja").select(1)).toBe("other");
  } finally {
    Intl.DisplayNames = displayNames;
    Intl.PluralRules = pluralRules;
  }
});
