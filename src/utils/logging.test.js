const test = require("node:test");
const assert = require("node:assert/strict");

const { describeError, createJsonLogger } = require("./logging");

function capture(options) {
  const lines = [];
  const logger = createJsonLogger({ ...options, write: (line) => lines.push(JSON.parse(line)) });
  return { lines, logger };
}

test("describeError keeps the stack, so the failing line of code is in the log", () => {
  const err = new TypeError("boom");
  const fields = describeError(err);
  assert.equal(fields.exception, "TypeError");
  assert.equal(fields.error_message, "boom");
  assert.match(fields.stack, /logging\.test\.js/);
});

test("describeError keeps the storage error name, status and request id", () => {
  const err = new Error("Access Denied");
  err.name = "AccessDenied";
  err.$metadata = { httpStatusCode: 403, requestId: "REQ1" };
  const fields = describeError(err);
  assert.equal(fields.error_name, "AccessDenied");
  assert.equal(fields.storage_status, 403);
  assert.equal(fields.storage_request_id, "REQ1");
});

test("describeError names every cause, also one that has only a code", () => {
  const root = Object.assign(new Error(""), { code: "ECONNREFUSED" });
  const middle = new Error("max retries", { cause: root });
  const err = new Error("Permission store unavailable", { cause: middle });
  assert.equal(describeError(err).error_cause, "max retries <- ECONNREFUSED");
});

test("describeError accepts a thrown value that is not an Error", () => {
  assert.equal(describeError("text").error_message, "text");
  assert.equal(describeError(undefined).error_message, "undefined");
});

test("the worker logger writes the same field names as the app logger", () => {
  const { lines, logger } = capture({ component: "VideoWorker" });
  logger.error({ job_id: "a" }, "Video job failed");
  const [line] = lines;
  assert.equal(line.level, "error");
  assert.equal(line.message, "Video job failed");
  assert.equal(line.service, "media-serving");
  assert.equal(line.component, "VideoWorker");
  assert.equal(line.job_id, "a");
  assert.match(line.timestamp, /^\d{4}-\d\d-\d\dT.*Z$/);
});

test("a child logger adds its fields to every line", () => {
  const { lines, logger } = capture({ component: "VideoWorker" });
  logger.child({ job_id: "a" }).info("started");
  assert.equal(lines[0].job_id, "a");
  assert.equal(lines[0].message, "started");
});

test("lines below the configured level are not written", () => {
  const { lines, logger } = capture({ component: "x", level: "warn" });
  logger.info("hidden");
  logger.warn("shown");
  assert.deepEqual(lines.map((l) => l.message), ["shown"]);
});
