// POST /lab/upload — the upload of the AI lab (trydos-admin-dashboard /ai-lab).
//
// Open on purpose: no API key and no ticket (user, 2026-12-01: "allow upload
// without any lock, the apps are staging"). Remove this route with the lab.
//
// What it keeps safe even so:
//   - the bytes must be a photo or a video (sniffed, not the declared type);
//   - the folder is fixed to `lab/`, the file name is a server UUID;
//   - size caps (photo 20 MB, video 100 MB) and a per-IP rate limit.
//
// For a photo it returns its size and a dHash (duplicate fingerprint).
// For a video it stores 4 to 12 frames as JPEG images under `lab/frames/`, so
// the AI sees them like photos: 20/40/60/80 % of the length, plus one after
// each scene change (a new colour, a new angle); each one the sharpest of 3
// frames round its time (user, 2026-12-03).

const fs = require("fs/promises");
const { randomUUID } = require("crypto");
const sharp = require("sharp");
const { putObject } = require("../storage/s3Client");
const {
  SIGNATURE_BYTES,
  sniff,
  isImageKind,
  isVideoKind,
} = require("../utils/byteSniffer");
const {
  probeDurationFromPath,
  extractFrameAt,
  detectSceneTimes,
  tmpPath,
  cleanup,
} = require("../processors/videoProcessor");
const { dhash, chash } = require("../utils/dhash");

const PHOTO_MAX_BYTES = 20 * 1024 * 1024;
const VIDEO_MAX_BYTES = 100 * 1024 * 1024;

/** @param {string} pathname */
function isLabPath(pathname) {
  return pathname === "/lab/upload";
}

/** At most this many frames per video (each is one picture for the AI). */
const MAX_FRAMES = 12;
/** A frame this long after a scene change: the cut has settled. */
const AFTER_CUT = 0.5;

const round2 = (v) => Math.round(v * 100) / 100;

/**
 * Times (seconds) of the frames taken from a video: 20/40/60/80 % of the
 * length (always), then a time just after each scene change, most spread
 * first, never closer than max(1 s, length / 24) to another, at most 12.
 * Scene changes in the first and last 5 % are skipped (a logo, an intro, an
 * end screen).
 * @param {number} durationSec
 * @param {number[]} [sceneTimes] the scene changes ffmpeg found
 */
function frameTimes(durationSec, sceneTimes = []) {
  if (!(durationSec > 0)) return [0];
  const times = [0.2, 0.4, 0.6, 0.8].map((f) => round2(f * durationSec));
  const gap = Math.max(1, durationSec / 24);
  const far = (t) => Math.min(...times.map((x) => Math.abs(x - t)));
  let left = sceneTimes
    .map((t) => round2(t + AFTER_CUT))
    .filter((t) => t >= durationSec * 0.05 && t <= durationSec * 0.95);
  while (times.length < MAX_FRAMES) {
    left = left.filter((t) => far(t) >= gap);
    if (left.length === 0) break;
    // The scene change farthest from every frame so far: spread over the video.
    const best = left.reduce((a, b) => (far(b) > far(a) ? b : a));
    times.push(best);
  }
  return times.sort((a, b) => a - b);
}

/**
 * How sharp a frame is: the spread of its edges (a Laplacian filter on a grey
 * 256 px copy). A frame taken while the camera moves is blurred and scores low.
 * @param {Buffer} image
 * @returns {Promise<number>}
 */
async function sharpness(image) {
  const { channels } = await sharp(image)
    .greyscale()
    .resize(256, 256, { fit: "inside" })
    .convolve({ width: 3, height: 3, kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0], offset: 128 })
    .stats();
  return channels[0].stdev;
}

const frameDeps = {
  probeDuration: probeDurationFromPath,
  detectScenes: (path, duration) => detectSceneTimes(path, duration),
  extractFrame: extractFrameAt,
  store: putObject,
};

/**
 * The sharpest readable frame of 3 round `t` (t - d, t, t + d), or null.
 * @param {string} inPath
 * @param {number} t
 * @param {number} duration
 * @param {typeof frameDeps} deps
 */
async function sharpestAround(inPath, t, duration, deps) {
  const d = Math.min(0.3, duration / 50);
  const last = Math.max(duration - 0.1, 0);
  const at = [t - d, t, t + d].map((x) => round2(Math.min(Math.max(x, 0), last)));
  let best = null;
  let bestScore = -1;
  for (const x of [...new Set(at)]) {
    const raw = await deps.extractFrame(inPath, x).catch(() => null);
    if (!raw || raw.length === 0) continue;
    const score = await sharpness(raw).catch(() => -1);
    if (score > bestScore) [best, bestScore] = [raw, score];
  }
  return best;
}

/**
 * Stores the frames of a video (frameTimes; the sharpest round each time). A
 * cut-short video gives ffmpeg nothing after some point (an empty frame or an
 * error): that frame is skipped, so the caller gets fewer frames, or none when
 * the video cannot be read at all. When scene detection fails, the 4 base
 * frames are still taken.
 * @param {Buffer} buffer
 * @param {typeof frameDeps} deps
 */
async function saveFrames(buffer, deps = frameDeps) {
  const inPath = tmpPath("lab");
  await fs.writeFile(inPath, buffer);
  try {
    const duration = await deps.probeDuration(inPath);
    const scenes = duration > 0 ? await deps.detectScenes(inPath, duration).catch(() => []) : [];
    const frames = [];
    for (const t of frameTimes(duration, scenes)) {
      const raw = await sharpestAround(inPath, t, duration, deps);
      if (!raw) continue;
      const jpeg = await sharp(raw).jpeg({ quality: 85 }).toBuffer();
      const name = `${randomUUID()}.jpg`;
      await deps.store(`originals/lab/frames/${name}`, jpeg, "image/jpeg");
      frames.push({ url: `/image/upload/lab/frames/${name}`, dhash: await dhash(jpeg), chash: await chash(jpeg) });
    }
    return frames;
  } finally {
    await cleanup(inPath);
  }
}

async function labUploadRoutes(fastify) {
  fastify.post(
    "/lab/upload",
    // 120 a minute: the dashboard's Add Product panel sends up to 40 files at
    // once, and each can be sent again up to 2 times (40 x 3 = 120).
    // Temporary: remove when the panel uploads through the ticket flow.
    { config: { rateLimit: { max: 120, timeWindow: 60_000 } } },
    async (request, reply) => {
      const noFile = { error: 'Send one file in the field "file"' };
      if (!request.isMultipart()) return reply.code(400).send(noFile);
      const part = await request.file();
      if (!part) return reply.code(400).send(noFile);
      const buffer = await part.toBuffer();

      const sniffed = sniff(buffer.subarray(0, SIGNATURE_BYTES));
      const isPhoto = isImageKind(sniffed.kind);
      const isVideo = isVideoKind(sniffed.kind);
      if (!isPhoto && !isVideo) {
        return reply.code(415).send({ error: "Only photos and videos" });
      }
      if (buffer.length > (isPhoto ? PHOTO_MAX_BYTES : VIDEO_MAX_BYTES)) {
        return reply.code(413).send({ error: "File too large" });
      }

      const id = randomUUID();
      const name = `${id}.${sniffed.extension}`;
      await putObject(`originals/lab/${name}`, buffer, sniffed.contentType);

      if (isPhoto) {
        const meta = await sharp(buffer).metadata();
        return reply.code(201).send({
          id,
          kind: "photo",
          url: `/image/upload/lab/${name}`,
          width: meta.width ?? null,
          height: meta.height ?? null,
          dhash: await dhash(buffer),
          chash: await chash(buffer),
          frames: [],
        });
      }

      const frames = await saveFrames(buffer);
      if (frames.length === 0) {
        return reply.code(422).send({ error: "Could not read this video" });
      }
      return reply.code(201).send({
        id,
        kind: "video",
        url: `/video/upload/lab/${name}`,
        width: null,
        height: null,
        dhash: null,
        chash: null,
        frames,
      });
    },
  );
}

module.exports = labUploadRoutes;
module.exports.frameTimes = frameTimes;
module.exports.isLabPath = isLabPath;
module.exports.saveFrames = saveFrames;
module.exports.sharpness = sharpness;
