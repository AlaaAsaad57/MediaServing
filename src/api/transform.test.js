const test = require("node:test");
const assert = require("node:assert/strict");
const fastify = require("fastify");
const s3Client = require("../storage/s3Client");
const transformRoutes = require("./transform");

test("a cached image is served with one S3 call (GET only, no HEAD first)", async (t) => {
  const commands = [];
  const original = s3Client.s3.send;
  s3Client.s3.send = async (command) => {
    commands.push(command.constructor.name);
    return { Body: [Buffer.from("webp-bytes")], ContentType: "image/webp" };
  };
  const app = fastify();
  await app.register(transformRoutes);
  t.after(async () => {
    s3Client.s3.send = original;
    await app.close();
  });

  const res = await app.inject({
    method: "GET",
    url: "/image/upload/w_300,c_lpad/f_auto/q_auto:good/product/a.jpg",
  });

  assert.equal(res.statusCode, 200, `the cached image did not answer 200 (${res.statusCode})`);
  assert.equal(res.headers["x-cache"], "HIT", "the cached image was not reported as a cache HIT");
  assert.equal(res.body, "webp-bytes", "the cached bytes were not sent");
  assert.deepEqual(commands, ["GetObjectCommand"], "a cached image cost more than one S3 call");
});
