// Whole-app log checks: the real buildApp(), real routes, real HTTP. Only the
// storage calls, the ticket store and the market gateway are replaced.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

process.env.RATE_LIMIT_STORE = "memory";
process.env.API_KEY = "test-key";
process.env.GATEWAY_BASE_URL = "http://127.0.0.1:1";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ms-logtest-"));
process.env.TMPDIR = process.env.TEMP = process.env.TMP = tmp;

const s3 = require("./storage/s3Client");
let storedObject = null;
let storageFault = null;
let uploadError = null;
require.cache[require.resolve("./storage/s3Client")].exports = {
  ...s3,
  getObjectBuffer: async (key) => {
    if (storageFault) throw storageFault;
    if (key.startsWith("originals/") && storedObject) return storedObject;
    throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
  },
  putObject: async () => ({}),
  // Reads the body to its end, like the real uploader.
  uploadStream: async (_key, body) => {
    try {
      for await (const _ of body);
    } catch (err) {
      uploadError = err;
      throw err;
    }
  },
};

const tickets = require("./services/ticketService");
let storeFault = null;
const record = { user_type: "customer", user_id: "7", folder: "product", max_bytes: 1e8, count: 5, jti: "jti-1" };
require.cache[require.resolve("./services/ticketService")].exports = {
  ...tickets,
  peek: async () => record,
  redeem: async () => {
    if (storeFault) throw storeFault;
    return record;
  },
  consumeQuota: async () => ({ allowed: true, remaining: 9 }),
};

const { buildApp } = require("./app");

async function start(t) {
  const lines = [];
  const app = buildApp({
    logger: {
      level: "info",
      messageKey: "message",
      formatters: { level: (label) => ({ level: label }) },
      stream: { write: (line) => lines.push(JSON.parse(line)) },
    },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  t.after(() => app.close());
  return { app, lines, port: app.server.address().port };
}

async function waitFor(check, what) {
  for (let i = 0; i < 60; i++) {
    const found = check();
    if (found) return found;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const MP4_HEAD = Buffer.concat([
  Buffer.from([0, 0, 0, 24]),
  Buffer.from("ftypisom"),
  Buffer.alloc(52),
]);

// Starts an upload, sends part of it, then closes the connection.
function cutUpload(port, url, { filename, bytes, headers }) {
  const req = http.request({
    host: "127.0.0.1",
    port,
    path: url,
    method: "POST",
    headers: {
      "content-type": "multipart/form-data; boundary=B",
      "content-length": 50_000_000,
      ...headers,
    },
  });
  req.on("error", () => {});
  req.write(
    `--B\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  req.write(bytes);
  setTimeout(() => req.destroy(), 300);
}

const ticket = { "x-upload-ticket": "t" };
const zip = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), Buffer.alloc(200_000, 1)]);

for (const [name, url, options] of [
  ["video", "/gated/upload", { filename: "a.mp4", bytes: Buffer.concat([MP4_HEAD, Buffer.alloc(200_000, 1)]), headers: ticket }],
  ["chat", "/gated/chat/upload_file", { filename: "a.mp4", bytes: Buffer.concat([MP4_HEAD, Buffer.alloc(200_000, 1)]), headers: ticket }],
  ["spreadsheet", "/gated/upload/excel", { filename: "a.xlsx", bytes: zip, headers: ticket }],
  ["old spreadsheet", "/upload/excel", { filename: "a.xlsx", bytes: zip, headers: { "x-api-key": "test-key" } }],
]) {
  test(`a cut ${name} upload stops, cleans up and writes one warning`, async (t) => {
    uploadError = null;
    const { lines, port } = await start(t);
    cutUpload(port, url, options);

    const line = await waitFor(() => lines.find((l) => l.message === "request aborted"), "the aborted line");
    assert.equal(line.level, "warn");
    assert.equal(line.error_code, "client_aborted");
    assert.equal(line.path, url);
    assert.ok(line.bytes_received > 190_000, `bytes_received was ${line.bytes_received}`);
    assert.equal(line.content_length, 50_000_000);
    assert.ok(line.duration_ms >= 200);
    if (url.startsWith("/gated")) assert.equal(line.ticket_jti, "jti-1");

    await waitFor(() => uploadError, "the storage upload to be cancelled");
    await waitFor(() => fs.readdirSync(tmp).length === 0, "the temp file to be deleted");
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(
      lines.filter((l) => l.level !== "info").map((l) => l.message),
      ["request aborted"],
      "a closed connection must not be logged as a server error too",
    );
  });
}

test("an upload cut before the file type is known also ends", async (t) => {
  const { lines, port } = await start(t);
  cutUpload(port, "/gated/upload", { filename: "a.mp4", bytes: Buffer.alloc(10, 1), headers: ticket });
  await waitFor(() => lines.find((l) => l.message === "request aborted"), "the aborted line");
});

test("a broken image says what the stored file really is", async (t) => {
  storedObject = { buffer: Buffer.from("<html>Not an image</html>"), contentType: "image/svg+xml" };
  t.after(() => (storedObject = null));
  const { app, lines } = await start(t);
  await app.inject({ url: "/image/upload/w_20/icon/a.svg" });
  const line = lines.find((l) => l.message === "Image processing failed");
  assert.equal(line.file_path, "icon/a.svg");
  assert.equal(line.source_bytes, 25);
  assert.equal(line.source_content_type, "image/svg+xml");
  assert.equal(line.source_head, "<html>Not an image</html>");
  assert.ok(line.source_kind);
  assert.ok(line.stack);
  assert.equal(lines.find((l) => l.message === "request completed").error_code, "processing_failed");
});

test("a storage failure keeps the storage error name and status", async (t) => {
  storageFault = Object.assign(new Error("denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
  t.after(() => (storageFault = null));
  const { app, lines } = await start(t);
  await app.inject({ url: "/image/upload/w_20/icon/a.jpg" });
  const line = lines.find((l) => l.level === "error" && l.exception);
  assert.equal(line.error_name, "AccessDenied");
  assert.equal(line.storage_status, 403);
  assert.equal(lines.find((l) => l.message === "request completed").error_code, "storage_error");
});

test("an unexpected error in a route has a stack and a storage code", async (t) => {
  storageFault = Object.assign(new Error("denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
  t.after(() => (storageFault = null));
  const { app, lines } = await start(t);
  const res = await app.inject({ url: "/image/upload/docs/a.pdf" });
  assert.equal(res.statusCode, 500);
  const line = lines.find((l) => l.message === "Unhandled request error");
  assert.ok(line.stack);
  assert.equal(line.storage_status, 403);
  assert.equal(lines.find((l) => l.message === "request completed").error_code, "storage_error");
});

test("when Redis is down, the 503 has its cause in the log", async (t) => {
  storeFault = new tickets.StoreUnavailableError(new Error("connect ECONNREFUSED"));
  t.after(() => (storeFault = null));
  const { app, lines } = await start(t);
  for (const url of ["/gated/upload", "/gated/upload/bulk", "/gated/upload/excel", "/gated/chat/upload_file"]) {
    lines.length = 0;
    const res = await app.inject({ method: "POST", url, headers: ticket });
    assert.equal(res.statusCode, 503, url);
    assert.equal(lines.find((l) => l.exception)?.error_cause, "connect ECONNREFUSED", url);
    assert.equal(lines.find((l) => l.message === "request completed").error_code, "ticket_store_unavailable", url);
  }
});

test("a refused ticket request says why, and never logs the token", async (t) => {
  const { app, lines } = await start(t);
  const ask = async (headers) => {
    lines.length = 0;
    await app.inject({ method: "POST", url: "/gated/ticket", headers });
    return lines.find((l) => l.message === "request completed");
  };
  assert.equal((await ask({})).error_code, "token_missing");

  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  const bearer = { authorization: "Bearer secret-token" };
  globalThis.fetch = async () => new Response("{}", { status: 401 });
  assert.equal((await ask(bearer)).error_code, "token_rejected");

  globalThis.fetch = async () => new Response("bad", { status: 502 });
  assert.equal((await ask(bearer)).error_code, "gateway_unavailable");
  assert.equal(lines.find((l) => l.gateway_failure)?.gateway_failure, "http_502");

  globalThis.fetch = async () => {
    throw new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") });
  };
  await ask(bearer);
  const down = lines.find((l) => l.gateway_failure);
  assert.equal(down.gateway_failure, "unreachable");
  assert.equal(down.error_cause, "ECONNREFUSED");
  assert.ok(!JSON.stringify(lines).includes("secret-token"));
});

test("an image URL without a file name is empty_path", async (t) => {
  const { app, lines } = await start(t);
  await app.inject({ url: "/image/upload/w_91,h_102,c_pad/" });
  assert.equal(lines.find((l) => l.message === "request completed").error_code, "empty_path");
});
