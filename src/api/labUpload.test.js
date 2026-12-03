const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const sharp = require("sharp");

// No Redis and no S3 in tests: memory rate limits, and putObject is stubbed
// before the routes load it.
process.env.RATE_LIMIT_STORE = "memory";
process.env.LOG_LEVEL = "silent";
const s3Path = path.join(__dirname, "..", "storage", "s3Client.js");
const stored = [];
require.cache[s3Path] = {
  id: s3Path,
  filename: s3Path,
  loaded: true,
  exports: {
    ...require(s3Path),
    putObject: async (key, buffer, contentType) => {
      stored.push({ key, size: buffer.length, contentType });
    },
  },
};

const { frameTimes, isLabPath, saveFrames, sharpness } = require("./labUpload");
const { buildApp } = require("../app");

function multipart(filename, contentType, bytes) {
  const boundary = "----labtest";
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    payload: Buffer.concat([head, bytes, tail]),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  };
}

test("frameTimes picks 20/40/60/80 % of the length", () => {
  assert.deepEqual(frameTimes(10), [2, 4, 6, 8]);
  assert.deepEqual(frameTimes(0), [0]);
});

test("frameTimes adds a frame 0.5 s after each scene change, never too close to another", () => {
  // 60 s: the base 12/24/36/48, at least 2.5 s apart (60 / 24).
  // 10.5 is 1.5 s from 12: out. 30.7 in. 31.0 is 0.3 s from 30.7: out. 50.5 in.
  assert.deepEqual(frameTimes(60, [10, 30.2, 30.5, 50]), [12, 24, 30.7, 36, 48, 50.5]);
});

test("frameTimes keeps at most 12 frames, spread over the video", () => {
  const scenes = Array.from({ length: 59 }, (_, i) => (i + 1) * 5);
  const times = frameTimes(300, scenes);
  assert.equal(times.length, 12);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 300 / 24 - 0.01);
  // The base 4 are always there.
  for (const t of [60, 120, 180, 240]) assert.ok(times.includes(t));
});

test("frameTimes skips scene changes in the first and last 5 %", () => {
  assert.deepEqual(frameTimes(100, [1, 98]), [20, 40, 60, 80]);
});

/** A 64 x 64 black and white checkerboard (sharp), or the same blurred. */
async function board(blur) {
  const raw = Buffer.alloc(64 * 64 * 3);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) raw.fill(((x >> 3) + (y >> 3)) % 2 ? 255 : 0, (y * 64 + x) * 3, (y * 64 + x) * 3 + 3);
  const img = sharp(raw, { raw: { width: 64, height: 64, channels: 3 } });
  return (blur ? img.blur(4) : img).png().toBuffer();
}

test("sharpness: a sharp frame scores higher than the same frame blurred", async () => {
  assert.ok((await sharpness(await board(false))) > (await sharpness(await board(true))));
});

test("isLabPath matches only /lab/upload", () => {
  assert.equal(isLabPath("/lab/upload"), true);
  assert.equal(isLabPath("/lab/upload/x"), false);
  assert.equal(isLabPath("/upload"), false);
});

test("POST /lab/upload with no file answers 400, not 500", async () => {
  const app = buildApp();
  try {
    const res = await app.inject({ method: "POST", url: "/lab/upload" });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: "Send one file in the field \"file\"" });
  } finally {
    await app.close();
  }
});

test("POST /lab/upload with a PDF answers 415", async () => {
  const app = buildApp();
  try {
    const res = await app.inject({
      method: "POST",
      url: "/lab/upload",
      ...multipart("a.pdf", "application/pdf", Buffer.from("%PDF-1.4\n%test\n")),
    });
    assert.equal(res.statusCode, 415);
    assert.deepEqual(res.json(), { error: "Only photos and videos" });
  } finally {
    await app.close();
  }
});

test("POST /lab/upload needs no X-API-Key and returns a photo with a dhash and a chash", async () => {
  const png = await sharp({
    create: { width: 20, height: 10, channels: 3, background: "#336699" },
  })
    .png()
    .toBuffer();
  const app = buildApp();
  try {
    const res = await app.inject({
      method: "POST",
      url: "/lab/upload",
      ...multipart("p.png", "image/png", png),
    });
    assert.equal(res.statusCode, 201);
    const body = res.json();
    assert.equal(body.kind, "photo");
    assert.match(body.dhash, /^[0-9a-f]{16}$/);
    // #336699 in all 64 cells: the colour fingerprint of a flat photo.
    assert.equal(body.chash, "336699".repeat(64));
    assert.equal(body.width, 20);
    assert.equal(body.height, 10);
    assert.deepEqual(body.frames, []);
    assert.match(body.url, /^\/image\/upload\/lab\/[0-9a-f-]+\.png$/);
    assert.ok(stored.some((s) => s.key.startsWith("originals/lab/")));
  } finally {
    await app.close();
  }
});

// A cut-short video (a partial download) gives ffmpeg nothing after some point:
// it ends with code 0 and an empty frame, or with an error. Seen on staging
// 2026-12-02: one empty frame made sharp throw and the upload answer 500.
async function fakeFrame() {
  return sharp({ create: { width: 8, height: 8, channels: 3, background: "#808080" } }).png().toBuffer();
}

test("saveFrames skips a frame ffmpeg cannot read and keeps the others", async () => {
  const saved = [];
  const frames = await saveFrames(Buffer.from("video"), {
    probeDuration: async () => 10,
    detectScenes: async () => [],
    // Around 6 s every candidate is empty; around 8 s ffmpeg fails.
    extractFrame: async (_path, t) => {
      if (Math.abs(t - 6) < 0.5) return Buffer.alloc(0);
      if (Math.abs(t - 8) < 0.5) throw new Error("frame extract failed (1)");
      return fakeFrame();
    },
    store: async (key) => saved.push(key),
  });
  assert.equal(frames.length, 2);
  assert.equal(saved.length, 2);
  assert.match(frames[0].url, /^\/image\/upload\/lab\/frames\/.+\.jpg$/);
  assert.match(frames[0].dhash, /^[0-9a-f]{16}$/);
  assert.match(frames[0].chash, /^[0-9a-f]{384}$/);
});

test("saveFrames keeps the sharpest of 3 frames round each time", async () => {
  const sharpFrame = await board(false);
  const blurred = await board(true);
  const asked = [];
  const frames = await saveFrames(Buffer.from("video"), {
    probeDuration: async () => 10,
    detectScenes: async () => [],
    // Only the frame 0.2 s after each time is sharp (the camera stopped moving).
    extractFrame: async (_path, t) => {
      asked.push(t);
      return [2.2, 4.2, 6.2, 8.2].includes(Math.round(t * 100) / 100) ? sharpFrame : blurred;
    },
    store: async () => {},
  });
  assert.equal(frames.length, 4);
  assert.equal(asked.length, 12);
  const { dhash } = require("../utils/dhash");
  const want = await dhash(await sharp(sharpFrame).jpeg({ quality: 85 }).toBuffer());
  for (const f of frames) assert.equal(f.dhash, want);
});

test("saveFrames adds the scene-change frames, and works when scene detection fails", async () => {
  const deps = (detectScenes) => ({
    probeDuration: async () => 60,
    detectScenes,
    extractFrame: async () => fakeFrame(),
    store: async () => {},
  });
  assert.equal((await saveFrames(Buffer.from("video"), deps(async () => [30.2, 50]))).length, 6);
  assert.equal(
    (await saveFrames(Buffer.from("video"), deps(async () => { throw new Error("ffmpeg"); }))).length,
    4,
  );
});

test("saveFrames returns no frames when the video has none to read", async () => {
  const frames = await saveFrames(Buffer.from("video"), {
    probeDuration: async () => 10,
    detectScenes: async () => [],
    extractFrame: async () => Buffer.alloc(0),
    store: async () => {},
  });
  assert.deepEqual(frames, []);
});

test("the lab upload route allows 120 requests per minute", async () => {
  const app = buildApp();
  try {
    const res = await app.inject({ method: "POST", url: "/lab/upload" });
    assert.equal(res.headers["x-ratelimit-limit"], "120");
  } finally {
    await app.close();
  }
});
