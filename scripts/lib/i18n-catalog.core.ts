import { parse, TYPE, type MessageFormatElement } from "@generaltranslation/icu";

// Pure comparisons of GT catalogs. Values are ICU strings from `gt()`/`msg()` or JSX trees from `<T>`.
export type Catalog = Record<string, unknown>;

export const missingFrom = (from: Catalog, catalog: Catalog) =>
  Object.keys(from).filter((key) => !Object.hasOwn(catalog, key));

export const icuArguments = (message: string): Array<string> => {
  const names: string[] = [];
  const walk = (elements: MessageFormatElement[]) => {
    for (const element of elements) {
      if (element.type !== TYPE.literal && element.type !== TYPE.pound && element.type !== TYPE.tag)
        names.push(element.value);
      if (element.type === TYPE.select || element.type === TYPE.plural)
        for (const option of Object.values(element.options)) walk(option.value);
      if (element.type === TYPE.tag) walk(element.children);
    }
  };
  walk(parse(message));
  return names;
};

// Everything a translation must keep: ICU arguments, `<Var>` keys, `<T>` elements and `<Branch>` cases.
export const placeholders = (value: unknown): Array<string> => {
  const found = new Set<string>();
  const icuStructure = (elements: MessageFormatElement[]): Set<string> => {
    const tokens = new Set<string>();
    for (const element of elements) {
      if (element.type === TYPE.literal || element.type === TYPE.pound) continue;
      if (element.type === TYPE.tag) {
        const path = `tag:${element.value}`;
        tokens.add(path);
        for (const token of icuStructure(element.children)) tokens.add(`${path}/${token}`);
        continue;
      }
      tokens.add(`{${element.value}}`);
      if (element.type === TYPE.select || element.type === TYPE.plural) {
        const branches = Object.entries(element.options).map(([key, option]) => ({
          key,
          tokens: icuStructure(option.value),
        }));
        // Arguments shared by every select case may move outside it in a translation.
        const common = new Set(
          [...(branches[0]?.tokens ?? [])].filter((token) =>
            branches.every((branch) => branch.tokens.has(token)),
          ),
        );
        for (const { key, tokens: branch } of branches) {
          const path = `${element.type === TYPE.select ? "select" : "plural"}:${element.value}/case:${key}`;
          const exactPlural = element.type === TYPE.plural && key.startsWith("=");
          if (element.type === TYPE.select || exactPlural) tokens.add(path);
          for (const token of branch) {
            tokens.add(
              element.type === TYPE.plural || common.has(token) ? token : `${path}/${token}`,
            );
            if (exactPlural && !common.has(token)) tokens.add(`${path}/${token}`);
          }
        }
      }
    }
    return tokens;
  };
  const walk = (node: unknown, inJsx: boolean, parent: string) => {
    if (typeof node === "string") {
      if (!inJsx) for (const token of icuStructure(parse(node))) found.add(`${parent}/${token}`);
    } else if (Array.isArray(node)) {
      for (const child of node) walk(child, true, parent);
    } else if (node !== null && typeof node === "object") {
      const entry = node as Record<string, unknown>;
      const path =
        typeof entry.k === "string"
          ? `${parent}/Var:${entry.k}`
          : typeof entry.t === "string"
            ? `${parent}/${entry.t}:${String(entry.i)}`
            : parent;
      if (path !== parent) found.add(path);
      const data = entry.d as { b?: Record<string, unknown>; t?: string } | undefined;
      const branches = data?.b;
      // `<Branch>` cases come from the source; `<Plural>` categories follow each locale's rules.
      if (branches && data?.t !== "p") {
        for (const branch of Object.keys(branches)) found.add(`${path}/branch:${branch}`);
      }
      walk(entry.c, true, path);
      for (const [key, branch] of Object.entries(branches ?? {}))
        walk(branch, true, data?.t === "p" ? path : `${path}/branch:${key}`);
    }
  };
  walk(value, false, "$");
  return [...found].toSorted();
};

const icuWords = (elements: MessageFormatElement[]): string =>
  elements
    .map((element): string => {
      if (element.type === TYPE.literal) return element.value;
      if (element.type === TYPE.select || element.type === TYPE.plural)
        return Object.values(element.options)
          .map((option) => icuWords(option.value))
          .join(" ");
      if (element.type === TYPE.tag) return icuWords(element.children);
      return "";
    })
    .join(" ");

const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .toSorted(([a], [b]) => a.localeCompare(b))
            .map(([key, child]) => [key, canonical(child)]),
        )
      : value;

const same = (left: unknown, right: unknown) =>
  JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));

// ICU formatting syntax carries no copy; only literal text and branch contents do.
const words = (value: unknown, inJsx = false): string =>
  typeof value === "string"
    ? inJsx
      ? value
      : icuWords(parse(value))
    : Array.isArray(value)
      ? value.map((child) => words(child, true)).join(" ")
      : value !== null && typeof value === "object"
        ? [
            (value as { c?: unknown }).c,
            ...Object.values((value as { d?: { b?: object } }).d?.b ?? {}),
          ]
            .map((child) => words(child, true))
            .join(" ")
        : "";

// Catalog key -> [English text, why it is correct untranslated in a locale].
export type KeepEnglish = Readonly<Record<string, readonly [english: string, reason: string]>>;

// Keys whose translation is the English text verbatim and still holds words to translate.
export const untranslated = (source: Catalog, catalog: Catalog, keepEnglish: KeepEnglish) =>
  Object.keys(source).filter(
    (key) =>
      Object.hasOwn(catalog, key) &&
      same(catalog[key], source[key]) &&
      /[A-Za-z]/.test(words(source[key])) &&
      !Object.hasOwn(keepEnglish, key),
  );

export const placeholderMismatches = (source: Catalog, catalog: Catalog) => {
  const problems: Array<{ key: string; expected: string; actual: string }> = [];
  for (const key of Object.keys(source)) {
    if (!Object.hasOwn(catalog, key)) continue;
    const read = (value: unknown) => {
      try {
        return placeholders(value).join(" ");
      } catch (error) {
        return `invalid ICU: ${(error as Error).message}`;
      }
    };
    const expected = read(source[key]);
    const actual = read(catalog[key]);
    if (
      expected.startsWith("invalid ICU:") ||
      actual.startsWith("invalid ICU:") ||
      expected !== actual
    )
      problems.push({ key, expected, actual });
  }
  return problems;
};

// An exception must still match every source and be needed by at least one required catalog.
export const staleKeepEnglish = (
  catalogs: ReadonlyArray<{ source: Catalog; catalog: Catalog }>,
  keepEnglish: KeepEnglish,
) =>
  Object.entries(keepEnglish).flatMap(([key, [english]]) => {
    const entries = catalogs.filter(({ source }) => Object.hasOwn(source, key));
    if (entries.length === 0) return [`${key} ${JSON.stringify(english)} is in no catalog`];
    const matches = (text: unknown) => {
      if (typeof text === "string") return text === english;
      try {
        return same(text, JSON.parse(english));
      } catch {
        return false;
      }
    };
    const changed = entries.find(({ source }) => !matches(source[key]));
    if (changed)
      return [
        `${key} is listed as ${JSON.stringify(english)} but the source says ${JSON.stringify(changed.source[key])}`,
      ];
    return entries.some(({ source, catalog }) =>
      untranslated({ [key]: source[key] }, catalog, {}).includes(key),
    )
      ? []
      : [`${key} no longer needs a keep-English exception`];
  });
