const assert = require("node:assert/strict");
const test = require("node:test");

const { MAX_ATTEMPTS, retryRunnerStarvedRelease } = require("./retry-runner-starved-release.cjs");

const STARVED = "The job was not acquired by Runner of type hosted even after multiple attempts";

function starvedJob(id, name = "Desktop macOS arm64 / Build macOS arm64") {
  return { id, name, conclusion: "cancelled", runner_name: "", steps: [] };
}

function harness({ run, jobs, annotations = {} }) {
  const calls = { reruns: [], jobQueries: [] };
  const listJobsForWorkflowRunAttempt = Symbol("jobs");
  const listAnnotations = Symbol("annotations");
  const github = {
    rest: {
      actions: {
        listJobsForWorkflowRunAttempt,
        reRunWorkflowFailedJobs: async (params) => calls.reruns.push(params),
      },
      checks: { listAnnotations },
    },
    paginate: async (method, params) => {
      if (method === listJobsForWorkflowRunAttempt) {
        calls.jobQueries.push(params);
        return jobs;
      }
      if (method === listAnnotations) return annotations[params.check_run_id] ?? [];
      throw new Error("unexpected paginate call");
    },
  };
  const logs = [];
  const core = {
    info: (message) => logs.push(["info", message]),
    notice: (message) => logs.push(["notice", message]),
    warning: (message) => logs.push(["warning", message]),
  };
  const context = { repo: { owner: "YmSaki", repo: "t3codeJP" }, payload: { workflow_run: run } };
  return { github, context, core, calls, logs };
}

const failedRun = (attempt = 1) => ({
  id: 48527925662,
  conclusion: "failure",
  run_attempt: attempt,
});

test("re-runs a release whose only failure never got a hosted runner", async () => {
  const h = harness({
    run: failedRun(),
    jobs: [
      {
        id: 1,
        name: "Desktop Windows x64 / Build Windows x64",
        conclusion: "success",
        steps: [{}],
      },
      starvedJob(2),
      { id: 3, name: "Publish fork release", conclusion: "skipped", steps: [] },
    ],
    annotations: { 2: [{ message: STARVED }, { message: "Due to capacity constraints" }] },
  });
  const result = await retryRunnerStarvedRelease(h);
  assert.deepEqual(result, { retried: true, reason: "runner-not-acquired" });
  assert.deepEqual(h.calls.reruns, [{ owner: "YmSaki", repo: "t3codeJP", run_id: 48527925662 }]);
  assert.equal(h.calls.jobQueries[0].attempt_number, 1);
});

test("leaves a real build failure alone", async () => {
  const h = harness({
    run: failedRun(),
    jobs: [
      starvedJob(2),
      {
        id: 4,
        name: "Desktop Windows x64 / Verify",
        conclusion: "failure",
        runner_name: "r",
        steps: [{}],
      },
    ],
    annotations: { 2: [{ message: STARVED }] },
  });
  assert.equal((await retryRunnerStarvedRelease(h)).reason, "other-failure");
  assert.deepEqual(h.calls.reruns, []);
});

test("leaves a job cancelled for another reason alone", async () => {
  const h = harness({
    run: failedRun(),
    jobs: [starvedJob(2)],
    annotations: { 2: [{ message: "The operation was canceled." }] },
  });
  assert.equal((await retryRunnerStarvedRelease(h)).reason, "other-failure");
  assert.deepEqual(h.calls.reruns, []);
});

test("leaves a job that started and was then cancelled alone", async () => {
  const h = harness({
    run: failedRun(),
    jobs: [{ ...starvedJob(2), runner_name: "GitHub Actions 1000025913", steps: [{}] }],
    annotations: { 2: [{ message: STARVED }] },
  });
  assert.equal((await retryRunnerStarvedRelease(h)).reason, "other-failure");
  assert.deepEqual(h.calls.reruns, []);
});

test("stops after the last allowed attempt", async () => {
  const h = harness({ run: failedRun(MAX_ATTEMPTS), jobs: [starvedJob(2)] });
  assert.equal((await retryRunnerStarvedRelease(h)).reason, "attempts-exhausted");
  assert.deepEqual(h.calls.reruns, []);
  assert.deepEqual(h.calls.jobQueries, []);
});

test("does nothing for a run that did not fail", async () => {
  const h = harness({ run: { ...failedRun(), conclusion: "success" }, jobs: [] });
  assert.equal((await retryRunnerStarvedRelease(h)).reason, "not-failed");
  assert.deepEqual(h.calls.reruns, []);
});
