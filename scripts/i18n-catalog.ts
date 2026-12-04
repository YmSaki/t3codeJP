import { parse, TYPE, type MessageFormatElement } from "@generaltranslation/icu";
import * as NodeUtil from "node:util";

type Catalog = Readonly<Record<string, unknown>>;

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

function messageStructure(message: string): string[] {
  const visit = (elements: MessageFormatElement[]): string[] =>
    sortedSignatures(
      elements.flatMap((element): unknown[] => {
        switch (element.type) {
          case TYPE.literal:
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

function jsxStructure(value: unknown): string[] {
  const visit = (node: unknown): unknown[] => {
    if (typeof node === "string") return [];
    if (Array.isArray(node)) return node.flatMap(visit);
    if (node === null || typeof node !== "object") throw new Error("Invalid JSX translation node");

    const { c, d, ...attributes } = node as {
      c?: unknown;
      d?: { t: string; b: Record<string, unknown> };
    } & Record<string, unknown>;
    const branches = d
      ? Object.entries(d.b)
          .filter(([key]) => d.t !== "p" || !pluralCategories.has(key))
          .map(([key, branch]) => [key, jsxStructure(branch)])
      : [];
    return [
      [
        Object.entries(attributes).sort(([left], [right]) => left.localeCompare(right)),
        c === undefined ? [] : jsxStructure(c),
        d?.t,
        sortedSignatures(branches),
      ],
    ];
  };
  return sortedSignatures(visit(value));
}

export function checkJapaneseCatalog(
  source: Catalog,
  japanese: Catalog,
  unchanged: Readonly<Record<string, string>>,
): string[] {
  const problems: string[] = [];
  for (const [key, message] of Object.entries(source)) {
    if (!Object.hasOwn(japanese, key)) {
      problems.push(`ja.json is missing ${key} ${JSON.stringify(message)}`);
      continue;
    }

    const translation = japanese[key];
    const label = `ja.json ${key} ${JSON.stringify(message)}`;
    if (NodeUtil.isDeepStrictEqual(message, translation)) {
      if (!Object.hasOwn(unchanged, key) || !unchanged[key]?.trim()) {
        problems.push(`${label} is unchanged from English`);
      }
      continue;
    }

    if (typeof translation === "string" && translation.trim() === "") {
      problems.push(`${label} is empty`);
      continue;
    }
    try {
      const original =
        typeof message === "string" ? messageStructure(message) : jsxStructure(message);
      const translated =
        typeof translation === "string" ? messageStructure(translation) : jsxStructure(translation);
      if (
        typeof message !== typeof translation ||
        !NodeUtil.isDeepStrictEqual(original, translated)
      ) {
        problems.push(`${label} changes placeholders or JSX structure`);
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
