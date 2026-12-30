import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { mSource as m } from "gt-react";
import {
  formatDiagnosticsDuration,
  formatProcessName,
  formatProcessType,
} from "./DiagnosticsSettings.logic";

const runtime = vi.hoisted(() => ({ formattingLocale: "en" as string | undefined }));
vi.mock("../../i18n/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../i18n/runtime")>()),
  getFormattingLocale: () => runtime.formattingLocale,
}));

afterEach(() => {
  runtime.formattingLocale = "en";
});

describe("formatDiagnosticsDuration", () => {
  it("uses the app language's decimal separator", () => {
    runtime.formattingLocale = "de";
    expect(formatDiagnosticsDuration(1_500)).toBe("1,50 s");
    expect(formatDiagnosticsDuration(12_340)).toBe("12,3 s");
  });

  it("writes whole milliseconds in the locale's digits", () => {
    runtime.formattingLocale = "ar-EG";
    expect(formatDiagnosticsDuration(999.4)).toBe("٩٩٩ ms");
  });

  it("keeps rounding and drops an all-zero fraction", () => {
    expect(formatDiagnosticsDuration(999.4)).toBe("999 ms");
    expect(formatDiagnosticsDuration(1_999.6)).toBe("2 s");
    expect(formatDiagnosticsDuration(10_000)).toBe("10 s");
  });
});

describe("diagnostics process labels", () => {
  it("keeps spaces in executable basenames", () => {
    expect(
      ["T3 Code.exe", "T3 Code.exe [claude]", "T3 Code [beta].exe"].map(formatProcessName),
    ).toEqual(["T3 Code.exe", "T3 Code.exe", "T3 Code [beta].exe"]);
  });

  it("recognizes all fixed provider labels and gives subprocess depth priority", () => {
    const providers = ["codex", "claude", "cursor", "opencode", "grok", "antigravity"];
    expect(
      providers.map((provider) =>
        formatProcessType({ command: `node.exe [${provider}]`, depth: 0 }, m),
      ),
    ).toEqual(providers.map(() => "Agent"));
    expect(formatProcessType({ command: "node.exe [grok]", depth: 1 }, m)).toBe("Subprocess");
    expect(formatProcessType({ command: "Claude Tools.exe", depth: 0 }, m)).toBe("Process");
    expect(formatProcessType({ command: "node.exe [claude] tool.js", depth: 0 }, m)).toBe(
      "Process",
    );
  });
});
