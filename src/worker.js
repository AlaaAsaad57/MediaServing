require("./config/env");
const http = require("http");
const client = require("prom-client");
const { Worker } = require("bullmq");
const { QUEUE_NAME, createQueueConnection } = require("./services/videoQueue");
const { generatePolishedVariants } = require("./services/videoJobs");
const { runVideoJob, logJobFailure } = require("./services/videoJobRunner");
const { createJsonLogger, describeError, logCrashes } = require("./utils/logging");
const { jobsProcessed, jobsFailed, jobDuration } = require("./services/videoMetrics");

// The worker is a separate process with its own in-memory prom-client registry.
// Register the runtime metrics (process_*/nodejs_*) here too so Prometheus can
// scrape worker resource usage, and expose them over a tiny /metrics endpoint —
// the web `app` process cannot see this process's counters.
client.collectDefaultMetrics();

const logger = createJsonLogger({ component: "VideoWorker" });
logCrashes(logger);

// JOB concurrency — how many jobs run at once. Deliberately a different key from
// VIDEO_PREPROCESS_CONCURRENCY, which is the per-job TASK fan-out: one value
// serving both meanings multiplied the live ffmpeg children (jobs x tasks)
// instead of bounding them.
const concurrency = Math.max(
  1,
  Number.parseInt(process.env.VIDEO_JOB_CONCURRENCY || "2", 10) || 2,
);

// A job that never finishes would hold its slot, and its memory, forever — the
// duration limit that used to bound this was dropped at upload. Set ABOVE the
// per-ffmpeg timeout (VIDEO_FFMPEG_TIMEOUT_MS, 120s by default), which already
// SIGKILLs its own child: by the time this fires, the child that caused it has
// already been killed by its own timer, so the slot is released with nothing
// left running.
const JOB_TIMEOUT_MS = Math.max(
  1000,
  Number.parseInt(process.env.VIDEO_JOB_TIMEOUT_MS || "300000", 10) || 300000,
);

const worker = new Worker(
  QUEUE_NAME,
  async (job) => {
    const end = jobDuration.startTimer();
    try {
      await runVideoJob(job, {
        logger,
        generate: generatePolishedVariants,
        timeoutMs: JOB_TIMEOUT_MS,
      });
      jobsProcessed.inc();
    } catch (err) {
      jobsFailed.inc();
      throw err;
    } finally {
      end();
    }
  },
  { connection: createQueueConnection(), concurrency },
);

worker.on("failed", (job, err) => logJobFailure(logger, job, err));

// The worker stopped in the middle of this job (a crash or a kill).
worker.on("stalled", (jobId) => {
  logger.warn({ job_id: jobId, error_code: "video_job_stalled" }, "Video job stalled");
});

worker.on("error", (err) => {
  logger.error(describeError(err), "Worker error");
});

// ── Metrics endpoint ─────────────────────────────────────────────────────────
// Prometheus pull model: expose this process's registry on its own port so the
// queue_* and worker runtime metrics are scrapeable as a separate target.
const METRICS_PORT = Math.max(
  1,
  Number.parseInt(process.env.WORKER_METRICS_PORT || "9091", 10) || 9091,
);
const metricsServer = http.createServer(async (req, res) => {
  if (req.method === "GET" && (req.url === "/metrics" || req.url === "/")) {
    try {
      const body = await client.register.metrics();
      res.writeHead(200, { "Content-Type": client.register.contentType });
      res.end(body);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(String(err && err.message ? err.message : err));
    }
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not Found");
});
metricsServer.on("error", (err) => {
  logger.error({ port: METRICS_PORT, ...describeError(err) }, "Metrics server error");
});
metricsServer.listen(METRICS_PORT, () => {
  logger.info({ port: METRICS_PORT }, "Worker metrics endpoint listening");
});

async function shutdown(signal) {
  logger.info({ signal }, "Worker shutting down");
  metricsServer.close();
  await worker.close();
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

logger.info({ queue: QUEUE_NAME, concurrency }, "Video worker started");
