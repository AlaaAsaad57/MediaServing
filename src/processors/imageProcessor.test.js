const test = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");
const { parseParams } = require("../utils/paramParser");
const { processImage, noUpscaleBox } = require("./imageProcessor");

/** A flat grey PNG of the given size. */
function png(width, height) {
  return sharp({
    create: { width, height, channels: 3, background: "#888888" },
  })
    .png()
    .toBuffer();
}

async function sizeOf(buffer) {
  const { width, height } = await sharp(buffer).metadata();
  return { width, height };
}

// ── URL parsing ─────────────────────────────────────────────────────────────

test("c_limit is accepted (the story placeholder URL got a 400 without it)", () => {
  assert.deepEqual(
    parseParams("w_50,h_90,c_limit"),
    { w: 50, h: 90, c: "limit" },
    "c_limit is refused, so the story placeholder URL gets a 400",
  );
});

test("c_lpad is accepted", () => {
  assert.equal(
    parseParams("w_500,h_700,c_lpad").c,
    "lpad",
    "c_lpad is refused, so every product photo URL that uses it gets a 400",
  );
});

// ── The box rule ────────────────────────────────────────────────────────────

test("a small source shrinks the box but keeps its shape", () => {
  assert.deepEqual(
    noUpscaleBox({ w: 500, h: 700 }, { width: 300, height: 262 }),
    { w: 300, h: 420 },
    "a 300x262 source in a 500x700 box should give a 300x420 box (same 5:7 shape, no upscaling)",
  );
});

test("a big source keeps the box as it is", () => {
  assert.deepEqual(
    noUpscaleBox({ w: 400, h: 580 }, { width: 1024, height: 1024 }),
    { w: 400, h: 580 },
    "a source bigger than the box must not change the box",
  );
});

test("with one side only, that side stops at the source side", () => {
  assert.deepEqual(
    noUpscaleBox({ w: 1356 }, { width: 194, height: 259 }),
    { w: 194 },
    "a 194 px wide source asked at w_1356 should stay 194 px wide",
  );
});

test("a source bigger on one side only keeps the box as it is", () => {
  assert.deepEqual(
    noUpscaleBox({ w: 500, h: 700 }, { width: 2400, height: 300 }),
    { w: 500, h: 700 },
    "a 2400x300 source already scales down in a 500x700 box, so the box must not change",
  );
});

// ── The image that comes out ────────────────────────────────────────────────

test("c_lpad with a width only does not upscale a small banner", async () => {
  const out = await processImage(await png(194, 259), {
    w: 1356,
    c: "lpad",
    b: "auto",
    f: "webp",
    q: 75,
  });
  assert.deepEqual(
    await sizeOf(out.buffer),
    { width: 194, height: 259 },
    "a 194x259 banner asked at w_1356,c_lpad was upscaled",
  );
  assert.equal(out.contentType, "image/webp", "c_lpad did not give a WebP");
});

test("c_lpad pads a small product photo at its own scale", async () => {
  const out = await processImage(await png(300, 262), {
    w: 500,
    h: 700,
    c: "lpad",
    b: "auto",
    f: "webp",
  });
  assert.deepEqual(
    await sizeOf(out.buffer),
    { width: 300, height: 420 },
    "a 300x262 photo in a 500x700 c_lpad box should come out 300x420",
  );
});

test("c_lpad still scales a big source down", async () => {
  const out = await processImage(await png(2400, 1600), {
    w: 1356,
    c: "lpad",
    f: "webp",
  });
  assert.equal(
    (await sizeOf(out.buffer)).width,
    1356,
    "a 2400 px wide source asked at w_1356,c_lpad was not scaled down to 1356",
  );
});

test("c_limit does not upscale a small source", async () => {
  const out = await processImage(await png(100, 80), {
    w: 200,
    h: 200,
    c: "limit",
    f: "webp",
  });
  assert.deepEqual(
    await sizeOf(out.buffer),
    { width: 100, height: 80 },
    "a 100x80 source asked at w_200,h_200,c_limit was upscaled",
  );
});

test("c_lpad for a social crawler gives a JPEG at the source scale", async () => {
  const out = await processImage(await png(194, 259), {
    w: 1356,
    c: "lpad",
    f: "jpeg",
    q: 90,
  });
  assert.deepEqual(
    await sizeOf(out.buffer),
    { width: 194, height: 259 },
    "the JPEG made for a social crawler was upscaled",
  );
  assert.equal(out.contentType, "image/jpeg", "c_lpad with f_jpeg did not give a JPEG");
});

test("c_limit may enlarge an SVG, because a vector file has real detail at any size", async () => {
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#4a31e7"/></svg>',
  );
  const out = await processImage(svg, { w: 60, h: 30, c: "limit", f: "png" });
  const size = await sizeOf(out.buffer);
  assert.equal(size.height, 30, "a 24x24 SVG logo in a 60x30 c_limit box should fill the 30 px height");
  assert.notEqual(size.width, 24, "the SVG logo was kept at 24 px, so it shows blurry in its box");
});

test("old URLs keep their output: c_pad still upscales", async () => {
  const out = await processImage(await png(194, 259), {
    w: 1356,
    c: "pad",
    f: "webp",
  });
  assert.equal(
    (await sizeOf(out.buffer)).width,
    1356,
    "c_pad changed its output, but old c_pad URLs are cached for a year and must keep their bytes",
  );
});

// ── b_blur: a blurred, zoomed copy of the photo in the bars ─────────────────

/** A photo that is red on its left half and blue on its right half. */
async function redBluePhoto(width, height) {
  const blue = await sharp({
    create: { width: width / 2, height, channels: 3, background: "#0000ff" },
  })
    .png()
    .toBuffer();
  return sharp({ create: { width, height, channels: 3, background: "#ff0000" } })
    .composite([{ input: blue, left: width / 2, top: 0 }])
    .png()
    .toBuffer();
}

/** The [r, g, b, alpha] of one pixel. */
async function pixelAt(buffer, left, top) {
  const data = await sharp(buffer)
    .toColourspace("srgb")
    .ensureAlpha()
    .extract({ left, top, width: 1, height: 1 })
    .raw()
    .toBuffer();
  return [...data];
}

const BLUR = { w: 100, h: 200, c: "lpad", b: "blur", f: "png" };

test("b_blur is accepted", () => {
  assert.equal(
    parseParams("w_400,h_580,c_lpad,b_blur").b,
    "blur",
    "b_blur is refused, so every product photo URL that uses it gets a 400",
  );
});

test("b_blur fills the bars with the photo's own colours, side by side", async () => {
  const out = await processImage(await redBluePhoto(400, 400), BLUR);
  assert.deepEqual(
    await sizeOf(out.buffer),
    { width: 100, height: 200 },
    "a photo with b_blur should fill the whole 100x200 box",
  );
  for (const [bar, top] of [["top", 10], ["bottom", 190]]) {
    const [leftRed, , leftBlue] = await pixelAt(out.buffer, 5, top);
    const [rightRed, , rightBlue] = await pixelAt(out.buffer, 94, top);
    assert.ok(leftRed > leftBlue, `the ${bar} bar is not red on the left, so it is not a copy of the photo`);
    assert.ok(rightBlue > rightRed, `the ${bar} bar is not blue on the right, so it is one flat colour`);
  }
});

test("b_blur keeps the photo itself sharp", async () => {
  const out = await processImage(await redBluePhoto(400, 400), BLUR);
  const [leftRed, , leftBlue] = await pixelAt(out.buffer, 46, 100);
  const [rightRed, , rightBlue] = await pixelAt(out.buffer, 53, 100);
  assert.ok(leftRed > 240 && leftBlue < 15, "the photo is blurred left of its middle line");
  assert.ok(rightBlue > 240 && rightRed < 15, "the photo is blurred right of its middle line");
});

test("b_blur does not upscale a small photo", async () => {
  const out = await processImage(await redBluePhoto(300, 262), { ...BLUR, w: 500, h: 700 });
  assert.deepEqual(
    await sizeOf(out.buffer),
    { width: 300, height: 420 },
    "a 300x262 photo in a 500x700 c_lpad,b_blur box should come out 300x420",
  );
});

test("b_blur with one side only adds no bars", async () => {
  const out = await processImage(await redBluePhoto(400, 200), { w: 100, c: "lpad", b: "blur", f: "webp" });
  assert.deepEqual(
    await sizeOf(out.buffer),
    { width: 100, height: 50 },
    "a request with a width only has no box to fill, so the photo keeps its shape",
  );
});

test("b_blur works in a very small box", async () => {
  const out = await processImage(await redBluePhoto(400, 200), { ...BLUR, w: 20, h: 20 });
  assert.deepEqual(
    await sizeOf(out.buffer),
    { width: 20, height: 20 },
    "the 20x20 cart picture did not come out at 20x20",
  );
});

test("b_blur works for a black and white photo", async () => {
  const grey = await sharp(await png(400, 400)).greyscale().jpeg().toBuffer();
  const out = await processImage(grey, BLUR);
  assert.deepEqual(
    await sizeOf(out.buffer),
    { width: 100, height: 200 },
    "a one-channel photo did not fill the 100x200 box",
  );
});

test("b_blur leaves the bars of a see-through logo empty", async () => {
  const logo = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><circle cx="50" cy="50" r="40" fill="#4a31e7"/></svg>',
  );
  const out = await processImage(logo, BLUR);
  assert.equal((await pixelAt(out.buffer, 50, 10))[3], 0, "the bar above a see-through logo is not see-through");
  assert.equal((await pixelAt(out.buffer, 50, 100))[3], 255, "the logo itself disappeared");
});

test("b_blur fills the bars of a solid photo that has an alpha channel", async () => {
  const solid = await sharp(await redBluePhoto(400, 400)).ensureAlpha().png().toBuffer();
  const out = await processImage(solid, BLUR);
  assert.equal(
    (await pixelAt(out.buffer, 5, 10))[3],
    255,
    "a solid PNG was treated as a see-through logo, so its bars are empty",
  );
});
