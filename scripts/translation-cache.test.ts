import { isSameDialect, isValidLocale } from "@generaltranslation/format";
import { msg } from "gt-i18n";
import { hashStringMessage } from "gt-i18n/internal/string";
import { expect, it, vi } from "vite-plus/test";

it("reuses locale checks while following changes to custom codes and locale lists", () => {
  using lookup = vi.spyOn(Intl.DisplayNames.prototype, "of");
  expect(isValidLocale("de-AT")).toBe(true);
  const first = lookup.mock.calls.length;
  expect(first).toBeGreaterThan(0);
  expect(isValidLocale("de-AT")).toBe(true);
  expect(lookup).toHaveBeenCalledTimes(first);

  const mapping = { other: { code: "ja" } };
  expect(isValidLocale("other", mapping)).toBe(true);
  mapping.other.code = "bad_locale";
  expect(isValidLocale("other", mapping)).toBe(false);

  const locales = ["en", "en-US"];
  expect(isSameDialect(locales)).toBe(true);
  locales[0] = "en-GB";
  expect(isSameDialect(locales)).toBe(false);
});

it("keeps distinct translation IDs for template boundaries, context and formatting options", () => {
  const options = { $context: "title" } as const;
  const template = "Open {file}";
  const original = hashStringMessage(template, options);
  expect(hashStringMessage(template, { ...options, file: "a" })).toBe(original);
  expect(hashStringMessage(template, { ...options, $maxChars: 8 })).not.toBe(original);
  expect(hashStringMessage(template, { ...options, $requiresReview: true })).not.toBe(original);
  const tagged = (file: string) => {
    const translation = msg({ context: "title" })`Open ${{ file }}`;
    if (typeof translation === "string") throw new Error("Expected a message with a placeholder");
    return translation.$_hash;
  };
  expect(tagged("a")).toBe(tagged("b"));
  expect(tagged("a")).not.toBe(original);
  expect(hashStringMessage("Open\0file", options)).not.toBe(
    hashStringMessage("Open", { ...options, $context: "file\0title" }),
  );
});
