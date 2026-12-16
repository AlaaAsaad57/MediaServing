// Runs one video job for the worker and writes its log lines.

const { describeError } = require("../utils/logging");

function jobFields(job, attempt) {
  return {
    job_id: job?.id,
    job_name: job?.name,
    // The upload or view that queued the job, so both can be found together.
    request_id: job?.data?.request_id,
    s3_key: job?.data?.originalKey,
    attempt,
    max_attempts: job?.opts?.attempts,
  };
}

function withTimeout(promise, ms, originalKey) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Video job for ${originalKey} timed out after ${ms}ms`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function runVideoJob(job, { logger, generate, timeoutMs }) {
  const { originalKey, relativePath, story, attribution } = job.data;
  // BullMQ raises attemptsMade after a try, so the first try sees 0.
  const log = logger.child(jobFields(job, (job.attemptsMade ?? 0) + 1));
  const start = Date.now();
  log.info({ story: story === true }, "Video job started");
  // `attribution` is absent for jobs enqueued by the delivery route and the
  // backfill script, which have no ticket; those must still run.
  await withTimeout(
    generate(originalKey, relativePath, { story, attribution }, log),
    timeoutMs,
    originalKey,
  );
  log.info({ duration_ms: Date.now() - start }, "Video job complete");
}

/** For the worker's "failed" event. BullMQ gives no job when a stalled one is lost. */
function logJobFailure(logger, job, err) {
  const attempt = job?.attemptsMade;
  const willRetry = job != null && attempt < (job.opts?.attempts ?? 1);
  logger[willRetry ? "warn" : "error"](
    {
      ...jobFields(job, attempt),
      error_code: "video_job_failed",
      will_retry: willRetry,
      ...(job?.processedOn &&
        job?.finishedOn && { duration_ms: job.finishedOn - job.processedOn }),
      ...describeError(err),
    },
    "Video job failed",
  );
}

module.exports = { runVideoJob, logJobFailure };
