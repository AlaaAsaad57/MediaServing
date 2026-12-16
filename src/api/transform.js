const {
  parseChainedTransformations,
  resolveQAuto,
  ValidationError,
  isVideoPath,
  isTransformationSegment,
  VALID_IMAGE_FORMATS,
} = require("../utils/paramParser");
const { generateDerivedKey } = require("../utils/hashGenerator");
const { getObjectBuffer, getObjectStream } = require("../storage/s3Client");
const {
  isInlineSafeContentType,
  isInlineSafeExtension,
  sniff,
  SIGNATURE_BYTES,
} = require("../utils/byteSniffer");
const { describeError, setErrorCode, timeStep } = require("../utils/logging");
const { parseSingleRangeHeader } = require("../utils/rangeRequest");
const {
  checkCache,
  getFromCache,
  getFromCacheIfExists,
  getCacheMetadata,
  saveToCache,
} = require("../services/cacheService");
const { acquireLock, releaseLock } = require("../services/lockService");
const { processImage } = require("../processors/imageProcessor");
const {
  processVideo,
  extractSnapshot,
} = require("../processors/videoProcessor");
const {
  snapshotCacheKey,
  webpCacheKey,
  tinyPosterCacheKey,
  tinyFromPoster,
  createWebpPosterVariant,
  previewParams,
  fullParams,
  SNAPSHOT_SECOND,
  instantCacheKey,
} = require("../services/videoPreprocessor");
const {
  storyVideoCacheKey,
  storyFallbackVideoCacheKey,
  storyFallbackVideoParams,
  storyVideoParams,
} = require("../services/storyVideoService");
const { enqueueVideoJob } = require("../services/videoQueue");
const {
  resolvePlaceholderSize,
  renderPlaceholder,
} = require("../services/placeholderImage");

function setMediaCacheHeaders(reply) {
  reply.header(
    "Cache-Control",
    process.env.MEDIA_CACHE_CONTROL ||
      "public, max-age=31536000, s-maxage=31536000, immutable",
  );
}

function setPendingCacheHeaders(reply) {
  reply.header(
    "Cache-Control",
    process.env.MEDIA_PENDING_CACHE_CONTROL ||
      "public, max-age=5, must-revalidate",
  );
}

const PLACEHOLDER_REASONS = {
  NOT_FOUND: "not-found",
  STORAGE: "storage-error",
  PROCESS: "process-error",
};

// The same reasons as they appear in the log, next to every other error_code.
const ERROR_CODE_BY_REASON = {
  [PLACEHOLDER_REASONS.NOT_FOUND]: "file_not_found",
  [PLACEHOLDER_REASONS.STORAGE]: "storage_error",
  [PLACEHOLDER_REASONS.PROCESS]: "processing_failed",
};

// What a file that could not be processed really is. The first characters tell
// an HTML or JSON error page, saved as an image, from a damaged image.
function describeSource(original) {
  if (!original) return {};
  const head = original.buffer.subarray(0, SIGNATURE_BYTES);
  return {
    source_bytes: original.buffer.length,
    source_content_type: original.contentType,
    source_kind: sniff(head).kind || "unrecognised",
    source_head: head.subarray(0, 40).toString("latin1").replace(/[^\x20-\x7E]/g, "."),
  };
}

// Only still-image sources get a placeholder. `isInlineSafeExtension` also
// admits mp4/mov/webm, and an image body in place of a missing video would be
// wrong (design D14).
const PLACEHOLDER_IMAGE_EXTENSIONS = new Set([
  "jpg",
  "jpeg",
  "jpe",
  "png",
  "gif",
  "webp",
  "avif",
  "svg",
]);

// Video targets that produce a still frame. Byte targets keep their JSON
// errors: a <video> element cannot play a WebP (design D7).
const PLACEHOLDER_VIDEO_TARGETS = new Set(["snapshot", "webp", "tiny"]);

function isPlaceholderImageExtension(filePath) {
  const extension = String(filePath || "")
    .split(".")
    .pop();
  if (!extension) return false;
  return PLACEHOLDER_IMAGE_EXTENSIONS.has(extension.toLowerCase());
}

// `nosniff` does not help when the declared type *is* text/html, so the
// disposition is decided by the stored content type: recognised safe image and
// video types render, everything else downloads. Without a content type the
// caller is telling us it produced the bytes itself (a transform output), which
// is inline-safe by construction.
function setImageDeliveryHeaders(reply, contentType) {
  // Social preview crawlers can be strict about image response metadata.
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Cross-Origin-Resource-Policy", "cross-origin");
  const inline =
    contentType === undefined || isInlineSafeContentType(contentType);
  reply.header("Content-Disposition", inline ? "inline" : "attachment");
}

function isSocialCrawler(request) {
  const userAgent = String(request?.headers?.["user-agent"] || "");
  if (!userAgent) return false;

  return /facebookexternalhit|facebot|twitterbot|linkedinbot|slackbot|discordbot|whatsapp|telegrambot|pinterest|skypeuripreview|google-inspectiontool/i.test(
    userAgent,
  );
}

function isSvgPath(filePath) {
  const ext = filePath.split(".").pop();
  return ext != null && ext.toLowerCase() === "svg";
}

function resolveDefaultImageFormat(request) {
  if (isSocialCrawler(request)) {
    return (process.env.SOCIAL_IMAGE_DEFAULT_FORMAT || "jpg").toLowerCase();
  }
  return "webp";
}

function setVideoDeliveryHeaders(reply) {
  reply.header("Accept-Ranges", "bytes");
}

function applyVideoBodyHeaders(reply, contentType, variantName, cacheStatus) {
  reply.header("Content-Type", contentType);
  if (cacheStatus === "PENDING") {
    setPendingCacheHeaders(reply);
  } else {
    setMediaCacheHeaders(reply);
  }
  setVideoDeliveryHeaders(reply);
  reply.header("X-Video-Target", variantName);
  reply.header("X-Cache", cacheStatus);
}

function sendVideoBuffer(
  reply,
  { buffer, contentType, variantName, cacheStatus, range, totalLength },
) {
  applyVideoBodyHeaders(reply, contentType, variantName, cacheStatus);

  if (range?.kind === "partial") {
    reply.code(206);
    reply.header("Content-Range", range.headerValue);
    reply.header("Content-Length", String(range.contentLength));
    return reply.send(buffer);
  }

  reply.header("Content-Length", String(totalLength ?? buffer.length));
  return reply.send(buffer);
}

/**
 * Stream a video body straight from storage to the client.
 *
 * The buffered sibling above loads the whole object into heap first. That was
 * harmless while uploads were capped at 10 MB and is not at 100 MB: this route
 * is unauthenticated and crawlers are exempt from rate limiting, so a handful of
 * range-less requests for one warm object would be enough to exhaust the
 * process. Piping keeps memory flat and lets backpressure park bytes in the
 * socket rather than the heap.
 */
function sendVideoStream(
  reply,
  { stream, contentType, variantName, cacheStatus, range, totalLength },
) {
  applyVideoBodyHeaders(reply, contentType, variantName, cacheStatus);

  if (range?.kind === "partial") {
    reply.code(206);
    reply.header("Content-Range", range.headerValue);
    reply.header("Content-Length", String(range.contentLength));
    return reply.send(stream);
  }

  if (totalLength != null) {
    reply.header("Content-Length", String(totalLength));
  }
  return reply.send(stream);
}

/**
 * Parse the wildcard path after `upload/` into Cloudinary-style chained
 * transformation segments and a file path (public_id).
 *
 * URL pattern: /<resource_type>/upload/<t1>/<t2>/.../<public_id>
 *
 * A segment is treated as a transformation group when every comma-separated
 * token matches a known transformation key (w_300, h_200, fl_lossy, etc.).
 * The first non-transformation segment (and everything after it) forms the
 * file path.
 */
function parsePath(wildcard) {
  if (!wildcard) return { transformationSegments: [], filePath: "" };

  const segments = wildcard.split("/").filter(Boolean);
  let filePathStart = 0;

  for (let i = 0; i < segments.length; i++) {
    if (isTransformationSegment(segments[i])) {
      filePathStart = i + 1;
    } else {
      break;
    }
  }

  return {
    transformationSegments: segments.slice(0, filePathStart),
    filePath: segments.slice(filePathStart).join("/"),
  };
}

function resolveVideoTarget(request) {
  let rawTarget = request?.query?.target;
  if (Array.isArray(rawTarget)) {
    rawTarget = rawTarget[0];
  }

  if ((rawTarget == null || rawTarget === "") && request?.raw?.url) {
    const qIndex = request.raw.url.indexOf("?");
    if (qIndex !== -1) {
      const search = request.raw.url.slice(qIndex + 1);
      const params = new URLSearchParams(search);
      rawTarget = params.get("target") || "";
    }
  }

  return String(rawTarget || "")
    .trim()
    .toLowerCase();
}

/** Wait for another worker to finish, then serve from cache or 503.
 * opts.request  — the Fastify request object (for stampLogExtra)
 * opts.filePath — the resolved file path (for stampLogExtra)
 */
async function serveFromCacheOrWait(derivedKey, reply, opts = {}) {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const hit = await checkCache(derivedKey);
  if (hit) {
    if (opts.video === true) {
      const metadata = await getCacheMetadata(derivedKey);
      const totalLength = Number(metadata.contentLength || 0);
      const range = parseSingleRangeHeader(opts.rangeHeader, totalLength);

      if (range.kind === "invalid" || range.kind === "unsatisfiable") {
        stampLogExtra(opts.request, {
          isVideo: true,
          filePath: opts.filePath,
          cacheStatus: "HIT",
          videoTarget: opts.variantName,
        });
        reply.code(416);
        setVideoDeliveryHeaders(reply);
        reply.header("Content-Range", `bytes */${totalLength}`);
        return reply.send({ error: "Requested range not satisfiable" });
      }

      const { buffer, contentType } = await getFromCache(derivedKey, {
        range: range.kind === "partial" ? range.storageRange : undefined,
      });

      stampLogExtra(opts.request, {
        isVideo: true,
        filePath: opts.filePath,
        cacheStatus: "HIT",
        videoTarget: opts.variantName,
      });
      return sendVideoBuffer(reply, {
        buffer,
        contentType,
        variantName: opts.variantName,
        cacheStatus: "HIT",
        range,
        totalLength,
      });
    }

    const { buffer, contentType } = await getFromCache(derivedKey);
    reply.header("Content-Type", contentType);
    setMediaCacheHeaders(reply);
    reply.header("X-Cache", "HIT");
    stampLogExtra(opts.request, {
      isVideo: false,
      filePath: opts.filePath,
      cacheStatus: "HIT",
    });
    return reply.send(buffer);
  }
  opts.log?.warn(
    {
      service: "media-serving",
      component: "TransformRoute",
      env: process.env.NODE_ENV,
      derived_key: derivedKey,
    },
    "Lock wait timeout — processing still in progress, returning 503",
  );
  setErrorCode(opts.request, "lock_wait_timeout");
  stampLogExtra(opts.request, {
    isVideo: opts.video === true,
    filePath: opts.filePath,
    cacheStatus: "PROCESSING",
    ...(opts.variantName != null && { videoTarget: opts.variantName }),
  });
  return reply
    .code(503)
    .send({ error: "Processing in progress, try again shortly" });
}

function stampLogExtra(
  request,
  { isVideo, filePath, cacheStatus, videoTarget },
) {
  // Only HIT → "warm" and MISS → "cold" are meaningful for cache-ratio stats.
  // BYPASS (SVG passthrough), PROCESSING (lock wait 503), and ERROR (uncaught
  // exception) are labelled "bypass" so the Loki warm/cold queries —
  // which filter `transformed=~"warm|cold"` — naturally exclude them,
  // preventing inflation of either counter.
  const transformedLabel =
    cacheStatus === "HIT"
      ? "warm"
      : cacheStatus === "MISS"
        ? "cold"
        : cacheStatus === "PENDING"
          ? "pending"
          : "bypass";

  request._logExtra = {
    component: "TransformRoute",
    resource_type: isVideo ? "video" : "image",
    file_path: filePath,
    ...(isVideo && videoTarget != null && { video_target: videoTarget }),
    transformed: transformedLabel,
    cache_status: String(cacheStatus),
    pre_processed: cacheStatus === "HIT" ? "yes" : "no",
  };
}

/**
 * Send a size-matched placeholder image in place of a JSON error body.
 *
 * The response keeps its real status code, so a browser still renders the
 * body inside an <img> while CloudFront files it under the short error TTL
 * rather than the aggressive 200 path. It sends `no-store` and never calls
 * `saveToCache`, so no layer can hold the placeholder once the real image
 * comes back (design D1, D2, D3).
 */
async function sendPlaceholder(
  request,
  reply,
  {
    statusCode,
    filePath,
    params,
    reason,
    fallbackError,
    isVideo = false,
    videoTarget,
  },
) {
  const cacheStatus =
    reason === PLACEHOLDER_REASONS.NOT_FOUND ? "NOT_FOUND" : "ERROR";

  stampLogExtra(request, { isVideo, filePath, cacheStatus, videoTarget });
  request._logExtra.placeholder = "yes";
  request._logExtra.placeholder_reason = reason;
  setErrorCode(request, ERROR_CODE_BY_REASON[reason]);

  try {
    const { width, height } = resolvePlaceholderSize(params);
    const requestedFormat =
      typeof params?.f === "string" &&
      VALID_IMAGE_FORMATS.has(params.f) &&
      params.f !== "svg"
        ? params.f
        : resolveDefaultImageFormat(request);

    const { buffer, contentType } = await renderPlaceholder({
      width,
      height,
      format: requestedFormat,
      quality: typeof params?.q === "number" ? params.q : undefined,
    });

    reply.header("Content-Type", contentType);
    reply.header(
      "Cache-Control",
      process.env.PLACEHOLDER_CACHE_CONTROL || "no-store",
    );
    setImageDeliveryHeaders(reply);
    reply.header("X-Placeholder", "1");
    reply.header("X-Placeholder-Reason", reason);
    reply.header("X-Cache", cacheStatus);
    if (isVideo && videoTarget != null) {
      reply.header("X-Video-Target", videoTarget);
    }

    return reply.code(statusCode).send(buffer);
  } catch (err) {
    // The placeholder is a nicety. It must never turn a clean 404 into a 500,
    // so fall back to the JSON body this call site used to send (design D13).
    request.log?.error(
      {
        service: "media-serving",
        component: "TransformRoute",
        env: process.env.NODE_ENV,
        request_id: request.id,
        file_path: filePath,
        ...describeError(err),
      },
      "Placeholder render failed, falling back to JSON error",
    );
    request._logExtra.placeholder = "failed";
    return reply.code(statusCode).send({ error: fallbackError });
  }
}

async function transformRoutes(fastify) {
  const routeConfig = {
    config: {
      rateLimit: {
        max: Number.parseInt(process.env.TRANSFORM_RATE_LIMIT_MAX || "120", 10),
        timeWindow: Number.parseInt(
          process.env.TRANSFORM_RATE_LIMIT_WINDOW_MS || "60000",
          10,
        ),
      },
    },
  };

  // ──────────────────────────────────────────────────────────────────────
  //  Unified request handler
  // ──────────────────────────────────────────────────────────────────────

  async function handleRequest(request, reply) {
    let resourceType = request.params.resourceType;
    const wildcard = request.params["*"];

    if (!wildcard) {
      setErrorCode(request, "empty_path");
      return reply.code(400).send({ error: "File path is required" });
    }

    const { transformationSegments, filePath } = parsePath(wildcard);

    if (!filePath) {
      setErrorCode(request, "empty_path");
      return reply.code(400).send({ error: "File path is required" });
    }

    // "media" is a legacy alias — auto-detect from file extension
    if (!resourceType || resourceType === "media") {
      resourceType = isVideoPath(filePath) ? "video" : "image";
    }

    if (resourceType !== "image" && resourceType !== "video") {
      setErrorCode(request, "invalid_resource_type");
      return reply
        .code(400)
        .send({ error: "resourceType must be image or video" });
    }

    // Parse transformations (to validate them) but usage differs per type
    let params;
    try {
      params =
        transformationSegments.length > 0
          ? parseChainedTransformations(transformationSegments)
          : {};
    } catch (err) {
      if (err instanceof ValidationError) {
        setErrorCode(request, "invalid_transform");
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }

    const isVideo =
      resourceType === "video" || (!resourceType && isVideoPath(filePath));

    try {
      if (isVideo) {
        // VIDEO: ignore all URL transform params. `params` is passed only so a
        // failed poster request can size its placeholder.
        await handleVideo(request, reply, filePath, params);
      } else {
        await handleImage(request, reply, filePath, params, request.log);
      }
    } catch (err) {
      // Last line of defence. The handlers cover their own S3 fetch and
      // processing failures; what reaches here is infrastructure that failed
      // before or around them — the cache-existence probe, the lock, a range
      // metadata read.
      if (reply.sent === true || reply.raw.headersSent) throw err;

      const videoTarget = isVideo ? resolveVideoTarget(request) : undefined;
      const eligible = isVideo
        ? PLACEHOLDER_VIDEO_TARGETS.has(videoTarget)
        : isPlaceholderImageExtension(filePath);

      if (!eligible) throw err;

      request.log.error(
        {
          service: "media-serving",
          component: "TransformRoute",
          env: process.env.NODE_ENV,
          request_id: request.id,
          file_path: filePath,
          ...(isVideo && { video_target: videoTarget }),
          ...describeError(err),
        },
        "Media request failed before the handler could answer",
      );

      return sendPlaceholder(request, reply, {
        statusCode: 500,
        filePath,
        params,
        reason: PLACEHOLDER_REASONS.STORAGE,
        fallbackError: "Internal server error",
        isVideo,
        videoTarget,
      });
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  //  IMAGE — accept Cloudinary params. The output format is always a safe
  //          raster image (WebP by default, JPEG for social crawlers).
  //          SVG sources are an exception: they are rasterised to PNG so
  //          they are never served back as executable markup.
  // ──────────────────────────────────────────────────────────────────────

  async function handleImage(request, reply, filePath, params, log) {
    // SVG is not inline-safe by design, but rasterising it to PNG is safe.
    // It is admitted through the transform path (see INLINE_SAFE_EXTENSIONS)
    // and forced to PNG output below.
    //
    // Anything whose stored extension is not a recognised transformable image
    // or video — which, since the extension is byte-derived, means the bytes
    // were never recognised — is handed straight to `sendOriginal`. That
    // streams it back with a disposition taken from the STORED CONTENT TYPE,
    // so it downloads instead of rendering.
    const extension = filePath.split(".").pop();
    const isSvg = isSvgPath(filePath);

    if (!isSvg && !isInlineSafeExtension(extension)) {
      return sendOriginal(request, filePath, reply);
    }

    // If format is not explicitly requested, choose a crawler-safe default.
    // We keep WebP for normal browsers, and use JPEG for social bots.
    // SVGs are always rasterised to PNG.
    if (typeof params.f !== "string" || !VALID_IMAGE_FORMATS.has(params.f)) {
      params.f = resolveDefaultImageFormat(request);
    }
    if (isSvg) {
      params.f = "png";
    }

    // Resolve q_auto to a concrete integer for deterministic cache keys
    if (typeof params.q === "string" && params.q.startsWith("auto")) {
      params.q = resolveQAuto(params.q);
    }

    if (Object.keys(params).length === 0) {
      return sendOriginal(request, filePath, reply);
    }

    const originalKey = `originals/${filePath}`;
    const derivedKey = generateDerivedKey(originalKey, params);

    // One S3 GET answers "is it cached?" and "what are the bytes?".
    const cached = await getFromCacheIfExists(derivedKey);
    if (cached) {
      reply.header("Content-Type", cached.contentType);
      setMediaCacheHeaders(reply);
      setImageDeliveryHeaders(reply);
      reply.header("X-Cache", "HIT");
      stampLogExtra(request, { isVideo: false, filePath, cacheStatus: "HIT" });
      return reply.send(cached.buffer);
    }

    const locked = await acquireLock(derivedKey);
    if (!locked)
      return serveFromCacheOrWait(derivedKey, reply, {
        log,
        request,
        filePath,
      });

    // Outside the try, so the last catch can say what the file was.
    let original;
    try {
      const cachedNow = await getFromCacheIfExists(derivedKey);
      if (cachedNow) {
        reply.header("Content-Type", cachedNow.contentType);
        setMediaCacheHeaders(reply);
        setImageDeliveryHeaders(reply);
        reply.header("X-Cache", "HIT");
        stampLogExtra(request, {
          isVideo: false,
          filePath,
          cacheStatus: "HIT",
        });
        return reply.send(cachedNow.buffer);
      }

      try {
        original = await timeStep(request, "storage_read_ms", () =>
          getObjectBuffer(originalKey),
        );
      } catch (err) {
        if (err.name === "NoSuchKey" || err.$metadata?.httpStatusCode === 404) {
          return sendPlaceholder(request, reply, {
            statusCode: 404,
            filePath,
            params,
            reason: PLACEHOLDER_REASONS.NOT_FOUND,
            fallbackError: "Original file not found",
          });
        }
        log?.error(
          {
            service: "media-serving",
            component: "TransformRoute",
            env: process.env.NODE_ENV,
            file_path: filePath,
            ...describeError(err),
          },
          "Failed to fetch original from S3",
        );
        return sendPlaceholder(request, reply, {
          statusCode: 500,
          filePath,
          params,
          reason: PLACEHOLDER_REASONS.STORAGE,
          fallbackError: "Internal server error",
        });
      }

      const { buffer, contentType } = await timeStep(request, "process_ms", () =>
        processImage(original.buffer, params),
      );
      // A failed cache *write* must not cost the caller their image: the
      // transform already succeeded, and the outer catch now sends a
      // placeholder (design D12).
      try {
        await timeStep(request, "storage_write_ms", () =>
          saveToCache(derivedKey, buffer, contentType),
        );
      } catch (cacheErr) {
        log?.error(
          {
            service: "media-serving",
            component: "TransformRoute",
            env: process.env.NODE_ENV,
            file_path: filePath,
            derived_key: derivedKey,
            ...describeError(cacheErr),
          },
          "Failed to write derived object to cache, serving uncached",
        );
      }

      reply.header("Content-Type", contentType);
      setMediaCacheHeaders(reply);
      setImageDeliveryHeaders(reply);
      reply.header("X-Cache", "MISS");
      stampLogExtra(request, { isVideo: false, filePath, cacheStatus: "MISS" });
      return reply.send(buffer);
    } catch (err) {
      // Catch-all for processImage / unexpected failures. saveToCache has its
      // own handler above, so reaching here means no valid image exists.
      log?.error(
        {
          service: "media-serving",
          component: "TransformRoute",
          env: process.env.NODE_ENV,
          file_path: filePath,
          ...describeSource(original),
          ...describeError(err),
        },
        "Image processing failed",
      );
      return sendPlaceholder(request, reply, {
        statusCode: 500,
        filePath,
        params,
        reason: PLACEHOLDER_REASONS.PROCESS,
        fallbackError: "Internal server error",
      });
    } finally {
      await releaseLock(derivedKey);
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  //  VIDEO — ignore URL transforms, serve prebuilt variants via ?target=
  // ──────────────────────────────────────────────────────────────────────

  async function handleVideo(request, reply, filePath, params = {}) {
    const originalKey = `originals/${filePath}`;
    const target = resolveVideoTarget(request);
    const validTargets = [
      "snapshot",
      "preview",
      "webp",
      "tiny",
      "story",
      "story-fallback",
      "",
    ];
    if (!validTargets.includes(target)) {
      setErrorCode(request, "invalid_target");
      return reply.code(400).send({
        error:
          "Invalid target. Use snapshot, preview, webp, tiny, story, story-fallback, or omit for full video",
      });
    }

    // Resolve the derived cache key and variant name from the target
    let derivedKey;
    let variantName;
    let variantParams;
    if (target === "snapshot") {
      derivedKey = snapshotCacheKey(originalKey);
      variantName = "snapshot";
    } else if (target === "webp") {
      derivedKey = webpCacheKey(originalKey);
      variantName = "webp";
    } else if (target === "tiny") {
      derivedKey = tinyPosterCacheKey(originalKey);
      variantName = "tiny";
    } else if (target === "preview") {
      variantParams = previewParams();
      derivedKey = generateDerivedKey(originalKey, variantParams);
      variantName = "preview";
    } else if (target === "story") {
      variantParams = storyVideoParams();
      derivedKey = storyVideoCacheKey(originalKey);
      variantName = "story";
    } else if (target === "story-fallback") {
      variantParams = storyFallbackVideoParams();
      derivedKey = storyFallbackVideoCacheKey(originalKey);
      variantName = "story-fallback";
    } else {
      variantParams = fullParams();
      derivedKey = generateDerivedKey(originalKey, variantParams);
      variantName = "full";
    }

    // Still images (snapshot, webp, tiny) are sent whole: no range requests.
    const allowsRange = !PLACEHOLDER_VIDEO_TARGETS.has(variantName);

    // ── 1. Cache hit (fast path) ────────────────────────────────────────
    if (await checkCache(derivedKey)) {
      if (allowsRange) {
        const metadata = await getCacheMetadata(derivedKey);
        const totalLength = Number(metadata.contentLength || 0);
        const range = parseSingleRangeHeader(
          request.headers.range,
          totalLength,
        );

        if (range.kind === "invalid" || range.kind === "unsatisfiable") {
          reply.code(416);
          setVideoDeliveryHeaders(reply);
          reply.header("Content-Range", `bytes */${totalLength}`);
          return reply.send({ error: "Requested range not satisfiable" });
        }

        // Streamed, not buffered: a warm 100 MB variant must not become 100 MB
        // of heap per concurrent viewer.
        const cached = await getObjectStream(derivedKey, {
          range: range.kind === "partial" ? range.storageRange : undefined,
        });

        stampLogExtra(request, {
          isVideo: true,
          filePath,
          cacheStatus: "HIT",
          videoTarget: variantName,
        });
        return sendVideoStream(reply, {
          stream: cached.Body,
          contentType: cached.ContentType,
          variantName,
          cacheStatus: "HIT",
          range,
          totalLength,
        });
      }

      const { buffer, contentType } = await getFromCache(derivedKey);
      reply.header("Content-Type", contentType);
      setMediaCacheHeaders(reply);
      setVideoDeliveryHeaders(reply);
      reply.header("X-Video-Target", variantName);
      reply.header("X-Cache", "HIT");
      stampLogExtra(request, {
        isVideo: true,
        filePath,
        cacheStatus: "HIT",
        videoTarget: variantName,
      });
      return reply.send(buffer);
    }

    // ── 1b. Video-byte targets: never transcode inline on cache miss ────
    // Serve the instant normalized MP4 (if present) or the original as a
    // playable fallback with a short TTL, and enqueue the polished job in
    // the background. Only snapshot/webp (poster targets) fall through to
    // the inline-transcode path below.
    const VIDEO_BYTE_TARGETS = ["story", "story-fallback", "full", "preview"];
    if (VIDEO_BYTE_TARGETS.includes(variantName)) {
      const instantKey = instantCacheKey(originalKey);
      const fallbackKey = (await checkCache(instantKey)) ? instantKey : originalKey;

      // Warm the polished variant in the background. Enqueue is deduped by
      // jobId (= originalKey): a job already queued/running collapses; a job
      // that previously FAILED can only be re-created after its failure
      // retention expires (see VIDEO_JOB_FAIL_RETENTION_S) — otherwise the
      // backfill script (preprocess-videos) is the recovery path.
      enqueueVideoJob(
        { originalKey, relativePath: filePath, story: variantName.startsWith("story") },
        request.log,
      );

      let metadata;
      try {
        metadata = await getCacheMetadata(fallbackKey);
      } catch (err) {
        if (err.name === "NoSuchKey" || err.$metadata?.httpStatusCode === 404) {
          stampLogExtra(request, { isVideo: true, filePath, cacheStatus: "NOT_FOUND", videoTarget: variantName });
          return reply.code(404).send({ error: "Original file not found" });
        }
        throw err;
      }
      const totalLength = Number(metadata.contentLength || 0);
      const range = parseSingleRangeHeader(request.headers.range, totalLength);
      if (range.kind === "invalid" || range.kind === "unsatisfiable") {
        reply.code(416);
        setVideoDeliveryHeaders(reply);
        reply.header("Content-Range", `bytes */${totalLength}`);
        return reply.send({ error: "Requested range not satisfiable" });
      }
      // Streamed for the same reason as the warm path above — this is the
      // cold sibling, and both carry whole objects at the new cap.
      const fallback = await getObjectStream(fallbackKey, {
        range: range.kind === "partial" ? range.storageRange : undefined,
      });
      stampLogExtra(request, { isVideo: true, filePath, cacheStatus: "PENDING", videoTarget: variantName });
      return sendVideoStream(reply, {
        stream: fallback.Body,
        contentType: fallback.ContentType,
        variantName,
        cacheStatus: "PENDING",
        range,
        totalLength,
      });
    }

    // ── 2. Acquire lock — prevent duplicate processing ──────────────────
    const locked = await acquireLock(derivedKey);
    if (!locked) {
      return serveFromCacheOrWait(derivedKey, reply, {
        video: true,
        rangeHeader: allowsRange ? request.headers.range : undefined,
        variantName,
        log: request.log,
        request,
        filePath,
      });
    }

    try {
      // Double-check after acquiring lock (another worker may have just finished)
      if (await checkCache(derivedKey)) {
        if (allowsRange) {
          const metadata = await getCacheMetadata(derivedKey);
          const totalLength = Number(metadata.contentLength || 0);
          const range = parseSingleRangeHeader(
            request.headers.range,
            totalLength,
          );

          if (range.kind === "invalid" || range.kind === "unsatisfiable") {
            reply.code(416);
            setVideoDeliveryHeaders(reply);
            reply.header("Content-Range", `bytes */${totalLength}`);
            return reply.send({ error: "Requested range not satisfiable" });
          }

          const { buffer, contentType } = await getFromCache(derivedKey, {
            range: range.kind === "partial" ? range.storageRange : undefined,
          });

          stampLogExtra(request, {
            isVideo: true,
            filePath,
            cacheStatus: "HIT",
            videoTarget: variantName,
          });
          return sendVideoBuffer(reply, {
            buffer,
            contentType,
            variantName,
            cacheStatus: "HIT",
            range,
            totalLength,
          });
        }

        const { buffer, contentType } = await getFromCache(derivedKey);
        reply.header("Content-Type", contentType);
        setMediaCacheHeaders(reply);
        setVideoDeliveryHeaders(reply);
        reply.header("X-Video-Target", variantName);
        reply.header("X-Cache", "HIT");
        stampLogExtra(request, {
          isVideo: true,
          filePath,
          cacheStatus: "HIT",
          videoTarget: variantName,
        });
        return reply.send(buffer);
      }

      // ── 3a. Tiny: start from the cached poster when there is one ──────
      // Resizing the 720 px poster takes a few milliseconds. Building from the
      // original means downloading the whole video and running ffmpeg, so that
      // happens only when the poster is missing too.
      let posterBuffer = null;
      if (variantName === "tiny") {
        const posterKey = webpCacheKey(originalKey);
        if (await checkCache(posterKey)) {
          posterBuffer = (await getFromCache(posterKey)).buffer;
        }
      }

      // ── 3. Fetch original from S3 ─────────────────────────────────────
      let originalBuffer;
      try {
        if (!posterBuffer) {
          const original = await getObjectBuffer(originalKey);
          originalBuffer = original.buffer;
        }
      } catch (err) {
        const eligible = PLACEHOLDER_VIDEO_TARGETS.has(variantName);

        if (err.name === "NoSuchKey" || err.$metadata?.httpStatusCode === 404) {
          if (!eligible) {
            stampLogExtra(request, {
              isVideo: true,
              filePath,
              cacheStatus: "NOT_FOUND",
              videoTarget: variantName,
            });
            return reply.code(404).send({ error: "Original file not found" });
          }
          return sendPlaceholder(request, reply, {
            statusCode: 404,
            filePath,
            params,
            reason: PLACEHOLDER_REASONS.NOT_FOUND,
            fallbackError: "Original file not found",
            isVideo: true,
            videoTarget: variantName,
          });
        }

        request.log.error(
          {
            service: "media-serving",
            component: "TransformRoute",
            env: process.env.NODE_ENV,
            request_id: request.id,
            file_path: filePath,
            video_target: variantName,
            ...describeError(err),
          },
          "Failed to fetch video original from S3",
        );

        if (!eligible) {
          // Stamp before re-throwing so the onResponse hook logs this request
          // with component="TransformRoute" (visible in the errors table).
          stampLogExtra(request, {
            isVideo: true,
            filePath,
            cacheStatus: "ERROR",
            videoTarget: variantName,
          });
          throw err;
        }

        return sendPlaceholder(request, reply, {
          statusCode: 500,
          filePath,
          params,
          reason: PLACEHOLDER_REASONS.STORAGE,
          fallbackError: "Internal server error",
          isVideo: true,
          videoTarget: variantName,
        });
      }

      // ── 4. Process the requested variant ─────────────────────────────
      let buffer, contentType;
      if (variantName === "snapshot") {
        ({ buffer, contentType } = await extractSnapshot(
          originalBuffer,
          SNAPSHOT_SECOND,
        ));
      } else if (variantName === "webp") {
        ({ buffer, contentType } =
          await createWebpPosterVariant(originalBuffer));
      } else if (variantName === "tiny") {
        if (!posterBuffer) {
          // No poster either: make it from the video and save it too, so the
          // next ?target=webp request is a cache hit.
          const poster = await createWebpPosterVariant(originalBuffer);
          posterBuffer = poster.buffer;
          try {
            await saveToCache(
              webpCacheKey(originalKey),
              poster.buffer,
              poster.contentType,
            );
          } catch (cacheErr) {
            request.log.error(
              {
                service: "media-serving",
                component: "TransformRoute",
                env: process.env.NODE_ENV,
                request_id: request.id,
                file_path: filePath,
                video_target: variantName,
                derived_key: webpCacheKey(originalKey),
                ...describeError(cacheErr),
              },
              "Failed to write poster while making tiny poster",
            );
          }
        }
        ({ buffer, contentType } = await tinyFromPoster(posterBuffer));
      } else if (variantName === "story") {
        ({ buffer, contentType } = await processVideo(
          originalBuffer,
          variantParams,
        ));
      } else {
        ({ buffer, contentType } = await processVideo(
          originalBuffer,
          variantParams,
        ));
      }

      // Same reason as the image path: a failed cache write must not cost the
      // caller a poster that was produced successfully (design D12).
      try {
        await saveToCache(derivedKey, buffer, contentType);
      } catch (cacheErr) {
        request.log.error(
          {
            service: "media-serving",
            component: "TransformRoute",
            env: process.env.NODE_ENV,
            request_id: request.id,
            file_path: filePath,
            video_target: variantName,
            derived_key: derivedKey,
            ...describeError(cacheErr),
          },
          "Failed to write derived video object to cache, serving uncached",
        );
      }

      if (allowsRange) {
        const range = parseSingleRangeHeader(
          request.headers.range,
          buffer.length,
        );
        if (range.kind === "invalid" || range.kind === "unsatisfiable") {
          reply.code(416);
          setVideoDeliveryHeaders(reply);
          reply.header("Content-Range", `bytes */${buffer.length}`);
          return reply.send({ error: "Requested range not satisfiable" });
        }

        const responseBuffer =
          range.kind === "partial"
            ? buffer.subarray(range.start, range.end + 1)
            : buffer;

        stampLogExtra(request, {
          isVideo: true,
          filePath,
          cacheStatus: "MISS",
          videoTarget: variantName,
        });
        return sendVideoBuffer(reply, {
          buffer: responseBuffer,
          contentType,
          variantName,
          cacheStatus: "MISS",
          range,
          totalLength: buffer.length,
        });
      }

      reply.header("Content-Type", contentType);
      setMediaCacheHeaders(reply);
      setVideoDeliveryHeaders(reply);
      reply.header("X-Video-Target", variantName);
      reply.header("X-Cache", "MISS");
      stampLogExtra(request, {
        isVideo: true,
        filePath,
        cacheStatus: "MISS",
        videoTarget: variantName,
      });
      return reply.send(buffer);
    } catch (err) {
      // Catch-all for processVideo / unexpected failures. saveToCache has its
      // own handler above.
      if (PLACEHOLDER_VIDEO_TARGETS.has(variantName)) {
        request.log.error(
          {
            service: "media-serving",
            component: "TransformRoute",
            env: process.env.NODE_ENV,
            request_id: request.id,
            file_path: filePath,
            video_target: variantName,
            ...describeError(err),
          },
          "Video poster processing failed",
        );
        return sendPlaceholder(request, reply, {
          statusCode: 500,
          filePath,
          params,
          reason: PLACEHOLDER_REASONS.PROCESS,
          fallbackError: "Internal server error",
          isVideo: true,
          videoTarget: variantName,
        });
      }

      // If stampLogExtra was already called (e.g. for a handled 404), keep it.
      if (!request._logExtra) {
        stampLogExtra(request, {
          isVideo: true,
          filePath,
          cacheStatus: "ERROR",
          videoTarget: variantName,
        });
      }
      throw err;
    } finally {
      await releaseLock(derivedKey);
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  //  Serve original (no transformations)
  // ──────────────────────────────────────────────────────────────────────

  async function sendOriginal(request, filePath, reply) {
    const originalKey = `originals/${filePath}`;
    try {
      const { buffer, contentType } = await getObjectBuffer(originalKey);
      const storedType = contentType || "application/octet-stream";
      reply.header("Content-Type", storedType);
      setMediaCacheHeaders(reply);
      // The stored type decides: an object whose bytes were never recognised
      // downloads instead of rendering.
      setImageDeliveryHeaders(reply, storedType);
      reply.header("X-Cache", "BYPASS");
      stampLogExtra(request, {
        isVideo: false,
        filePath,
        cacheStatus: "BYPASS",
      });
      return reply.send(buffer);
    } catch (err) {
      if (err.name === "NoSuchKey" || err.$metadata?.httpStatusCode === 404) {
        stampLogExtra(request, {
          isVideo: false,
          filePath,
          cacheStatus: "NOT_FOUND",
        });
        return reply.code(404).send({ error: "Original file not found" });
      }
      throw err;
    }
  }

  // ── Route registration ─────────────────────────────────────────────────
  // Accepts Cloudinary-style URLs; transforms parsed but:
  //   - Images: all params used EXCEPT format, which defaults to WebP
  //             (JPEG for social crawlers) and is forced to PNG for SVG sources.
  //   - Videos: all URL params ignored, only ?target= matters

  fastify.get("/:resourceType/upload/*", routeConfig, handleRequest);
}

module.exports = transformRoutes;
