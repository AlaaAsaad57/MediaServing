// Shared log helpers, so every error line in Loki has the same field names.
//
// Never pass a whole error or request object to the logger: storage errors can
// carry signing data, and requests carry tokens. These helpers pick named fields.

const os = require("os");

const MAX_STACK_CHARS = 2000;
const MAX_CAUSES = 4;

// Some errors (a refused connection, for example) have a code and no message.
function shortMessage(err) {
  return String(err?.message || err?.code || err?.name || err);
}

function causeChain(err) {
  const messages = [];
  let cause = err?.cause;
  while (cause && messages.length < MAX_CAUSES) {
    messages.push(shortMessage(cause));
    cause = cause.cause;
  }
  return messages.join(" <- ");
}

/**
 * The log fields for one error. Spread it into a log call:
 *   log.error({ s3_key: key, ...describeError(err) }, "What failed");
 */
function describeError(err) {
  const exception = err?.constructor?.name || "Error";
  const cause = causeChain(err);
  return {
    exception,
    error_message: shortMessage(err),
    // S3 errors share one class; the name ("AccessDenied") tells them apart.
    ...(err?.name && err.name !== exception && { error_name: err.name }),
    ...(err?.code && { error_native_code: String(err.code) }),
    ...(err?.$metadata && {
      storage_status: err.$metadata.httpStatusCode,
      storage_request_id: err.$metadata.requestId,
    }),
    ...(cause && { error_cause: cause }),
    ...(err?.stack && { stack: String(err.stack).slice(0, MAX_STACK_CHARS) }),
  };
}

/**
 * Give a 4xx or 5xx reply a fixed reason. It goes on the "request completed"
 * line as `error_code`, so Loki can count each reason. The caller never sees it.
 */
function setErrorCode(request, code) {
  request._errorCode = code;
}

/**
 * Run one step of a request and put its time on the "request completed" line.
 * A step that runs more than once (a bulk upload) shows the total.
 */
async function timeStep(request, field, run) {
  const start = Date.now();
  try {
    return await run();
  } finally {
    const total = (request._timings?.[field] ?? 0) + Date.now() - start;
    request._timings = { ...request._timings, [field]: total };
  }
}

const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 };

function writeLine(line, level) {
  const out = LEVELS[level] >= LEVELS.error ? process.stderr : process.stdout;
  out.write(`${line}\n`);
}

/**
 * A small JSON logger for code that runs outside Fastify (the video worker and
 * the queue client). It writes the same field names as the app's logger.
 */
function createJsonLogger({
  component,
  level = process.env.LOG_LEVEL || "info",
  write = writeLine,
  fields = {},
}) {
  const minimum = level === "silent" ? Infinity : (LEVELS[level] ?? LEVELS.info);
  const logger = {
    child: (extra) =>
      createJsonLogger({ component, level, write, fields: { ...fields, ...extra } }),
  };
  for (const name of Object.keys(LEVELS)) {
    logger[name] = (objOrMsg, msg) => {
      if (LEVELS[name] < minimum) return;
      const isObject = objOrMsg !== null && typeof objOrMsg === "object";
      write(
        JSON.stringify({
          level: name,
          timestamp: new Date().toISOString(),
          pid: process.pid,
          hostname: os.hostname(),
          service: "media-serving",
          env: process.env.NODE_ENV || "development",
          component,
          ...fields,
          ...(isObject ? objOrMsg : {}),
          message: isObject ? msg : objOrMsg,
        }),
        name,
      );
    };
  }
  return logger;
}

/**
 * Log a crash as one JSON line. Node's own multi-line text becomes many
 * unrelated lines in Loki. The monitor event only watches: Node still prints
 * its text and still stops the process.
 */
function logCrashes(logger) {
  process.on("uncaughtExceptionMonitor", (err, origin) => {
    logger.fatal({ error_code: "process_crash", origin, ...describeError(err) }, "Process crashed");
  });
}

module.exports = { describeError, setErrorCode, timeStep, createJsonLogger, logCrashes };
