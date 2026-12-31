import { assert, describe, it } from "@effect/vitest";

import {
  gitHubApiHostForRemote,
  resolveGitHubRepository,
  parseGitHubRepositorySelector,
  selectGitHubBaseRepository,
} from "./gitHubRepositoryResolution.ts";

describe("selectGitHubBaseRepository", () => {
  const remotes = (...entries: ReadonlyArray<readonly [string, string]>) =>
    entries
      .flatMap(([name, url]) => [`${name}\t${url} (fetch)`, `${name}\t${url} (push)`])
      .join("\n");
  const select = (input: { remotes: string; resolved?: string }) =>
    selectGitHubBaseRepository({ resolved: "", host: "github.com", ...input });

  it("picks the repository gh reads without a prompt", () => {
    assert.deepStrictEqual(select({ remotes: remotes(["fork", "git@github.com:me/web.git"]) }), {
      owner: "me",
      name: "web",
    });
    const fork = remotes(
      ["origin", "git@github.com:me/web.git"],
      ["upstream", "https://github.com/Acme/Web.git"],
    );
    assert.deepStrictEqual(select({ remotes: fork }), { owner: "acme", name: "web" });
    assert.deepStrictEqual(select({ remotes: fork, resolved: "remote.origin.gh-resolved base" }), {
      owner: "me",
      name: "web",
    });
    assert.deepStrictEqual(
      select({ remotes: fork, resolved: "remote.origin.gh-resolved acme/other" }),
      { owner: "acme", name: "other" },
    );
    const partialClone = fork.replaceAll("(fetch)", "(fetch) [blob:none]");
    assert.deepStrictEqual(
      select({ remotes: partialClone, resolved: "remote.origin.gh-resolved base" }),
      { owner: "me", name: "web" },
    );
    assert.deepStrictEqual(
      select({
        remotes: remotes(
          ["origin", "git@github.com:me/web.git"],
          ["Upstream", "git@github.com:acme/web.git"],
        ),
      }),
      { owner: "acme", name: "web" },
    );
  });

  it("defaults product checkouts to origin while preserving explicit marks", () => {
    for (const origin of ["YmSaki/t3codeJP", "YmSaki/t3code"]) {
      const input = {
        remotes: remotes(
          ["origin", `git@github.com:${origin}.git`],
          ["upstream", "https://github.com/pingdotgg/t3code.git"],
        ),
      };
      const [owner, name] = origin.toLowerCase().split("/");
      assert.deepStrictEqual(select(input), { owner, name });
      assert.deepStrictEqual(select({ ...input, resolved: "remote.upstream.gh-resolved base" }), {
        owner: "pingdotgg",
        name: "t3code",
      });
      assert.deepStrictEqual(
        select({ ...input, resolved: "remote.origin.gh-resolved other/repo" }),
        {
          owner: "other",
          name: "repo",
        },
      );
    }
  });

  it("honors a marked SSH alias origin over upstream", () => {
    for (const url of [
      "git@github.com-scale:me/web.git",
      "ssh://git@github.com-scale:22/me/web.git",
      "git@github-work:me/web.git",
    ]) {
      const input = {
        remotes: remotes(["origin", url], ["upstream", "https://github.com/acme/web.git"]),
        resolved: "remote.origin.gh-resolved base",
      };
      assert.deepStrictEqual(select(input), { owner: "me", name: "web" }, url);
      assert.deepStrictEqual(
        resolveGitHubRepository({ ...input, hostHint: undefined, defaultHost: "github.com" }),
        { host: "github.com", locator: { host: "github.com", owner: "me", name: "web" } },
        url,
      );
    }
  });

  it("does not honor a github.com mark on a different or unrecognized host", () => {
    for (const url of [
      "git@github.com-evil.example:me/web.git",
      "git@github.com.evil.example:me/web.git",
      "git@evil-github.com:me/web.git",
      "https://github.com-scale/me/web.git",
      "git@work:me/web.git",
    ]) {
      const input = {
        remotes: remotes(["origin", url], ["upstream", "https://github.com/acme/web.git"]),
        resolved: "remote.origin.gh-resolved base",
      };
      assert.strictEqual(select(input), null, url);
      assert.deepStrictEqual(
        resolveGitHubRepository({ ...input, hostHint: "github.com", defaultHost: "github.com" }),
        { host: "github.com", locator: { host: "github.com", owner: "acme", name: "web" } },
        url,
      );
    }
  });

  it("preserves selection behavior for real hosts with explicit ports", () => {
    const input = {
      remotes: remotes(["origin", "https://github.example.com:8443/me/web.git"]),
      resolved: "remote.origin.gh-resolved acme/other",
    };
    assert.strictEqual(
      selectGitHubBaseRepository({ ...input, host: "github.example.com:8443" }),
      null,
    );
    assert.deepStrictEqual(
      resolveGitHubRepository({ ...input, hostHint: undefined, defaultHost: "github.com" }),
      {
        host: "github.example.com:8443",
        locator: { host: "github.example.com:8443", owner: "me", name: "web" },
      },
    );
  });

  it("leaves gh to choose when it might weigh the remotes differently", () => {
    for (const input of [
      { remotes: "" },
      {
        remotes: remotes(["a", "git@github.com:me/web.git"], ["b", "git@github.com:acme/web.git"]),
      },
      {
        remotes: remotes(
          ["origin", "git@github.com:me/web.git"],
          ["mirror", "git@gitlab.com:me/web.git"],
        ),
      },
      { remotes: remotes(["origin", "git@work:me/web.git"]) },
      {
        remotes: remotes(
          ["origin", "git@github.com:me/web.git"],
          ["Origin", "git@github.com:acme/web.git"],
        ),
      },
      {
        remotes: remotes(
          ["origin", "git@github.com:me/web.git"],
          ["upstream", "git@github.com:acme/web.git"],
        ),
        resolved: "remote.origin.gh-resolved base\nremote.upstream.gh-resolved base",
      },
    ]) {
      assert.strictEqual(select(input), null);
    }
  });
});

describe("parseGitHubRepositorySelector", () => {
  it("drops a clone URL's .git suffix wherever the selector ends", () => {
    for (const [selector, host, name] of [
      ["https://github.com/acme/web.git", "github.com", "web"],
      ["https://github.com/acme/web.git/", "github.com", "web"],
      ["https://github.com/acme/web.git?tab=readme", "github.com", "web"],
      ["https://github.com/acme/web.git.git", "github.com", "web.git"],
      ["https://github.com/acme/web.git.git/", "github.com", "web.git"],
      ["acme/web.git/", "github.com", "web"],
      ["ghe.example.com/acme/web.git/", "ghe.example.com", "web"],
    ] as const) {
      assert.deepStrictEqual(parseGitHubRepositorySelector(selector, "github.com"), {
        host,
        owner: "acme",
        name,
      });
    }
  });

  it("reads an scp-style SSH address on its API host", () => {
    for (const [selector, expected] of [
      ["git@github.com:Acme/Web.git", { host: "github.com", owner: "Acme", name: "Web" }],
      ["git@github.com-work_user:acme/web.git", { host: "github.com", owner: "acme", name: "web" }],
      [
        "git@github.com-evil.example:acme/web.git",
        { host: "github.com-evil.example", owner: "acme", name: "web" },
      ],
      ["git@gitlab.com:acme/web.git", null],
      ["git@github.com#other:acme/web", null],
      ["git@github.com:acme/web/tree", null],
    ] as const) {
      assert.deepStrictEqual(
        parseGitHubRepositorySelector(selector, "github.com"),
        expected,
        selector,
      );
    }
    assert.deepStrictEqual(
      parseGitHubRepositorySelector("git@GHE.corp.example:acme/web.git", "ghe.corp.example"),
      { host: "ghe.corp.example", owner: "acme", name: "web" },
    );
  });
});

describe("gitHubApiHostForRemote", () => {
  it("reads an SSH alias through github.com and a real host as itself", () => {
    assert.strictEqual(gitHubApiHostForRemote("git@github:acme/web.git"), "github.com");
    assert.strictEqual(
      gitHubApiHostForRemote("git@github.example.com:a/b.git"),
      "github.example.com",
    );
    assert.strictEqual(gitHubApiHostForRemote("git@gitlab.com:a/b.git"), null);
  });
});

describe("github.com-<name> SSH aliases", () => {
  it("never maps a hostile or real DNS host onto github.com", () => {
    for (const [url, host] of [
      ["git@github.com-evil.example:acme/web.git", "github.com-evil.example"],
      ["ssh://git@github.com-evil.example/acme/web.git", "github.com-evil.example"],
      ["git@github.com.evil.example:acme/web.git", "github.com.evil.example"],
      ["git@evil-github.com:acme/web.git", null],
      ["https://github.com-scale/acme/web.git", "github.com-scale"],
    ] as const) {
      assert.strictEqual(gitHubApiHostForRemote(url), host, url);
    }
  });

  it("resolves the API host and repository from an alias remote and its host hint", () => {
    const remotes = [
      "origin\tgit@github.com-scale:scalable-so/scalablev2.git (fetch)",
      "origin\tgit@github.com-scale:scalable-so/scalablev2.git (push)",
    ].join("\n");
    const expected = {
      host: "github.com",
      locator: { host: "github.com", owner: "scalable-so", name: "scalablev2" },
    };
    for (const hostHint of ["github.com-scale", undefined]) {
      assert.deepStrictEqual(
        resolveGitHubRepository({ remotes, resolved: "", hostHint, defaultHost: "github.com" }),
        expected,
      );
    }
  });
});

describe("parseGitHubRepositorySelector", () => {
  it("reads host/owner/name only when the host is a plain hostname", () => {
    assert.deepStrictEqual(parseGitHubRepositorySelector("GHE.corp:8443/acme/web", "github.com"), {
      host: "ghe.corp:8443",
      owner: "acme",
      name: "web",
    });
    for (const selector of [
      "evil.com#.ghe.com/acme/web",
      "evil.com?.ghe.com/acme/web",
      "token@evil.com/acme/web",
      "evil.com\\.ghe.com/acme/web",
      "-evil.com/acme/web",
    ]) {
      assert.strictEqual(parseGitHubRepositorySelector(selector, "github.com"), null, selector);
    }
  });
});
