// @ts-check
// @effect-diagnostics globalConsole:off - Runs on the runner's Node in the Check job.
// Decides whether CI passes from every job's result. A job may skip only when `changes` said
// every gate it represents was not needed; anything else, including an unknown gate, fails.

// The jobs the Check job needs in ci.yml; a missing result blocks like a failed one.
const REQUIRED_JOBS = [
  "changes",
  "lint",
  "build",
  "test",
  "test_2",
  "test_mobile",
  "test_web_unit",
  "test_web_browser",
  "test_server",
  "rust",
  "windows_capture",
  "mobile_native_static_analysis",
  "release_smoke",
];

// Gates are keyed by job name, except merged Build, split Web suites, and the macOS lint.
/** @type {Record<string, ReadonlyArray<string>>} */
const GATES = {
  build: ["build", "typecheck", "desktop_launch"],
  test_web_unit: ["test_web"],
  test_web_browser: ["test_web"],
  mobile_native_static_analysis: ["mobile_native"],
};

/**
 * @param {Readonly<Record<string, { readonly result: string, readonly outputs?: Readonly<Record<string, string>> }>>} needs
 * @returns {string[]} The jobs that keep CI from passing, with their results.
 */
function blockingJobs(needs) {
  const gates = needs.changes?.result === "success" ? (needs.changes.outputs ?? {}) : {};
  const missing = REQUIRED_JOBS.filter((job) => !Object.hasOwn(needs, job));
  return [
    ...missing.map((job) => `${job}: missing`),
    ...Object.entries(needs)
      .filter(
        ([job, { result }]) =>
          result !== "success" &&
          !(result === "skipped" && (GATES[job] ?? [job]).every((gate) => gates[gate] === "false")),
      )
      .map(([job, { result }]) => `${job}: ${result}`),
  ];
}

module.exports = { GATES, REQUIRED_JOBS, blockingJobs };

if (require.main === module) {
  // Missing results throw rather than pass with no jobs.
  const blocking = blockingJobs(JSON.parse(process.env.RESULTS ?? ""));
  for (const job of blocking) console.error(`Blocking ${job}`);
  process.exitCode = blocking.length > 0 ? 1 : 0;
}
