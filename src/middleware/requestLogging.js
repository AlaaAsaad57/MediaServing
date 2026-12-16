// One "incoming request" line and one "request completed" line per request, or
// one "request aborted" line when the caller leaves during an upload.

const { setErrorCode } = require("../utils/logging");

// Docker and Prometheus call these all day. In December 2026 they were 69% of
// the log. A good answer says nothing, so only a failed one is written.
const PROBE_PATHS = new Set(["/health", "/metrics"]);

const DEFAULT_SLOW_REQUEST_MS = 5000;

const CODE_BY_STATUS = {
  400: "bad_request",
  403: "forbidden",
  404: "file_not_found",
  413: "file_too_large",
  415: "unsupported_type",
  416: "range_not_satisfiable",
  429: "rate_limited",
  499: "client_aborted",
  500: "internal_error",
  503: "unavailable",
};

function slowRequestMs() {
  const parsed = Number.parseInt(process.env.SLOW_REQUEST_MS || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SLOW_REQUEST_MS;
}

function pathOf(request) {
  return String(request.url || "").split("?")[0];
}

function decoded(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

// Mistakes in the app that builds the URL. They look like a missing file, but no
// file is missing. nginx turns "https://" into "https:/", so one slash counts.
function badUrlCode(path) {
  const text = decoded(path);
  if (/https?:\//i.test(text)) return "double_url";
  if (/\/(\{|\[object )/.test(text)) return "object_as_path";
  return null;
}

function errorCodeFor(request, status) {
  const path = pathOf(request);
  if (status === 404 || status === 400) {
    const badUrl = badUrlCode(path);
    if (badUrl) return badUrl;
  }
  if (request._errorCode) return request._errorCode;
  if (status === 404 && request.is404) return "route_not_found";
  if (status === 401) {
    return request.headers["x-api-key"] ? "api_key_rejected" : "api_key_missing";
  }
  if (status === 403 && path.startsWith("/gated/") && !request.headers["x-upload-ticket"]) {
    return "ticket_missing";
  }
  return CODE_BY_STATUS[status] || `http_${status}`;
}

function requestFields(request) {
  return {
    component: "HttpServer",
    http_method: request.method,
    url: request.url,
    path: pathOf(request),
    ip: request.ip,
  };
}

function durationMs(request) {
  return Date.now() - (request._startTime ?? Date.now());
}

// Marks how many bytes of a kept-open connection belong to earlier requests.
// The count cannot start in onRequest: by then Node has often read the first
// 64 KB of the body.
const kBytesOfEarlierRequests = Symbol("bytesOfEarlierRequests");

function bytesReceived(request) {
  const socket = request.raw.socket;
  return (socket?.bytesRead ?? 0) - (socket?.[kBytesOfEarlierRequests] ?? 0);
}

function hasBody(request) {
  return request.method !== "GET" && request.method !== "HEAD";
}

function registerRequestLogging(app) {
  app.addHook("onRequest", (request, reply, done) => {
    request._startTime = Date.now();
    // Echo the correlation ID so callers can trace their requests end-to-end.
    reply.header("X-Request-ID", request.id);
    const level = PROBE_PATHS.has(pathOf(request)) ? "debug" : "info";
    request.log[level](
      { ...requestFields(request), user_agent: request.headers["user-agent"] },
      "incoming request",
    );
    done();
  });

  // Uploads only. A browser drops image requests all the time when the user
  // scrolls, and those still get their "request completed" line.
  app.addHook("onRequestAbort", (request, done) => {
    if (hasBody(request)) {
      setErrorCode(request, "client_aborted");
      request._abortLogged = true;
      request.log.warn(
        {
          ...requestFields(request),
          user_agent: request.headers["user-agent"],
          error_code: "client_aborted",
          duration_ms: durationMs(request),
          // Read from the socket, so headers are counted too.
          bytes_received: bytesReceived(request),
          content_length: Number(request.headers["content-length"]) || undefined,
          ...request._timings,
          ...request._logExtra,
        },
        "request aborted",
      );
    }
    done();
  });

  // Level follows the status code. Route handlers may attach extra fields via
  // request._logExtra (e.g. cache_status), which are merged in here.
  app.addHook("onResponse", (request, reply, done) => {
    const status_code = reply.statusCode;
    const duration_ms = durationMs(request);
    const failed = status_code >= 400;
    const slow = duration_ms > slowRequestMs();

    let level = "info";
    if (status_code >= 500) level = "error";
    else if (failed || slow) level = "warn";
    else if (PROBE_PATHS.has(pathOf(request))) level = "debug";
    // The "request aborted" line already says everything.
    if (request._abortLogged) level = "debug";

    request.log[level](
      {
        ...requestFields(request),
        status_code,
        duration_ms,
        ...(failed && { error_code: errorCodeFor(request, status_code) }),
        ...(slow && { slow: true }),
        ...request._timings,
        ...request._logExtra,
      },
      "request completed",
    );
    const socket = request.raw.socket;
    if (socket) socket[kBytesOfEarlierRequests] = socket.bytesRead;
    done();
  });
}

module.exports = { registerRequestLogging };
