const IORedis = require("ioredis");
const { createJsonLogger, describeError } = require("../utils/logging");

const queueLogger = createJsonLogger({ component: "VideoQueue" });

const QUEUE_NAME = "video-processing";

function buildJobOptions(originalKey) {
  return {
    jobId: originalKey, // dedup: re-enqueues for the same original collapse
    attempts: Number.parseInt(process.env.VIDEO_JOB_ATTEMPTS || "3", 10) || 3,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: true,
    removeOnFail: { age: Number.parseInt(process.env.VIDEO_JOB_FAIL_RETENTION_S || "86400", 10) || 86400 },
  };
}

function createQueueConnection() {
  const url = (process.env.REDIS_URL || "").trim();
  // BullMQ requires maxRetriesPerRequest: null on its blocking connection.
  const common = { maxRetriesPerRequest: null };
  if (url.startsWith("redis://") || url.startsWith("rediss://")) {
    return new IORedis(url, common);
  }
  return new IORedis({
    host: url || "127.0.0.1",
    port: Number.parseInt(process.env.REDIS_PORT || "6379", 10) || 6379,
    username: process.env.REDIS_USERNAME,
    password: process.env.REDIS_PASS,
    tls:
      process.env.REDIS_TLS === "true" || process.env.REDIS_TLS === "1"
        ? {}
        : undefined,
    ...common,
  });
}

let queue = null;
function getVideoQueue() {
  if (queue) return queue;
  try {
    const { Queue } = require("bullmq");
    queue = new Queue(QUEUE_NAME, { connection: createQueueConnection() });
    queue.on("error", (err) => {
      queueLogger.warn(describeError(err), "Queue connection error");
    });
  } catch (err) {
    queueLogger.error(describeError(err), "Could not create the video queue");
    queue = null;
  }
  return queue;
}

/**
 * Enqueue the heavy video work.
 *
 * `attribution` ({user_type, user_id, ticket_jti}) travels with the job so the
 * worker can stamp the variants it writes: they are created after the request
 * has ended, with no ticket in scope, and without this the attribution would
 * cover originals only. Identifiers only — a failed job keeps its payload for a
 * day, so contact details must not ride along; the upload log line already has
 * them.
 *
 * Two other producers enqueue without a ticket (the delivery route on a cache
 * miss, and the backfill script), so `attribution` is optional by design and the
 * worker must run happily without it.
 */
async function enqueueVideoJob({ originalKey, relativePath, story, attribution }, logger) {
  const q = getVideoQueue();
  if (!q) {
    (logger || queueLogger).warn(
      { s3_key: originalKey },
      "Video queue unavailable; skipping enqueue (variant will warm on backfill/first view)",
    );
    return;
  }
  try {
    const ENQUEUE_TIMEOUT_MS =
      Number.parseInt(process.env.VIDEO_ENQUEUE_TIMEOUT_MS || "3000", 10) || 3000;
    await Promise.race([
      q.add(
        "polish",
        {
          originalKey,
          relativePath,
          story: story === true,
          attribution: attribution || null,
          // Links the worker's lines to the request that queued the job.
          request_id: logger?.bindings?.().request_id,
        },
        buildJobOptions(originalKey),
      ),
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error(`enqueue timed out after ${ENQUEUE_TIMEOUT_MS}ms`)),
          ENQUEUE_TIMEOUT_MS,
        ),
      ),
    ]);
  } catch (err) {
    (logger || queueLogger).error(
      { s3_key: originalKey, error_code: "enqueue_failed", ...describeError(err) },
      "Failed to enqueue video job",
    );
  }
}

module.exports = {
  QUEUE_NAME,
  buildJobOptions,
  createQueueConnection,
  getVideoQueue,
  enqueueVideoJob,
};
