import { formatMessage } from "@generaltranslation/icu";
import { expect, it, vi } from "vite-plus/test";

it("resolves the locale once across literal and plural messages without caching their values", () => {
  using resolveLocale = vi.spyOn(Intl.NumberFormat, "supportedLocalesOf");
  const locale = ["en-US"];
  const message = "{n, plural, one {# task} other {# tasks}}";

  expect(formatMessage("Tasks", locale)).toBe("Tasks");
  expect(formatMessage(message, ["en-US"], { n: 1 })).toBe("1 task");
  expect(formatMessage(message, locale, { n: 2 })).toBe("2 tasks");
  expect(resolveLocale).toHaveBeenCalledTimes(1);

  locale[0] = "ja";
  expect(formatMessage(message, locale, { n: 1 })).toBe("1 tasks");
  expect(formatMessage("It''s '{done}'", locale)).toBe("It's {done}");
  expect(() => formatMessage("Tasks", "bad_locale")).toThrow(RangeError);
});

it("uses the current system time zone even when a message was formatted earlier", () => {
  const NativeDateTimeFormat = Intl.DateTimeFormat;
  let timeZone = "UTC";
  using _format = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locales, options) {
    return new NativeDateTimeFormat(locales, { ...options, timeZone });
  });
  const display = () => formatMessage("{when, time, short}", "en-GB", { when: 0 });

  expect(display()).toBe("00:00");
  timeZone = "Asia/Tokyo";
  expect(display()).toBe("09:00");
});
