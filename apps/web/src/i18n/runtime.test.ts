import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const { getTranslationsSnapshot } = vi.hoisted(() => ({
  getTranslationsSnapshot: vi.fn(async (locale: string) => ({ [locale]: { greeting: locale } })),
}));

vi.mock("gt-react", () => ({ getTranslationsSnapshot }));
vi.mock("./initializeI18n", () => ({ initializeI18n: () => {} }));
vi.mock("../hooks/useSettings", () => ({
  getClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  subscribeClientSettings: () => () => {},
  updateClientSettings: async () => {},
}));

async function startWith(input: {
  readonly navigatorLanguages: ReadonlyArray<string>;
  readonly desktopLanguages?: ReadonlyArray<string> | Error;
}) {
  vi.resetModules();
  getTranslationsSnapshot.mockClear();
  vi.stubGlobal("navigator", { languages: input.navigatorLanguages });
  vi.stubGlobal("document", { documentElement: { lang: "" } });
  const desktopLanguages = input.desktopLanguages;
  vi.stubGlobal(
    "window",
    desktopLanguages
      ? {
          desktopBridge: {
            getPreferredSystemLanguages: () => {
              if (desktopLanguages instanceof Error) throw desktopLanguages;
              return desktopLanguages;
            },
          },
        }
      : {},
  );
  const runtime = await import("./runtime");
  runtime.startI18n();
  await runtime.whenLocaleReady();
  return runtime.getI18nSnapshot();
}

describe("i18n runtime with default settings", () => {
  it.each([
    { name: "a Japanese browser", navigatorLanguages: ["ja-JP", "en-US"], locale: "ja" },
    { name: "an English browser", navigatorLanguages: ["en-US"], locale: "en" },
    {
      // Packaged desktop pins navigator.languages to en-US; the OS list is the real one.
      name: "a Japanese OS behind packaged desktop",
      navigatorLanguages: ["en-US"],
      desktopLanguages: ["ja-JP"],
      locale: "ja",
    },
    {
      name: "a desktop bridge that throws on system-language IPC",
      navigatorLanguages: ["ja-JP", "en-US"],
      desktopLanguages: new Error("IPC unavailable"),
      locale: "ja",
    },
  ])("renders $name in $locale", async ({ locale, ...input }) => {
    const snapshot = await startWith(input);
    expect(snapshot.locale).toBe(locale);
    if (locale === "en") {
      expect(getTranslationsSnapshot).not.toHaveBeenCalled();
    } else {
      expect(getTranslationsSnapshot).toHaveBeenCalledWith(locale);
      expect(snapshot.translations[locale]).toEqual({ greeting: locale });
    }
  });
});
