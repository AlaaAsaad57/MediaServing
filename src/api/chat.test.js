const test = require("node:test");
const assert = require("node:assert/strict");

process.env.LOG_LEVEL = "silent";

const { asciiName, publicUrl } = require("./chat");

test("asciiName joins repeated spaces, so the storage accepts the metadata header", () => {
  assert.equal(
    asciiName("report  final.pdf"),
    "report final.pdf",
    "two spaces in a row should become one space",
  );
  assert.equal(
    asciiName("working agile        .mp4"),
    "working agile .mp4",
    "a long run of spaces should become one space",
  );
});

test("asciiName keeps a normal file name as it is", () => {
  assert.equal(
    asciiName("photo 1.jpg"),
    "photo 1.jpg",
    "a name with single spaces should not change",
  );
});

test("publicUrl builds the URL from MEDIA_PUBLIC_BASE_URL", () => {
  const saved = process.env.MEDIA_PUBLIC_BASE_URL;
  process.env.MEDIA_PUBLIC_BASE_URL = "https://media.test/";
  try {
    assert.equal(
      publicUrl({ headers: {} }, "/chat/file/a.jpg"),
      "https://media.test/chat/file/a.jpg",
      "the URL should be the configured base, with no double slash, plus the path",
    );
  } finally {
    if (saved === undefined) delete process.env.MEDIA_PUBLIC_BASE_URL;
    else process.env.MEDIA_PUBLIC_BASE_URL = saved;
  }
});

test("publicUrl throws when no public base URL is set", () => {
  const saved = {
    media: process.env.MEDIA_PUBLIC_BASE_URL,
    plain: process.env.PUBLIC_BASE_URL,
  };
  delete process.env.MEDIA_PUBLIC_BASE_URL;
  delete process.env.PUBLIC_BASE_URL;
  try {
    assert.throws(
      () => publicUrl({ protocol: "https", headers: { host: "x.test" } }, "/chat/file/a.jpg"),
      /MEDIA_PUBLIC_BASE_URL is not set/,
      "publicUrl should refuse to build a URL when neither variable is set",
    );
  } finally {
    if (saved.media !== undefined) process.env.MEDIA_PUBLIC_BASE_URL = saved.media;
    if (saved.plain !== undefined) process.env.PUBLIC_BASE_URL = saved.plain;
  }
});

test("publicUrl ignores the Host header of the request", () => {
  const saved = process.env.MEDIA_PUBLIC_BASE_URL;
  process.env.MEDIA_PUBLIC_BASE_URL = "https://media.test";
  try {
    const url = publicUrl(
      { protocol: "https", headers: { host: "evil.example" } },
      "/chat/file/a.jpg",
    );
    assert.equal(
      url,
      "https://media.test/chat/file/a.jpg",
      "a fake Host header should not change the URL",
    );
  } finally {
    if (saved === undefined) delete process.env.MEDIA_PUBLIC_BASE_URL;
    else process.env.MEDIA_PUBLIC_BASE_URL = saved;
  }
});
