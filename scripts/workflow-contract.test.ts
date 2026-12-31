// oxlint-disable effecttsgo/node-builtin-import -- Fixtures copy each workflow's checkout to a temp directory.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { assert, describe, it } from "@effect/vitest";
import { parse } from "yaml";

import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { GATES, REQUIRED_JOBS } from "../.github/scripts/ci-check.cjs";
import {
  copyJobCheckout,
  danglingReferences,
  jobRuns,
  moduleReferences,
  parseWorkflow,
  readWorkflow,
  resolveExpression,
  reusableCallMismatches,
  runJobSteps,
  undefinedReferences,
  type Workflow,
} from "./workflow-contract.ts";

const githubStub = NodeURL.fileURLToPath(
  new URL("./fixtures/workflow-contract/github.cjs", import.meta.url),
);
const stablePromotionStub = NodeURL.fileURLToPath(
  new URL("./fixtures/workflow-contract/github-stable-promotion.cjs", import.meta.url),
);
const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-workflow-contract-"));

const connect = {
  "vars.T3CODE_CLERK_PUBLISHABLE_KEY": `pk_live_${btoa("accounts.fork.example.test$")}`,
  "vars.T3CODE_CLERK_JWT_TEMPLATE": "t3-relay",
  "vars.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID": "oauth_fork",
  "vars.T3CODE_RELAY_URL": "https://relay.fork.example.test",
};
const web = {
  "vars.T3CODE_WEB_ROUTER_URL": "https://app.fork.example.test",
  "vars.T3CODE_WEB_LATEST_DOMAIN": "latest.fork.example.test",
  "vars.T3CODE_WEB_NIGHTLY_DOMAIN": "nightly.fork.example.test",
};
const signing = Object.fromEntries(
  [
    "secrets.CSC_LINK",
    "secrets.CSC_KEY_PASSWORD",
    "secrets.APPLE_API_KEY",
    "secrets.APPLE_API_KEY_ID",
    "secrets.APPLE_API_ISSUER",
    "vars.APPLE_TEAM_ID",
    "secrets.MACOS_PROVISIONING_PROFILE",
    "secrets.AZURE_TENANT_ID",
    "secrets.AZURE_CLIENT_ID",
    "secrets.AZURE_CLIENT_SECRET",
    "secrets.AZURE_TRUSTED_SIGNING_ENDPOINT",
    "secrets.AZURE_TRUSTED_SIGNING_ACCOUNT_NAME",
    "secrets.AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME",
    "secrets.AZURE_TRUSTED_SIGNING_PUBLISHER_NAME",
    "secrets.T3CODEJP_MAC_UPDATE_SIGNING_KEY",
  ].map((name) => [name, "configured"]),
);

// Product configuration these deployments leave unset on purpose: the distribution defaults to the
// fork and mobile release identity is disabled. Passkey domains matter only to the desktop build.
const productDefaults = [
  "T3CODE_DISTRIBUTION",
  "T3CODE_MOBILE_ANDROID_CERT_SHA256",
  "T3CODE_MOBILE_APPLE_TEAM_ID",
  "T3CODE_MOBILE_CLERK_DOMAIN",
  "T3CODE_MOBILE_EAS_OWNER",
  "T3CODE_MOBILE_EAS_PROJECT_ID",
  "T3CODE_MOBILE_UPDATES_ENABLED",
];

/**
 * A job whose steps run before dependencies install, driven from its own YAML. `values` holds the
 * repository variables, inputs, and secrets the run sees, keyed by the expression that reads them.
 * `unmapped` lists the environment names the steps read that the workflow leaves unset on purpose;
 * any other unset read is a broken or missing mapping.
 */
const CONTRACTS = {
  "fork-release.yml": {
    job: "preflight",
    steps: ["plan", "signing"],
    values: {
      "inputs.channel": "nightly",
      "vars.T3CODEJP_RELEASE_PUBLISH": "true",
      "vars.T3CODEJP_WEB_PUBLISH": "true",
      ...web,
      ...connect,
      ...signing,
    },
    accepted: ["plan", "tag", "v1.0.0-nightly.20261124.23"],
    unmapped: productDefaults,
  },
  "fork-hosted-web.yml": {
    job: "deploy",
    steps: ["release"],
    values: { "inputs.tag": "v1.2.3", "inputs.sha": "a".repeat(40), ...web, ...connect },
    accepted: ["release", "routerUrl", "https://app.fork.example.test"],
    unmapped: [...productDefaults, "T3CODE_CLERK_PASSKEY_RP_DOMAINS"],
  },
  "deploy-relay.yml": {
    job: "deploy_relay",
    steps: ["fork"],
    values: {
      "github.repository": "YmSaki/t3codeJP",
      ...connect,
      "vars.CLERK_JWT_AUDIENCE": "relay",
      "vars.RELAY_API_ZONE_NAME": "fork.example.test",
      "vars.RELAY_TUNNEL_ZONE_NAME": "tunnel.example.test",
      "(github.repository == 'pingdotgg/t3code' || vars.T3CODEJP_RELAY_APNS_ENABLED == 'true') && 'true' || 'false'":
        "false",
    },
    accepted: ["fork", "domain", "relay.fork.example.test"],
    // The relay deploys without hosted Web, which is independent of Connect.
    unmapped: [
      ...productDefaults,
      "T3CODE_CLERK_PASSKEY_RP_DOMAINS",
      "T3CODE_WEB_LATEST_DOMAIN",
      "T3CODE_WEB_NIGHTLY_DOMAIN",
      "T3CODE_WEB_ROUTER_URL",
    ],
  },
} satisfies Record<
  string,
  {
    readonly job: string;
    readonly steps: ReadonlyArray<string>;
    readonly values: Readonly<Record<string, string>>;
    readonly accepted: readonly [string, string, string];
    readonly unmapped: ReadonlyArray<string>;
  }
>;

type ContractWorkflow = keyof typeof CONTRACTS;

const checkouts = new Map<ContractWorkflow, string>();
function checkoutOf(file: ContractWorkflow): string {
  let root = checkouts.get(file);
  if (!root) {
    root = NodePath.join(tempRoot, file);
    copyJobCheckout(parseWorkflow(readWorkflow(file)), CONTRACTS[file].job, root);
    checkouts.set(file, root);
  }
  return root;
}

/** Runs a contract against its workflow text, optionally with a replaced fragment. */
function verify(
  file: ContractWorkflow,
  {
    replace,
    values = {},
    stub = githubStub,
  }: {
    readonly replace?: readonly [string, string];
    readonly values?: Readonly<Record<string, string>>;
    readonly stub?: string;
  } = {},
) {
  let text = readWorkflow(file);
  if (replace) {
    assert.include(text, replace[0], "The mutation must match the workflow.");
    text = text.replace(replace[0], replace[1]);
  }
  const workflow = parseWorkflow(text);
  const contract = CONTRACTS[file];
  const run = runJobSteps({
    workflow,
    job: contract.job,
    steps: contract.steps,
    checkoutRoot: checkoutOf(file),
    values: { ...contract.values, ...values },
    githubStub: stub,
  });
  return {
    ...run,
    workflow,
    unmappedReads: run.unmappedReads.filter((name) => !contract.unmapped.includes(name)),
    dangling: danglingReferences(workflow, contract.job, run.outputs),
  };
}

const COMMIT_INPUTS = ["CHECKOUT_REF", "RELEASE_REF", "EXPECTED_RELEASE_SHA", "ref", "sha"];

/**
 * Every commit a job checks out, builds, or publishes, keyed `<job> <name>` and resolved from
 * `values`. A reusable-workflow call continues into its callee with the commits it passes.
 */
function commitsOf(
  workflow: Workflow,
  values: Readonly<Record<string, string>>,
  prefix = "",
): Record<string, string> {
  const commits: Record<string, string> = {};
  for (const [jobId, job] of Object.entries(workflow.jobs)) {
    const passed = [
      job.env,
      job.with,
      ...(job.steps ?? []).flatMap((step) => [step.env, step.with]),
    ]
      .flatMap((mapping) => Object.entries(mapping ?? {}))
      .filter(([name]) => COMMIT_INPUTS.includes(name))
      .map(([name, value]) => [name, resolveExpression(value, values)] as const);
    for (const [name, commit] of passed) commits[`${prefix}${jobId} ${name}`] = commit;
    const callee = /^\.\/\.github\/workflows\/(.+)$/.exec(job.uses ?? "")?.[1];
    if (callee) {
      const inputs = Object.fromEntries(passed.map(([name, commit]) => [`inputs.${name}`, commit]));
      Object.assign(
        commits,
        commitsOf(parseWorkflow(readWorkflow(callee)), { ...values, ...inputs }, `${jobId} > `),
      );
    }
  }
  return commits;
}

describe("workflow contracts", () => {
  it.each(Object.keys(CONTRACTS) as ContractWorkflow[])(
    "%s runs its pre-install steps from its own checkout and feeds every reference",
    (file) => {
      const run = verify(file);
      const [step, name, value] = CONTRACTS[file].accepted;
      assert.isUndefined(run.failure);
      assert.strictEqual(run.outputs[step]?.[name], value);
      assert.deepStrictEqual(run.skipped, []);
      assert.deepStrictEqual(run.unmappedReads, []);
      assert.deepStrictEqual(run.dangling, []);
    },
  );

  it("passes the hidden Vite manifest to the CLI and desktop builds", () => {
    const release = parseWorkflow(readWorkflow("fork-release.yml"));
    const upload = release.jobs.build_bundle?.steps?.find(
      (step) =>
        step.uses?.startsWith("actions/upload-artifact@") && step.with?.name === "js-bundle",
    );
    assert.strictEqual(upload?.with?.["include-hidden-files"], true);
    assert.deepStrictEqual(String(upload?.with?.path).trim().split("\n"), [
      "apps/server/dist",
      "apps/desktop/dist-electron",
    ]);
    for (const file of ["release-cli.yml", "release-desktop.yml"]) {
      const download = parseWorkflow(readWorkflow(file)).jobs.build?.steps?.find(
        (step) =>
          step.uses?.startsWith("actions/download-artifact@") && step.with?.name === "js-bundle",
      );
      assert.strictEqual(download?.with?.path, "apps", file);
    }
  });

  it("passes the planned commit to the jobs that build and publish it", () => {
    assert.strictEqual(verify("fork-release.yml").jobOutputs?.ref, "a".repeat(40));
    const typo = verify("fork-release.yml", {
      replace: ["ref: ${{ steps.plan.outputs.ref }}", "ref: ${{ steps.plna.outputs.ref }}"],
    });
    assert.strictEqual(typo.jobOutputs?.ref, "");
    assert.deepStrictEqual(typo.dangling, ["steps.plna.outputs.ref (preflight has no plna step)"]);
    assert.deepStrictEqual(
      verify("fork-release.yml", {
        replace: [
          "CHECKOUT_REF: ${{ needs.preflight.outputs.ref }}",
          "CHECKOUT_REF: ${{ needs.prefligth.outputs.ref }}",
        ],
      }).dangling,
      ["needs.prefligth.outputs.ref (build_bundle does not need prefligth)"],
    );
  });

  it("builds and publishes the promoted Nightly's commit, not the dispatched one", () => {
    const dispatched = "a".repeat(40);
    const planned = "b".repeat(40);
    const promote = (replace?: readonly [string, string]) => {
      const run = verify("fork-release.yml", {
        ...(replace ? { replace } : {}),
        values: { "inputs.channel": "stable" },
        stub: stablePromotionStub,
      });
      assert.isUndefined(run.failure);
      assert.strictEqual(run.jobOutputs?.ref, planned);
      return commitsOf(run.workflow, {
        "github.sha": dispatched,
        ...Object.fromEntries(
          Object.entries(run.jobOutputs ?? {}).map(([name, value]) => [
            `needs.preflight.outputs.${name}`,
            value,
          ]),
        ),
      });
    };
    const commits = promote();
    // The plan itself runs from the dispatched commit; everything it releases uses the plan's.
    assert.deepStrictEqual(commits, {
      "preflight CHECKOUT_REF": dispatched,
      "build_bundle CHECKOUT_REF": planned,
      "quality CHECKOUT_REF": planned,
      "desktop ref": planned,
      "desktop > build CHECKOUT_REF": planned,
      "cli ref": planned,
      "cli > build CHECKOUT_REF": planned,
      "collect CHECKOUT_REF": planned,
      "publish RELEASE_REF": planned,
      "deploy_web sha": planned,
      "deploy_web > deploy EXPECTED_RELEASE_SHA": planned,
    });

    const quality = promote([
      '"4/4"\n    steps:\n      - name: Checkout planned source\n        shell: bash\n        env:\n          CHECKOUT_REF: ${{ needs.preflight.outputs.ref }}',
      '"4/4"\n    steps:\n      - name: Checkout planned source\n        shell: bash\n        env:\n          CHECKOUT_REF: ${{ github.sha }}',
    ]);
    assert.deepStrictEqual(quality, { ...commits, "quality CHECKOUT_REF": dispatched });
  });

  // `collect` runs under always(), so only its own condition keeps a failed quality run unreleased.
  it.each([
    ["success", true],
    ["failure", false],
    ["cancelled", false],
    ["skipped", false],
    ["skipped", true, "false"],
    ["failure", false, "false"],
  ] as const)(
    "collects and publishes a release whose quality result is %s: %s",
    (quality, releases, runQuality?: "false") => {
      const run = verify("fork-release.yml");
      const values = {
        ...Object.fromEntries(
          Object.entries(run.jobOutputs ?? {}).map(([name, value]) => [
            `needs.preflight.outputs.${name}`,
            value,
          ]),
        ),
        "github.repository": "YmSaki/t3codeJP",
        "needs.preflight.result": "success",
        "needs.build_bundle.result": "success",
        "needs.desktop.result": "success",
        "needs.cli.result": "success",
        ...(runQuality && { "needs.preflight.outputs.run_quality": runQuality }),
        "needs.quality.result": quality,
      };
      const collects = jobRuns(run.workflow, "collect", values);
      const publishes = jobRuns(run.workflow, "publish", {
        ...values,
        "needs.collect.result": collects ? "success" : "skipped",
      });
      assert.deepStrictEqual({ collects, publishes }, { collects: releases, publishes: releases });
    },
  );

  it.each([
    ["nightly", "success", "true", true],
    ["nightly", "success", "false", false],
    ["nightly", "failure", "true", false],
    ["stable", "skipped", "", true],
  ] as const)(
    "deploys %s Web with pointer result %s and current=%s: %s",
    (channel, result, current, deploys) => {
      const workflow = parseWorkflow(readWorkflow("fork-release.yml"));
      assert.strictEqual(
        jobRuns(workflow, "deploy_web", {
          "needs.preflight.result": "success",
          "needs.preflight.outputs.deploy_web": "true",
          "needs.preflight.outputs.release_channel": channel,
          "needs.publish.result": "success",
          "needs.nightly_pointer.result": result,
          "needs.nightly_pointer.outputs.current": current,
        }),
        deploys,
      );
    },
  );

  it("names only steps and needed jobs each job defines", () => {
    const workflows = NodeFS.readdirSync(
      NodeURL.fileURLToPath(new URL("../.github/workflows", import.meta.url)),
    ).filter((file) => file.endsWith(".yml"));
    for (const file of workflows) {
      assert.deepStrictEqual(undefinedReferences(parseWorkflow(readWorkflow(file))), [], file);
    }
  });

  // The signing check's own `if:` decides; each half of it must send a release there by itself.
  it.each([
    ["a signed platform and the macOS feed", { "inputs.channel": "nightly" }, "mac,win", "true"],
    [
      "only a signed platform",
      {
        "inputs.channel": "nightly",
        "inputs.distribution": "windows",
        "vars.T3CODEJP_WEB_PUBLISH": "false",
      },
      "win",
      "false",
    ],
    [
      "only the macOS update feed",
      { "inputs.channel": "nightly", "vars.T3CODEJP_RELEASE_SIGNING_MODE": "unsigned" },
      "",
      "true",
    ],
    [
      "nothing to sign",
      { "inputs.channel": "preview", "vars.T3CODEJP_RELEASE_SIGNING_MODE": "unsigned" },
      "",
      "false",
    ],
  ] as const)(
    "decides the signing check for a release with %s",
    (_, values, platforms, macUpdateFeed) => {
      const run = verify("fork-release.yml", { values });
      const signs = platforms !== "" || macUpdateFeed === "true";
      assert.isUndefined(run.failure);
      assert.strictEqual(run.outputs.plan?.signing_platforms, platforms);
      assert.strictEqual(run.outputs.plan?.mac_update_feed, macUpdateFeed);
      assert.deepStrictEqual(Object.keys(run.outputs), signs ? ["plan", "signing"] : ["plan"]);
      assert.deepStrictEqual(run.skipped, signs ? [] : ["signing"]);
    },
  );

  it.each([
    [
      "fork-release.yml",
      {
        "vars.T3CODE_WEB_ROUTER_URL": "",
        "vars.T3CODE_WEB_LATEST_DOMAIN": "",
        "vars.T3CODE_WEB_NIGHTLY_DOMAIN": "",
      },
      "plan",
      "Set the three fork hosted Web repository variables before publishing hosted Web.",
    ],
    [
      "fork-release.yml",
      { "vars.T3CODEJP_RELEASE_DISTRIBUTION": "windows" },
      "plan",
      "Hosted Web deployment requires distribution=all because it validates all platform CLI archives.",
    ],
    [
      "fork-release.yml",
      { "secrets.AZURE_TENANT_ID": "" },
      "signing",
      "Missing fork release signing configuration: AZURE_TENANT_ID.",
    ],
    [
      "fork-release.yml",
      {
        "vars.T3CODEJP_RELEASE_SIGNING_MODE": "unsigned",
        "secrets.T3CODEJP_MAC_UPDATE_SIGNING_KEY": "",
      },
      "signing",
      "Missing fork release signing configuration: T3CODEJP_MAC_UPDATE_SIGNING_KEY.",
    ],
    [
      "fork-hosted-web.yml",
      { "vars.T3CODE_WEB_ROUTER_URL": "https://app.t3.codes" },
      "release",
      "T3CODE_WEB_ROUTER_URL must be a fork-owned HTTPS domain origin.",
    ],
    [
      "deploy-relay.yml",
      { "vars.RELAY_API_ZONE_NAME": "t3.codes" },
      "fork",
      "Set both relay DNS zones to fork-owned Cloudflare zones.",
    ],
  ] as const)("%s rejects %j in its %s step before install", (file, values, step, message) => {
    assert.deepStrictEqual(verify(file, { values }).failure, { step, kind: "rejected", message });
  });

  // Each breaks the production YAML in one place and must fail for that reason alone.
  it("fails when a step calls a module or function that does not exist", () => {
    const moduleRun = verify("fork-hosted-web.yml", {
      replace: ["release/fork-hosted-web-preflight.ts", "release/fork-hosted-web-plan.ts"],
    });
    assert.strictEqual(moduleRun.failure?.kind, "broken");
    assert.match(
      moduleRun.failure?.message ?? "",
      /^Error: Cannot find module .*fork-hosted-web-plan\.ts/,
    );

    const functionRun = verify("fork-release.yml", {
      replace: [").assertForkReleaseSigningConfiguration(", ").assertForkReleaseSigning("],
    });
    assert.deepStrictEqual(functionRun.failure, {
      step: "signing",
      kind: "broken",
      message: "TypeError: require(...).assertForkReleaseSigning is not a function",
    });
  });

  it("fails when a mapping no longer sets an environment name the step reads", () => {
    const required = verify("fork-hosted-web.yml", {
      replace: ["RELEASE_TAG: ${{ inputs.tag }}", "RELEASE_TAGS: ${{ inputs.tag }}"],
    });
    assert.deepStrictEqual(required.failure, {
      step: "release",
      kind: "rejected",
      message: "Select a published Stable or Nightly release tag.",
    });
    assert.deepStrictEqual(required.unmappedReads, ["RELEASE_TAG"]);

    // An optional input changes nothing visible on this path; only the unset read reveals it.
    const optional = verify("fork-release.yml", {
      replace: [
        "PAUSE_NIGHTLY: ${{ vars.PAUSE_NIGHTLY }}",
        "PAUSED_NIGHTLY: ${{ vars.PAUSE_NIGHTLY }}",
      ],
    });
    assert.isUndefined(optional.failure);
    assert.deepStrictEqual(optional.unmappedReads, ["PAUSE_NIGHTLY"]);
  });

  it("fails when a later step or job reads an output nothing sets", () => {
    assert.deepStrictEqual(
      verify("deploy-relay.yml", {
        replace: ["steps.fork.outputs.domain ||", "steps.fork.outputs.relayDomain ||"],
      }).dangling,
      ["steps.fork.outputs.relayDomain"],
    );
    assert.deepStrictEqual(
      verify("fork-release.yml", {
        replace: [
          "SIGNING_PLATFORMS: ${{ steps.plan.outputs.signing_platforms }}",
          "SIGNING_PLATFORMS: ${{ steps.plan.outputs.signing }}",
        ],
      }).dangling,
      ["steps.plan.outputs.signing"],
    );
    assert.deepStrictEqual(
      verify("fork-release.yml", {
        replace: ["      deploy_web: ${{ steps.plan.outputs.deploy_web }}\n", ""],
      }).dangling,
      ["needs.preflight.outputs.deploy_web (deploy_web)"],
    );
  });
});

describe("workflow module references", () => {
  const repoRoot = NodeURL.fileURLToPath(new URL("..", import.meta.url));
  const require = NodeModule.createRequire(import.meta.url);
  const sources = [
    ...NodeFS.readdirSync(NodePath.join(repoRoot, ".github/workflows")).map(
      (file) => `.github/workflows/${file}`,
    ),
    ...NodeFS.readdirSync(NodePath.join(repoRoot, ".github/actions")).map(
      (action) => `.github/actions/${action}/action.yml`,
    ),
  ];
  const read = (source: string) => NodeFS.readFileSync(NodePath.join(repoRoot, source), "utf8");

  async function unresolved(text: string): Promise<ReadonlyArray<string>> {
    const problems: string[] = [];
    for (const { path, members } of moduleReferences(text)) {
      const absolute = NodePath.join(repoRoot, path);
      if (!NodeFS.existsSync(absolute)) {
        problems.push(`${path} does not exist.`);
        continue;
      }
      if (members.length === 0) continue;
      const loaded: Record<string, unknown> = path.endsWith(".ts")
        ? await import(NodeURL.pathToFileURL(absolute).href)
        : require(absolute);
      for (const member of members) {
        if (loaded[member] === undefined) problems.push(`${path} has no ${member}.`);
      }
    }
    return problems;
  }

  it("load only repository files that exist and export what the step uses", async () => {
    for (const source of sources)
      assert.deepStrictEqual(await unresolved(read(source)), [], source);
  });

  it("reports a step that calls a deleted module or export", async () => {
    const text = read(".github/workflows/fork-release.yml");
    for (const [from, to, problem] of [
      [
        ").assertForkReleaseSigningConfiguration(",
        ").resolveForkConnectConfig(",
        ".github/scripts/fork-release-policy.cjs has no resolveForkConnectConfig.",
      ],
      [
        "scripts/merge-release-update-manifests.ts",
        "scripts/merge-update-feeds.ts",
        "scripts/merge-update-feeds.ts does not exist.",
      ],
    ] as const) {
      assert.include(text, from, "The mutation must match the workflow.");
      assert.deepStrictEqual(await unresolved(text.replace(from, to)), [problem]);
    }
  });
});

describe("fork release retry", () => {
  it("only handles failed releases from this repository and loads trusted code", () => {
    const yaml = readWorkflow("fork-release-retry.yml");
    const workflow = parseWorkflow(yaml);
    const event = {
      "github.repository": "YmSaki/t3codeJP",
      "github.event.workflow.path": ".github/workflows/fork-release.yml",
      "github.event.workflow_run.head_repository.full_name": "YmSaki/t3codeJP",
      "github.event.workflow_run.event": "workflow_dispatch",
      "github.event.workflow_run.conclusion": "failure",
    };
    for (const source of ["workflow_dispatch", "schedule", "push"]) {
      assert.isTrue(
        jobRuns(workflow, "retry", { ...event, "github.event.workflow_run.event": source }),
      );
    }
    for (const [key, value] of Object.entries({
      "github.repository": "other/fork",
      "github.event.workflow.path": ".github/workflows/unrelated.yml",
      "github.event.workflow_run.head_repository.full_name": "other/fork",
      "github.event.workflow_run.event": "pull_request",
      "github.event.workflow_run.conclusion": "cancelled",
    })) {
      assert.isFalse(jobRuns(workflow, "retry", { ...event, [key]: value }), key);
    }
    const steps = workflow.jobs.retry?.steps ?? [];
    assert.isFalse(steps.some((step) => step.uses?.startsWith("actions/checkout@")));
    const checkout = steps.find((step) => step.run?.includes("git fetch"));
    assert.equal(
      resolveExpression(checkout?.env?.CHECKOUT_REF, {
        "github.event.repository.default_branch": "main",
        "github.event.workflow_run.head_branch": "untrusted",
      }),
      "refs/heads/main",
    );
    assert.include(checkout?.run ?? "", 'origin "$CHECKOUT_REF"');
    const root = NodePath.join(tempRoot, "fork-release-retry");
    copyJobCheckout(workflow, "retry", root);
    for (const { path } of moduleReferences(yaml)) {
      assert.isTrue(NodeFS.existsSync(NodePath.join(root, path)), path);
    }
  });
});

describe("CI acceptance", () => {
  it("gates Check on every job with the gates the change detection reports", () => {
    const ci = parseWorkflow(readWorkflow("ci.yml"));
    const needs = [ci.jobs.check?.needs ?? []].flat().sort();
    assert.deepStrictEqual(
      needs,
      Object.keys(ci.jobs)
        .filter((job) => job !== "check")
        .sort(),
    );
    assert.deepStrictEqual([...REQUIRED_JOBS].sort(), needs);

    // Check decides through ci-check.cjs, from its own checkout of it.
    const checkSteps = ci.jobs.check?.steps ?? [];
    assert.isTrue(
      checkSteps.some((step) => step.run?.includes("node .github/scripts/ci-check.cjs")),
    );
    assert.isTrue(
      checkSteps.some((step) =>
        String(step.with?.["sparse-checkout"]).includes("/.github/scripts/ci-check.cjs"),
      ),
    );

    const decided = Object.keys(decide(null, readWorkspace(), false).outputs).sort();
    const action = parse(
      NodeFS.readFileSync(
        NodeURL.fileURLToPath(new URL("../.github/actions/ci-changes/action.yml", import.meta.url)),
        "utf8",
      ),
    ) as { readonly outputs: Readonly<Record<string, unknown>> };
    assert.deepStrictEqual(Object.keys(action.outputs).sort(), decided);
    assert.deepStrictEqual(Object.keys(ci.jobs.changes?.outputs ?? {}).sort(), decided);
    const read = new Set(
      [...JSON.stringify(ci).matchAll(/(?:needs|steps)\.changes\.outputs\.([\w-]+)/g)].map(
        (match) => match[1],
      ),
    );
    for (const gate of [...read, ...Object.values(GATES).flat()]) assert.include(decided, gate);
  });
});

describe("reusable workflow calls", () => {
  const workflows = (replace?: readonly [string, string]) =>
    Object.fromEntries(
      NodeFS.readdirSync(
        NodePath.join(NodeURL.fileURLToPath(import.meta.url), "../../.github/workflows"),
      )
        .filter((file) => file.endsWith(".yml"))
        .map((file) => {
          let text = readWorkflow(file);
          if (replace && file === "fork-release.yml") {
            assert.include(text, replace[0], "The mutation must match the workflow.");
            text = text.replace(replace[0], replace[1]);
          }
          return [file, parseWorkflow(text)];
        }),
    );

  it("pass exactly the inputs and secrets each callee declares", () => {
    assert.deepStrictEqual(reusableCallMismatches(workflows()), []);
    assert.deepStrictEqual(
      reusableCallMismatches(
        workflows([
          "      sha: ${{ needs.preflight.outputs.ref }}",
          "      commit: ${{ needs.preflight.outputs.ref }}",
        ]),
      ),
      [
        "fork-release.yml deploy_web passes inputs commit, which fork-hosted-web.yml does not declare.",
        "fork-release.yml deploy_web omits required inputs sha of fork-hosted-web.yml.",
      ],
    );
  });
});
