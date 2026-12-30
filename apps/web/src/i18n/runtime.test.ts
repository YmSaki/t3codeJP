import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

const setLocale = vi.hoisted(() => vi.fn(async (_locale: string) => {}));
vi.mock("gt-react", () => ({ setLocale, onLocaleChange: () => {} }));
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
  setLocale.mockClear();
  vi.stubGlobal("navigator", { languages: input.navigatorLanguages });
  vi.stubGlobal("document", { documentElement: { lang: "" } });
  const desktopLanguages = input.desktopLanguages;
  vi.stubGlobal(
    "window",
    desktopLanguages
      ? {
          addEventListener: () => {},
          desktopBridge: {
            getPreferredSystemLanguages: () => {
              if (desktopLanguages instanceof Error) throw desktopLanguages;
              return desktopLanguages;
            },
          },
        }
      : { addEventListener: () => {} },
  );
  const runtime = await import("./runtime");
  runtime.startI18n();
  await runtime.whenLocaleReady();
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
    await startWith(input);
    expect(setLocale).toHaveBeenLastCalledWith(locale);
  });
});
