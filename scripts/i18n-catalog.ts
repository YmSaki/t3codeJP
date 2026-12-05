import { parse, TYPE, type MessageFormatElement } from "@generaltranslation/icu";
import * as NodeUtil from "node:util";

type Catalog = Readonly<Record<string, unknown>>;
type UnchangedCopy = Readonly<Record<string, string | Readonly<Record<string, string>>>>;

const codeTags = new Set(["code", "kbd", "pre", "samp"]);
const hasLatinText = /\p{Script=Latin}/u;

function normalizeCopy(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\p{P}\s]+/gu, " ")
    .trim();
}

// Japanese uses "other"; exact-count branches and non-plural selectors still have to match.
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

function messageStructure(message: string, text: string[]): string[] {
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

function jsxStructure(value: unknown, text: string[]): string[] {
  const visit = (node: unknown, collectText: boolean): unknown[] => {
    if (typeof node === "string") {
      if (collectText) text.push(node);
      return [];
    }
    if (Array.isArray(node)) return node.flatMap((child) => visit(child, collectText));
    if (node === null || typeof node !== "object") throw new Error("Invalid JSX translation node");

    const { c, d, ...attributes } = node as {
      c?: unknown;
      d?: { t: string; b: Record<string, unknown> };
    } & Record<string, unknown>;
    const collectChildren =
      collectText && !(typeof attributes.t === "string" && codeTags.has(attributes.t));
    const branches = d
      ? Object.entries(d.b)
          .filter(([key]) => d.t !== "p" || !pluralCategories.has(key))
          .map(([key, branch]) => [key, sortedSignatures(visit(branch, collectChildren))])
      : [];
    return [
      [
        Object.entries(attributes).sort(([left], [right]) => left.localeCompare(right)),
        c === undefined ? [] : sortedSignatures(visit(c, collectChildren)),
        d?.t,
        sortedSignatures(branches),
      ],
    ];
  };
  return sortedSignatures(visit(value, true));
}

function unchangedJsxFragments(source: string[], translated: string[]): string[] {
  const target = new Set(translated.map(normalizeCopy));
  const fragments = source
    .map((text) => text.trim())
    .filter((text) => hasLatinText.test(text) && target.has(normalizeCopy(text)));
  return [...new Set(fragments)];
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
      const sourceText: string[] = [];
      const translatedText: string[] = [];
      const original =
        typeof message === "string"
          ? messageStructure(message, sourceText)
          : jsxStructure(message, sourceText);
      const translated =
        typeof translation === "string"
          ? messageStructure(translation, translatedText)
          : jsxStructure(translation, translatedText);
      if (
        typeof message !== typeof translation ||
        !NodeUtil.isDeepStrictEqual(original, translated)
      ) {
        problems.push(`${label} changes placeholders or JSX structure`);
      } else if (typeof message === "string" && typeof translation === "string") {
        if (
          sourceText.some((text) => hasLatinText.test(text)) &&
          normalizeCopy(message) === normalizeCopy(translation) &&
          !usesException(key)
        ) {
          problems.push(`${label} is unchanged from English`);
        }
      } else {
        for (const fragment of unchangedJsxFragments(sourceText, translatedText)) {
          if (!usesException(key, fragment)) {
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
