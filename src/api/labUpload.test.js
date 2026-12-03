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

const { frameTimes, isLabPath, saveFrames } = require("./labUpload");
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
    extractFrame: async (_path, t) => {
      if (t === 6) return Buffer.alloc(0);
      if (t === 8) throw new Error("frame extract failed (1)");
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

test("saveFrames returns no frames when the video has none to read", async () => {
  const frames = await saveFrames(Buffer.from("video"), {
    probeDuration: async () => 10,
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
