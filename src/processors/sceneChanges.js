// Colour-aware scene changes of a video, for the lab frames (labUpload.js).
//
// ffmpeg's own scene score looks mostly at brightness, so a cut from a red
// shirt to a green shirt of the same brightness was missed (tested on staging
// 2026-12-03). Here each frame is a 16 x 16 RGB picture; a frame is a new scene
// when many of its cells changed colour a lot since the frame before.

const SIZE = 16;
const FRAME_BYTES = SIZE * SIZE * 3;
/** A cell changed when its RGB distance to the same cell before is above this. */
const CELL_CHANGE = 60;
/** A new scene when more than this share of the cells changed. */
const SCENE_SHARE = 0.2;
/** Two changes closer than this (seconds) count once. */
const MIN_APART = 1;

/**
 * @param {Buffer} raw the frames one after another, 16 x 16 rgb24 each
 * @param {number} fps how many frames a second `raw` holds
 * @returns {number[]} the times (seconds) where a new scene starts
 */
function sceneChanges(raw, fps) {
  const count = Math.floor(raw.length / FRAME_BYTES);
  const out = [];
  for (let f = 1; f < count; f++) {
    const a = (f - 1) * FRAME_BYTES;
    const b = f * FRAME_BYTES;
    let changed = 0;
    for (let i = 0; i < FRAME_BYTES; i += 3) {
      const dr = raw[a + i] - raw[b + i];
      const dg = raw[a + i + 1] - raw[b + i + 1];
      const db = raw[a + i + 2] - raw[b + i + 2];
      if (dr * dr + dg * dg + db * db > CELL_CHANGE * CELL_CHANGE) changed++;
    }
    const t = Math.round((f / fps) * 100) / 100;
    if (changed / (SIZE * SIZE) > SCENE_SHARE && (out.length === 0 || t - out[out.length - 1] >= MIN_APART)) {
      out.push(t);
    }
  }
  return out;
}

module.exports = { sceneChanges, SIZE };
