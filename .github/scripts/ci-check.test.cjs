const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const { REQUIRED_JOBS, blockingJobs } = require("./ci-check.cjs");

const gates = (overrides = {}) => ({
  result: "success",
  outputs: {
    build: "false",
    typecheck: "false",
    desktop_launch: "false",
    test: "false",
    rust: "false",
    mobile_native: "false",
    ...overrides,
  },
});

/** Every required job succeeded, `changes` reports no gate needed, then the overrides. */
const results = (overrides = {}) => ({
  ...Object.fromEntries(REQUIRED_JOBS.map((job) => [job, { result: "success" }])),
  changes: gates(),
  ...overrides,
});

test("passes only on success or a skip that every represented gate allowed", () => {
  for (const [needs, blocking] of [
    [results(), []],
    [results({ test: { result: "skipped" } }), []],
    [results({ changes: gates({ test: "true" }), test: { result: "skipped" } }), ["test: skipped"]],
    [results({ test: { result: "failure" } }), ["test: failure"]],
    [results({ test: { result: "cancelled" } }), ["test: cancelled"]],
    // Build stands for three gates; one that still needs it blocks the skip.
    [results({ build: { result: "skipped" } }), []],
    [
      results({ changes: gates({ desktop_launch: "true" }), build: { result: "skipped" } }),
      ["build: skipped"],
    ],
    [results({ mobile_native_static_analysis: { result: "skipped" } }), []],
    // A job with no gate, or a gate `changes` did not report, cannot skip.
    [results({ lint: { result: "skipped" } }), ["lint: skipped"]],
    [results({ release_smoke: { result: "skipped" } }), ["release_smoke: skipped"]],
    [results({ changes: gates({ test: "" }), test: { result: "skipped" } }), ["test: skipped"]],
    // Without a successful `changes`, nothing may skip.
    [
      results({
        changes: { result: "failure", outputs: gates().outputs },
        test: { result: "skipped" },
      }),
      ["changes: failure", "test: skipped"],
    ],
  ]) {
    assert.deepEqual(blockingJobs(needs), blocking, JSON.stringify(needs));
  }
});

test("blocks every required job whose result is missing", () => {
  assert.deepEqual(
    blockingJobs({}),
    REQUIRED_JOBS.map((job) => `${job}: missing`),
  );
  const { release_smoke: _, ...partial } = results();
  assert.deepEqual(blockingJobs(partial), ["release_smoke: missing"]);
  assert.deepEqual(
    blockingJobs({ changes: gates() }),
    REQUIRED_JOBS.filter((job) => job !== "changes").map((job) => `${job}: missing`),
  );
});

test("fails the Check job when the results are missing or blocking", () => {
  const check = (env) =>
    spawnSync(process.execPath, [require.resolve("./ci-check.cjs")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, ...env },
    });
  assert.equal(
    check({ RESULTS: JSON.stringify(results({ test: { result: "skipped" } })) }).status,
    0,
  );
  const blocked = check({ RESULTS: JSON.stringify(results({ test: { result: "failure" } })) });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /Blocking test: failure/);
  for (const needs of [{}, { changes: gates() }]) {
    const missing = check({ RESULTS: JSON.stringify(needs) });
    assert.equal(missing.status, 1, JSON.stringify(needs));
    assert.match(missing.stderr, /Blocking lint: missing/);
  }
  assert.notEqual(check({}).status, 0);
});
