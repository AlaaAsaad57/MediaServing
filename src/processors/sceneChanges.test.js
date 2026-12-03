const test = require("node:test");
const assert = require("node:assert/strict");
const { sceneChanges } = require("./sceneChanges");

/** One 16 x 16 RGB frame of one colour, with an optional square of another. */
function frame([r, g, b], square = null) {
  const buf = Buffer.alloc(16 * 16 * 3);
  for (let i = 0; i < 256; i++) {
    const x = i % 16;
    const y = Math.floor(i / 16);
    const inSq = square && x >= 4 && x < 12 && y >= 4 && y < 12;
    const c = inSq ? square : [r, g, b];
    buf[i * 3] = c[0];
    buf[i * 3 + 1] = c[1];
    buf[i * 3 + 2] = c[2];
  }
  return buf;
}

test("finds a change of colour at the same brightness (red -> green: ffmpeg's scene score missed it)", () => {
  const red = frame([255, 0, 0]);
  const green = frame([0, 128, 0]);
  const blue = frame([0, 0, 255]);
  // 2 frames a second: red 0-2.5 s, green 3-5.5 s, blue 6-8.5 s.
  const frames = [...Array(6).fill(red), ...Array(6).fill(green), ...Array(6).fill(blue)];
  assert.deepEqual(sceneChanges(Buffer.concat(frames), 2), [3, 6]);
});

test("a product in another colour (a quarter of the picture) is a change", () => {
  const blueShirt = frame([240, 240, 240], [40, 90, 200]);
  const pinkShirt = frame([240, 240, 240], [200, 60, 140]);
  assert.deepEqual(sceneChanges(Buffer.concat([blueShirt, blueShirt, pinkShirt, pinkShirt]), 2), [1]);
});

test("small changes (light, noise) are not a change", () => {
  const a = frame([120, 120, 120]);
  const b = frame([130, 125, 118]);
  assert.deepEqual(sceneChanges(Buffer.concat([a, b, a, b]), 2), []);
});

test("two changes closer than 1 s count once", () => {
  const a = frame([255, 0, 0]);
  const b = frame([0, 0, 255]);
  const c = frame([0, 200, 0]);
  // 4 frames a second: a | b at 0.5 s | c at 0.75 s -> only 0.5 s.
  assert.deepEqual(sceneChanges(Buffer.concat([a, a, b, c, c, c, c, c]), 4), [0.5]);
});
