// Pure comparisons of GT catalogs. Values are ICU strings from `gt()`/`msg()` or JSX trees from `<T>`.
export type Catalog = Record<string, unknown>;

export const missingFrom = (from: Catalog, catalog: Catalog) =>
  Object.keys(from).filter((key) => !Object.hasOwn(catalog, key));

// Argument names of an ICU message, skipping plural/select branch text and quoted literals.
export const icuArguments = (message: string): Array<string> => {
  const names: Array<string> = [];
  let at = 0;
  const fail = (why: string) => {
    throw new Error(`${why} at ${at} in ${JSON.stringify(message)}`);
  };
  const readUntil = (stops: string) => {
    const start = at;
    while (at < message.length && !stops.includes(message[at]!)) at++;
    return message.slice(start, at).trim();
  };
  // Stops on the `}` that closes a branch when nested; that brace is left for the caller.
  const text = (nested: boolean) => {
    while (at < message.length) {
      const char = message[at];
      if (char === "'" && message[at + 1] === "'") at += 2;
      else if (char === "'" && at + 1 < message.length && "{}#|".includes(message[at + 1]!)) {
        at = message.indexOf("'", at + 1);
        if (at === -1) fail("unclosed quote");
        at++;
      } else if (char === "{") {
        at++;
        argument();
      } else if (char === "}") {
        if (nested) return;
        fail("unmatched }");
      } else at++;
    }
    if (nested) fail("unclosed {");
  };
  const argument = () => {
    const name = readUntil(",}");
    if (!/^[A-Za-z_]\w*$/.test(name)) fail(`invalid argument name ${JSON.stringify(name)}`);
    names.push(name);
    if (message[at] === "}") return void at++;
    if (message[at] !== ",") fail("unclosed {");
    at++;
    const type = readUntil(",}");
    if (message[at] === "}") return void at++;
    at++;
    if (type === "plural" || type === "select" || type === "selectordinal") {
      while (at < message.length && message[at] !== "}") {
        if (message[at] === "{") {
          at++;
          text(true);
        }
        at++;
      }
    } else {
      for (let depth = 1; depth > 0; at++) {
        if (at >= message.length) fail("unclosed {");
        if (message[at] === "{") depth++;
        else if (message[at] === "}") depth--;
      }
      return;
    }
    if (message[at] !== "}") fail("unclosed {");
    at++;
  };
  text(false);
  return names;
};

// Everything a translation must keep: ICU arguments, `<Var>` keys, `<T>` elements and `<Branch>` cases.
export const placeholders = (value: unknown): Array<string> => {
  const found = new Set<string>();
  const walk = (node: unknown, inJsx: boolean) => {
    if (typeof node === "string") {
      if (!inJsx) for (const name of icuArguments(node)) found.add(`{${name}}`);
    } else if (Array.isArray(node)) {
      for (const child of node) walk(child, true);
    } else if (node !== null && typeof node === "object") {
      const entry = node as Record<string, unknown>;
      if (typeof entry.k === "string") found.add(`<Var ${entry.k}>`);
      else if (typeof entry.t === "string") found.add(`<${entry.t} ${String(entry.i)}>`);
      const data = entry.d as { b?: Record<string, unknown>; t?: string } | undefined;
      const branches = data?.b;
      // `<Branch>` cases come from the source; `<Plural>` categories follow each locale's rules.
      if (branches && data?.t !== "p") {
        for (const branch of Object.keys(branches)) found.add(`<branch ${branch}>`);
      }
      walk(entry.c, true);
      for (const branch of Object.values(branches ?? {})) walk(branch, true);
    }
  };
  walk(value, false);
  return [...found].toSorted();
};

// Text left once simple `{name}` arguments, `<Var>`s and element names are removed; `<Branch>`
// and `<Plural>` cases count as text.
const words = (value: unknown): string =>
  typeof value === "string"
    ? value.replaceAll(/\{\s*\w+\s*\}/g, " ")
    : Array.isArray(value)
      ? value.map(words).join(" ")
      : value !== null && typeof value === "object"
        ? [
            (value as { c?: unknown }).c,
            ...Object.values((value as { d?: { b?: object } }).d?.b ?? {}),
          ]
            .map(words)
            .join(" ")
        : "";

// Catalog key -> [English text, why it is correct untranslated in a locale].
export type KeepEnglish = Readonly<Record<string, readonly [english: string, reason: string]>>;

// Keys whose translation is the English text verbatim and still holds words to translate.
export const untranslated = (source: Catalog, catalog: Catalog, keepEnglish: KeepEnglish) =>
  Object.keys(source).filter(
    (key) =>
      Object.hasOwn(catalog, key) &&
      JSON.stringify(catalog[key]) === JSON.stringify(source[key]) &&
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
    if (expected !== actual) problems.push({ key, expected, actual });
  }
  return problems;
};

// Entries no app's source uses any more, or whose English changed under them. Checked against
// every app at once because web, mobile and desktop share keys.
export const staleKeepEnglish = (sources: ReadonlyArray<Catalog>, keepEnglish: KeepEnglish) =>
  Object.entries(keepEnglish).flatMap(([key, [english]]) => {
    const texts = sources
      .filter((source) => Object.hasOwn(source, key))
      .map((source) => source[key]);
    if (texts.length === 0) return [`${key} ${JSON.stringify(english)} is in no catalog`];
    const changed = texts.find(
      (text) => (typeof text === "string" ? text : JSON.stringify(text)) !== english,
    );
    return changed === undefined
      ? []
      : [
          `${key} is listed as ${JSON.stringify(english)} but the source says ${JSON.stringify(changed)}`,
        ];
  });
