import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { UPSTREAM_GITHUB_REPOSITORY } from "@t3tools/shared/productConfig";
import {
  PRODUCT_GITHUB_REPOSITORY,
  PRODUCT_GITHUB_REPOSITORY_ALIASES,
} from "@t3tools/shared/productIdentity";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import { definition } from "../shared/definition.ts";
import { isGitHubHost } from "./GitHubCredentials.ts";

export interface GitHubRepositoryLocator {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
}

/** Protect this product's checkout without changing other projects' fork workflows. */
export function allowsGitHubPullRequestCreation(
  remotes: string,
  target: GitHubRepositoryLocator,
): boolean {
  if (
    target.host !== "github.com" ||
    `${target.owner}/${target.name}`.toLowerCase() !== UPSTREAM_GITHUB_REPOSITORY
  )
    return true;
  return !parseFetchRemotes(remotes).some((remote) => {
    if (remote.name !== "origin" || gitHubApiHostForRemote(remote.url) !== "github.com")
      return false;
    const repository = normalizeGitRemoteUrl(remote.url)
      .split("/")
      .slice(1)
      .join("/")
      .toLowerCase();
    return [PRODUCT_GITHUB_REPOSITORY, ...PRODUCT_GITHUB_REPOSITORY_ALIASES].some(
      (name) => name.toLowerCase() === repository,
    );
  });
}

export function parseFetchRemotes(
  remotes: string,
): ReadonlyArray<{ readonly name: string; readonly url: string }> {
  // Partial clones append the promisor filter, e.g. `(fetch) [blob:none]`.
  return remotes
    .split("\n")
    .map((line) => /^(\S+)\s+(\S+)\s+\(fetch\)(?:\s+\[[^\]]+\])?$/u.exec(line.trim()))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ name: match[1]!, url: match[2]! }));
}

/** Marked default, product fork origin, then gh priority. Null if ambiguous. */
export function selectGitHubBaseRepository(input: {
  readonly remotes: string;
  readonly resolved: string;
  readonly host: string;
}): { readonly owner: string; readonly name: string } | null {
  const host = input.host.toLowerCase();
  const repositories = new Map<string, { readonly owner: string; readonly name: string }>();
  for (const remote of parseFetchRemotes(input.remotes)) {
    const [normalizedHost, owner, name, ...rest] = normalizeGitRemoteUrl(remote.url).split("/");
    const remoteHost =
      normalizedHost && isSshRemoteUrl(remote.url)
        ? (apiHostForSshAlias(normalizedHost) ?? normalizedHost)
        : normalizedHost;
    if (remoteHost !== host || !owner || !name || rest.length > 0) return null;
    repositories.set(remote.name, { owner, name });
  }
  const marks = input.resolved
    .split("\n")
    .map((line) => /^remote\.(.+)\.gh-resolved\s+(\S+)$/u.exec(line.trim()))
    .filter((match): match is RegExpExecArray => match !== null && repositories.has(match[1]!));
  if (marks.length > 1) return null;
  const [mark] = marks;
  if (mark) {
    if (mark[2] === "base") return repositories.get(mark[1]!) ?? null;
    const [owner, name, ...rest] = mark[2]!.toLowerCase().split("/");
    return owner && name && rest.length === 0 ? { owner, name } : null;
  }
  const fork = selectProductForkOrigin(input.remotes, host, repositories);
  if (fork !== null) return fork;
  // gh ranks these names case-insensitively; a top-ranked tie has no defined winner.
  const score = (remoteName: string) =>
    ["origin", "github", "upstream"].indexOf(remoteName.toLowerCase()) + 1;
  const ranked = [...repositories.entries()].toSorted(
    ([left], [right]) => score(right) - score(left),
  );
  const [top, next] = ranked;
  return top !== undefined && (next === undefined || score(top[0]) > score(next[0]))
    ? top[1]
    : null;
}

function selectProductForkOrigin(
  remotes: string,
  host: string,
  repositories: ReadonlyMap<string, { readonly owner: string; readonly name: string }>,
): { readonly owner: string; readonly name: string } | null {
  const origin = repositories.get("origin");
  const upstream = repositories.get("upstream");
  return origin !== undefined &&
    upstream !== undefined &&
    !allowsGitHubPullRequestCreation(remotes, { host, ...upstream })
    ? origin
    : null;
}

/** Check GH_REPO first; host is available even without a repository. */
export function resolveGitHubRepository(input: {
  readonly remotes: string;
  readonly resolved: string;
  readonly hostHint: string | undefined;
  readonly defaultHost: string;
}): { readonly host: string; readonly locator: GitHubRepositoryLocator | null } {
  const fetchRemotes = parseFetchRemotes(input.remotes).map((remote) => ({
    ...remote,
    host: gitHubApiHostForRemote(remote.url),
  }));
  const host =
    (input.hostHint === undefined ? undefined : apiHostForHint(input.hostHint, fetchRemotes)) ??
    fetchRemotes.find((remote) => remote.name === "origin" && remote.host !== null)?.host ??
    fetchRemotes.find((remote) => remote.host !== null)?.host ??
    input.defaultHost;
  const selected = selectGitHubBaseRepository({
    remotes: input.remotes,
    resolved: input.resolved,
    host,
  });
  if (selected !== null) return { host, locator: { host, ...selected } };
  // Apply the same fork default when mixed hosts prevent the initial selection.
  const rank = (name: string) => ["upstream", "github", "origin"].indexOf(name.toLowerCase());
  const candidates = fetchRemotes
    .filter(
      (remote) =>
        remote.host === host ||
        (remote.host === null && normalizeGitRemoteUrl(remote.url).split("/")[0] === host),
    )
    .toSorted((left, right) => {
      const l = rank(left.name);
      const r = rank(right.name);
      return (l === -1 ? 99 : l) - (r === -1 ? 99 : r);
    });
  const repositories = new Map<string, { readonly owner: string; readonly name: string }>();
  for (const remote of candidates) {
    const [owner, name, ...rest] = normalizeGitRemoteUrl(remote.url).split("/").slice(1);
    if (owner && name && rest.length === 0) repositories.set(remote.name, { owner, name });
  }
  const repository =
    selectProductForkOrigin(input.remotes, host, repositories) ??
    repositories.values().next().value;
  return { host, locator: repository ? { host, ...repository } : null };
}

export function parseGitHubRepositorySelector(
  selector: string,
  defaultHost: string,
): GitHubRepositoryLocator | null {
  // Like gh, a clone URL's `.git` comes off the path, before any trailing slash, query or fragment.
  const withoutGitSuffix = (path: string) => path.replace(/\.git\/*$/i, "");
  const trimmed = selector.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const [owner, name, ...rest] = withoutGitSuffix(url.pathname).split("/").filter(Boolean);
      return owner && name && rest.length === 0
        ? { host: url.host.toLowerCase(), owner, name }
        : null;
    } catch {
      return null;
    }
  }
  const scp = /^[^-@/\\:\s][^/\\:\s]*@([^@:/\s]+):(.+)$/.exec(trimmed);
  if (scp !== null) {
    const sshHost = scp[1]!.toLowerCase();
    // Hostname characters plus `_`, which SSH aliases such as `github.com-work_user` use.
    if (!/^[a-z0-9._-]+$/.test(sshHost)) return null;
    // A GitHub Enterprise host can't be recognised by name; trust it when it is the configured one.
    const host =
      gitHubApiHostForRemote(trimmed) ?? (sshHost === defaultHost.toLowerCase() ? sshHost : null);
    const [owner, name, ...rest] = withoutGitSuffix(scp[2]!).split("/").filter(Boolean);
    return host !== null && owner && name && rest.length === 0 ? { host, owner, name } : null;
  }
  const parts = withoutGitSuffix(trimmed).split("/").filter(Boolean);
  if (parts.length === 2) return { host: defaultHost, owner: parts[0]!, name: parts[1]! };
  const host = parts[0]?.toLowerCase();
  if (parts.length === 3 && host !== undefined && isGitHubHost(host))
    return { host, owner: parts[1]!, name: parts[2]! };
  return null;
}

export function parsePullRequestReference(
  reference: string,
):
  | { readonly kind: "number"; readonly number: number }
  | { readonly kind: "url"; readonly locator: GitHubRepositoryLocator; readonly number: number }
  | { readonly kind: "branch"; readonly headSelector: string } {
  const trimmed = reference.trim();
  const numbered = /^#?([1-9]\d*)$/.exec(trimmed);
  if (numbered) return { kind: "number", number: Number(numbered[1]) };
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)(?:\/.*)?$/.exec(url.pathname);
      if (match) {
        return {
          kind: "url",
          locator: { host: url.host.toLowerCase(), owner: match[1]!, name: match[2]! },
          number: Number(match[3]),
        };
      }
    } catch {}
  }
  return { kind: "branch", headSelector: trimmed };
}

// An additional dot is a real DNS host, never a github.com SSH alias.
const GITHUB_DOT_COM_SSH_ALIAS = /^github\.com-[a-z0-9_-]+$/u;

function apiHostForSshAlias(host: string): string | null | undefined {
  if (!host.includes(".")) return host.includes("github") ? "github.com" : null;
  return GITHUB_DOT_COM_SSH_ALIAS.test(host) ? "github.com" : undefined;
}

/** Recognized GitHub SSH aliases use github.com for API requests. */
export function gitHubApiHostForRemote(remoteUrl: string): string | null {
  const remote = parseGitRemoteHost(remoteUrl);
  if (remote === null) return null;
  const parsed = URL.parse(`https://${remote.host}`);
  if (parsed === null) return null;
  const host = parsed.host.toLowerCase();
  if (isSshRemoteUrl(remoteUrl)) {
    const aliased = apiHostForSshAlias(host);
    if (aliased !== undefined) return aliased;
  }
  return definition.recognizeRemote(remote) === null ? null : host;
}

function apiHostForHint(host: string, remotes: ReadonlyArray<{ readonly url: string }>): string {
  const normalized = host.toLowerCase();
  if (GITHUB_DOT_COM_SSH_ALIAS.test(normalized)) {
    const matching = remotes.filter(
      (remote) => normalizeGitRemoteUrl(remote.url).split("/")[0] === normalized,
    );
    // A hint carries no transport; an HTTPS remote or missing evidence must not select
    // the github.com endpoint and credentials for a dotted host.
    if (matching.length === 0 || matching.some((remote) => !isSshRemoteUrl(remote.url)))
      return normalized;
  }
  return apiHostForSshAlias(normalized) ?? normalized;
}
