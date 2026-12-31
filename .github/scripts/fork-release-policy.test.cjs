const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const test = require("node:test");

const {
  MAIN_CI_EQUIVALENCE_CONTRACT,
  assertForkReleaseSigningConfiguration,
  evaluateMainCiRunEquivalence,
  planForkRelease,
  readForkReleaseHistory,
  resolveReleaseQualityDecision,
} = require("./fork-release-policy.cjs");

const now = Date.parse("2026-11-25T12:00:00Z");
const candidate = "a".repeat(40);
const promoted = "b".repeat(40);
const repo = { owner: "YmSaki", repo: "t3codeJP" };

function release(
  tagName,
  { hoursAgo = 8, isDraft = false, isPrerelease = tagName.includes("-") } = {},
) {
  return {
    tagName,
    isDraft,
    isPrerelease,
    publishedAt: isDraft ? null : new Date(now - hoursAgo * 3_600_000).toISOString(),
  };
}

function fixture({
  pages = [[]],
  context: overrides,
  compare = {},
  commits = [candidate],
  pullPages = [[{ merged_at: "2026-11-25T09:00:00Z", merge_commit_sha: candidate }]],
  ...options
} = {}) {
  const reads = [];
  const context = {
    eventName: "workflow_dispatch",
    ref: "refs/heads/main",
    repo,
    payload: { repository: { default_branch: "main" } },
    sha: candidate,
    runId: 100,
    runNumber: 23,
    ...overrides,
  };
  const github = {
    async graphql(_query, { owner, repo: name, cursor }) {
      assert.deepEqual({ owner, repo: name }, repo);
      reads.push(["releases", cursor]);
      const index = Number(cursor ?? "0");
      const hasNextPage = index + 1 < pages.length;
      return {
        repository: {
          releases: {
            nodes: pages[index],
            pageInfo: { hasNextPage, endCursor: hasNextPage ? String(index + 1) : null },
          },
        },
      };
    },
    paginate: {
      async *iterator(endpoint, params) {
        assert.equal(endpoint, github.rest.pulls.list);
        assert.deepEqual(params, {
          ...repo,
          base: "main",
          state: "closed",
          sort: "updated",
          direction: "desc",
          per_page: 100,
        });
        for (const data of pullPages) yield { data };
      },
    },
    rest: {
      pulls: { list() {} },
      actions: {
        async getWorkflowRun({ owner, repo: name, run_id }) {
          assert.deepEqual({ owner, repo: name }, repo);
          assert.equal(run_id, 100);
          reads.push(["run", run_id]);
          return { data: { created_at: "2026-11-24T23:55:00Z" } };
        },
      },
      repos: {
        async compareCommitsWithBasehead({ owner, repo: name, basehead, page = 1, per_page }) {
          assert.deepEqual({ owner, repo: name }, repo);
          reads.push(["compare", basehead]);
          const start = (page - 1) * per_page;
          return {
            data: {
              status: compare[basehead] ?? "ahead",
              total_commits: commits.length,
              commits: commits.slice(start, start + per_page).map((sha) => ({ sha })),
            },
          };
        },
        async getCommit({ owner, repo: name, ref }) {
          assert.deepEqual({ owner, repo: name }, repo);
          reads.push(["commit", ref]);
          return { data: { sha: promoted } };
        },
      },
    },
  };
  return {
    github,
    reads,
    run: () => planForkRelease({ github, context, ...options }),
  };
}

test("starts Nightly on the fork's 1.0.0 line and stamps the original run date", async () => {
  const { run } = fixture({
    dispatchChannel: "nightly",
    publishEnabled: true,
    pages: [[release("v0.1.9")]],
  });
  const plan = await run();
  assert.equal(plan.version, "1.0.0-nightly.20261124.23");
  assert.equal(plan.tag, "v1.0.0-nightly.20261124.23");
  assert.equal(plan.name, "T3CodeJP Nightly 1.0.0-nightly.20261124.23 (aaaaaaaaaaaa)");
  assert.equal(plan.hasUpdateFeed, true);
  assert.equal(plan.isPrerelease, true);
  assert.equal(plan.makeLatest, false);
  assert.equal(plan.publish, true);
  assert.deepEqual(plan.signingPlatforms, ["mac", "win"]);
});

test("uses the highest published fork Stable core across pages and ignores drafts and prereleases", async () => {
  const { run } = fixture({
    dispatchChannel: "nightly",
    pages: [
      [
        release("v1.2.9"),
        release("v99.0.0", { isDraft: true }),
        release("v88.0.0", { isPrerelease: true }),
      ],
      [release("v1.2.10"), release("v70.0.0-preview.20261125.101")],
    ],
  });
  assert.equal((await run()).version, "1.2.11-nightly.20261124.23");
});

test("plans a branch Preview as an unsigned draft with no update feed", async () => {
  const { run, reads } = fixture({ publishEnabled: true, context: { ref: "refs/heads/feature" } });
  const plan = await run();
  assert.equal(plan.version, "1.0.0-preview.20261124.23");
  assert.equal(plan.ref, candidate);
  assert.equal(plan.draft, true);
  assert.equal(plan.isPrerelease, true);
  assert.equal(plan.hasUpdateFeed, false);
  assert.equal(plan.makeLatest, false);
  assert.equal(plan.publish, true);
  assert.deepEqual(plan.signingPlatforms, []);
  assert.equal(plan.macUpdateFeed, false);
  assert.equal(
    reads.some(([kind]) => kind === "compare"),
    false,
  );
});

test("Nightly stays unsigned and artifact-only when publication is disabled", async () => {
  const { run } = fixture({ dispatchChannel: "nightly" });
  const plan = await run();
  assert.equal(plan.shouldBuild, true);
  assert.equal(plan.publish, false);
  assert.deepEqual(plan.signingPlatforms, []);
});

test("CLI-only publication keeps desktop feeds and signing validation separate", async () => {
  const plan = await fixture({
    distribution: "cli",
    dispatchChannel: "stable",
    publishEnabled: true,
  }).run();
  assert.equal(plan.distribution, "cli");
  assert.equal(plan.publish, true);
  assert.deepEqual(plan.signingPlatforms, []);
  assert.equal(plan.hasUpdateFeed, false);
  assert.equal(plan.macUpdateFeed, false);
  assert.equal(plan.makeLatest, false);
  assert.match(plan.name, /^T3CodeJP CLI /);
  assert.equal(plan.ref, candidate);
  assert.equal(plan.version, "1.0.0");
  for (const options of [
    { distribution: "unknown" },
    { distribution: "cli", context: { eventName: "schedule" } },
    { distribution: "cli", dispatchChannel: "nightly", validateSigning: true },
    { distribution: "cli", dispatchChannel: "nightly" },
    { distribution: "cli", dispatchChannel: "stable", context: { ref: "refs/heads/feature" } },
  ]) {
    const { run, reads } = fixture(options);
    await assert.rejects(run, /distribution|CLI-only|must be dispatched from main/);
    assert.deepEqual(reads, []);
  }
  assert.equal(
    (await fixture({ distribution: "cli", dispatchChannel: "stable" }).run()).publish,
    false,
  );
});

test("each distribution selects its desktop and CLI build targets", async () => {
  const validation = requireShared("yaml").parse(
    fs.readFileSync(path.resolve(__dirname, "../workflows/fork-cli-validation.yml"), "utf8"),
  );
  const macArm = validation.jobs.cli.strategy.matrix.include.find(
    ({ platform, arch }) => platform === "mac" && arch === "arm64",
  );
  const targets = (plan) => ({
    desktop: plan.desktopTargets.map(({ platform, arch }) => platform + "-" + arch),
    cli: plan.cliTargets.map(({ platform, arch }) => platform + "-" + arch),
    manifests: plan.manifestPlatforms,
  });
  for (const [distribution, expected] of [
    [
      "all",
      {
        desktop: ["mac-arm64", "mac-x64", "linux-x64", "linux-arm64", "win-x64", "win-arm64"],
        cli: [],
        manifests: "all",
      },
    ],
    [
      "windows",
      { desktop: ["win-x64", "win-arm64"], cli: ["linux-x64", "linux-arm64"], manifests: "win" },
    ],
    [
      "windows-mac-arm64",
      {
        desktop: ["mac-arm64", "win-x64", "win-arm64"],
        cli: ["linux-x64", "linux-arm64"],
        manifests: "win",
      },
    ],
    [
      "cli",
      {
        desktop: [],
        cli: ["mac-arm64", "linux-x64", "linux-arm64", "win-x64", "win-arm64"],
        manifests: "win",
      },
    ],
  ]) {
    const plan = await fixture({ distribution }).run();
    assert.deepEqual(targets(plan), expected, distribution);
    for (const target of [...plan.desktopTargets, ...plan.cliTargets]) {
      if (target.platform === "mac" && target.arch === "arm64") {
        assert.equal(target.runner, macArm.runner, distribution);
      }
    }
  }
});

test("a Windows-only release is a desktop release on every trigger", async () => {
  const pages = [[release("v1.2.11-nightly.20261125.15", { hoursAgo: 8 })]];
  for (const [options, channel] of [
    [{ context: { eventName: "schedule" } }, "nightly"],
    [{ context: { eventName: "push", ref: "refs/tags/v1.3.0" } }, "stable"],
    [{ dispatchChannel: "stable" }, "stable"],
    [{ dispatchChannel: "nightly" }, "nightly"],
    [{ dispatchChannel: "preview" }, "preview"],
  ]) {
    // An unsigned macOS setting does not affect a release that ships no macOS app.
    for (const [signingMode, signingPlatforms] of [
      [undefined, channel !== "preview" ? ["win"] : []],
      ["mac:unsigned", channel !== "preview" ? ["win"] : []],
      ["unsigned", []],
    ]) {
      const plan = await fixture({
        ...options,
        distribution: "windows",
        publishEnabled: true,
        signingMode,
        pages,
      }).run();
      const label = `${channel} ${signingMode}`;
      assert.equal(plan.distribution, "windows", label);
      assert.equal(plan.channel, channel, label);
      assert.equal(plan.makeLatest, channel === "stable", label);
      assert.equal(plan.hasUpdateFeed, channel !== "preview", label);
      assert.deepEqual(plan.signingPlatforms, signingPlatforms, label);
      assert.equal(plan.macUpdateFeed, false, label);
      assert.doesNotMatch(plan.name, /CLI/, label);
    }
  }
  const promotion = await fixture({ distribution: "windows", dispatchChannel: "stable", pages });
  assert.equal((await promotion.run()).ref, promoted);
  for (const signingMode of [undefined, "mac:unsigned"]) {
    const validation = await fixture({
      distribution: "windows",
      dispatchChannel: "nightly",
      validateSigning: true,
      signingMode,
    }).run();
    assert.deepEqual(validation.signingPlatforms, ["win"], signingMode);
    assert.equal(validation.publish, false);
  }
  for (const distribution of ["Windows", "win", "desktop", ""]) {
    const { run, reads } = fixture({ distribution });
    await assert.rejects(run, /^Error: Invalid release distribution\.$/);
    assert.deepEqual(reads, []);
  }
});

test("manual signing validation requires signing and creates only Actions artifacts", async () => {
  for (const publishEnabled of [false, true]) {
    const { run } = fixture({
      dispatchChannel: "nightly",
      validateSigning: true,
      publishEnabled,
    });
    const plan = await run();
    assert.equal(plan.shouldBuild, true);
    assert.equal(plan.publish, false);
    assert.deepEqual(plan.signingPlatforms, ["mac", "win"]);
    assert.equal(plan.hasUpdateFeed, true);
  }
});

test("signing validation rejects Preview and branch Nightly before reading releases", async () => {
  for (const dispatchChannel of ["preview", "nightly"]) {
    const { run, reads } = fixture({
      dispatchChannel,
      validateSigning: true,
      context: { ref: "refs/heads/feature" },
    });
    await assert.rejects(
      run,
      /signing validation requires a manual Nightly|must be dispatched from main/i,
    );
    assert.deepEqual(reads, []);
  }
});

test("only an explicit unsigned signing mode publishes a desktop platform without signing", async () => {
  const pages = [[release("v1.2.11-nightly.20261125.15", { hoursAgo: 2 })]];
  const signedTargets = (plan) =>
    plan.desktopTargets
      .filter((target) => target.require_signing)
      .map(({ platform, arch }) => platform + "-" + arch);
  for (const dispatchChannel of ["nightly", "stable"]) {
    for (const [signingMode, distribution, expected] of [
      [undefined, "all", ["mac-arm64", "mac-x64", "win-x64", "win-arm64"]],
      ["", "all", ["mac-arm64", "mac-x64", "win-x64", "win-arm64"]],
      [" required ", "all", ["mac-arm64", "mac-x64", "win-x64", "win-arm64"]],
      ["unsigned", "all", []],
      ["mac:unsigned", "windows-mac-arm64", ["win-x64", "win-arm64"]],
      [" win:unsigned , mac:required ", "windows-mac-arm64", ["mac-arm64"]],
      ["win:required", "all", ["mac-arm64", "mac-x64", "win-x64", "win-arm64"]],
      ["mac:unsigned,win:unsigned", "all", []],
    ]) {
      const plan = await fixture({
        dispatchChannel,
        publishEnabled: true,
        signingMode,
        distribution,
        pages,
      }).run();
      const label = `${dispatchChannel} ${signingMode} ${distribution}`;
      assert.equal(plan.publish, true);
      assert.equal(plan.draft, false);
      assert.equal(plan.hasUpdateFeed, true);
      // A macOS update feed needs its Ed25519 key whether or not the app itself is signed.
      assert.equal(plan.macUpdateFeed, true, label);
      assert.deepEqual(signedTargets(plan), expected, label);
      assert.deepEqual(
        plan.signingPlatforms,
        [...new Set(expected.map((target) => target.split("-")[0]))],
        label,
      );
    }
  }
  for (const options of [
    { publishEnabled: true },
    { dispatchChannel: "nightly" },
    { distribution: "cli", dispatchChannel: "stable", publishEnabled: true },
  ]) {
    const plan = await fixture({ ...options, signingMode: "unsigned" }).run();
    assert.deepEqual(plan.signingPlatforms, []);
  }
  const modeError =
    /^Error: T3CODEJP_RELEASE_SIGNING_MODE must be required, unsigned, or a comma-separated list of mac:<mode> and win:<mode>\.$/;
  for (const [options, message] of [
    [{ signingMode: "Unsigned" }, modeError],
    [{ signingMode: "none", dispatchChannel: "nightly" }, modeError],
    [{ signingMode: "mac:Unsigned" }, modeError],
    [{ signingMode: "linux:unsigned" }, modeError],
    [{ signingMode: "mac:unsigned,mac:required" }, modeError],
    [{ signingMode: "mac:unsigned," }, modeError],
    [{ signingMode: "mac" }, modeError],
    [{ signingMode: ":unsigned" }, modeError],
    [{ signingMode: "mac:unsigned:win" }, modeError],
    [
      { signingMode: "unsigned", dispatchChannel: "nightly", validateSigning: true },
      /Signing validation requires T3CODEJP_RELEASE_SIGNING_MODE to be required for mac, win\.$/,
    ],
    [
      {
        signingMode: "mac:unsigned",
        distribution: "windows-mac-arm64",
        dispatchChannel: "nightly",
        validateSigning: true,
      },
      /Signing validation requires T3CODEJP_RELEASE_SIGNING_MODE to be required for mac\.$/,
    ],
  ]) {
    const { run, reads } = fixture({ publishEnabled: true, ...options });
    await assert.rejects(run, message);
    assert.deepEqual(reads, []);
  }
});

test("the production signing gate rejects incomplete Apple and Azure configuration", () => {
  const config = Object.fromEntries(
    [
      "CSC_LINK",
      "CSC_KEY_PASSWORD",
      "APPLE_API_KEY",
      "APPLE_API_KEY_ID",
      "APPLE_API_ISSUER",
      "APPLE_TEAM_ID",
      "AZURE_TENANT_ID",
      "AZURE_CLIENT_ID",
      "AZURE_CLIENT_SECRET",
      "AZURE_TRUSTED_SIGNING_ENDPOINT",
      "AZURE_TRUSTED_SIGNING_ACCOUNT_NAME",
      "AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME",
      "AZURE_TRUSTED_SIGNING_PUBLISHER_NAME",
    ].map((key) => [key, "fixture-value"]),
  );
  const gate = (env, platforms, macUpdateFeed = false) =>
    assertForkReleaseSigningConfiguration(env, { platforms, macUpdateFeed });
  const both = ["mac", "win"];
  assert.doesNotThrow(() => gate(config, both));
  for (const passkeys of [
    { T3CODE_CLERK_PUBLISHABLE_KEY: "fork-publishable-key" },
    { CLERK_PASSKEY_RP_DOMAINS: "clerk.fork.example.test" },
  ]) {
    assert.throws(() => gate({ ...config, ...passkeys }, both), {
      message: /missing fork release signing configuration: MACOS_PROVISIONING_PROFILE/i,
    });
    assert.doesNotThrow(() =>
      gate({ ...config, ...passkeys, MACOS_PROVISIONING_PROFILE: "fixture-value" }, both),
    );
  }
  assert.throws(() => gate({}, both), {
    message: `Missing fork release signing configuration: ${Object.keys(config).join(", ")}.`,
  });

  for (const key of Object.keys(config)) {
    assert.throws(() => gate({ ...config, [key]: " " }, both), {
      message: new RegExp(`^.+: ${key}\\.$`),
    });
  }

  // Only the platforms the plan signs need credentials; Clerk passkeys matter only for macOS.
  const azure = Object.fromEntries(
    Object.entries(config).filter(([key]) => key.startsWith("AZURE_")),
  );
  assert.doesNotThrow(() =>
    gate({ ...azure, T3CODE_CLERK_PUBLISHABLE_KEY: "fork-publishable-key" }, ["win"]),
  );
  assert.throws(() => gate({}, ["win"]), {
    message: `Missing fork release signing configuration: ${Object.keys(azure).join(", ")}.`,
  });
  assert.throws(() => gate(azure, ["mac"]), {
    message:
      /: CSC_LINK, CSC_KEY_PASSWORD, APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER, APPLE_TEAM_ID\.$/,
  });

  // An unsigned macOS app still ships an update feed signed with the Ed25519 key.
  const updateKey = { T3CODEJP_MAC_UPDATE_SIGNING_KEY: "fixture-value" };
  for (const [env, platforms] of [
    [azure, ["win"]],
    [{}, []],
    [config, both],
  ]) {
    for (const blank of [{}, { T3CODEJP_MAC_UPDATE_SIGNING_KEY: " " }]) {
      assert.throws(() => gate({ ...env, ...blank }, platforms, true), {
        message: /: T3CODEJP_MAC_UPDATE_SIGNING_KEY\.$/,
      });
    }
    assert.doesNotThrow(() => gate({ ...env, ...updateKey }, platforms, true));
  }
  assert.throws(() => gate({}, ["win"], true), {
    message: `Missing fork release signing configuration: ${[...Object.keys(azure), "T3CODEJP_MAC_UPDATE_SIGNING_KEY"].join(", ")}.`,
  });

  // The gate never passes by checking nothing.
  for (const [platforms, macUpdateFeed] of [
    [undefined, false],
    [[], false],
    [[""], true],
    [["linux"], true],
    [["win", "Windows"], false],
  ]) {
    assert.throws(() => gate({ ...config, ...updateKey }, platforms, macUpdateFeed), {
      message: "Fork release signing requires mac, win, or the macOS update feed.",
    });
  }
  assert.throws(() => assertForkReleaseSigningConfiguration(config), {
    message: "Fork release signing requires mac, win, or the macOS update feed.",
  });
});

test("rejects foreign repositories before inspecting release history", async () => {
  const { run, reads } = fixture({ context: { repo: { owner: "pingdotgg", repo: "t3code" } } });
  await assert.rejects(run, /only runs in YmSaki\/t3codeJP\./);
  assert.deepEqual(reads, []);
});

test("the Nightly pointer follows version order across pages even when an older run publishes last", async () => {
  const latest = "v1.2.10-nightly.20261227.113";
  const late = "v1.2.10-nightly.20261227.112";
  const { github } = fixture({
    pages: [
      [
        release(late, { hoursAgo: 1 }),
        release("v1.2.10-nightly.20261227.99"),
        release("v1.2.10-nightly.20261226.999"),
        release("v1.2.9-nightly.20261228.999"),
      ],
      [release(latest, { hoursAgo: 2 })],
    ],
  });
  for (const tag of [late, latest]) {
    assert.equal((await readForkReleaseHistory(github, repo, tag)).latestNightly.tag, latest);
  }
});

test("the Nightly pointer requires the candidate itself to be a published fork Nightly", async () => {
  const tag = "v1.2.10-nightly.20261227.113";
  for (const releases of [
    [],
    [release(tag, { isDraft: true })],
    [release(tag, { isPrerelease: false })],
    [{ ...release(tag), publishedAt: null }],
    [{ ...release(tag), publishedAt: "invalid" }],
  ]) {
    const { github } = fixture({ pages: [[release("v1.2.10-nightly.20261227.112"), ...releases]] });
    await assert.rejects(
      readForkReleaseHistory(github, repo, tag),
      /Published Nightly .* was not returned/,
    );
  }
});

test("Stable dispatch promotes the latest published eligible Nightly commit on main", async () => {
  const tag = "v1.2.11-nightly.20261125.15";
  const { run, reads } = fixture({
    dispatchChannel: "stable",
    publishEnabled: true,
    pages: [
      [
        release("v1.2.10"),
        release("v1.2.11-nightly.20261125.14", { hoursAgo: 1 }),
        release("v0.9.0-nightly.20261125.999", { hoursAgo: 1 }),
        release("v5.0.0-preview.20261125.9", { hoursAgo: 1 }),
      ],
      [release(tag, { hoursAgo: 2 }), release("v1.2.11-nightly.20261125.999", { isDraft: true })],
    ],
  });
  const plan = await run();
  assert.equal(plan.ref, promoted);
  assert.equal(plan.tag, "v1.2.11");
  assert.equal(plan.name, "T3CodeJP v1.2.11");
  assert.equal(plan.makeLatest, true);
  assert.equal(plan.publish, true);
  assert.deepEqual(plan.signingPlatforms, ["mac", "win"]);
  assert.deepEqual(
    reads.filter(([kind]) => kind === "commit"),
    [["commit", tag]],
  );
  assert.ok(reads.some(([kind, ref]) => kind === "compare" && ref === `${promoted}...main`));
});

test("a Preview or draft Nightly cannot be promoted even with a Stable version override", async () => {
  const { run } = fixture({
    dispatchChannel: "stable",
    dispatchVersion: "1.0.0",
    pages: [
      [
        release("v1.0.0-preview.20261124.11"),
        release("v1.0.0-nightly.20261124.10", { isDraft: true }),
      ],
    ],
  });
  await assert.rejects(run, /No published fork Nightly/);
});

test("promotes the Nightly commit when an explicit Stable core is requested", async () => {
  const { run } = fixture({
    dispatchChannel: "stable",
    dispatchVersion: "v1.1.0",
    pages: [[release("v1.0.0"), release("v1.0.1-nightly.20261124.10")]],
  });
  const plan = await run();
  assert.equal(plan.tag, "v1.1.0");
  assert.equal(plan.ref, promoted);
});

test("publishing tracks reject feature-branch dispatches before reading releases", async () => {
  for (const dispatchChannel of ["stable", "nightly"]) {
    const { run, reads } = fixture({ dispatchChannel, context: { ref: "refs/heads/feature" } });
    await assert.rejects(run, /must be dispatched from main/);
    assert.deepEqual(reads, []);
  }
});

test("a Stable tag can bootstrap the fork at 1.0.0 and must be on main", async () => {
  const context = { eventName: "push", ref: "refs/tags/v1.0.0" };
  const { run } = fixture({ context });
  assert.equal((await run()).ref, candidate);
  assert.equal((await run()).tag, "v1.0.0");
  await assert.rejects(
    fixture({ context, compare: { [`${candidate}...main`]: "diverged" } }).run,
    /not contained in main/,
  );
  await assert.rejects(
    fixture({ context: { ...context, ref: "refs/tags/v0.1.9" } }).run,
    /1\.0\.0 or newer/,
  );
  await assert.rejects(
    fixture({ context, pages: [[release("v1.1.0")]] }).run,
    /newer than published Stable/,
  );
  await assert.rejects(
    fixture({ context: { ...context, ref: "refs/tags/v1.0.0-preview.20261124.10" } }).run,
    /plain Stable tag/,
  );
});

test("a scheduled slot builds unpublished main merges, including a merge before a direct push", async () => {
  const tag = "v1.0.0-nightly.20261125.14";
  const context = { eventName: "schedule" };
  const pages = [[release("v1.0.0-nightly.20261125.13", { hoursAgo: 1 }), release(tag)]];
  const merge = { merged_at: "2026-11-25T11:30:00Z", merge_commit_sha: promoted };
  const commits = Array.from({ length: 100 }, (_, i) => i.toString(16).padStart(40, "0"));
  commits.push(promoted, candidate);
  const pullPages = [[{ ...merge, merged_at: null, merge_commit_sha: candidate }], [merge]];
  const options = { context, pages, commits, pullPages };
  const plan = await fixture(options).run();
  assert.equal(plan.shouldBuild, true);
  assert.equal(plan.ref, candidate);

  for (const status of ["identical", "behind", "diverged"]) {
    const compare = { [`${tag}...${candidate}`]: status };
    assert.equal((await fixture({ ...options, compare }).run()).shouldBuild, false, status);
  }

  // The closed PR points at the new tip, but the only actual merge was already shipped.
  assert.equal((await fixture({ ...options, commits: [candidate] }).run()).shouldBuild, false);
});

test("the first scheduled Nightly requires a main merge reachable from the scheduled SHA", async () => {
  const context = { eventName: "schedule" };
  const pages = [[release("v1.0.0-nightly.20261125.14", { isDraft: true })]];
  const options = { context, pages };
  assert.equal((await fixture({ ...options, pullPages: [[]] }).run()).shouldBuild, false);
  const pullPages = [[{ merged_at: "2026-11-25T11:30:00Z", merge_commit_sha: promoted }]];
  for (const [status, expected] of [
    ["ahead", true],
    ["identical", true],
    ["behind", false],
    ["diverged", false],
  ]) {
    const compare = { [`${promoted}...${candidate}`]: status };
    assert.equal((await fixture({ ...options, pullPages, compare }).run()).shouldBuild, expected);
  }
});

test("pausing Nightly skips only automatic runs", async () => {
  const paused = fixture({ context: { eventName: "schedule" }, pauseNightly: true });
  assert.equal((await paused.run()).shouldBuild, false);
  assert.deepEqual(paused.reads, []);
  assert.equal(
    (await fixture({ dispatchChannel: "nightly", pauseNightly: true }).run()).shouldBuild,
    true,
  );
});

const requireShared = require("node:module").createRequire(
  path.resolve(__dirname, "../../packages/shared/package.json"),
);
const ciWorkflow = fs.readFileSync(path.resolve(__dirname, "../workflows/ci.yml"), "utf8");
const ciJobs = Object.values(requireShared("yaml").parse(ciWorkflow).jobs).flatMap(
  ({ name, strategy }) => {
    const shards = strategy?.matrix?.shard;
    const names = shards
      ? shards.map((shard) => name.replace("${{ matrix.shard }}", String(shard)))
      : [name];
    return names.map((name) => ({
      name,
      status: "completed",
      conclusion: name === "Mobile Native Static Analysis" ? "skipped" : "success",
    }));
  },
);

test("resolveReleaseQualityDecision skips quality on Nightly/Stable only when main CI equivalence contract passes", async () => {
  const calls = [];
  const github = {
    rest: {
      actions: {
        listWorkflowRuns: async (params) => {
          calls.push(["runs", params]);
          return {
            data: {
              workflow_runs: [
                {
                  id: 901,
                  head_sha: candidate,
                  event: "pull_request",
                  head_branch: "main",
                  status: "completed",
                  conclusion: "success",
                },
                {
                  id: 902,
                  head_sha: candidate,
                  event: "push",
                  head_branch: "feature",
                  status: "completed",
                  conclusion: "success",
                },
                {
                  id: 903,
                  head_sha: candidate,
                  event: "push",
                  head_branch: "main",
                  status: "completed",
                  conclusion: "success",
                },
              ],
            },
          };
        },
        listJobsForWorkflowRun: async (params) => {
          calls.push(["jobs", params]);
          const page = params.page ?? 1;
          const start = (page - 1) * 6;
          return {
            data: {
              total_count: ciJobs.length,
              jobs: ciJobs.slice(start, start + 6),
            },
          };
        },
      },
    },
  };
  const context = { repo, payload: { repository: { default_branch: "main" } } };

  const nightly = await resolveReleaseQualityDecision({
    github,
    context,
    channel: "nightly",
    sha: candidate,
  });
  assert.equal(nightly.runQuality, false);
  assert.equal(nightly.verifiedRunId, 903);
  assert.equal(calls[0][1].workflow_id, "ci.yml");
  assert.ok(calls.filter(([kind]) => kind === "jobs").length >= 2, "must paginate jobs cleanly");

  const stable = await resolveReleaseQualityDecision({
    github,
    context,
    channel: "stable",
    sha: candidate,
  });
  assert.equal(stable.runQuality, false);
  assert.equal(stable.verifiedRunId, 903);
});

test("resolveReleaseQualityDecision enforces quality for preview, forceQuality, missing/skipped jobs, or API failures", async () => {
  let called = false;
  const untouchedGithub = {
    rest: {
      actions: {
        listWorkflowRuns: async () => {
          called = true;
          return { data: { workflow_runs: [] } };
        },
        listJobsForWorkflowRun: async () => ({ data: { jobs: [] } }),
      },
    },
  };
  const context = { repo, payload: { repository: { default_branch: "main" } } };

  const forced = await resolveReleaseQualityDecision({
    github: untouchedGithub,
    context,
    channel: "nightly",
    sha: candidate,
    forceQuality: true,
  });
  assert.equal(forced.runQuality, true);
  assert.equal(called, false);

  const preview = await resolveReleaseQualityDecision({
    github: untouchedGithub,
    context,
    channel: "preview",
    sha: candidate,
  });
  assert.equal(preview.runQuality, true);
  assert.equal(called, false);

  const withJobs = (jobs, totalCount = jobs.length) => ({
    rest: {
      actions: {
        listWorkflowRuns: async () => ({
          data: {
            workflow_runs: [
              {
                id: 904,
                head_sha: candidate,
                event: "push",
                head_branch: "main",
                status: "completed",
                conclusion: "success",
              },
            ],
          },
        }),
        listJobsForWorkflowRun: async () => ({
          data: { total_count: totalCount, jobs },
        }),
      },
    },
  });

  // Even if `Check` succeeded, partial/skipped/truncated runs must fail closed and run full quality.
  const partialCases = [
    ciJobs.filter(({ name }) => name !== "Test 2" && !name.startsWith("Test Mobile ")),
    ...ciJobs
      .filter((job) => job.conclusion === "success")
      .map((missing) => ciJobs.filter((job) => job !== missing)),
    [{ name: "Check", status: "completed", conclusion: "success" }],
    ciJobs.map((j) => (j.name === "Build and Typecheck" ? { ...j, conclusion: "skipped" } : j)),
    ciJobs.map((j) => (j.name === "Test Web Browser 2" ? { ...j, conclusion: "skipped" } : j)),
    ciJobs.map((j) => (j.name === "Rust" ? { ...j, conclusion: "skipped" } : j)),
  ];
  for (const jobs of partialCases) {
    const res = await resolveReleaseQualityDecision({
      github: withJobs(jobs),
      context,
      channel: "stable",
      sha: candidate,
    });
    assert.equal(res.runQuality, true, `Expected runQuality=true for incomplete CI jobs`);
    assert.equal(res.verifiedRunId, null);
  }

  // Truncated total_count must fail closed.
  const truncated = await resolveReleaseQualityDecision({
    github: withJobs(ciJobs, 999),
    context,
    channel: "nightly",
    sha: candidate,
  });
  assert.equal(truncated.runQuality, true);

  const apiError = await resolveReleaseQualityDecision({
    github: {
      rest: {
        actions: {
          listWorkflowRuns: async () => {
            throw new Error("rate limit");
          },
          listJobsForWorkflowRun: async () => ({ data: { jobs: [] } }),
        },
      },
    },
    context,
    channel: "nightly",
    sha: candidate,
  });
  assert.equal(apiError.runQuality, true);
  assert.match(apiError.reason, /rate limit/);
});

test("MAIN_CI_EQUIVALENCE_CONTRACT aligns with real .github/workflows/ci.yml checks and jobs", () => {
  assert.equal(MAIN_CI_EQUIVALENCE_CONTRACT.workflowId, "ci.yml");
  assert.ok(ciWorkflow.includes("name: Changes"));
  assert.ok(ciWorkflow.includes("name: Lint"));
  assert.ok(ciWorkflow.includes("vp exec effect-tsgo vp check"));
  assert.ok(ciWorkflow.includes("name: Build and Typecheck"));
  assert.ok(ciWorkflow.includes("vpr typecheck"));
  assert.ok(ciWorkflow.includes("verify-built-boot.ts"));
  assert.ok(ciWorkflow.includes("node --test .github/scripts/*.test.cjs"));
  assert.ok(ciWorkflow.includes("name: Test Web"));
  assert.ok(ciWorkflow.includes("@t3tools/web"));
  assert.ok(ciWorkflow.includes("name: Test Server"));
  assert.ok(ciWorkflow.includes("apps/server") || ciWorkflow.includes("--filter t3"));
  assert.ok(ciWorkflow.includes("name: Rust"));
  assert.ok(ciWorkflow.includes("name: Release Smoke"));
  assert.ok(ciWorkflow.includes("name: Check"));
  assert.deepEqual(
    [...MAIN_CI_EQUIVALENCE_CONTRACT.requiredJobs].sort(),
    ciJobs
      .filter((job) => job.conclusion === "success")
      .map((job) => job.name)
      .sort(),
  );
  assert.equal(evaluateMainCiRunEquivalence(ciJobs).equivalent, true);
});
