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
// For a video it stores 4 frames (20/40/60/80 % of the length) as JPEG images
// under `lab/frames/`, so the lab can send them to the AI like photos.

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
  extractRawFrameFromPath,
  tmpPath,
  cleanup,
} = require("../processors/videoProcessor");
const { dhash } = require("../utils/dhash");

const PHOTO_MAX_BYTES = 20 * 1024 * 1024;
const VIDEO_MAX_BYTES = 100 * 1024 * 1024;

/** @param {string} pathname */
function isLabPath(pathname) {
  return pathname === "/lab/upload";
}

/**
 * Times (seconds) of the 4 frames taken from a video.
 * @param {number} durationSec
 */
function frameTimes(durationSec) {
  if (!(durationSec > 0)) return [0];
  return [0.2, 0.4, 0.6, 0.8].map((f) => Math.round(f * durationSec * 100) / 100);
}

async function saveFrames(buffer) {
  const inPath = tmpPath("lab");
  await fs.writeFile(inPath, buffer);
  try {
    const duration = await probeDurationFromPath(inPath);
    const frames = [];
    for (const t of frameTimes(duration)) {
      const raw = await extractRawFrameFromPath(inPath, t);
      const jpeg = await sharp(raw).jpeg({ quality: 85 }).toBuffer();
      const name = `${randomUUID()}.jpg`;
      await putObject(`originals/lab/frames/${name}`, jpeg, "image/jpeg");
      frames.push({ url: `/image/upload/lab/frames/${name}`, dhash: await dhash(jpeg) });
    }
    return frames;
  } finally {
    await cleanup(inPath);
  }
}

async function labUploadRoutes(fastify) {
  fastify.post(
    "/lab/upload",
    { config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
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
          frames: [],
        });
      }

      return reply.code(201).send({
        id,
        kind: "video",
        url: `/video/upload/lab/${name}`,
        width: null,
        height: null,
        dhash: null,
        frames: await saveFrames(buffer),
      });
    },
  );
}

module.exports = labUploadRoutes;
module.exports.frameTimes = frameTimes;
module.exports.isLabPath = isLabPath;
