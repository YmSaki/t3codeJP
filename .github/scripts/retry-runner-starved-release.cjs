const RUNNER_NOT_ACQUIRED =
  "The job was not acquired by Runner of type hosted even after multiple attempts";
const MAX_ATTEMPTS = 5;
// Apple Silicon shortages usually ended within about 80 minutes, so spread the
// attempts over about 5 hours instead of running them back to back.
const RETRY_DELAY_MINUTES = [15, 45, 90, 120];

function neverStarted(job) {
  return (
    job.conclusion === "cancelled" &&
    job.runner_id === 0 &&
    job.runner_name === "" &&
    Array.isArray(job.steps) &&
    job.steps.length === 0
  );
}

function onlyRunnerFailure(annotations) {
  // GitHub may also attach a capacity notice to the cancelled job.
  const errors = annotations.filter((annotation) => annotation.annotation_level !== "notice");
  return (
    errors.length > 0 &&
    errors.every(
      ({ annotation_level, message }) =>
        annotation_level === "failure" && message === RUNNER_NOT_ACQUIRED,
    )
  );
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function retryRunnerStarvedRelease({ github, context, core, sleep = wait }) {
  const run = context.payload.workflow_run;
  if (run?.conclusion !== "failure" || !Number.isInteger(run.run_attempt) || run.run_attempt < 1) {
    return;
  }
  if (run.run_attempt >= MAX_ATTEMPTS) {
    core.warning(`Run ${run.id} already ran ${run.run_attempt} times. Not retrying again.`);
    return;
  }

  const target = { ...context.repo, run_id: run.id };
  const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRunAttempt, {
    ...target,
    attempt_number: run.run_attempt,
    per_page: 100,
  });
  const failed = jobs.filter((job) => job.conclusion !== "success" && job.conclusion !== "skipped");
  if (!failed.length || !failed.every(neverStarted)) {
    core.info(`Run ${run.id} did not fail solely because of unassigned runners.`);
    return;
  }

  for (const job of failed) {
    const annotations = await github.paginate(github.rest.checks.listAnnotations, {
      ...context.repo,
      check_run_id: job.id,
      per_page: 100,
    });
    if (!onlyRunnerFailure(annotations)) {
      core.info(`Cannot confirm a hosted runner shortage as the only cause for job ${job.id}.`);
      return;
    }
  }

  const delay = RETRY_DELAY_MINUTES[run.run_attempt - 1];
  core.info(`Waiting ${delay} minutes before retrying run ${run.id}.`);
  await sleep(delay * 60_000);

  // The rerun endpoint targets the latest attempt, even if this event was delayed
  // or someone re-ran the jobs during the wait.
  const { data: latest } = await github.rest.actions.getWorkflowRun(target);
  if (
    latest.run_attempt !== run.run_attempt ||
    latest.status !== "completed" ||
    latest.conclusion !== "failure"
  ) {
    core.info(`Run ${run.id} changed since attempt ${run.run_attempt}. Skipping retry.`);
    return;
  }
  await github.rest.actions.reRunWorkflowFailedJobs(target);
  core.notice(
    `Requested retry of failed jobs for run ${run.id} (attempt ${run.run_attempt + 1} of ${MAX_ATTEMPTS}).`,
  );
}

module.exports = { RETRY_DELAY_MINUTES, retryRunnerStarvedRelease };
