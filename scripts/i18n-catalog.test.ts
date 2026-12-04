import { describe, expect, it } from "vite-plus/test";

import { checkJapaneseCatalog } from "./i18n-catalog.ts";

describe("checkJapaneseCatalog", () => {
  it("requires a Japanese value for each source key and a reason to leave it unchanged", () => {
    expect(
      checkJapaneseCatalog(
        { open: "Open the board", close: "Close the board", format: "PDF", blank: "Save" },
        { open: "Open the board", format: "PDF", blank: " ", stale: "古いテキスト" },
        { format: "Format name" },
      ),
    ).toEqual([
      'ja.json open "Open the board" is unchanged from English',
      'ja.json is missing close "Close the board"',
      'ja.json blank "Save" is empty',
      "ja.json has stale, which en.json lacks",
    ]);
  });

  it("allows reordering placeholders and omitting English plural categories", () => {
    const count = { i: 2, k: "_gt_value_1", v: "v" };
    const link = { t: "a", i: 1, c: "Open log" };
    expect(
      checkJapaneseCatalog(
        {
          summary: "From {environment}: {count, plural, one {One run} other {{count} runs}}",
          detail: [link, " with ", count, " runs"],
        },
        {
          summary: "{count, plural, other {{count}件}}（{environment}）",
          detail: [count, "件の実行。", { ...link, c: "ログを開く" }],
        },
        {},
      ),
    ).toEqual([]);
  });

  it.each([
    ["{count} runs in {environment}", "{total}件の実行"],
    ["{count, plural, =0 {No runs} other {{count} runs}}", "{count, plural, other {{count}件}}"],
    ["{state, select, running {Running} other {Done}}", "{state, select, other {完了}}"],
    [
      ["Open ", { t: "a", i: 1, c: { i: 2, k: "_gt_value_1", v: "v" } }],
      [{ t: "a", i: 1, c: "ログ" }, { i: 2, k: "_gt_value_1", v: "v" }, "を開く"],
    ],
  ])("rejects incompatible placeholders or JSX structure (%#)", (source, translation) => {
    expect(checkJapaneseCatalog({ key: source }, { key: translation }, {})).toEqual([
      expect.stringContaining("changes placeholders or JSX structure"),
    ]);
  });

  it("rejects malformed ICU syntax", () => {
    expect(checkJapaneseCatalog({ count: "Runs: {count}" }, { count: "実行：{count" }, {})).toEqual(
      [expect.stringContaining("invalid message syntax")],
    );
  });
});
