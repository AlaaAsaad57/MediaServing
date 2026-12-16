const test = require("node:test");
const assert = require("node:assert/strict");

const { createJsonLogger } = require("../utils/logging");
const { runVideoJob, logJobFailure } = require("./videoJobRunner");

function capture() {
  const lines = [];
  const logger = createJsonLogger({
    component: "VideoWorker",
    write: (line) => lines.push(JSON.parse(line)),
  });
  return { lines, logger };
}
const job = (extra = {}) => ({
  id: "originals/a.mp4",
  name: "polish",
  attemptsMade: 0,
  opts: { attempts: 3 },
  data: { originalKey: "originals/a.mp4", relativePath: "a.mp4", request_id: "req-1" },
  ...extra,
});

test("every line of a job names the job, the attempt and the upload request", async () => {
  const { lines, logger } = capture();
  await runVideoJob(job({ attemptsMade: 1 }), {
    logger,
    timeoutMs: 1000,
    generate: async (_key, _path, _opts, log) => log.info("inside"),
  });
  assert.deepEqual(lines.map((l) => l.message), ["Video job started", "inside", "Video job complete"]);
  for (const line of lines) {
    assert.equal(line.job_id, "originals/a.mp4");
    assert.equal(line.request_id, "req-1");
    assert.equal(line.attempt, 2);
    assert.equal(line.max_attempts, 3);
  }
  assert.equal(typeof lines[2].duration_ms, "number");
});

test("a job over its time limit is rejected", async () => {
  const { logger } = capture();
  await assert.rejects(
    runVideoJob(job(), { logger, timeoutMs: 20, generate: () => new Promise(() => {}) }),
    /timed out after 20ms/,
  );
});

test("a failure that will be tried again is a warning; the last one is an error", () => {
  const { lines, logger } = capture();
  const err = new Error("variants failed", { cause: new Error("ffmpeg exit 1") });
  logJobFailure(logger, job({ attemptsMade: 1 }), err);
  logJobFailure(logger, job({ attemptsMade: 3 }), err);
  assert.deepEqual(lines.map((l) => [l.level, l.will_retry, l.attempt]), [
    ["warn", true, 1],
    ["error", false, 3],
  ]);
  assert.equal(lines[1].error_code, "video_job_failed");
  assert.equal(lines[1].error_cause, "ffmpeg exit 1");
  assert.ok(lines[1].stack);
});

test("a failure without a job object is still logged", () => {
  const { lines, logger } = capture();
  logJobFailure(logger, undefined, new Error("stalled"));
  assert.equal(lines[0].level, "error");
  assert.equal(lines[0].error_message, "stalled");
});
