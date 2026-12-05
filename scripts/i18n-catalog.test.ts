// @effect-diagnostics nodeBuiltinImport:off - Reads the checked-in bridge sources as test fixtures.
import * as NodeFS from "node:fs";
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
    ["Op", ["en the board."]],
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
    const source = ["Open the board", variable, code, select("Enabled", "Unavailable"), " now"];
    const translated = [
      "Open the ",
      variable,
      "board の詳細",
      code,
      select("Open the ", "board を確認"),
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
    ).toEqual([expect.stringContaining('contains an untranslated JSX fragment "Open"')]);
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
