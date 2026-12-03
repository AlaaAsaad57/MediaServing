const test = require("node:test");
const assert = require("node:assert/strict");
const s3Client = require("../storage/s3Client");
const { getFromCacheIfExists } = require("./cacheService");

/** Replace the S3 client's send for one test. */
function stubSend(t, impl) {
  const original = s3Client.s3.send;
  s3Client.s3.send = impl;
  t.after(() => {
    s3Client.s3.send = original;
  });
}

test("a missing cached image (NoSuchKey) gives null, so the route makes it", async (t) => {
  stubSend(t, async () => {
    throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
  });
  assert.equal(
    await getFromCacheIfExists("derived/x/a.webp"),
    null,
    "a NoSuchKey answer from S3 should mean 'not cached yet', not an error",
  );
});

test("a missing cached image (404) gives null", async (t) => {
  stubSend(t, async () => {
    throw Object.assign(new Error("missing"), { $metadata: { httpStatusCode: 404 } });
  });
  assert.equal(
    await getFromCacheIfExists("derived/x/a.webp"),
    null,
    "a 404 from S3 should mean 'not cached yet', not an error",
  );
});

test("any other S3 error still fails", async (t) => {
  stubSend(t, async () => {
    throw Object.assign(new Error("denied"), { name: "AccessDenied" });
  });
  await assert.rejects(
    getFromCacheIfExists("derived/x/a.webp"),
    { name: "AccessDenied" },
    "an S3 access error was hidden as 'not cached', so the route would make the image again on every request",
  );
});

test("a cached image comes back with its bytes and type in one S3 call", async (t) => {
  let calls = 0;
  stubSend(t, async () => {
    calls += 1;
    return { Body: [Buffer.from("ab")], ContentType: "image/webp" };
  });
  const hit = await getFromCacheIfExists("derived/x/a.webp");
  assert.equal(hit?.buffer.toString(), "ab", "the cached bytes did not come back");
  assert.equal(hit?.contentType, "image/webp", "the cached content type did not come back");
  assert.equal(calls, 1, "a cached image took more than one S3 call");
});
