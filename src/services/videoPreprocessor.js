const { parseParams, resolveQAuto } = require("../utils/paramParser");
const { generateDerivedKey } = require("../utils/hashGenerator");
const { getObjectBuffer, putObject } = require("../storage/s3Client");
const { checkCache, saveToCache } = require("./cacheService");
const {
  processVideo,
  extractSnapshot,
  extractRawFrame,
  extractRawFrameFromPath,
} = require("../processors/videoProcessor");
const crypto = require("crypto");
const sharp = require("sharp");
const {
  storyVideoCacheKey,
  storyFallbackVideoCacheKey,
  storyVideoParams,
  storyFallbackVideoParams,
} = require("./storyVideoService");

const SNAPSHOT_SECOND = 1;
const PREVIEW_DURATION = Math.max(
  1,
  Number.parseInt(process.env.PREVIEW_DURATION_SECONDS || "6", 10) || 6,
);
const WEBP_POSTER_SECOND = Math.max(
  0,
  Number.parseFloat(process.env.WEBP_POSTER_SECOND || "1") || 1,
);
const WEBP_POSTER_WIDTH = Math.max(
  1,
  Number.parseInt(process.env.WEBP_POSTER_WIDTH || "720", 10) || 720,
);
const WEBP_POSTER_QUALITY = Math.max(
  1,
  Math.min(
    100,
    Number.parseInt(process.env.WEBP_POSTER_QUALITY || "75", 10) || 75,
  ),
);
// The tiny poster: the same size and quality as the photo tiny copy
// (w_24/f_webp/q_25), so a video card can show a blurred frame while it loads.
// These are fixed on purpose. The cache key embeds them, so changing one would
// orphan every tiny poster already stored.
const TINY_POSTER_WIDTH = 24;
const TINY_POSTER_QUALITY = 25;
// TASK concurrency: how many ffmpeg encodes run at once *within* one unit of
// work. Three files read this key — here (the backfill script's fan-out),
// `services/videoJobs.js` (a queue job's fan-out), and nothing else. The
// worker's JOB concurrency is a separate key (`VIDEO_JOB_CONCURRENCY`, read only
// by `worker.js`), because one number serving both meanings multiplied the
// number of live ffmpeg children instead of bounding it.
const VIDEO_PREPROCESS_CONCURRENCY = Math.max(
  1,
  Number.parseInt(process.env.VIDEO_PREPROCESS_CONCURRENCY || "4", 10) || 4,
);

const VIDEO_TRANSFORM_PRESETS = {
  full: {
    name: "full",
    transform:
      process.env.FULL_VARIANT_TRANSFORM ||
      "w_1280,h_630,f_mp4,vc_h264,q_80,c_fit",
  },
  preview: {
    name: "preview",
    transform:
      process.env.PREVIEW_VARIANT_TRANSFORM ||
      "w_400,h_600,f_mp4,vc_h264,q_65,c_fill",
  },
};

function snapshotCacheKey(originalKey) {
  const hash = crypto
    .createHash("sha256")
    .update(`${originalKey}|snapshot@${SNAPSHOT_SECOND}s`)
    .digest("hex");
  return `derived/${hash}/snapshot.webp`;
}

function webpCacheKey(originalKey) {
  const hash = crypto
    .createHash("sha256")
    .update(
      `${originalKey}|webp-poster@v1|t=${WEBP_POSTER_SECOND}|w=${WEBP_POSTER_WIDTH}|q=${WEBP_POSTER_QUALITY}`,
    )
    .digest("hex");
  return `derived/${hash}/poster.webp`;
}

// The tiny poster is made from the poster, so its key names the poster's frame
// time (t=). A new WEBP_POSTER_SECOND gives a new key, and the old tiny copy is
// not served for a different frame.
function tinyPosterCacheKey(originalKey) {
  const hash = crypto
    .createHash("sha256")
    .update(
      `${originalKey}|tiny-poster@v1|t=${WEBP_POSTER_SECOND}|w=${TINY_POSTER_WIDTH}|q=${TINY_POSTER_QUALITY}`,
    )
    .digest("hex");
  return `derived/${hash}/tiny.webp`;
}

function previewParams() {
  const params = parseParams(VIDEO_TRANSFORM_PRESETS.preview.transform);
  if (typeof params.q === "string" && params.q.startsWith("auto")) {
    params.q = resolveQAuto(params.q);
  }
  params.so = 0;
  params.eo = PREVIEW_DURATION;
  return params;
}

function fullParams() {
  const params = parseParams(VIDEO_TRANSFORM_PRESETS.full.transform);
  if (typeof params.q === "string" && params.q.startsWith("auto")) {
    params.q = resolveQAuto(params.q);
  }
  return params;
}

async function posterFromFrame(frameBuffer) {
  const webpBuffer = await sharp(frameBuffer)
    .rotate()
    .resize({ width: WEBP_POSTER_WIDTH, withoutEnlargement: true })
    .webp({ quality: WEBP_POSTER_QUALITY })
    .toBuffer();

  return {
    buffer: webpBuffer,
    contentType: "image/webp",
  };
}

async function createWebpPosterVariant(originalBuffer) {
  const frameBuffer = await extractRawFrame(originalBuffer, WEBP_POSTER_SECOND);
  return posterFromFrame(frameBuffer);
}

/**
 * Same poster, from a file already on disk.
 *
 * The gated upload path tees the incoming bytes to a temp file, so it can build
 * the poster without ever holding the original in memory. The buffer variant
 * above is unchanged and still used by the legacy upload route and the worker.
 */
async function createWebpPosterVariantFromPath(inPath) {
  const frameBuffer = await extractRawFrameFromPath(inPath, WEBP_POSTER_SECOND);
  return posterFromFrame(frameBuffer);
}

/**
 * The tiny poster, resized from the 720 px poster.
 *
 * It starts from the poster, not from the video. A sharp resize takes a few
 * milliseconds. A second ffmpeg run would need the whole video again.
 */
async function tinyFromPoster(posterBuffer) {
  const buffer = await sharp(posterBuffer)
    .resize({ width: TINY_POSTER_WIDTH })
    .webp({ quality: TINY_POSTER_QUALITY })
    .toBuffer();

  return { buffer, contentType: "image/webp" };
}

/**
 * Make the tiny poster if it is missing. Never throws, so a failed tiny poster
 * cannot fail an upload or a worker job. The delivery route still makes it on
 * the first request.
 *
 * `posterBuffer` is the poster just made. Without it, the cached poster is read
 * back from storage. With no poster at all there is nothing to resize: the poster
 * step has already logged that failure, so this returns quietly.
 *
 * `metadata` is the attribution every object on a gated route carries.
 * saveToCache cannot write metadata, so those objects go through putObject.
 */
async function warmTinyPoster({ key, posterBuffer, metadata, log }) {
  const tinyKey = tinyPosterCacheKey(key);
  try {
    if (await checkCache(tinyKey)) return;

    let source = posterBuffer;
    if (!source) {
      const posterKey = webpCacheKey(key);
      if (!(await checkCache(posterKey))) return;
      source = (await getObjectBuffer(posterKey)).buffer;
    }

    const { buffer, contentType } = await tinyFromPoster(source);
    if (metadata) {
      await putObject(tinyKey, buffer, contentType, metadata);
    } else {
      await saveToCache(tinyKey, buffer, contentType);
    }
    log?.info?.({ derivedKey: tinyKey, size: buffer.length }, "Tiny poster created");
  } catch (err) {
    log?.error?.(
      { s3_key: key, derivedKey: tinyKey, error: err.message },
      "Tiny poster generation failed",
    );
  }
}

async function runWithConcurrency(tasks, concurrency) {
  if (!Array.isArray(tasks) || tasks.length === 0) return [];
  const results = [];
  let cursor = 0;

  async function worker() {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= tasks.length) return;

      const task = tasks[index];
      try {
        const value = await task();
        results[index] = { status: "fulfilled", value };
      } catch (error) {
        results[index] = { status: "rejected", reason: error };
      }
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

async function preprocessVideo(originalKey, relativePath, logger, opts = {}) {
  let originalBuffer;
  try {
    const original = await getObjectBuffer(originalKey);
    originalBuffer = original.buffer;
  } catch (err) {
    logger.error(
      { error: err.message },
      "Failed to fetch original for video preprocessing",
    );
    return;
  }

  const snapshotTask = async () => {
    const snapKey = snapshotCacheKey(originalKey);
    const cached = await checkCache(snapKey);
    if (cached) {
      logger.info({ derivedKey: snapKey }, "Snapshot already cached, skipping");
      return;
    }
    const { buffer, contentType } = await extractSnapshot(
      originalBuffer,
      SNAPSHOT_SECOND,
    );
    await saveToCache(snapKey, buffer, contentType);
    logger.info(
      { derivedKey: snapKey, size: buffer.length },
      "Snapshot created",
    );
  };

  const webpTask = async () => {
    const derivedKey = webpCacheKey(originalKey);
    const cached = await checkCache(derivedKey);
    if (cached) {
      logger.info({ derivedKey }, "WebP poster already cached, skipping");
      await warmTinyPoster({ key: originalKey, log: logger });
      return;
    }

    const { buffer, contentType } =
      await createWebpPosterVariant(originalBuffer);
    await saveToCache(derivedKey, buffer, contentType);
    logger.info({ derivedKey, size: buffer.length }, "WebP poster created");
    await warmTinyPoster({ key: originalKey, posterBuffer: buffer, log: logger });
  };

  const tasks = [snapshotTask, webpTask];

  if (opts.story === true) {
    tasks.push(async () => {
      const derivedKey = storyVideoCacheKey(originalKey);
      const cached = await checkCache(derivedKey);
      if (cached) {
        logger.info({ derivedKey }, "Story variant already cached, skipping");
        return;
      }

      const { buffer, contentType } = await processVideo(
        originalBuffer,
        storyVideoParams(),
      );
      await saveToCache(derivedKey, buffer, contentType);
      logger.info({ derivedKey, size: buffer.length }, "Story variant created");
    });

    tasks.push(async () => {
      const derivedKey = storyFallbackVideoCacheKey(originalKey);
      const cached = await checkCache(derivedKey);
      if (cached) {
        logger.info(
          { derivedKey },
          "Story fallback variant already cached, skipping",
        );
        return;
      }

      const { buffer, contentType } = await processVideo(
        originalBuffer,
        storyFallbackVideoParams(),
      );
      await saveToCache(derivedKey, buffer, contentType);
      logger.info(
        { derivedKey, size: buffer.length },
        "Story fallback variant created",
      );
    });
  } else {
    tasks.push(
      async () => {
        const params = previewParams();
        const derivedKey = generateDerivedKey(originalKey, params);
        const cached = await checkCache(derivedKey);
        if (cached) {
          logger.info({ derivedKey }, "Preview already cached, skipping");
          return;
        }
        const { buffer, contentType } = await processVideo(
          originalBuffer,
          params,
        );
        await saveToCache(derivedKey, buffer, contentType);
        logger.info({ derivedKey, size: buffer.length }, "Preview created");
      },
      async () => {
        const params = fullParams();
        const derivedKey = generateDerivedKey(originalKey, params);
        const cached = await checkCache(derivedKey);
        if (cached) {
          logger.info({ derivedKey }, "Full variant already cached, skipping");
          return;
        }
        const { buffer, contentType } = await processVideo(
          originalBuffer,
          params,
        );
        await saveToCache(derivedKey, buffer, contentType);
        logger.info(
          { derivedKey, size: buffer.length },
          "Full variant created",
        );
      },
    );
  }

  const taskResults = await runWithConcurrency(
    tasks,
    VIDEO_PREPROCESS_CONCURRENCY,
  );
  const failures = taskResults
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);

  if (failures.length > 0) {
    for (const failure of failures) {
      logger.error(
        { error: failure?.message },
        "Video variant generation failed",
      );
    }
    throw new Error("One or more video variants failed to generate");
  }
}

const INSTANT_VARIANT_TRANSFORM =
  process.env.INSTANT_VARIANT_TRANSFORM ||
  "w_720,h_1280,f_mp4,vc_h264,q_50,c_fit";
const INSTANT_X264_PRESET = process.env.INSTANT_X264_PRESET || "ultrafast";

function instantCacheKey(originalKey) {
  const hash = crypto
    .createHash("sha256")
    .update(`${originalKey}|instant-mp4@v1|${INSTANT_VARIANT_TRANSFORM}`)
    .digest("hex");
  return `derived/${hash}/instant.mp4`;
}

function instantParams() {
  const params = parseParams(INSTANT_VARIANT_TRANSFORM);
  if (typeof params.q === "string" && params.q.startsWith("auto")) {
    params.q = resolveQAuto(params.q);
  }
  params.instantPreset = INSTANT_X264_PRESET;
  return params;
}

async function createInstantVariant(originalBuffer) {
  return processVideo(originalBuffer, instantParams());
}

function getVariantUrls(relativePath) {
  return {
    full: `/video/upload/${relativePath}`,
    video: `/video/upload/${relativePath}`,
    snapshot: `/video/upload/${relativePath}?target=snapshot`,
    preview: `/video/upload/${relativePath}?target=preview`,
    webp: `/video/upload/${relativePath}?target=webp`,
  };
}

module.exports = {
  preprocessVideo,
  getVariantUrls,
  snapshotCacheKey,
  webpCacheKey,
  tinyPosterCacheKey,
  tinyFromPoster,
  warmTinyPoster,
  instantCacheKey,
  createWebpPosterVariant,
  createWebpPosterVariantFromPath,
  previewParams,
  fullParams,
  instantParams,
  createInstantVariant,
  SNAPSHOT_SECOND,
  TINY_POSTER_WIDTH,
  TINY_POSTER_QUALITY,
  VIDEO_TRANSFORM_PRESETS,
};
