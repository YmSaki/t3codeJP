import { assert, describe, it } from "@effect/vitest";

import {
  icuArguments,
  missingFrom,
  placeholderMismatches,
  staleKeepEnglish,
  untranslated,
} from "./i18n-catalog.core.ts";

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
      ["count}", []],
      ["'{never closed", []],
    ];
    for (const [message, names] of cases) assert.deepStrictEqual(icuArguments(message), names);
  });

  it("rejects malformed messages", () => {
    for (const message of [
      "{count, plural, one {スレッド}}",
      "{mode, invalid}",
      "{count",
      "{count, plural, one {x}",
    ]) {
      assert.throws(() => icuArguments(message));
    }
  });
});

describe("catalog checks", () => {
  const source = {
    title: "Create Meta-Project",
    count: "{count} selected",
    plural: "{count, plural, one {{count} thread} other {{count} threads}}",
    exact_plural: "{count, plural, =0 {{empty}} other {{remaining}}}",
    exact_plural_key: "{count, plural, =0 {Empty} other {Ready}}",
    select: "{mode, select, auto {{automatic}} other {{manual}}}",
    select_key: "{mode, select, auto {Automatic} other {Manual}}",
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
      "exact_plural_key",
      "select_key",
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
      ["title", "count", "exact_plural_key", "select_key", "jsx", "branch", "plural_jsx"],
    );
  });

  it("reports placeholders a translation drops, renames or breaks", () => {
    assert.deepStrictEqual(
      placeholderMismatches(
        {
          key: "{name}: {mode, select, auto {Automatic} other {Manual}}",
          exact: "{n, plural, =0 {{name}} one {{name}} other {{name}}}",
          locale: "{n, plural, =0 {{a}} one {{a}} other {{b}}}",
        },
        {
          key: "{mode, select, auto {{name}: 自動} other {{name}: 手動}}",
          exact: "{name}: {n, plural, =0 {なし} other {あり}}",
          locale: "{n, plural, =0 {{a}} other {{b}}}",
        },
      ),
      [],
    );
    const ja = {
      ...source,
      count: "{件数} 件選択中",
      plural: "{count, plural, other {{count} 件のスレッド}}",
      exact_plural: "{count, plural, =0 {{remaining}} other {{empty}}}",
      exact_plural_key: "{count, plural, =1 {空} other {準備完了}}",
      select: "{mode, select, auto {{manual}} other {{automatic}}}",
      select_key: "{mode, select, manual {手動} other {自動}}",
      symbols: "{label}: {value",
      jsx: ["インポートしています (", variable(1), ")…"],
      branch: [{ t: "Branch", i: 1, d: { b: {}, t: "b" }, c: "PR" }, " を作成"],
      plural_jsx: { t: "Plural", i: 1, d: { b: { other: "タブ" }, t: "p" } },
    };
    assert.deepStrictEqual(
      placeholderMismatches(source, ja).map(({ key }) => key),
      [
        "count",
        "exact_plural",
        "exact_plural_key",
        "select",
        "select_key",
        "symbols",
        "jsx",
        "branch",
      ],
    );
  });

  it("flags kept entries no catalog uses or whose English changed", () => {
    assert.deepStrictEqual(
      staleKeepEnglish(
        [
          { source, catalog: source },
          { source: { mobile_only: "Dev" }, catalog: { mobile_only: "Dev" } },
        ],
        {
          brand: ["Codex", "Provider name."],
          mobile_only: ["Dev", "Release stage."],
          unit: ["{size} KB", "Unit symbol."],
          gone: ["Gone", "Removed."],
        },
      ),
      [
        'unit is listed as "{size} KB" but the source says "{size} MB"',
        'gone "Gone" is in no catalog',
      ],
    );
  });
});

it("detects reordered untranslated JSX and ignores non-literal ICU syntax", () => {
  assert.deepStrictEqual(
    untranslated({ key: { t: "b", i: 1, c: "Open" } }, { key: { c: "Open", i: 1, t: "b" } }, {}),
    ["key"],
  );
  const source = {
    number: "{n, number}",
    date: "{d, date, short}",
    plural: "{n, plural, other {#}}",
  };
  assert.deepStrictEqual(untranslated(source, source, {}), []);
  const text = { key: "{n, plural, other {# threads}}" };
  assert.deepStrictEqual(untranslated(text, text, {}), ["key"]);
});

it("preserves each Branch case and parent element while allowing sibling reordering", () => {
  const branch = (mr: unknown, cr: unknown) => ({
    t: "Branch",
    i: 1,
    d: { t: "b", b: { mr, cr } },
    c: "PR",
  });
  const element = (c: unknown) => ({ t: "strong", i: 2, c });
  for (const [english, ja] of [
    [branch(variable(1), variable(2)), branch(variable(2), variable(1))],
    [
      [element(variable(1)), variable(2)],
      [element(variable(2)), variable(1)],
    ],
    [branch(element("MR"), "CR"), branch("MR", element("CR"))],
  ])
    assert.strictEqual(placeholderMismatches({ key: english }, { key: ja }).length, 1);
  assert.deepStrictEqual(
    placeholderMismatches(
      { key: branch([variable(1), variable(2)], "CR") },
      { key: branch([variable(2), variable(1)], "CR") },
    ),
    [],
  );
});

it("rejects exceptions only once all referencing apps have translated", () => {
  const keep = { title: ["Open", "Term."] } as const;
  const translated = { source: { title: "Open" }, catalog: { title: "開く" } };
  const english = { source: { title: "Open" }, catalog: { title: "Open" } };
  assert.deepStrictEqual(staleKeepEnglish([translated, english], keep), []);
  assert.deepStrictEqual(staleKeepEnglish([translated, translated], keep), [
    "title no longer needs a keep-English exception",
  ]);
});
