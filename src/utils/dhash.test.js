const test = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");
const { dhash } = require("./dhash");

// A 64×64 grey gradient: value = x * 4 (dark on the left, light on the right).
async function gradient(mirrored) {
  const size = 64;
  const raw = Buffer.alloc(size * size * 3);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const v = (mirrored ? size - 1 - x : x) * 4;
      raw.fill(v, (y * size + x) * 3, (y * size + x) * 3 + 3);
    }
  }
  return sharp(raw, { raw: { width: size, height: size, channels: 3 } }).png().toBuffer();
}

function bitsApart(a, b) {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  while (x) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}

test("dhash of a left-dark/right-light gradient is all zeros", async () => {
  assert.equal(await dhash(await gradient(false)), "0000000000000000");
});

test("dhash of the mirrored gradient is all ones", async () => {
  assert.equal(await dhash(await gradient(true)), "ffffffffffffffff");
});

test("two JPEG qualities of the same photo differ in at most 5 bits", async () => {
  const base = await sharp({
    create: { width: 300, height: 200, channels: 3, background: { r: 30, g: 90, b: 160 } },
  })
    .composite([{ input: await gradient(false), left: 40, top: 40 }])
    .png()
    .toBuffer();
  const hi = await sharp(base).jpeg({ quality: 90 }).toBuffer();
  const lo = await sharp(base).jpeg({ quality: 40 }).toBuffer();
  assert.ok(bitsApart(await dhash(hi), await dhash(lo)) <= 5);
});
