// Re-runs a failed fork release whose only failures are jobs that GitHub never gave a
// hosted runner. macOS arm64 capacity runs short at times: the job waits about 15 minutes,
// is cancelled with the annotation below, and the whole release is skipped until the next
// scheduled run. Real build or test failures are never retried.
const RUNNER_NOT_ACQUIRED = /was not acquired by Runner of type hosted/i;

// The original run plus two re-runs.
const MAX_ATTEMPTS = 3;

async function wasRunnerStarved({ github, context, job }) {
  // A job that never started has no steps and no runner. Its check run carries the reason.
  if (job.conclusion !== "cancelled" || job.runner_name || (job.steps?.length ?? 0) > 0) {
    return false;
  }
  const annotations = await github.paginate(github.rest.checks.listAnnotations, {
    ...context.repo,
    check_run_id: job.id,
    per_page: 100,
  });
  return annotations.some((annotation) => RUNNER_NOT_ACQUIRED.test(annotation.message ?? ""));
}

async function retryRunnerStarvedRelease({ github, context, core }) {
  const run = context.payload.workflow_run;
  if (!run || run.conclusion !== "failure") {
    core.info(`Run concluded ${run?.conclusion ?? "unknown"}. Nothing to retry.`);
    return { retried: false, reason: "not-failed" };
  }
  if (run.run_attempt >= MAX_ATTEMPTS) {
    core.warning(`Run ${run.id} already ran ${run.run_attempt} times. Not retrying again.`);
    return { retried: false, reason: "attempts-exhausted" };
  }

  const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRunAttempt, {
    ...context.repo,
    run_id: run.id,
    attempt_number: run.run_attempt,
    per_page: 100,
  });
  const failed = jobs.filter(
    (job) => job.conclusion === "failure" || job.conclusion === "cancelled",
  );
  if (failed.length === 0) {
    core.info(`Run ${run.id} has no failed or cancelled jobs. Nothing to retry.`);
    return { retried: false, reason: "no-failed-jobs" };
  }

  for (const job of failed) {
    if (!(await wasRunnerStarved({ github, context, job }))) {
      core.info(`${job.name} failed for another reason. Leaving run ${run.id} as it is.`);
      return { retried: false, reason: "other-failure" };
    }
  }

  const names = failed.map((job) => job.name).join(", ");
  core.notice(`No hosted runner picked up ${names}. Re-running the failed jobs of ${run.id}.`);
  await github.rest.actions.reRunWorkflowFailedJobs({ ...context.repo, run_id: run.id });
  return { retried: true, reason: "runner-not-acquired" };
}

module.exports = { MAX_ATTEMPTS, retryRunnerStarvedRelease, wasRunnerStarved };
