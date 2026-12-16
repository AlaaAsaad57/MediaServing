const test = require("node:test");
const assert = require("node:assert/strict");
const fastify = require("fastify");

const { registerRequestLogging } = require("./requestLogging");
const { setErrorCode, timeStep } = require("../utils/logging");

// A real Fastify app with the real hooks; only the log output is captured.
async function run(url, { routes, headers, method = "GET" } = {}) {
  const lines = [];
  const app = fastify({
    logger: {
      level: "info",
      messageKey: "message",
      formatters: { level: (label) => ({ level: label }) },
      stream: { write: (line) => lines.push(JSON.parse(line)) },
    },
    disableRequestLogging: true,
  });
  registerRequestLogging(app);
  routes?.(app);
  await app.inject({ method, url, headers });
  await app.close();
  return lines;
}
const completed = (lines) => lines.find((l) => l.message === "request completed");

for (const path of ["/health", "/metrics"]) {
  test(`a successful ${path} request writes no line`, async () => {
    const lines = await run(path, { routes: (a) => a.get(path, async () => "ok") });
    assert.deepEqual(lines, []);
  });

  test(`a failed ${path} request is still logged`, async () => {
    const lines = await run(path, {
      routes: (a) => a.get(path, (_q, r) => r.code(500).send("bad")),
    });
    assert.equal(completed(lines).level, "error");
  });
}

test("a normal request keeps its two lines and gets no error_code", async () => {
  const lines = await run("/a", { routes: (a) => a.get("/a", async () => "ok") });
  assert.deepEqual(lines.map((l) => l.message), ["incoming request", "request completed"]);
  assert.equal(completed(lines).error_code, undefined);
});

test("the code a route sets is on its line", async () => {
  const lines = await run("/a", {
    routes: (a) =>
      a.get("/a", (q, r) => {
        setErrorCode(q, "token_missing");
        return r.code(401).send({});
      }),
  });
  assert.equal(completed(lines).error_code, "token_missing");
});

test("a 4xx without a code from the route still gets one", async () => {
  const at = (status) => ({ routes: (a) => a.get("/a", (_q, r) => r.code(status).send({})) });
  assert.equal(completed(await run("/a", at(404))).error_code, "file_not_found");
  assert.equal(completed(await run("/a", at(429))).error_code, "rate_limited");
  assert.equal(completed(await run("/a", at(418))).error_code, "http_418");
  assert.equal(completed(await run("/a", at(401))).error_code, "api_key_missing");
  assert.equal(
    completed(await run("/a", { ...at(401), headers: { "x-api-key": "wrong" } })).error_code,
    "api_key_rejected",
  );
  assert.equal(completed(await run("/no-such-route")).error_code, "route_not_found");
});

test("a URL that holds a second site address is double_url, not a missing file", async () => {
  const routes = (a) => a.get("/image/upload/*", (_q, r) => r.code(404).send({}));
  for (const url of [
    "/image/upload/w_9/https://m.test/image/upload/a.jpg",
    "/image/upload/w_9/https:/m.test/image/upload/a.jpg",
    "/image/upload/w_9/https%3A%2F%2Fm.test/a.jpg",
    "/image/uploadhttps:/m.test/a.jpg",
  ]) {
    assert.equal(completed(await run(url, { routes })).error_code, "double_url", url);
  }
});

test("an app object sent as the file name is object_as_path", async () => {
  const lines = await run("/image/upload/w_9/%7Boriginal_width:%200,%20file_path:%20/a.jpg%7D", {
    routes: (a) => a.get("/image/upload/*", (_q, r) => r.code(404).send({})),
  });
  assert.equal(completed(lines).error_code, "object_as_path");
});

test("a slow request is a warning and shows the time of each step", async (t) => {
  process.env.SLOW_REQUEST_MS = "20";
  t.after(() => delete process.env.SLOW_REQUEST_MS);
  const lines = await run("/a", {
    routes: (a) =>
      a.get("/a", (q) =>
        timeStep(q, "storage_read_ms", () => new Promise((r) => setTimeout(() => r("ok"), 60))),
      ),
  });
  const line = completed(lines);
  assert.equal(line.level, "warn");
  assert.equal(line.slow, true);
  assert.ok(line.storage_read_ms >= 40, `storage_read_ms was ${line.storage_read_ms}`);
});
