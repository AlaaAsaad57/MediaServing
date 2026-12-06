const test = require("node:test");
const assert = require("node:assert/strict");

process.env.LOG_LEVEL = "silent";

const { asciiName } = require("./chat");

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
