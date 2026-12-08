const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const { blockingJobs } = require("./ci-check.cjs");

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

test("passes only on success or a skip that every represented gate allowed", () => {
  for (const [needs, blocking] of [
    [{ changes: gates(), lint: { result: "success" }, test: { result: "skipped" } }, []],
    [{ changes: gates({ test: "true" }), test: { result: "skipped" } }, ["test: skipped"]],
    [{ changes: gates(), test: { result: "failure" } }, ["test: failure"]],
    [{ changes: gates(), test: { result: "cancelled" } }, ["test: cancelled"]],
    // Build stands for three gates; one that still needs it blocks the skip.
    [{ changes: gates(), build: { result: "skipped" } }, []],
    [
      { changes: gates({ desktop_launch: "true" }), build: { result: "skipped" } },
      ["build: skipped"],
    ],
    [{ changes: gates(), mobile_native_static_analysis: { result: "skipped" } }, []],
    // A job with no gate, or a gate `changes` did not report, cannot skip.
    [{ changes: gates(), lint: { result: "skipped" } }, ["lint: skipped"]],
    [{ changes: gates(), release_smoke: { result: "skipped" } }, ["release_smoke: skipped"]],
    [{ changes: gates({ test: "" }), test: { result: "skipped" } }, ["test: skipped"]],
    // Without a successful `changes`, nothing may skip.
    [
      { changes: { result: "failure", outputs: gates().outputs }, test: { result: "skipped" } },
      ["changes: failure", "test: skipped"],
    ],
    [{ test: { result: "skipped" } }, ["test: skipped"]],
  ]) {
    assert.deepEqual(blockingJobs(needs), blocking, JSON.stringify(needs));
  }
});

test("fails the Check job when the results are missing or blocking", () => {
  const check = (env) =>
    spawnSync(process.execPath, [require.resolve("./ci-check.cjs")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, ...env },
    });
  assert.equal(
    check({ RESULTS: JSON.stringify({ changes: gates(), test: { result: "skipped" } }) }).status,
    0,
  );
  const blocked = check({
    RESULTS: JSON.stringify({ changes: gates(), test: { result: "failure" } }),
  });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /Blocking test: failure/);
  assert.notEqual(check({}).status, 0);
});
