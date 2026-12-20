// @ts-check
// @effect-diagnostics globalDate:off - Runs in github-script before dependencies install.
const { assertCommitOnDefaultBranch, assertReleaseSource } = require("./check-nightly-release.cjs");
const { forkReleaseTargets } = require("./fork-release-targets.cjs");

/** @typedef {import("./release-inputs").ForkReleaseGitHub} ReleaseGitHub */
/** @typedef {import("./release-inputs").ReleaseContext} ReleaseContext */
/** @typedef {{ version: string, parts: [number, number, number] }} CoreVersion */
/** @typedef {{ tag: string, version: string, publishedAt: number }} PublishedNightly */

const FORK_REPOSITORY = "YmSaki/t3codeJP";
const INITIAL_STABLE_VERSION = "1.0.0";
const CORE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const NIGHTLY_TAG = /^v([^-]+)-nightly\.\d{8}\.[1-9]\d*$/;
// The signing service each signable desktop platform uses, keyed by platform. A release
// needs only the credentials of the platforms its plan signs; Linux is never signed.
/** @type {Record<string, string[]>} */
const REQUIRED_SIGNING_CONFIGURATION = {
  mac: [
    "CSC_LINK",
    "CSC_KEY_PASSWORD",
    "APPLE_API_KEY",
    "APPLE_API_KEY_ID",
    "APPLE_API_ISSUER",
    "APPLE_TEAM_ID",
  ],
  win: [
    "AZURE_TENANT_ID",
    "AZURE_CLIENT_ID",
    "AZURE_CLIENT_SECRET",
    "AZURE_TRUSTED_SIGNING_ENDPOINT",
    "AZURE_TRUSTED_SIGNING_ACCOUNT_NAME",
    "AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME",
    "AZURE_TRUSTED_SIGNING_PUBLISHER_NAME",
  ],
};
const RELEASES_QUERY = `
  query ($owner: String!, $repo: String!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      releases(first: 100, after: $cursor, orderBy: { field: CREATED_AT, direction: DESC }) {
        nodes { tagName isDraft isPrerelease publishedAt }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`;

/**
 * @param {string} eventName
 * @param {string} dispatchChannel
 */
function releaseChannel(eventName, dispatchChannel) {
  if (eventName === "schedule") return "nightly";
  if (eventName === "push") return "stable";
  if (
    eventName === "workflow_dispatch" &&
    ["preview", "stable", "nightly"].includes(dispatchChannel)
  ) {
    return dispatchChannel;
  }
  throw new Error("Unsupported fork release event or channel.");
}

const SIGNABLE_PLATFORMS = Object.keys(REQUIRED_SIGNING_CONFIGURATION);
const SIGNING_MODES = ["required", "unsigned"];

/**
 * `required` (or unset), `unsigned`, or `mac:<mode>,win:<mode>`; an unnamed platform stays required.
 * @param {string | undefined} value
 * @returns {Record<string, string>}
 */
function resolveSigningModes(value) {
  const normalized = (value ?? "").trim() || "required";
  if (SIGNING_MODES.includes(normalized)) {
    return Object.fromEntries(SIGNABLE_PLATFORMS.map((platform) => [platform, normalized]));
  }
  const modes = Object.fromEntries(SIGNABLE_PLATFORMS.map((platform) => [platform, "required"]));
  const named = new Set();
  for (const entry of normalized.split(",")) {
    const [platform = "", mode = "", ...rest] = entry.trim().split(":");
    if (
      rest.length > 0 ||
      !SIGNABLE_PLATFORMS.includes(platform) ||
      !SIGNING_MODES.includes(mode) ||
      named.has(platform)
    ) {
      throw new Error(
        "T3CODEJP_RELEASE_SIGNING_MODE must be required, unsigned, or a comma-separated list of mac:<mode> and win:<mode>.",
      );
    }
    named.add(platform);
    modes[platform] = mode;
  }
  return modes;
}

/**
 * @param {Readonly<Record<string, string | undefined>>} env
 * @param {{ platforms?: ReadonlyArray<string>, macUpdateFeed?: boolean }} [options]
 */
function assertForkReleaseSigningConfiguration(env, { platforms, macUpdateFeed = false } = {}) {
  if (
    !Array.isArray(platforms) ||
    (platforms.length === 0 && !macUpdateFeed) ||
    !platforms.every((platform) => SIGNABLE_PLATFORMS.includes(platform))
  ) {
    throw new Error("Fork release signing requires mac, win, or the macOS update feed.");
  }
  const missing = platforms
    .flatMap((platform) => REQUIRED_SIGNING_CONFIGURATION[platform] ?? [])
    .filter((name) => !env[name]?.trim());
  // scripts/sign-mac-update-manifests.ts signs every macOS update ZIP, signed app or not.
  if (macUpdateFeed && !env.T3CODEJP_MAC_UPDATE_SIGNING_KEY?.trim()) {
    missing.push("T3CODEJP_MAC_UPDATE_SIGNING_KEY");
  }
  if (
    platforms.includes("mac") &&
    (env.T3CODE_CLERK_PUBLISHABLE_KEY?.trim() || env.CLERK_PASSKEY_RP_DOMAINS?.trim()) &&
    !env.MACOS_PROVISIONING_PROFILE?.trim()
  ) {
    missing.push("MACOS_PROVISIONING_PROFILE");
  }
  if (missing.length > 0) {
    throw new Error(`Missing fork release signing configuration: ${missing.join(", ")}.`);
  }
}

/**
 * @param {string} version
 * @returns {CoreVersion | undefined}
 */
function coreVersion(version) {
  const match = CORE_VERSION.exec(version);
  if (!match) return undefined;
  /** @type {CoreVersion["parts"]} */
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  return parts.every(Number.isSafeInteger) ? { version, parts } : undefined;
}

/**
 * @param {CoreVersion} left
 * @param {CoreVersion} right
 */
function isNewerVersion(left, right) {
  const index = left.parts.findIndex((part, index) => part !== right.parts[index]);
  return index !== -1 && Number(left.parts[index]) > Number(right.parts[index]);
}

/** @param {string} version */
function requireStableVersion(version) {
  const parsed = coreVersion(version);
  if (!parsed) throw new Error("A fork release must use a plain Stable tag of the form vX.Y.Z.");
  if (parsed.parts[0] < 1) throw new Error("A fork Stable version must be 1.0.0 or newer.");
  return parsed;
}

/** @param {CoreVersion | undefined} latestStable */
function nextStableVersion(latestStable) {
  if (!latestStable) return INITIAL_STABLE_VERSION;
  const [major, minor, patch] = latestStable.parts;
  if (patch === Number.MAX_SAFE_INTEGER) {
    throw new Error("The next Stable version cannot be represented. Choose a new Stable version.");
  }
  return `${major}.${minor}.${patch + 1}`;
}

/**
 * @param {ReleaseGitHub} github
 * @param {ReleaseContext["repo"]} repositoryName
 */
async function readForkReleaseHistory(github, repositoryName) {
  /** @type {CoreVersion | undefined} */
  let latestStable;
  /** @type {PublishedNightly | undefined} */
  let latestNightly;
  /** @type {string | null} */
  let cursor = null;
  do {
    const { repository } = await github.graphql(RELEASES_QUERY, { ...repositoryName, cursor });
    const { nodes, pageInfo } = repository.releases;
    for (const release of nodes) {
      if (release.isDraft || !release.publishedAt) continue;
      const publishedAt = Date.parse(release.publishedAt);
      if (!Number.isFinite(publishedAt)) continue;

      if (release.isPrerelease) {
        const version = NIGHTLY_TAG.exec(release.tagName)?.[1];
        const core = version === undefined ? undefined : coreVersion(version);
        if (
          core &&
          core.parts[0] >= 1 &&
          (!latestNightly || publishedAt > latestNightly.publishedAt)
        ) {
          latestNightly = { tag: release.tagName, version: core.version, publishedAt };
        }
      } else if (release.tagName.startsWith("v")) {
        const core = coreVersion(release.tagName.slice(1));
        if (core && core.parts[0] >= 1 && (!latestStable || isNewerVersion(core, latestStable))) {
          latestStable = core;
        }
      }
    }
    cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (cursor);
  return { latestStable, latestNightly };
}

/**
 * @param {{ github: ReleaseGitHub, context: ReleaseContext, latestNightly: PublishedNightly | undefined }} options
 */
async function nightlySkipReason({ github, context, latestNightly }) {
  const { repo, sha } = context;
  const unpublished = new Set();
  if (latestNightly) {
    const basehead = `${latestNightly.tag}...${sha}`;
    for (let page = 1; ; page++) {
      const { data } = await github.rest.repos.compareCommitsWithBasehead({
        ...repo,
        basehead,
        per_page: 100,
        page,
      });
      if (data.status !== "ahead") {
        return `Candidate commit is ${data.status} relative to Nightly ${latestNightly.tag}.`;
      }
      for (const commit of data.commits) unpublished.add(commit.sha);
      if (unpublished.size === data.total_commits) break;
      if (data.commits.length === 0) {
        throw new Error(`Incomplete commit comparison for ${basehead}.`);
      }
    }
  }

  // Match the SHA GitHub records when the PR lands. Commit messages and parent
  // counts cannot distinguish a squash or rebase merge from an ordinary push.
  for await (const { data: pulls } of github.paginate.iterator(github.rest.pulls.list, {
    ...repo,
    base: "main",
    state: "closed",
    sort: "updated",
    direction: "desc",
    per_page: 100,
  })) {
    for (const pull of pulls) {
      if (!pull.merged_at || !pull.merge_commit_sha) continue;
      if (latestNightly) {
        if (unpublished.has(pull.merge_commit_sha)) return;
      } else {
        // Before the first Nightly, a merge still has to belong to this candidate.
        const { data } = await github.rest.repos.compareCommitsWithBasehead({
          ...repo,
          basehead: `${pull.merge_commit_sha}...${sha}`,
          per_page: 1,
        });
        if (data.status === "ahead" || data.status === "identical") return;
      }
    }
  }
  return "No unpublished PR merge into main at the candidate commit.";
}

/**
 * @param {{ github: ReleaseGitHub, context: ReleaseContext, channel: string, baseVersion: string }} options
 */
async function stampPrerelease({ github, context, channel, baseVersion }) {
  const { data } = await github.rest.actions.getWorkflowRun({
    ...context.repo,
    run_id: context.runId,
  });
  const started = new Date(data.created_at);
  if (
    !Number.isFinite(started.getTime()) ||
    !Number.isSafeInteger(context.runNumber) ||
    context.runNumber < 1
  ) {
    throw new Error("GitHub did not provide a valid release run date and number.");
  }
  const date = started.toISOString().slice(0, 10).replaceAll("-", "");
  return `${baseVersion}-${channel}.${date}.${context.runNumber}`;
}

/** @param {import("./release-inputs").ForkReleaseOptions} options */
async function planForkRelease({
  github,
  context,
  dispatchChannel = "preview",
  dispatchVersion = "",
  pauseNightly = false,
  publishEnabled = false,
  validateSigning = false,
  signingMode,
  distribution = "all",
}) {
  const slug = `${context.repo.owner}/${context.repo.repo}`;
  if (slug.toLowerCase() !== FORK_REPOSITORY.toLowerCase()) {
    throw new Error(`Fork release preflight only runs in ${FORK_REPOSITORY}.`);
  }

  const signingModes = resolveSigningModes(signingMode);
  const targets = forkReleaseTargets(distribution);
  const shippedSignablePlatforms = SIGNABLE_PLATFORMS.filter((platform) =>
    targets.desktop.some((target) => target.platform === platform),
  );
  const unsignedPlatforms = shippedSignablePlatforms.filter(
    (platform) => signingModes[platform] === "unsigned",
  );
  if (validateSigning && unsignedPlatforms.length > 0) {
    throw new Error(
      `Signing validation requires T3CODEJP_RELEASE_SIGNING_MODE to be required for ${unsignedPlatforms.join(", ")}.`,
    );
  }
  const cliOnly = distribution === "cli";
  if (cliOnly && (context.eventName !== "workflow_dispatch" || validateSigning)) {
    throw new Error(
      "CLI-only builds require a manual distribution run without signing validation.",
    );
  }

  const channel = releaseChannel(context.eventName, dispatchChannel);
  if (cliOnly && channel === "nightly") {
    throw new Error(
      "CLI-only Nightly publication would overlap the desktop Nightly feed; use Stable or Preview.",
    );
  }
  const scheduled = context.eventName === "schedule";
  if (validateSigning && (context.eventName !== "workflow_dispatch" || channel !== "nightly")) {
    throw new Error("Signing validation requires a manual Nightly run from main.");
  }
  if (scheduled && pauseNightly) {
    return {
      shouldBuild: /** @type {const} */ (false),
      channel,
      reason: "Scheduled Nightly is paused.",
    };
  }
  if (channel !== "preview" && context.payload.repository?.default_branch !== "main") {
    throw new Error("The fork default branch must be main for Stable and Nightly releases.");
  }
  const versionOverride = dispatchVersion.trim();
  if (versionOverride && (context.eventName !== "workflow_dispatch" || channel !== "stable")) {
    throw new Error("A version override is allowed only for a manual Stable promotion.");
  }
  const pushedTag = context.eventName === "push" && context.ref.startsWith("refs/tags/v");
  if (context.eventName === "push" && !pushedTag) {
    throw new Error("A fork release must use a plain Stable tag of the form vX.Y.Z.");
  }
  const requestedStable = pushedTag
    ? requireStableVersion(context.ref.slice("refs/tags/v".length))
    : versionOverride
      ? requireStableVersion(versionOverride.replace(/^v/, ""))
      : undefined;

  await assertReleaseSource({ github, context, releaseChannel: channel });
  const { latestStable, latestNightly } = await readForkReleaseHistory(github, context.repo);
  if (scheduled) {
    const reason = await nightlySkipReason({ github, context, latestNightly });
    if (reason) return { shouldBuild: /** @type {const} */ (false), channel, reason };
  }

  let ref = context.sha;
  let version;
  if (channel === "stable") {
    let target = requestedStable;
    if (!cliOnly && !pushedTag) {
      if (!latestNightly) throw new Error("No published fork Nightly is available to promote.");
      target ??= requireStableVersion(latestNightly.version);
      const { data } = await github.rest.repos.getCommit({
        ...context.repo,
        ref: latestNightly.tag,
      });
      ref = data.sha;
      await assertCommitOnDefaultBranch({ github, context, sha: ref });
    }
    // A pushed tag always names its version; only a CLI-only promotion reaches this default.
    target ??= requireStableVersion(nextStableVersion(latestStable));
    if (latestStable && !isNewerVersion(target, latestStable)) {
      throw new Error(
        `A fork Stable version must be newer than published Stable v${latestStable.version}.`,
      );
    }
    version = target.version;
  } else {
    version = await stampPrerelease({
      github,
      context,
      channel,
      baseVersion: nextStableVersion(latestStable),
    });
  }

  const tag = `v${version}`;
  const track = channel === "nightly" ? "Nightly" : "Preview";
  const draft = channel === "preview";
  const publish = publishEnabled && !validateSigning;
  // Per-architecture updater manifests merge only for a platform that ships both architectures.
  const shipsBothArchitectures = (/** @type {string} */ platform) =>
    ["arm64", "x64"].every((arch) =>
      targets.desktop.some((target) => target.platform === platform && target.arch === arch),
    );
  const mergeMac = shipsBothArchitectures("mac");
  const mergeWin = shipsBothArchitectures("win");
  const hasUpdateFeed = channel !== "preview" && !cliOnly;
  const signsPublishedRelease = publish && !draft && !cliOnly;
  const signingPlatforms = shippedSignablePlatforms.filter(
    (platform) =>
      validateSigning || (signsPublishedRelease && signingModes[platform] === "required"),
  );
  return {
    shouldBuild: /** @type {const} */ (true),
    distribution,
    channel,
    ref,
    version,
    tag,
    name:
      channel === "stable"
        ? `T3CodeJP ${cliOnly ? "CLI " : ""}${tag}`
        : `T3CodeJP ${cliOnly ? "CLI " : ""}${track} ${version} (${ref.slice(0, 12)})`,
    draft,
    publish,
    signingPlatforms,
    isPrerelease: channel !== "stable",
    makeLatest: channel === "stable" && !cliOnly,
    hasUpdateFeed,
    macUpdateFeed: hasUpdateFeed && targets.desktop.some(({ platform }) => platform === "mac"),
    manifestPlatforms: mergeMac && mergeWin ? "all" : mergeMac ? "mac" : "win",
    // A desktop job also builds its CLI archive; CLI jobs build the archives no desktop job covers.
    desktopTargets: targets.desktop.map((target) => ({
      label: target.desktop.label,
      runner: target.desktop.runner,
      ...(target.desktop.verify_runner ? { verify_runner: target.desktop.verify_runner } : {}),
      platform: target.platform,
      target: target.desktop.target,
      arch: target.arch,
      rust_target: target.rust_target,
      resource_key: target.resource_key,
      cli_archive: targets.cli.includes(target),
      launch_check: target.desktop.launch_check,
      require_signing: signingPlatforms.includes(target.platform),
    })),
    cliTargets: targets.cli
      .filter((target) => !targets.desktop.includes(target))
      .map(({ cli, platform, arch, rust_target }) => {
        if (!cli) throw new Error(`The ${platform} ${arch} CLI target has no runner.`);
        return { runner: cli.runner, platform, arch, rust_target };
      }),
  };
}

const MAIN_CI_EQUIVALENCE_CONTRACT = {
  workflowId: "ci.yml",
  event: "push",
  requiredJobs: [
    "Changes",
    "Lint",
    "Build and Typecheck",
    "Test",
    "Rust",
    "Release Smoke",
    "Check",
  ],
  allowedSkippedJobs: ["Mobile Native Static Analysis"],
};

/**
 * @param {string[]} names
 * @param {string} prefix
 */
function hasContiguousShards(names, prefix) {
  const numbers = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const suffix = name.slice(prefix.length);
    if (!/^[1-9]\d*$/.test(suffix)) return false;
    numbers.push(Number(suffix));
  }
  if (numbers.length === 0) return false;
  numbers.sort((a, b) => a - b);
  return numbers.every((n, index) => n === index + 1);
}

/**
 * @param {import("./release-inputs").ReleaseCiJob[]} jobs
 * @param {number | undefined} totalCount
 */
function evaluateMainCiRunEquivalence(jobs, totalCount) {
  if (!Array.isArray(jobs) || jobs.length === 0) {
    return { equivalent: false, reason: "Main CI run returned no jobs." };
  }
  if (typeof totalCount === "number" && jobs.length < totalCount) {
    return {
      equivalent: false,
      reason: `Main CI run job list truncated (${jobs.length}/${totalCount}).`,
    };
  }

  const allowedSkipped = new Set(MAIN_CI_EQUIVALENCE_CONTRACT.allowedSkippedJobs);
  const succeeded = new Set();
  for (const job of jobs) {
    if (!job || typeof job.name !== "string") {
      return { equivalent: false, reason: "Main CI run contained a malformed job entry." };
    }
    const ok =
      job.status === "completed" &&
      (job.conclusion === "success" ||
        (allowedSkipped.has(job.name) && job.conclusion === "skipped"));
    if (!ok) {
      return {
        equivalent: false,
        reason: `Main CI job '${job.name}' did not succeed (${job.status}/${job.conclusion}).`,
      };
    }
    if (job.conclusion === "success") succeeded.add(job.name);
  }

  for (const required of MAIN_CI_EQUIVALENCE_CONTRACT.requiredJobs) {
    if (!succeeded.has(required)) {
      return {
        equivalent: false,
        reason: `Main CI run is missing required passing job '${required}'.`,
      };
    }
  }

  const succeededNames = [...succeeded];
  const usesSplitPackages =
    succeeded.has("Test 2") || succeededNames.some((name) => name.startsWith("Test Mobile "));
  if (usesSplitPackages) {
    if (!succeeded.has("Test 2") || !hasContiguousShards(succeededNames, "Test Mobile ")) {
      return {
        equivalent: false,
        reason:
          "Split main CI packages require passing 'Test 2' and contiguous 'Test Mobile' shards.",
      };
    }
  }

  const usesSplitWeb =
    succeeded.has("Test Web Unit") ||
    succeededNames.some((name) => name.startsWith("Test Web Browser "));
  if (usesSplitWeb) {
    if (
      !succeeded.has("Test Web Unit") ||
      !hasContiguousShards(succeededNames, "Test Web Browser ")
    ) {
      return {
        equivalent: false,
        reason:
          "Split main CI web suite requires passing 'Test Web Unit' and contiguous 'Test Web Browser' shards.",
      };
    }
  } else if (!hasContiguousShards(succeededNames, "Test Web ")) {
    return {
      equivalent: false,
      reason: "Main CI run is missing contiguous passing 'Test Web' shard jobs.",
    };
  }

  if (!hasContiguousShards(succeededNames, "Test Server ")) {
    return {
      equivalent: false,
      reason: "Main CI run is missing contiguous passing 'Test Server' shard jobs.",
    };
  }

  return { equivalent: true, reason: "Main CI run satisfies full release quality equivalence." };
}

/** @param {{ github: ReleaseGitHub, context: ReleaseContext, channel: string, sha: string, forceQuality?: boolean }} options */
async function resolveReleaseQualityDecision({
  github,
  context,
  channel,
  sha,
  forceQuality = false,
}) {
  if (forceQuality) {
    return {
      runQuality: true,
      reason: "Release quality checks forced via workflow dispatch.",
      verifiedRunId: null,
    };
  }
  if (channel === "preview") {
    return {
      runQuality: true,
      reason: "Preview releases always run release quality checks.",
      verifiedRunId: null,
    };
  }
  const owner = context?.repo?.owner;
  const repo = context?.repo?.repo;
  const listWorkflowRuns = github?.rest?.actions?.listWorkflowRuns;
  const listJobsForWorkflowRun = github?.rest?.actions?.listJobsForWorkflowRun;
  if (!owner || !repo || !sha || !listWorkflowRuns || !listJobsForWorkflowRun) {
    return {
      runQuality: true,
      reason: "GitHub Actions API unavailable to verify main CI; running release quality checks.",
      verifiedRunId: null,
    };
  }

  const defaultBranch = context?.payload?.repository?.default_branch || "main";
  const shortSha = sha.slice(0, 12);
  let lastRejection = `No passing ${MAIN_CI_EQUIVALENCE_CONTRACT.workflowId} run found for ${shortSha}`;
  try {
    const runsResponse = await listWorkflowRuns({
      owner,
      repo,
      workflow_id: MAIN_CI_EQUIVALENCE_CONTRACT.workflowId,
      head_sha: sha,
      event: MAIN_CI_EQUIVALENCE_CONTRACT.event,
      status: "completed",
      per_page: 20,
    });
    const runs = Array.isArray(runsResponse?.data?.workflow_runs)
      ? runsResponse.data.workflow_runs
      : [];
    const candidates = runs.filter(
      (run) =>
        run &&
        run.head_sha === sha &&
        run.event === MAIN_CI_EQUIVALENCE_CONTRACT.event &&
        run.head_branch === defaultBranch &&
        run.status === "completed" &&
        run.conclusion === "success",
    );
    for (const run of candidates) {
      const jobs = [];
      let totalCount;
      for (let page = 1; page <= 10; page++) {
        const jobsResponse = await listJobsForWorkflowRun({
          owner,
          repo,
          run_id: run.id,
          filter: "latest",
          per_page: 100,
          page,
        });
        const pageJobs = Array.isArray(jobsResponse?.data?.jobs) ? jobsResponse.data.jobs : [];
        if (typeof jobsResponse?.data?.total_count === "number") {
          totalCount = jobsResponse.data.total_count;
        }
        jobs.push(...pageJobs);
        if (
          pageJobs.length === 0 ||
          (typeof totalCount === "number" && jobs.length >= totalCount)
        ) {
          break;
        }
      }
      const evaluation = evaluateMainCiRunEquivalence(jobs, totalCount);
      if (evaluation.equivalent) {
        return {
          runQuality: false,
          reason: `Verified passing main CI run ${run.id} (${evaluation.reason}) for ${shortSha}; skipping duplicate release quality checks.`,
          verifiedRunId: run.id,
        };
      }
      lastRejection = evaluation.reason;
    }
    return {
      runQuality: true,
      reason: `${lastRejection}; running release quality checks.`,
      verifiedRunId: null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      runQuality: true,
      reason: `Failed to verify main CI status (${message}); running release quality checks.`,
      verifiedRunId: null,
    };
  }
}

module.exports = {
  MAIN_CI_EQUIVALENCE_CONTRACT,
  assertForkReleaseSigningConfiguration,
  evaluateMainCiRunEquivalence,
  planForkRelease,
  resolveReleaseQualityDecision,
};
