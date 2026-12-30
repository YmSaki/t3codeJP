import { parse, TYPE, type MessageFormatElement } from "@generaltranslation/icu/parser";
import * as NodeUtil from "node:util";

type Catalog = Readonly<Record<string, unknown>>;
type UnchangedCopy = Readonly<Record<string, string | Readonly<Record<string, string>>>>;
type TextParts = Array<string | null | { readonly choices: TextParts[] }>;
type JsxTranslationNode = {
  c?: unknown;
  d?: { t: string; b: Record<string, unknown> };
} & Record<string, unknown>;

const codeTags = new Set(["code", "kbd", "pre", "samp"]);
const hasLatinText = /\p{Script=Latin}/u;
const wordCharacter = String.raw`[\p{Script=Latin}\p{M}\p{N}]`;
const latinSpans = new RegExp(`${wordCharacter}+(?: ${wordCharacter}+)+`, "gu");
const nestedJsxArrayProblem =
  "has invalid message syntax: Nested arrays are invalid in JSX translations";

function hasNestedJsxArray(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((child) => Array.isArray(child) || hasNestedJsxArray(child));
  }
  if (value === null || typeof value !== "object") return false;
  const { c, d } = value as JsxTranslationNode;
  return hasNestedJsxArray(c) || Object.values(d?.b ?? {}).some(hasNestedJsxArray);
}

function normalizeCopy(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\p{P}\s]+/gu, " ")
    .trim();
}

// Locale-specific categories can be omitted. Exact-count branches and non-plural selectors must match.
const pluralCategories = new Set([
  "zero",
  "one",
  "two",
  "few",
  "many",
  "singular",
  "dual",
  "plural",
]);

function sortedSignatures(nodes: readonly unknown[]): string[] {
  return nodes.map((node) => JSON.stringify(node)).sort();
}

function messageStructure(message: string, text: TextParts): string[] {
  const visit = (elements: MessageFormatElement[]): string[] =>
    sortedSignatures(
      elements.flatMap((element): unknown[] => {
        switch (element.type) {
          case TYPE.literal:
            text.push(element.value);
            return [];
          case TYPE.pound:
            return [[TYPE.pound]];
          case TYPE.select:
          case TYPE.plural: {
            const branches = Object.entries(element.options)
              .filter(([key]) => element.type === TYPE.select || !pluralCategories.has(key))
              .map(([key, branch]) => [key, visit(branch.value)]);
            return [
              [
                element.type,
                element.value,
                element.type === TYPE.plural ? [element.offset, element.pluralType] : null,
                sortedSignatures(branches),
              ],
            ];
          }
          default:
            return [[element.type, element.value]];
        }
      }),
    );
  return visit(parse(message, { ignoreTag: true, shouldParseSkeletons: false }));
}

// GT pairs the source and translation using the target locale, including its aliases for 0, 1, and 2.
const japanesePluralChoices = [
  ["zero", "other", "plural"],
  ["singular", "one", "other", "plural"],
  ["dual", "two", "other", "plural"],
  ["other", "plural"],
];

type JsxNodes = readonly JsxNodeStructure[];
type JsxPluralBranch = { readonly isList: boolean; readonly nodes: JsxNodes };
type JsxNodeStructure = {
  readonly attributes: string;
  readonly children: JsxNodes;
  readonly branchKind: string | undefined;
  readonly branches: ReadonlyArray<readonly [string, JsxNodes]>;
  readonly pluralBranches: ReadonlyArray<JsxPluralBranch | null>;
};

function matchesJsxStructure(source: JsxNodes, translation: JsxNodes): boolean {
  return (
    source.length === translation.length &&
    source.every((node, index) => {
      const translated = translation[index];
      return (
        translated !== undefined &&
        node.attributes === translated.attributes &&
        node.branchKind === translated.branchKind &&
        matchesJsxStructure(node.children, translated.children) &&
        node.branches.length === translated.branches.length &&
        node.branches.every(([key, children], branchIndex) => {
          const branch = translated.branches[branchIndex];
          return branch?.[0] === key && matchesJsxStructure(children, branch[1]);
        }) &&
        node.pluralBranches.every((sourceBranch, branchIndex) => {
          const targetBranch = translated.pluralBranches[branchIndex];
          if (sourceBranch === null) return targetBranch === null;
          // GT can wrap a lone source node for a translated list.
          return (
            targetBranch != null &&
            (!sourceBranch.isList || targetBranch.isList) &&
            matchesJsxStructure(sourceBranch.nodes, targetBranch.nodes)
          );
        })
      );
    })
  );
}

function jsxStructure(value: unknown, text: TextParts, locale: "en" | "ja"): JsxNodes {
  const byAttributes = (left: JsxNodeStructure, right: JsxNodeStructure) =>
    left.attributes.localeCompare(right.attributes);
  const visit = (node: unknown, parts: TextParts | undefined): JsxNodeStructure[] => {
    if (typeof node === "string") {
      parts?.push(node);
      return [];
    }
    if (Array.isArray(node)) return node.flatMap((child) => visit(child, parts));
    if (node === null || typeof node !== "object") throw new Error("Invalid JSX translation node");

    const { c, d, ...attributes } = node as JsxTranslationNode;
    const visible =
      typeof attributes.t === "string" && codeTags.has(attributes.t) ? undefined : parts;
    const choices: TextParts[] = [];
    const visitChild = (child: unknown) => {
      if (!d || !visible) return visit(child, visible).sort(byAttributes);
      const choice: TextParts = [];
      choices.push(choice);
      return visit(child, choice).sort(byAttributes);
    };
    const children = c === undefined ? [] : visitChild(c);
    const selectedPluralKeys =
      d?.t === "p"
        ? japanesePluralChoices.map((keys) => keys.find((key) => Object.hasOwn(d.b, key)))
        : undefined;
    const isOptionalPlural = (key: string) => d?.t === "p" && pluralCategories.has(key);
    const branchStructures = new Map(
      Object.entries(d?.b ?? {}).flatMap(([key, branch]) => {
        if (locale === "ja" && isOptionalPlural(key) && !selectedPluralKeys?.includes(key)) {
          // Validate node syntax even when Japanese cannot select the branch.
          visit(branch, undefined);
          return [];
        }
        return [[key, visitChild(branch)] as const];
      }),
    );
    const branches = [...branchStructures]
      .filter(([key]) => !isOptionalPlural(key))
      .sort(([left], [right]) => left.localeCompare(right));
    const pluralBranches =
      selectedPluralKeys?.map((key) => {
        const branch = key === undefined ? c : d?.b[key];
        if (branch === undefined) return null;
        const nodes = key === undefined ? children : (branchStructures.get(key) ?? []);
        return { isList: Array.isArray(branch) && nodes.length > 0, nodes };
      }) ?? [];
    if (!visible || (c === undefined && !d)) {
      parts?.push(null);
    } else if (d) {
      // Branch without default children renders nothing when no named choice matches.
      if (d.t === "b" && c === undefined) choices.push([]);
      visible.push(choices.length > 0 ? { choices } : null);
    }
    return [
      {
        attributes: JSON.stringify(
          Object.entries(attributes).sort(([left], [right]) => left.localeCompare(right)),
        ),
        children,
        branchKind: d?.t,
        branches,
        pluralBranches,
      },
    ];
  };
  return visit(value, text).sort(byAttributes);
}

function jsxTextRuns(parts: TextParts, literals?: Set<string>): string[] {
  const completed = new Set<string>();
  const append = (items: TextParts, prefixes: Set<string>): Set<string> => {
    let open = prefixes;
    for (const item of items) {
      if (item === null) {
        for (const run of open) completed.add(run);
        open = new Set([""]);
      } else if (typeof item === "string") {
        literals?.add(item.trim());
        open = new Set([...open].map((run) => run + item));
      } else {
        // Each alternative continues the same prefixes, and the suffix continues each result.
        open = new Set(item.choices.flatMap((choice) => [...append(choice, open)]));
      }
    }
    return open;
  };
  for (const run of append(parts, new Set([""]))) completed.add(run);
  return [...completed].map((run) => run.trim()).filter(Boolean);
}

function containsCopy(runs: readonly string[], text: string): boolean {
  // Japanese can touch English without whitespace, but a Latin word must match in full.
  const fragment = RegExp.escape(normalizeCopy(text));
  const pattern = new RegExp(`(?<!${wordCharacter})${fragment}(?!${wordCharacter})`, "u");
  return runs.some((run) => pattern.test(run));
}

function unchangedJsxFragments(source: TextParts, translated: TextParts): string[] {
  const literals = new Set<string>();
  const sourceText = jsxTextRuns(source, literals);
  const sourceRuns = sourceText.map(normalizeCopy);
  const targetRuns = jsxTextRuns(translated).map(normalizeCopy);
  const copied = new Set(
    [...literals, ...sourceText].filter(
      (text) => hasLatinText.test(text) && containsCopy(targetRuns, text),
    ),
  );
  const normalizedCopies = new Set([...copied].map(normalizeCopy));
  const addIfCopied = (phrase: string) => {
    if (!containsCopy(sourceRuns, phrase)) return false;
    if (!normalizedCopies.has(phrase)) {
      normalizedCopies.add(phrase);
      copied.add(phrase);
    }
    return true;
  };
  for (const run of targetRuns) {
    for (const span of run.match(latinSpans) ?? []) {
      const words = span.split(" ");
      if (words.filter((word) => hasLatinText.test(word)).length < 2 || addIfCopied(span)) continue;
      for (const [index, word] of words.slice(1).entries()) {
        const previous = words[index];
        if (previous && hasLatinText.test(previous) && hasLatinText.test(word)) {
          addIfCopied(`${previous} ${word}`);
        }
      }
    }
  }
  return [...copied];
}

export function checkJapaneseCatalog(
  source: Catalog,
  japanese: Catalog,
  unchanged: UnchangedCopy,
  onException?: (key: string, fragment?: string) => void,
): string[] {
  const problems: string[] = [];
  const usesException = (key: string, fragment?: string) => {
    if (!Object.hasOwn(unchanged, key)) return false;
    const exception = unchanged[key];
    const reason =
      fragment === undefined
        ? typeof exception === "string"
          ? exception
          : undefined
        : typeof exception === "object" && Object.hasOwn(exception, fragment)
          ? exception[fragment]
          : undefined;
    if (!reason?.trim()) return false;
    onException?.(key, fragment);
    return true;
  };

  for (const [key, message] of Object.entries(source)) {
    if (!Object.hasOwn(japanese, key)) {
      problems.push(`ja.json is missing ${key} ${JSON.stringify(message)}`);
      continue;
    }

    const translation = japanese[key];
    const label = `ja.json ${key} ${JSON.stringify(message)}`;
    if (hasNestedJsxArray(translation) || hasNestedJsxArray(message)) {
      problems.push(`${label} ${nestedJsxArrayProblem}`);
      continue;
    }
    if (NodeUtil.isDeepStrictEqual(message, translation)) {
      if (!usesException(key)) {
        problems.push(`${label} is unchanged from English`);
      }
      continue;
    }

    if (typeof translation === "string" && translation.trim() === "") {
      problems.push(`${label} is empty`);
      continue;
    }
    try {
      const sourceText: TextParts = [];
      const translatedText: TextParts = [];
      const matchesStructure =
        typeof message === "string" && typeof translation === "string"
          ? NodeUtil.isDeepStrictEqual(
              messageStructure(message, sourceText),
              messageStructure(translation, translatedText),
            )
          : typeof message !== "string" &&
            typeof translation !== "string" &&
            matchesJsxStructure(
              jsxStructure(message, sourceText, "en"),
              jsxStructure(translation, translatedText, "ja"),
            );
      if (!matchesStructure) {
        problems.push(`${label} changes placeholders or JSX structure`);
      } else if (typeof message === "string" && typeof translation === "string") {
        if (
          sourceText.some((text) => typeof text === "string" && hasLatinText.test(text)) &&
          normalizeCopy(message) === normalizeCopy(translation) &&
          !usesException(key)
        ) {
          problems.push(`${label} is unchanged from English`);
        }
      } else {
        const fragments = unchangedJsxFragments(sourceText, translatedText).filter(
          (fragment) => !usesException(key, fragment),
        );
        for (const fragment of fragments) {
          const covered = fragments.some(
            (other) =>
              normalizeCopy(other).length > normalizeCopy(fragment).length &&
              containsCopy([normalizeCopy(other)], fragment),
          );
          if (!covered) {
            problems.push(
              `${label} contains an untranslated JSX fragment ${JSON.stringify(fragment)}`,
            );
          }
        }
      }
    } catch (error) {
      problems.push(`${label} has invalid message syntax: ${String(error)}`);
    }
  }
  for (const key of Object.keys(japanese)) {
    if (!Object.hasOwn(source, key)) problems.push(`ja.json has ${key}, which en.json lacks`);
  }
  return problems;
}

export function checkTranslationCatalog(
  source: Catalog,
  catalog: Catalog,
  locale: string,
  unchanged: UnchangedCopy = {},
  onException?: (key: string, fragment?: string) => void,
): string[] {
  if (locale === "ja") return checkJapaneseCatalog(source, catalog, unchanged, onException);

  const problems: string[] = [];
  for (const key of Object.keys(source)) {
    if (!Object.hasOwn(catalog, key)) {
      problems.push(`${locale}.json is missing ${key} ${JSON.stringify(source[key])}`);
    } else if (hasNestedJsxArray(catalog[key])) {
      problems.push(`${locale}.json ${key} ${nestedJsxArrayProblem}`);
    }
  }
  for (const key of Object.keys(catalog)) {
    if (!Object.hasOwn(source, key))
      problems.push(`${locale}.json has ${key}, which en.json lacks`);
  }
  return problems;
}
