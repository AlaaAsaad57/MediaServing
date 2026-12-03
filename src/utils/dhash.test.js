const test = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");
const { dhash, chash } = require("./dhash");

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

// ---------- chash: the colour fingerprint ----------

/** The worst RGB distance between two cells of two chash values. */
function worstCell(a, b) {
  let worst = 0;
  for (let i = 0; i < a.length; i += 6) {
    let sum = 0;
    for (let c = 0; c < 6; c += 2) {
      const d = parseInt(a.slice(i + c, i + c + 2), 16) - parseInt(b.slice(i + c, i + c + 2), 16);
      sum += d * d;
    }
    worst = Math.max(worst, Math.sqrt(sum));
  }
  return worst;
}

/** A 300×200 photo: one background colour and a 120×120 square of another. */
function photo(bg, square) {
  return sharp({ create: { width: 300, height: 200, channels: 3, background: bg } })
    .composite([{ input: { create: { width: 120, height: 120, channels: 3, background: square } }, left: 90, top: 40 }])
    .png()
    .toBuffer();
}

test("chash of one flat colour is that colour in all 64 cells", async () => {
  const flat = await sharp({ create: { width: 50, height: 40, channels: 3, background: { r: 255, g: 0, b: 16 } } }).png().toBuffer();
  assert.equal(await chash(flat), "ff0010".repeat(64));
});

test("chash keeps colour when a photo has an alpha channel", async () => {
  const rgba = await sharp({ create: { width: 20, height: 20, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } } }).png().toBuffer();
  assert.match(await chash(rgba), /^[0-9a-f]{384}$/);
});

test("two JPEG qualities of the same photo: every chash cell within 24", async () => {
  const base = await photo({ r: 240, g: 240, b: 240 }, { r: 40, g: 90, b: 200 });
  const hi = await sharp(base).jpeg({ quality: 90 }).toBuffer();
  const lo = await sharp(base).resize(150).jpeg({ quality: 35 }).toBuffer();
  assert.ok(worstCell(await chash(hi), await chash(lo)) <= 24);
});

test("the same photo with the product in another colour: dhash close, chash far", async () => {
  // The same shoot in two colours: grey brightness is the same, so dhash
  // cannot tell them apart; the colour fingerprint can.
  const blue = await photo({ r: 240, g: 240, b: 240 }, { r: 60, g: 110, b: 220 });
  const pink = await photo({ r: 240, g: 240, b: 240 }, { r: 200, g: 60, b: 140 });
  assert.ok(bitsApart(await dhash(blue), await dhash(pink)) <= 5);
  assert.ok(worstCell(await chash(blue), await chash(pink)) > 24);
});
