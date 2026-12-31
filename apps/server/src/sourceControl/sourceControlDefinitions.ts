import type { PullRequestCommentKind } from "@t3tools/contracts/pullRequest";
import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
export const sourceControlDefinitions = builtInSourceControlDefinitions;

/** A host CLI command that merges or closes a change request, such as `gh pr merge`. */
export const isChangeRequestCloseCommand = (command: string) =>
  sourceControlDefinitions.definitions.some(
    (definition) => definition.changeRequestCloseCommand?.test(command) === true,
  );

// A quoted or bare shell word. An unclosed quote, as `cd x && /bin/zsh -lc "gh pr merge 19"`
// leaves after the match, runs to the end. A closed one right after `=` stays in that word and is
// unquoted before matching, so `--id="19"` names 19 and `--subject="20"` names none, while the
// wrapper's closing quote in `-lc "gh pr merge 19" > "log"` still ends the word `19`.
const SHELL_WORD =
  /"((?:\\[\s\S]|[^"\\])*)"?|'([^']*)'?|((?:\\[\s\S]|[^\s"'\\])+(?:(?<==)(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'))?)/gu;
// A whole word that names one, so a number inside `--subject "Release 20"` does not. Of the
// hosts' close commands only Azure's selects one with a flag, so `--subject=2026` and
// `--body=<pull request URL>` are option text.
const NAMED_CHANGE_REQUEST = /^(?:--id=)?#?(\d+)$|^(?!-)\S*\/(?:pulls?|merge_requests)\/(\d+)\/?$/u;
// Codex runs a command as `<shell> -lc <script>`, quoting the script in pieces such as
// `"gh pr merge --body \"it's done"'!"'`, so the words are read from the script the shell gets.
const SHELL_WRAPPER = /^\S+ -l?c ((?:"(?:\\[\s\S]|[^"\\])*"|'[^']*')+)$/u;

/**
 * The change request numbers a merge or close command names, or "any" when one names none, as a
 * bare `gh pr merge` on the checked-out branch or `gh stack merge` does.
 */
export function changeRequestsClosedBy(input: string): ReadonlySet<number> | "any" {
  const [, script] = SHELL_WRAPPER.exec(input) ?? [];
  const command =
    script === undefined
      ? input
      : Array.from(
          script.matchAll(SHELL_WORD),
          ([, double, single]) => double?.replace(/\\([\\"$`])/gu, "$1") ?? single,
        ).join("");
  const named = new Set<number>();
  for (const { changeRequestCloseCommand: close } of sourceControlDefinitions.definitions) {
    if (close === undefined) continue;
    for (const match of command.matchAll(new RegExp(close.source, `${close.flags}g`))) {
      const target = changeRequestNamedAt(command, match.index);
      if (target === "any") return "any";
      named.add(target.number);
    }
  }
  return named.size === 0 ? "any" : named;
}

/** A change request a command names, with whatever of its host and repository it says. */
export interface NamedChangeRequest {
  readonly number: number;
  readonly host?: string;
  readonly repository?: string;
}

/**
 * What a host CLI command posts: the kinds of remark (absent: any) and the change request, when
 * it names just one. Undefined when it posts nothing.
 */
export function changeRequestPostBy(command: string):
  | {
      readonly kinds?: ReadonlyArray<PullRequestCommentKind>;
      readonly pullRequest?: NamedChangeRequest;
    }
  | undefined {
  const kinds = new Set<PullRequestCommentKind>();
  let anyKind = false;
  const named = new Map<string, NamedChangeRequest | "any">();
  for (const { changeRequestPostCommands: posts } of sourceControlDefinitions.definitions) {
    const claimed = new Set<number>();
    for (const { pattern, kinds: posted } of posts ?? []) {
      for (const match of command.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))) {
        if (claimed.has(match.index)) continue;
        claimed.add(match.index);
        if (posted === undefined) anyKind = true;
        for (const kind of posted ?? []) kinds.add(kind);
        const { number, repository } = match.groups ?? {};
        const target =
          number === undefined
            ? changeRequestNamedAt(command, match.index)
            : {
                number: Number(number),
                // Placeholders such as `{owner}/{repo}` or `$REPO` name it only by number.
                ...(repository === undefined || !PLAIN_REPOSITORY.test(repository)
                  ? {}
                  : { repository }),
              };
        named.set(JSON.stringify(target), target);
      }
    }
  }
  if (named.size === 0) return undefined;
  const [only] = named.values();
  return {
    ...(anyKind ? {} : { kinds: [...kinds] }),
    ...(named.size === 1 && only !== "any" && only !== undefined ? { pullRequest: only } : {}),
  };
}

// Every host's merge, close and post takes one change request, so any later one is option text.
function changeRequestNamedAt(command: string, index: number): NamedChangeRequest | "any" {
  // From the match's start, since Azure's match runs through `--id` to `--status`.
  const args = command.slice(index).split(/[;&|\n]/u, 1)[0] ?? "";
  let named: NamedChangeRequest | undefined;
  let repositoryFlag: string | undefined;
  let flagNext = false;
  let end = -1;
  for (const { 0: fragment, 1: double, 2: single, 3: bare, index } of args.matchAll(SHELL_WORD)) {
    // The tail of a word such as `"Fix for "19` is not a whole word.
    const continues = index === end;
    end = index + fragment.length;
    if (continues) continue;
    // A comment ends the command.
    if (bare !== undefined && /^#(?!\d+$)/u.test(bare)) break;
    const word = double ?? single ?? bare?.replace(/\\([\s\S])|["']/gu, "$1") ?? "";
    if (flagNext) {
      repositoryFlag = word;
      flagNext = false;
      continue;
    }
    const flag = /^(?:-R|--repo)(?:=(.+))?$/u.exec(word);
    if (flag !== null) {
      if (flag[1] === undefined) flagNext = true;
      else repositoryFlag = flag[1];
      continue;
    }
    if (named !== undefined) continue;
    const link = /^https?:\/\//u.test(word)
      ? sourceControlDefinitions.parseChangeRequestUrl(word)?.link
      : undefined;
    if (link !== undefined) {
      named = { number: link.number, host: link.host, repository: link.repository };
      continue;
    }
    const [, number, url] = NAMED_CHANGE_REQUEST.exec(word) ?? [];
    const target = number ?? url;
    if (target !== undefined) named = { number: Number(target) };
  }
  if (named === undefined) return "any";
  // A host prefix, a nested group, a URL or a variable could name another repository than it
  // reads as, so only a plain `OWNER/REPO` narrows the number.
  return named.repository === undefined &&
    repositoryFlag !== undefined &&
    PLAIN_REPOSITORY.test(repositoryFlag)
    ? { ...named, repository: repositoryFlag }
    : named;
}

const PLAIN_REPOSITORY = /^[\w.-]+\/[\w.-]+$/u;
