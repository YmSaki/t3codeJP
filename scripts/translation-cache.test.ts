import { isSameDialect, isValidLocale } from "@generaltranslation/format";
import { hashMessage } from "gt-i18n/internal";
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
  const options = { $format: "ICU", $context: "title" } as const;
  const template = "Open {file}";
  const original = hashMessage(template, options);
  expect(hashMessage(template, { ...options, file: "a" })).toBe(original);
  expect(hashMessage(template, { ...options, $maxChars: 8 })).not.toBe(original);
  expect(hashMessage(template, { ...options, $requiresReview: true })).not.toBe(original);
  expect(hashMessage(template, { ...options, $format: "STRING" })).not.toBe(original);
  expect(hashMessage("Open\0file", options)).not.toBe(
    hashMessage("Open", { ...options, $context: "file\0title" }),
  );
});
