const fastify = require("fastify");
const cors = require("@fastify/cors");
const multipart = require("@fastify/multipart");
const rateLimit = require("@fastify/rate-limit");
const sharp = require("sharp");
const { authHook } = require("./middleware/auth");
const { registerMetrics } = require("./middleware/metrics");
const { registerRequestLogging } = require("./middleware/requestLogging");
const labUploadRoutes = require("./api/labUpload");
const hotspotRoutes = require("./api/hotspots");
const uploadRoutes = require("./api/upload");
const transformRoutes = require("./api/transform");
const filesRoutes = require("./api/files");
const ticketRoutes = require("./api/ticket");
const gatedUploadRoutes = require("./api/gatedUpload");
const chatRoutes = require("./api/chat");
const { isReachable } = require("./services/ticketService");
const { randomUUID } = require("crypto");
const { createRedisClient, initRedis } = require("./services/lockService");
const { ValidationError } = require("./utils/paramParser");
const { describeError, setErrorCode } = require("./utils/logging");
const { isAbort } = require("./utils/uploadAborted");

// Tune libvips internal cache so Sharp reuses decoded frames across requests.
// memory: MB of decoded pixel data to keep; items: max number of cached ops.
sharp.cache({ memory: 128, files: 20, items: 500 });

function toInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseCorsOrigin(value) {
  if (!value) return true;

  const normalized = value.trim();
  if (normalized === "true" || normalized === "*") {
    return true;
  }

  const origins = normalized
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  if (origins.length === 0) return true;
  if (origins.length === 1) return origins[0];

  return (origin, cb) => {
    if (!origin || origins.includes(origin)) {
      cb(null, true);
      return;
    }
    cb(new Error("Not allowed by CORS"), false);
  };
}

function isSocialPreviewCrawler(userAgent) {
  if (!userAgent) return false;

  return /facebookexternalhit|facebot|twitterbot|linkedinbot|slackbot|discordbot|whatsapp|telegrambot|pinterest|skypeuripreview|google-inspectiontool/i.test(
    String(userAgent),
  );
}

function isPublicMediaPath(url) {
  const pathOnly = String(url || "").split("?")[0];
  return (
    pathOnly.includes("/media/upload/") ||
    pathOnly.includes("/image/upload/") ||
    pathOnly.includes("/video/upload/")
  );
}

function buildApp(opts = {}) {
  const isProd = process.env.NODE_ENV === "production";
  const app = fastify({
    logger: {
      level: process.env.LOG_LEVEL || (isProd ? "info" : "debug"),
      // Emit level as a string ("info", "warn" …) instead of Pino's default number.
      messageKey: "message",
      formatters: {
        level: (label) => ({ level: label }),
        bindings: (bindings) => ({
          pid: bindings.pid,
          hostname: bindings.hostname,
          service: "media-serving",
          env: process.env.NODE_ENV || "development",
        }),
      },
      // ISO timestamp instead of epoch milliseconds.
      timestamp: () => `,"timestamp":"${new Date().toISOString()}"`,
      redact: {
        paths: ['req.headers["x-api-key"]', "req.headers.authorization"],
        censor: "[REDACTED]",
      },
    },
    // Use X-Request-ID / X-Correlation-ID from upstream; generate UUID otherwise.
    genReqId(req) {
      return (
        req.headers["x-request-id"] ||
        req.headers["x-correlation-id"] ||
        randomUUID()
      );
    },
    // Bind request_id to every request child-logger automatically.
    requestIdLogLabel: "request_id",
    // Disable Fastify's default "incoming request" / "request completed" lines;
    // our onRequest + onResponse hooks emit properly shaped structured logs.
    disableRequestLogging: true,
    trustProxy: process.env.TRUST_PROXY !== "false",
    ...opts,
  });

  let rateLimitRedis;
  if ((process.env.RATE_LIMIT_STORE || "redis") === "redis") {
    try {
      rateLimitRedis = createRedisClient();
      rateLimitRedis.on("error", () => {
        app.log.warn(
          {
            service: "media-serving",
            component: "RateLimitRedis",
            env: process.env.NODE_ENV,
          },
          "Rate limit Redis unavailable; limits may degrade",
        );
      });
      rateLimitRedis.connect().catch(() => {
        app.log.warn(
          {
            service: "media-serving",
            component: "RateLimitRedis",
            env: process.env.NODE_ENV,
          },
          "Rate limit Redis connection failed; limits may degrade",
        );
      });
    } catch (err) {
      app.log.warn(
        {
          service: "media-serving",
          component: "RateLimitRedis",
          env: process.env.NODE_ENV,
          error_message: err?.message,
        },
        "Rate limit Redis init failed; using plugin defaults",
      );
    }
  }

  app.register(cors, {
    origin: parseCorsOrigin(process.env.CORS_ORIGIN),
    methods: ["GET", "POST", "OPTIONS"],
    // X-Upload-Ticket is ADDED, X-API-Key is not removed: the legacy routes are
    // deliberately still serving until the cutover, and dropping their header
    // here would break browser callers mid-migration — the exact failure the
    // parallel route family exists to prevent.
    allowedHeaders: ["Content-Type", "X-API-Key", "X-Upload-Ticket", "Range"],
    exposedHeaders: ["Content-Length", "Content-Range", "Accept-Ranges"],
  });

  app.register(rateLimit, {
    global: true,
    max: toInt(process.env.RATE_LIMIT_MAX, 120),
    timeWindow: toInt(process.env.RATE_LIMIT_WINDOW_MS, 60_000),
    redis: rateLimitRedis,
    nameSpace: process.env.RATE_LIMIT_NAMESPACE || "rl:media-serving",
    keyGenerator(request) {
      const apiKey = request.headers["x-api-key"];
      return apiKey ? `k:${apiKey}` : `ip:${request.ip}`;
    },
    allowList(request) {
      // Social preview bots should not be throttled on public media endpoints.
      if (request.method !== "GET") return false;
      if (!isPublicMediaPath(request.url)) return false;
      return isSocialPreviewCrawler(request.headers["user-agent"]);
    },
    errorResponseBuilder(request, context) {
      return {
        error: "Too Many Requests",
        message: `Rate limit exceeded, retry in ${context.after}`,
        statusCode: 429,
      };
    },
  });

  // Register multipart support (120 MB file size limit — supports video uploads)
  const maxFileSize =
    Number.parseInt(process.env.UPLOAD_MAX_FILE_SIZE_MB || "120", 10) *
    1024 *
    1024;
  app.register(multipart, { limits: { fileSize: maxFileSize } });

  // ── Request lifecycle logging ────────────────────────────────────────────
  // Every route except good /health and /metrics answers; see the module.
  registerRequestLogging(app);

  // Prometheus metrics: timing hooks + GET /metrics endpoint.
  // Registered before the auth hook; /metrics is allowlisted in authHook so the
  // central Prometheus can scrape it without an API key.
  registerMetrics(app);

  // Global auth hook
  app.addHook("preHandler", authHook);

  // Health check (no auth — skipped by authHook).
  //
  // The permission store is reported but does NOT change the status code: this
  // endpoint is the container's liveness probe, and a Redis blip must not cause
  // a restart. Gated uploads fail on their own routes with 503 instead.
  app.get("/health", { config: { rateLimit: false } }, async () => ({
    status: "ok",
    ticket_store: (await isReachable()) ? "ok" : "unavailable",
  }));

  // The debug pages (/test, /compare) and the statistics page and its LogQL
  // proxy are gone: each injected the API key into unauthenticated HTML, and
  // stats additionally proxied arbitrary queries with no authentication.

  // Routes
  app.register(uploadRoutes);
  // Open upload of the AI lab (no key); see src/api/labUpload.js.
  app.register(labUploadRoutes);
  // Product touch-magnifier hotspots MVP (no key for testing); see src/api/hotspots.js.
  app.register(hotspotRoutes);
  app.register(transformRoutes);
  app.register(filesRoutes);
  // Ticket-authorized family. Ships beside the routes above; the static key is
  // never accepted under /gated/*.
  app.register(ticketRoutes);
  app.register(gatedUploadRoutes);
  // Chat attachments: a ticket-authorized upload that does no processing, plus
  // the public delivery route for the URL it returns.
  app.register(chatRoutes);

  // Global error handler
  app.setErrorHandler((error, request, reply) => {
    // The caller left during an upload. "request aborted" is already in the log.
    if (isAbort(error, request)) {
      return reply.code(499).send({ error: "Upload aborted" });
    }
    if (error instanceof ValidationError) {
      setErrorCode(request, "invalid_request");
      return reply.code(400).send({ error: error.message });
    }

    if (error.statusCode === 413) {
      return reply.code(413).send({ error: "File too large" });
    }
    // @fastify/rate-limit throws the errorResponseBuilder payload (statusCode 429).
    // Forward it as-is so the retry-after message survives; the onResponse hook
    // logs it at "warn" like every other 4xx, so no explicit log is needed here.
    if (error.statusCode === 429) {
      return reply.code(429).send(error);
    }
    // `$metadata` is on every error that comes from the storage client.
    if (error.$metadata) setErrorCode(request, "storage_error");
    request.log.error(
      {
        service: "media-serving",
        component: "ErrorHandler",
        env: process.env.NODE_ENV,
        request_id: request.id,
        url: request.url,
        http_method: request.method,
        status_code: 500,
        ...describeError(error),
      },
      "Unhandled request error",
    );
    reply.code(500).send({ error: "Internal server error" });
  });

  // Initialize Redis (non-blocking)
  initRedis();

  app.addHook("onClose", async () => {
    if (rateLimitRedis) {
      rateLimitRedis.disconnect();
    }
  });

  return app;
}

module.exports = { buildApp };
