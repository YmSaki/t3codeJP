import { assert, describe, it } from "@effect/vitest";

import {
  icuArguments,
  missingFrom,
  placeholderMismatches,
  staleKeepEnglish,
  untranslated,
} from "./i18n-catalog.ts";

const variable = (i: number) => ({ i, k: `_gt_value_${i}`, v: "v" });

describe("icuArguments", () => {
  it("reads argument names and skips branch text and quoted literals", () => {
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
      ["{shortcut} to undo", ["shortcut"]],
      [
        "{count, plural, one {{count} thread} other {{count} threads}}",
        ["count", "count", "count"],
      ],
      ["{term, select, mr {MR} other {PR}} #{number}", ["term", "number"]],
      ["{n, number, ::percent} done", ["n"]],
      ["Print ''{name}'' and a literal '{'brace'}'", ["name"]],
      ["don't stop", []],
      ["the users'", []],
    ];
    for (const [message, names] of cases) assert.deepStrictEqual(icuArguments(message), names);
  });

  it("rejects malformed messages", () => {
    for (const message of ["{count", "count}", "{count, plural, one {x}", "'{never closed"]) {
      assert.throws(() => icuArguments(message));
    }
  });
});

describe("catalog checks", () => {
  const source = {
    title: "Create Meta-Project",
    count: "{count} selected",
    plural: "{count, plural, one {{count} thread} other {{count} threads}}",
    brand: "Codex",
    unit: "{size} MB",
    symbols: "{label}: {value}",
    jsx: ["Importing (", variable(1), "/", variable(2), ")…"],
    branch: [{ t: "Branch", i: 1, d: { b: { mr: "MR" }, t: "b" }, c: "PR" }, " opened"],
    plural_jsx: { t: "Plural", i: 1, d: { b: { one: "a tab", other: "tabs" }, t: "p" } },
  };

  it("reports keys missing from a locale", () => {
    const { title: _title, ...rest } = source;
    assert.deepStrictEqual(missingFrom(source, rest), ["title"]);
  });

  it("reports verbatim English unless the key is kept with a reason", () => {
    const ja = { ...source, plural: "{count, plural, other {{count} 件のスレッド}}" };
    assert.deepStrictEqual(untranslated(source, ja, {}), [
      "title",
      "count",
      "brand",
      "unit",
      "jsx",
      "branch",
      "plural_jsx",
    ]);
    assert.deepStrictEqual(
      untranslated(source, ja, {
        brand: ["Codex", "Provider name."],
        unit: ["{size} MB", "Unit symbol."],
      }),
      ["title", "count", "jsx", "branch", "plural_jsx"],
    );
  });

  it("reports placeholders a translation drops, renames or breaks", () => {
    const ja = {
      ...source,
      count: "{件数} 件選択中",
      plural: "{count, plural, other {{count} 件のスレッド}}",
      symbols: "{label}: {value",
      jsx: ["インポートしています (", variable(1), ")…"],
      branch: [{ t: "Branch", i: 1, d: { b: {}, t: "b" }, c: "PR" }, " を作成"],
      plural_jsx: { t: "Plural", i: 1, d: { b: { other: "タブ" }, t: "p" } },
    };
    assert.deepStrictEqual(
      placeholderMismatches(source, ja).map(({ key }) => key),
      ["count", "symbols", "jsx", "branch"],
    );
  });

  it("flags kept entries no catalog uses or whose English changed", () => {
    assert.deepStrictEqual(
      staleKeepEnglish([source, { mobile_only: "Dev" }], {
        brand: ["Codex", "Provider name."],
        mobile_only: ["Dev", "Release stage."],
        unit: ["{size} KB", "Unit symbol."],
        gone: ["Gone", "Removed."],
      }),
      [
        'unit is listed as "{size} KB" but the source says "{size} MB"',
        'gone "Gone" is in no catalog',
      ],
    );
  });
});
