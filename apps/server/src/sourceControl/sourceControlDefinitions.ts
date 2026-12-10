import type { PullRequestCommentKind } from "@t3tools/contracts";
import * as AzureDevOpsDriver from "@t3tools/source-control-azure-devops/server/driver";
import * as BitbucketDriver from "@t3tools/source-control-bitbucket/server/driver";
import * as CursorOriginDriver from "@t3tools/source-control-cursor-origin/server/driver";
import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
import * as ForgejoDriver from "@t3tools/source-control-forgejo/server/driver";
import * as GitCafeDriver from "@t3tools/source-control-gitcafe/server/driver";
import * as GitHubDriver from "@t3tools/source-control-github/server/driver";
import * as GitLabDriver from "@t3tools/source-control-gitlab/server/driver";
import * as TanStackSourceDriver from "@t3tools/source-control-tanstack-source/server/driver";

/**
 * In the shared registry's order, which is the order hosts are listed and probed in. Feature
 * flags leave some out; see `builtInDrivers.ts`.
 */
export const BUILT_IN_SOURCE_CONTROL_DRIVER_LIST = [
  GitHubDriver.driver,
  CursorOriginDriver.driver,
  GitLabDriver.driver,
  GitCafeDriver.driver,
  TanStackSourceDriver.driver,
  ForgejoDriver.driver,
  BitbucketDriver.driver,
  AzureDevOpsDriver.driver,
];

export const sourceControlDefinitions = builtInSourceControlDefinitions;

/** A host CLI command that merges or closes a change request, such as `gh pr merge`. */
export const isChangeRequestCloseCommand = (command: string) =>
  sourceControlDefinitions.definitions.some(
    (definition) => definition.changeRequestCloseCommand?.test(command) === true,
  );

// A quoted or bare shell word. An unclosed quote, as Codex's `/bin/zsh -lc "gh pr merge 19"`
// leaves after the match, runs to the end.
const SHELL_WORD = /"((?:\\[\s\S]|[^"\\])*)"?|'([^']*)'?|((?:\\[\s\S]|[^\s"'\\])+)/gu;
// A whole word that names one, so a number inside `--subject "Release 20"` does not.
const NAMED_CHANGE_REQUEST = /^(?:--?[\w-]+=)?#?(\d+)$|^\S*\/(?:pulls?|merge_requests)\/(\d+)\/?$/u;

/**
 * The change request numbers a merge or close command names, or "any" when one names none, as a
 * bare `gh pr merge` on the checked-out branch or `gh stack merge` does.
 */
export function changeRequestsClosedBy(command: string): ReadonlySet<number> | "any" {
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
  for (const [, double, single, bare] of args.matchAll(SHELL_WORD)) {
    // A comment ends the command.
    if (bare !== undefined && /^#(?!\d+$)/u.test(bare)) break;
    const word = double ?? single ?? bare ?? "";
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
