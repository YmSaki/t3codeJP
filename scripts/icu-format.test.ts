import { formatIcu } from "@generaltranslation/icu/parser";
import { expect, it, vi } from "vite-plus/test";

it("avoids repeated locale resolution without caching the values of plural messages", () => {
  using resolveLocale = vi.spyOn(Intl.NumberFormat, "supportedLocalesOf");
  const options = { timeZone: "UTC" };
  const locale = ["en-US"];
  const message = "{n, plural, one {# task} other {# tasks}}";

  expect(formatIcu("Tasks", locale, {}, options)).toBe("Tasks");
  expect(formatIcu(message, ["en-US"], { n: 1 }, options)).toBe("1 task");
  expect(formatIcu(message, locale, { n: 2 }, options)).toBe("2 tasks");
  expect(resolveLocale.mock.calls.length).toBeLessThanOrEqual(1);

  locale[0] = "ja";
  expect(formatIcu(message, locale, { n: 1 }, options)).toBe("1 tasks");
  expect(formatIcu("It''s '{done}'", locale, {}, options)).toBe("It's {done}");
  expect(() => formatIcu(message, "bad_locale", { n: 1 }, options)).toThrow(RangeError);
});

it("formats a cached message in the current time zone", () => {
  const display = (timeZone: string) =>
    formatIcu("{when, time, short}", "en-GB", { when: 0 }, { timeZone });
  expect(display("UTC")).toBe("00:00");
  expect(display("Asia/Tokyo")).toBe("09:00");
});
