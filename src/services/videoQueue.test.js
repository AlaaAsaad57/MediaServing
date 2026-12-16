const test = require("node:test");
const assert = require("node:assert/strict");

// The real queue needs Redis. Only the class that talks to it is replaced.
const added = [];
const bullmq = require("bullmq");
require.cache[require.resolve("bullmq")].exports = {
  ...bullmq,
  Queue: class {
    constructor(_name, { connection }) {
      connection.disconnect();
    }
    on() {}
    async add(_name, data) {
      added.push(data);
    }
  },
};
const fastify = require("fastify");
const { enqueueVideoJob } = require("./videoQueue");

test("a job carries the id of the request that queued it", async () => {
  const app = fastify({
    logger: { level: "silent" },
    requestIdLogLabel: "request_id",
    genReqId: () => "req-1",
  });
  app.get("/a", async (request) => {
    await enqueueVideoJob({ originalKey: "originals/a.mp4", relativePath: "a.mp4" }, request.log);
    return "ok";
  });
  await app.inject({ url: "/a" });
  await app.close();
  assert.equal(added[0].request_id, "req-1");
});

test("a job queued without a request logger still works", async () => {
  added.length = 0;
  await enqueueVideoJob({ originalKey: "originals/b.mp4", relativePath: "b.mp4" });
  assert.equal(added[0].request_id, undefined);
  assert.equal(added[0].originalKey, "originals/b.mp4");
});
