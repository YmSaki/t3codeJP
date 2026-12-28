const assert = require("node:assert/strict");
const test = require("node:test");

const {
  RETRY_DELAY_MINUTES,
  retryRunnerStarvedRelease,
} = require("./retry-runner-starved-release.cjs");

const starved = {
  annotation_level: "failure",
  message: "The job was not acquired by Runner of type hosted even after multiple attempts",
};
const job = {
  id: 160418180643,
  name: "Desktop macOS arm64 / Build macOS arm64",
  conclusion: "cancelled",
  runner_id: 0,
  runner_name: "",
  steps: [],
};
const run = { id: 51886448708, conclusion: "failure", run_attempt: 1 };
const repo = { owner: "YmSaki", repo: "t3codeJP" };

async function retries({
  event = run,
  latest = {},
  jobs = [job],
  annotations = { [job.id]: [starved] },
  waits = [],
} = {}) {
  const reruns = [];
  const actions = {
    listJobsForWorkflowRunAttempt: Symbol("jobs"),
    getWorkflowRun: async () => ({ data: { ...event, status: "completed", ...latest } }),
    reRunWorkflowFailedJobs: async (params) => reruns.push(params),
  };
  const checks = { listAnnotations: Symbol("annotations") };
  const github = {
    rest: { actions, checks },
    paginate: async (method, params) => {
      if (method === actions.listJobsForWorkflowRunAttempt) {
        assert.equal(params.run_id, event.id);
        assert.equal(params.attempt_number, event.run_attempt);
        return jobs;
      }
      assert.equal(method, checks.listAnnotations);
      return annotations[params.check_run_id] ?? [];
    },
  };
  const context = { repo, payload: { workflow_run: event } };
  const core = { info() {}, notice() {}, warning() {} };
  const sleep = async (ms) => waits.push(ms);
  await retryRunnerStarvedRelease({ github, context, core, sleep });
  return reruns;
}

test("requests only failed jobs after attempts 1–4 and stops at attempt 5", async () => {
  for (const attempt of [1, 2, 3, 4, 5]) {
    const reruns = await retries({
      event: { ...run, run_attempt: attempt },
      jobs: [{ conclusion: "success" }, job, { conclusion: "skipped" }],
      annotations: {
        [job.id]: [starved, { annotation_level: "notice", message: "Capacity constraints" }],
      },
    });
    assert.deepEqual(reruns, attempt < 5 ? [{ ...repo, run_id: run.id }] : []);
  }
});

test("waits longer before each retry and re-checks the run after the wait", async () => {
  for (const attempt of [1, 2, 3, 4]) {
    const waits = [];
    await retries({ event: { ...run, run_attempt: attempt }, waits });
    assert.deepEqual(waits, [RETRY_DELAY_MINUTES[attempt - 1] * 60_000]);
  }
  assert.deepEqual(RETRY_DELAY_MINUTES, [15, 45, 90, 120]);
  const waits = [];
  assert.deepEqual(await retries({ waits, latest: { run_attempt: 2 } }), []);
  assert.equal(waits.length, 1);
});

test("requires the hosted runner failure for every unsuccessful job", async () => {
  const second = { ...job, id: 2 };
  const jobs = [job, second];
  assert.deepEqual(await retries({ jobs, annotations: { [job.id]: [starved], 2: [starved] } }), [
    { ...repo, run_id: run.id },
  ]);
  assert.deepEqual(await retries({ jobs }), []);
  for (const conclusion of ["failure", "timed_out", "action_required", null]) {
    assert.deepEqual(await retries({ jobs: [job, { ...second, conclusion }] }), []);
  }
  assert.deepEqual(await retries({ jobs: [{ conclusion: "success" }] }), []);
});

test("rejects manual cancellations, mixed causes and ambiguous annotations", async () => {
  const cancelled = { annotation_level: "failure", message: "The operation was canceled." };
  for (const list of [
    [],
    [cancelled],
    [starved, cancelled],
    [{ ...starved, annotation_level: "notice" }],
    [{ ...starved, message: "Other error: " + starved.message }],
  ]) {
    assert.deepEqual(await retries({ annotations: { [job.id]: list } }), []);
  }
});

test("requires positive evidence that the job never ran", async () => {
  for (const fields of [
    { runner_name: "GitHub Actions 123" },
    { runner_id: 123 },
    { steps: [{}] },
    { steps: undefined },
    { runner_id: undefined },
    { conclusion: "failure" },
  ]) {
    assert.deepEqual(await retries({ jobs: [{ ...job, ...fields }] }), []);
  }
});

test("ignores cancelled or successful runs, invalid attempts and stale notifications", async () => {
  for (const change of [
    { conclusion: "cancelled" },
    { conclusion: "success" },
    { run_attempt: null },
    { run_attempt: 0 },
  ]) {
    assert.deepEqual(await retries({ event: { ...run, ...change } }), []);
  }
  for (const latest of [{ run_attempt: 2 }, { status: "queued" }, { conclusion: "cancelled" }]) {
    assert.deepEqual(await retries({ latest }), []);
  }
});
