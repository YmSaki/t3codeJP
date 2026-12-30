// @ts-check
/// <reference types="node" />
// Unknown paths run every job; recognized packages pull in their dependents.
// scripts/check-changed.ts shares these decisions so local checks match CI.
const fs = require("node:fs");
const path = require("node:path");

/** @typedef {{ name: string, dir: string, hasTest: boolean, deps: string[] }} WorkspacePackage */

const root = path.resolve(__dirname, "../..");

const INERT = [
  /^docs\//,
  /^\.(agents|cursor|vscode|devcontainer|macroscope|repos)\//,
  /^[^/]+\.md$/,
  /^LICENSE$/,
];

// Shared test setup and vendored mobile dependencies affect every package.
const RUNS_EVERYTHING = [
  /^packages\/shared\/src\/(HostProcess|testing\/(longTempDir|providerEnv|gitEnv|gitRepositoryEnv))\.ts$/,
  /^apps\/mobile\/deps\//,
];

const WINDOWS_CAPTURE = /^native\/window-capture\//;

// Includes cross-package reads absent from package.json dependencies.
/** @type {Array<[RegExp, string[]]>} */
const EXTRA_OWNERS = [
  // Vite configs and tsconfigs of these apps import scripts/lib directly.
  [/^scripts\/lib\//, ["@t3tools/desktop", "@t3tools/mobile", "@t3tools/web", "t3"]],
  // scripts/build-desktop-artifact.ts reads the GNOME extension manifest.
  [/^apps\/desktop\/gnome-extension\//, ["@t3tools/scripts"]],
  // apps/desktop/src/serverCompileCache.test.ts runs the electron-builder hook.
  [/^scripts\/prepare-server-compile-cache\.cjs$/, ["@t3tools/desktop"]],
  [/^native\/browser-secret\//, ["@t3tools/desktop"]],
  [WINDOWS_CAPTURE, ["@t3tools/desktop", "@t3tools/scripts"]],
  [/^native\/kde-snap-shot\//, ["@t3tools/desktop"]],
  [/^native\/libghostty-vt\//, ["@t3tools/web"]],
  // apps/server/src/cloud/ConnectReachability.test.ts checks the guide's headings.
  [/^docs\/user\/t3-connect-troubleshooting\.md$/, ["t3"]],
];
const RUST = /^native\/(resource-monitor|kde-snap-shot|hyprland-snap-shot)\//;

// These tests read other packages without declaring dependencies.
const TEST_ONLY_DEPS = {
  // Evals import the server's source to test its real model-facing text.
  "@t3tools/evals": ["t3"],
  "@t3tools/provider-pi": ["@t3tools/client-runtime"],
  "@t3tools/scripts": [
    "@t3tools/desktop",
    "@t3tools/mobile",
    "@t3tools/web",
    "t3",
    "@t3tools/provider-cursor",
    // architecture-boundaries.test.ts scans these, and no package depends on them.
    "@t3tools/marketing",
    "t3code-relay",
    "@t3tools/task-cache",
  ],
};
// The server bundles the web build without importing it.
/** @type {Record<string, string[]>} */
const BUILD_ONLY_DEPS = { t3: ["@t3tools/web"] };

const MOBILE_NATIVE =
  /^apps\/mobile\/.*\.(swift|kt|kts)$|^apps\/mobile\/(\.swiftlint\.yml|detekt\.yml|\.editorconfig|Brewfile)$|^scripts\/mobile-native-static-check\.ts$|^package\.json$|^\.github\/workflows\/ci\.yml$|^\.github\/scripts\/ci-changes\.cjs$|^\.github\/actions\/ci-changes\//;

// Startup, migration, settlement, and sidebar paths that decide whether an upgraded user's
// threads show after launch. Build runs scripts/smoke-desktop-app.ts for them, so they do not
// first fail in the release launch check.
const DESKTOP_LAUNCH = [
  /^apps\/desktop\/src\/((main|boot|compileCache|serverCompileCache)\.ts$|(app|backend|window)\/)/,
  /^apps\/desktop\/src\/electron\/(ElectronApp|ElectronProtocol|ElectronWindow)\.ts$/,
  /^apps\/web\/src\/((main|AppRoot|appInit)\.tsx|(bootstrap|router)\.ts)$/,
  /^apps\/web\/src\/.*sidebar/i,
  /^apps\/server\/src\/(bin|binMain|server|serverRuntimeStartup)\.ts$/,
  /^apps\/server\/src\/persistence\/Migrations/,
  /^apps\/server\/src\/orchestration-v2\/((ThreadSettlementService|ProjectionStore)\.ts$|legacy\/)/,
  /^packages\/contracts\/src\/settings\.ts$/,
  /^scripts\/(smoke-desktop-app\.ts|fixtures\/desktop-launch\/)/,
];

// Packages whose `test` task lives in vite.config.ts (for Vite+ caching) rather than package.json scripts.
const VITE_TASK_TEST_PACKAGES = new Set([
  "@t3tools/client-runtime",
  "@t3tools/contracts",
  "@t3tools/desktop",
  "@t3tools/evals",
  "@t3tools/issue-tracker-jira",
  "@t3tools/issue-tracker-linear",
  "@t3tools/marketing",
  "@t3tools/mobile",
  "@t3tools/oxlint-plugin-t3code",
  "@t3tools/provider-acp",
  "@t3tools/provider-acp-registry",
  "@t3tools/provider-copilot",
  "@t3tools/provider-core",
  "@t3tools/provider-cursor",
  "@t3tools/provider-fx",
  "@t3tools/provider-kiro",
  "@t3tools/provider-muse",
  "@t3tools/provider-opencode",
  "@t3tools/provider-pi",
  "@t3tools/provider-testing",
  "@t3tools/secret-provider-core",
  "@t3tools/secret-provider-onepassword",
  "@t3tools/shared",
  "@t3tools/source-control-azure-devops",
  "@t3tools/source-control-bitbucket",
  "@t3tools/source-control-bitbucket-data-center",
  "@t3tools/source-control-core",
  "@t3tools/source-control-cursor-origin",
  "@t3tools/source-control-forgejo",
  "@t3tools/source-control-gitcafe",
  "@t3tools/source-control-github",
  "@t3tools/source-control-gitlab",
  "@t3tools/source-control-tanstack-source",
  "@t3tools/ssh",
  "@t3tools/tailscale",
  "@t3tools/task-cache",
  "effect-acp",
  "effect-codex-app-server",
  "t3code-relay",
]);

const OWN_TEST_JOB = new Set(["t3", "@t3tools/web", "@t3tools/mobile", "@t3tools/monorepo"]);

// Approximate test durations (seconds) from Linux CI to balance the two `test` runners.
const DEFAULT_TEST_PACKAGE_WEIGHT = 10;
/** @type {Record<string, number>} */
const TEST_PACKAGE_WEIGHTS = {
  "@t3tools/client-runtime": 189,
  "@t3tools/oxlint-plugin-t3code": 114,
  "@t3tools/desktop": 113,
  "@t3tools/ssh": 108,
  "t3code-relay": 93,
  "@t3tools/shared": 80,
  "@t3tools/scripts": 36,
  "@t3tools/source-control-github": 25,
  "@t3tools/provider-acp-registry": 20,
  "@t3tools/issue-tracker-linear": 16,
  "@t3tools/source-control-tanstack-source": 14,
  "@t3tools/provider-core": 14,
  "@t3tools/source-control-forgejo": 12,
  "@t3tools/task-cache": 11,
  "@t3tools/provider-kiro": 10,
  "@t3tools/source-control-bitbucket": 10,
  "@t3tools/evals": 10,
};

/** @param {ReadonlyArray<Pick<WorkspacePackage, "name">>} tested */
function splitTestPackages(tested) {
  if (tested.length === 0) return { bucket1: [], bucket2: [] };

  const weighted = tested
    .map((pkg) => ({
      name: pkg.name,
      weight: TEST_PACKAGE_WEIGHTS[pkg.name] ?? DEFAULT_TEST_PACKAGE_WEIGHT,
    }))
    .sort((a, b) => b.weight - a.weight || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  let load1 = 0;
  let load2 = 0;
  const bucket1 = [];
  const bucket2 = [];
  for (const pkg of weighted) {
    if (load1 <= load2) {
      load1 += pkg.weight;
      bucket1.push(pkg.name);
    } else {
      load2 += pkg.weight;
      bucket2.push(pkg.name);
    }
  }
  return { bucket1, bucket2 };
}

/** @returns {WorkspacePackage[]} */
function readWorkspace() {
  /** @type {string[]} */
  const patterns = [];
  let inPackages = false;
  for (const line of fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8").split("\n")) {
    if (/^\S/.test(line)) inPackages = line.startsWith("packages:");
    const entry = inPackages ? /^\s+-\s+["']?([^"'\s]+)/.exec(line)?.[1] : undefined;
    if (entry) patterns.push(entry);
  }

  const dirs = patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [pattern];
    const parent = pattern.slice(0, -2);
    return fs.readdirSync(path.join(root, parent)).map((name) => `${parent}/${name}`);
  });

  /** @type {WorkspacePackage[]} */
  const packages = [];
  for (const dir of dirs) {
    const manifestPath = path.join(root, dir, "package.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const deps = {
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
    };
    packages.push({
      name: manifest.name,
      dir,
      hasTest: Boolean(manifest.scripts?.test) || VITE_TASK_TEST_PACKAGES.has(manifest.name),
      deps: Object.keys(deps).filter(
        (dep) =>
          String(deps[dep]).startsWith("workspace:") &&
          !BUILD_ONLY_DEPS[manifest.name]?.includes(dep),
      ),
    });
  }
  return packages;
}

/**
 * [] means inert; null means unknown and requires every job.
 * @param {string} file
 * @param {ReadonlyArray<WorkspacePackage>} packages
 * @returns {string[] | null}
 */
function ownersOf(file, packages) {
  const extra = EXTRA_OWNERS.flatMap(([pattern, names]) => (pattern.test(file) ? names : []));
  if (INERT.some((pattern) => pattern.test(file))) return extra;
  // A manifest can change dependencies or versions other packages read.
  if (path.posix.basename(file) === "package.json") return null;
  if (RUNS_EVERYTHING.some((pattern) => pattern.test(file))) return null;
  // scripts/build-desktop-artifact.test.ts reads the crates' sources.
  if (RUST.test(file)) return ["@t3tools/scripts", ...extra];

  const owner = packages
    .filter((pkg) => file.startsWith(`${pkg.dir}/`))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
  if (owner) return [owner.name, ...extra];
  return extra.length > 0 ? extra : null;
}

/**
 * @param {ReadonlyArray<string> | null} files Changed paths, or null when the change is unknown.
 * @param {ReadonlyArray<WorkspacePackage>} packages
 * @param {boolean} full
 */
function decide(files, packages, full) {
  const all = new Set(packages.map((pkg) => pkg.name));
  let affected = new Set(/** @type {string[]} */ ([]));
  let everything = full || files === null;
  let rust = false;
  let windowsCapture = false;

  for (const file of files ?? []) {
    if (RUST.test(file)) rust = true;
    if (WINDOWS_CAPTURE.test(file)) windowsCapture = true;
    const owners = ownersOf(file, packages);
    if (owners === null) {
      everything = true;
      console.error(`Runs everything: ${file}`);
    } else {
      for (const owner of owners) affected.add(owner);
    }
  }

  // Release smoke reads scripts/ itself, not what the scripts tests read.
  let scriptsChanged = everything;
  if (everything) {
    affected = all;
  } else {
    let grew = true;
    while (grew) {
      grew = false;
      for (const pkg of packages) {
        if (!affected.has(pkg.name) && pkg.deps.some((dep) => affected.has(dep))) {
          affected.add(pkg.name);
          grew = true;
        }
      }
    }
    scriptsChanged = affected.has("@t3tools/scripts");
    for (const [name, deps] of Object.entries(TEST_ONLY_DEPS)) {
      if (deps.some((dep) => affected.has(dep))) affected.add(name);
    }
  }

  const tested = packages.filter(
    (pkg) => pkg.hasTest && !OWN_TEST_JOB.has(pkg.name) && affected.has(pkg.name),
  );
  const { bucket1, bucket2 } = splitTestPackages(tested);
  const has = (/** @type {string} */ name) => affected.has(name);
  const desktopLaunch =
    everything ||
    (files ?? []).some(
      (file) => !/\.test\.tsx?$/.test(file) && DESKTOP_LAUNCH.some((pattern) => pattern.test(file)),
    );

  return {
    affected: [...affected].sort(),
    outputs: {
      typecheck: affected.size > 0,
      build: has("@t3tools/desktop") || has("t3") || has("@t3tools/web") || desktopLaunch,
      desktop_launch: desktopLaunch,
      test: tested.length > 0,
      test_2: bucket2.length > 0,
      // Empty means every package the Test job covers.
      test_packages: everything ? "" : tested.map((pkg) => pkg.name).join(" "),
      test_packages_1: bucket1.join(" "),
      test_packages_2: bucket2.join(" "),
      test_1_desktop: bucket1.includes("@t3tools/desktop"),
      test_2_desktop: bucket2.includes("@t3tools/desktop"),
      test_mobile: has("@t3tools/mobile"),
      test_web: has("@t3tools/web"),
      test_server: has("t3"),
      rust: everything || rust,
      windows_capture: everything || windowsCapture,
      release_smoke: scriptsChanged,
      mobile_native: files === null || files.some((file) => MOBILE_NATIVE.test(file)),
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  const pathsIndex = args.indexOf("--paths");
  const pathsFile = pathsIndex === -1 ? undefined : args[pathsIndex + 1];
  if (pathsIndex !== -1 && !pathsFile) throw new Error("--paths needs a file of changed paths.");
  const files = pathsFile ? fs.readFileSync(pathsFile, "utf8").split("\n").filter(Boolean) : null;
  const { affected, outputs } = decide(files, readWorkspace(), args.includes("--full"));

  console.error(`Affected packages: ${affected.join(", ") || "none"}`);
  for (const [key, value] of Object.entries(outputs)) console.log(`${key}=${value}`);
}

module.exports = { readWorkspace, decide, splitTestPackages };

if (require.main === module) main();
