// @effect-diagnostics nodeBuiltinImport:off - Reads the checked-in bridge sources as test fixtures.
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import { checkJapaneseCatalog, checkTranslationCatalog } from "./i18n-catalog.ts";

describe("checkTranslationCatalog", () => {
  it("accepts the flat German question count and rejects its nested form", () => {
    const count = { i: 3, k: "_gt_value_3", v: "v" };
    const label = (copy: string) => ({ t: "C2", i: 2, c: [count, copy] });
    const plural = (one: unknown, other: unknown) => ({
      t: "Plural",
      i: 1,
      d: { t: "p", b: { one, other } },
    });
    const source = { questionCount: plural(label(" question"), label(" questions")) };
    const check = (one: unknown) =>
      checkTranslationCatalog(source, { questionCount: plural(one, label(" Fragen")) }, "de");

    expect(check(["Fragen: ", label(" Frage")])).toEqual([]);
    expect(check(["Fragen: ", [label(" Frage")]])).toEqual([
      expect.stringContaining(
        "de.json questionCount has invalid message syntax: Nested arrays are invalid in JSX translations",
      ),
    ]);
  });
});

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

  it.each(["Open the board.", "  Open the board  ", "Open, the board"])(
    "rejects a translation that changes only punctuation or whitespace (%s)",
    (translation) => {
      expect(checkJapaneseCatalog({ key: "Open the board" }, { key: translation }, {})).toEqual([
        'ja.json key "Open the board" is unchanged from English',
      ]);
    },
  );

  it("allows punctuation adapted for Japanese in a message containing only placeholders", () => {
    expect(
      checkJapaneseCatalog({ key: "{first}, {rest}" }, { key: "{first}、{rest}" }, {}),
    ).toEqual([]);
  });

  it("rejects an untranslated JSX fragment even after another fragment was translated", () => {
    const source = ["Open ", { t: "a", i: 1, c: "settings" }];
    const translated = ["Open: ", { t: "a", i: 1, c: "設定" }];
    expect(checkJapaneseCatalog({ key: source }, { key: translated }, {})).toEqual([
      expect.stringContaining('contains an untranslated JSX fragment "Open"'),
    ]);
  });

  it.each([
    ["Open the ", "board."],
    ["Op", "en the board."],
  ])("rejects English JSX text split across adjacent nodes (%j, %j)", (first, second) => {
    expect(checkJapaneseCatalog({ key: ["Open the board"] }, { key: [first, second] }, {})).toEqual(
      [expect.stringContaining('contains an untranslated JSX fragment "Open the board"')],
    );
  });

  it("rejects an untranslated JSX phrase split across inline markup", () => {
    const source = ["Open the board ", { t: "strong", i: 1, c: "now" }];
    const translated = ["Open the ", { t: "strong", i: 1, c: "board" }, "を確認してください。"];
    expect(checkJapaneseCatalog({ key: source }, { key: translated }, {})).toEqual([
      expect.stringContaining('contains an untranslated JSX fragment "Open the board"'),
    ]);
  });

  it("rejects an English JSX fragment inside Japanese text in the same node", () => {
    const source = ["Open ", { t: "a", i: 1, c: "settings" }];
    const translated = ["先にOpenしてください：", { t: "a", i: 1, c: "設定" }];
    expect(checkJapaneseCatalog({ key: source }, { key: translated }, {})).toEqual([
      expect.stringContaining('contains an untranslated JSX fragment "Open"'),
    ]);
  });

  it.each([
    "pull requests をブランチで絞り込む。",
    "Track pull requests をブランチで絞り込む。",
    "選択したpull requestsをブランチで絞り込む。",
  ])("rejects a multiword phrase copied from part of a source JSX node (%s)", (translated) => {
    expect(
      checkJapaneseCatalog({ key: ["Filter pull requests by branch."] }, { key: [translated] }, {}),
    ).toEqual([expect.stringContaining('contains an untranslated JSX fragment "pull requests"')]);
  });

  it("keeps a single Latin word that only matches part of a source phrase", () => {
    expect(
      checkJapaneseCatalog(
        { key: ["Save the document locally."] },
        { key: ["document をローカルに保存する。"] },
        {},
      ),
    ).toEqual([]);
  });

  it.each([
    ["default", "board", "アーカイブ"],
    ["named", "ボード", "board"],
  ])("checks common text on both sides of a %s JSX branch", (_, fallback, alternative) => {
    const branch = (c: string, archived: string) => ({
      t: "Branch",
      i: 1,
      c,
      d: { t: "b", b: { archived } },
    });
    const source = ["Open the board settings ", branch("now", "later")];
    const translated = ["Open the ", branch(fallback, alternative), " settings を確認する。"];
    expect(checkJapaneseCatalog({ key: source }, { key: translated }, {})).toEqual(
      expect.arrayContaining([
        expect.stringContaining('contains an untranslated JSX fragment "Open the board settings"'),
      ]),
    );
  });

  it("uses the surrounding source text when the untranslated phrase crosses a source branch", () => {
    const branch = (c: string, archived: string) => ({
      t: "Branch",
      i: 1,
      c,
      d: { t: "b", b: { archived } },
    });
    const source = ["Review ", branch("pull", "draft"), " requests by branch."];
    const translated = ["pull requests を絞り込む：", branch("レビュー中", "下書き")];
    expect(checkJapaneseCatalog({ key: source }, { key: translated }, {})).toEqual([
      expect.stringContaining('contains an untranslated JSX fragment "pull requests"'),
    ]);
  });

  it("combines choices from independent JSX branches", () => {
    const branch = (i: number, c: string, alternate: string) => ({
      t: "Branch",
      i,
      c,
      d: { t: "b", b: { alternate } },
    });
    const source = ["Open the board ", branch(1, "from", "in"), branch(2, "here", "there")];
    const translated = ["表示：", branch(1, "閉じる", "Open the "), branch(2, "board", "一覧")];
    expect(checkJapaneseCatalog({ key: source }, { key: translated }, {})).toEqual([
      expect.stringContaining('contains an untranslated JSX fragment "Open the board"'),
    ]);
  });

  it("checks text from English-only JSX plural branches against the Japanese branch", () => {
    const plural = (b: Record<string, string>) => ({ t: "Plural", i: 1, d: { t: "p", b } });
    const source = ["Review ", plural({ one: "the draft", other: "all changes" }), " now."];
    const check = (other: string) =>
      checkJapaneseCatalog({ key: source }, { key: [plural({ other })] }, {});

    expect(check("変更を今すぐ確認する。")).toEqual([]);
    expect(check("the draft を確認する。")).toEqual([
      expect.stringContaining('contains an untranslated JSX fragment "the draft"'),
    ]);
    expect(check("Review the draft now と表示します。")).toEqual([
      expect.stringContaining('contains an untranslated JSX fragment "Review the draft now."'),
    ]);
  });

  it.each([
    ["zero", "No tabs open"],
    ["one", "One tab open"],
    ["singular", "One tab open"],
    ["two", "Two tabs open"],
    ["dual", "Two tabs open"],
    ["plural", "Several tabs open"],
  ])("checks a visible Japanese JSX %s branch when present", (category, english) => {
    const plural = (fallback: string, b: Record<string, string>) => ({
      t: "Plural",
      i: 1,
      c: fallback,
      d: { t: "p", b },
    });
    const source = { key: plural("Open browser tabs", { [category]: english }) };
    const check = (branches: Record<string, string>) =>
      checkJapaneseCatalog(source, { key: plural("開いているタブ", branches) }, {});

    expect(check({})).toEqual([]);
    expect(check({ [category]: "タブを開いています" })).toEqual([]);
    expect(check({ [category]: english })).toEqual([
      expect.stringContaining(`contains an untranslated JSX fragment ${JSON.stringify(english)}`),
    ]);
  });

  it("ignores JSX plural copy in unselectable branches while checking their syntax", () => {
    const plural = (b: Record<string, unknown>) => ({ t: "Plural", i: 1, d: { t: "p", b } });
    const unused = {
      one: "One tab open",
      two: "Two tabs open",
      few: "A few tabs open",
      many: "Many tabs open",
      plural: "Several tabs open",
    };
    const source = plural({
      ...unused,
      singular: "One active tab",
      dual: "Two active tabs",
      other: "All tabs",
    });
    const translated = plural({
      ...unused,
      singular: "タブ1個",
      dual: "タブ2個",
      other: "すべてのタブ",
    });
    expect(checkJapaneseCatalog({ key: source }, { key: translated }, {})).toEqual([]);
    const nested = plural({ ...translated.d.b, few: [["質問"]] });
    expect(checkJapaneseCatalog({ key: source }, { key: nested }, {})).toEqual([
      expect.stringContaining("Nested arrays are invalid in JSX translations"),
    ]);
  });

  it("allows omitting a JSX plural branch when its Japanese fallback has matching markup", () => {
    const count = { i: 3, k: "_gt_value_3", v: "v" };
    const label = (copy: string) => ({ t: "C2", i: 2, c: [count, copy] });
    const plural = (b: Record<string, unknown>) => ({ t: "Plural", i: 1, d: { t: "p", b } });
    const translated = { key: plural({ other: label("件の質問") }) };

    expect(
      checkJapaneseCatalog(
        { key: plural({ one: label(" question"), other: label(" questions") }) },
        translated,
        {},
      ),
    ).toEqual([]);
    expect(
      checkJapaneseCatalog(
        { key: plural({ singular: "One question", other: label(" questions") }) },
        translated,
        {},
      ),
    ).toEqual([expect.stringContaining("changes placeholders or JSX structure")]);
    expect(
      checkJapaneseCatalog({ key: plural({ singular: "One question" }) }, { key: plural({}) }, {}),
    ).toEqual([expect.stringContaining("changes placeholders or JSX structure")]);
  });

  it("checks retained JSX plural branches against the source branch selected at the same count", () => {
    const count = { i: 3, k: "_gt_value_3", v: "v" };
    const label = (c: unknown) => ({ t: "C2", i: 2, c });
    const plural = (b: Record<string, unknown>) => ({ t: "Plural", i: 1, d: { t: "p", b } });
    const source = {
      key: plural({ singular: [label([count, " question"])], other: label([count, " questions"]) }),
    };
    const check = (one: unknown) =>
      checkJapaneseCatalog(source, { key: plural({ one, other: label([count, "件の質問"]) }) }, {});

    expect(check([label(["質問", count, "件"])])).toEqual([]);
    for (const changed of [[label("件の質問")], [count, "件の質問"], label([count, "件の質問"])]) {
      expect(check(changed)).toEqual([
        expect.stringContaining("changes placeholders or JSX structure"),
      ]);
    }
  });

  it.each([
    {
      name: "allows wrapping a single JSX element in a flat list",
      sourceList: false,
      target: "flat",
      error: undefined,
    },
    {
      name: "rejects wrapping a single JSX element in a nested list",
      sourceList: false,
      target: "nested",
      error: "Nested arrays are invalid in JSX translations",
    },
    {
      name: "rejects collapsing a JSX list into a single element",
      sourceList: true,
      target: "single",
      error: "changes placeholders or JSX structure",
    },
  ] as const)("$name in a retained plural branch", ({ sourceList, target, error }) => {
    const count = { i: 3, k: "_gt_value_3", v: "v" };
    const label = (copy: string) => ({ t: "C2", i: 2, c: [count, copy] });
    const plural = (b: Record<string, unknown>) => ({ t: "Plural", i: 1, d: { t: "p", b } });
    const singular = label(" question");
    const one = label(" 件の質問");
    const translated = { flat: ["質問：", one], nested: ["質問：", [one]], single: one }[target];

    expect(
      checkJapaneseCatalog(
        {
          key: plural({
            singular: sourceList ? ["Question: ", singular] : singular,
            other: label(" questions"),
          }),
        },
        { key: plural({ one: translated, other: label(" 件の質問") }) },
        {},
      ),
    ).toEqual(error ? [expect.stringContaining(error)] : []);
  });

  it("does not match an English fragment inside a different Latin word", () => {
    const source = ["Open ", { t: "a", i: 1, c: "settings" }];
    const translated = ["OpenCode の設定を開く：", { t: "a", i: 1, c: "設定" }];
    expect(checkJapaneseCatalog({ key: source }, { key: translated }, {})).toEqual([]);
  });

  it("does not join JSX text across variables, code or exclusive branches", () => {
    const variable = { i: 1, k: "_gt_value_1", v: "v" };
    const code = { t: "code", i: 2, c: "board" };
    const select = (active: string, other: string) => ({
      i: 3,
      d: { t: "s", b: { active, other } },
    });
    const source = ["Open board", variable, code, select("Enabled", "Unavailable"), " now"];
    const translated = [
      "Open ",
      variable,
      "board の詳細",
      code,
      select("Open ", "board を確認"),
      "を表示",
    ];
    expect(checkJapaneseCatalog({ key: source }, { key: translated }, {})).toEqual([]);
  });

  it("allows code and reasoned JSX fragment exceptions without exempting the rest of the message", () => {
    const code = { t: "code", i: 1, c: "OpenConfiguration()" };
    const link = { t: "a", i: 2, c: "Simlock" };
    const source = ["Open ", link, " by running ", code];
    const translated = ["開く：", link, " を使うには次を実行します：", code];
    const unchanged = { key: { Simlock: "Product name" } };
    const used: string[] = [];

    expect(
      checkJapaneseCatalog({ key: source }, { key: translated }, unchanged, (key, fragment) =>
        used.push(fragment ?? key),
      ),
    ).toEqual([]);
    expect(used).toEqual(["Simlock"]);
    expect(
      checkJapaneseCatalog({ key: source }, { key: ["Open ", ...translated.slice(1)] }, unchanged),
    ).toEqual([expect.stringContaining('contains an untranslated JSX fragment "Open Simlock"')]);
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

const reactSource = NodeFS.readFileSync(
  new URL(
    "../apps/mobile/src/features/layout/workspace/AndroidWorkspaceNavigation.android.tsx",
    import.meta.url,
  ),
  "utf8",
);
const kotlinSource = NodeFS.readFileSync(
  new URL(
    "../apps/mobile/modules/t3-native-controls/android/src/main/java/expo/modules/t3nativecontrols/T3WorkspaceNavigationModule.kt",
    import.meta.url,
  ),
  "utf8",
);

describe("Android workspace rail translation bridge", () => {
  // Catalog checks see the TypeScript calls but cannot see what Compose ultimately reads.
  it("passes the correct translation for each rail action to Compose", () => {
    const labels = reactSource.match(
      /<NativeNavigation\b[\s\S]+?\blabels=\{\{([\s\S]+?)\}\}/u,
    )?.[1];
    expect(labels).toMatch(/\bcloseRail\s*:\s*gt\(\s*"Close navigation rail"\s*[,)]/u);
    expect(labels).toMatch(/\bcollapseRail\s*:\s*gt\(\s*"Collapse navigation rail"\s*[,)]/u);
    expect(labels).toMatch(/\bexpandRail\s*:\s*gt\(\s*"Expand navigation rail"\s*[,)]/u);
    expect(kotlinSource).toMatch(/Prop\("labels"\)[^{]*\{[^}]*view\.labels\s*=\s*value/u);
    expect(kotlinSource).toMatch(/\bvar labels by mutableStateOf\(/u);
  });

  it("uses the translated close label in the expanded rail scrim", () => {
    expect(kotlinSource).toMatch(/Scrim\(\s*contentDescription\s*=\s*labels\["closeRail"\]/u);
  });

  it("uses the corresponding translated menu label for each expansion state", () => {
    expect(kotlinSource).toMatch(/val collapseLabel\s*=\s*labels\["collapseRail"\]/u);
    expect(kotlinSource).toMatch(/val expandLabel\s*=\s*labels\["expandRail"\]/u);
    expect(kotlinSource).toMatch(
      /IconButton\([\s\S]*?Modifier\.semantics\s*\{\s*contentDescription\s*=\s*if\s*\(expanded\)\s*collapseLabel\s*else\s*expandLabel/u,
    );
  });
});
