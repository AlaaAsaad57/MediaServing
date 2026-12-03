const sharp = require("sharp");

/**
 * 64-bit difference hash of an image, as 16 lowercase hex characters.
 *
 * The image is made grey and resized to 9×8. For each row, a bit is 1 when a
 * pixel is brighter than the pixel to its right. Two near-identical pictures
 * (another JPEG quality, a small resize) get hashes that differ in few bits,
 * so the AI lab can drop duplicate photos before it pays for them.
 *
 * @param {Buffer} buffer any image Sharp can read
 * @returns {Promise<string>}
 */
async function dhash(buffer) {
  const px = await sharp(buffer)
    .grayscale()
    .resize(9, 8, { fit: "fill" })
    .raw()
    .toBuffer();
  let bits = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const left = px[y * 9 + x];
      const right = px[y * 9 + x + 1];
      bits = (bits << 1n) | (left > right ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, "0");
}

/**
 * Colour fingerprint of an image: an 8×8 grid of average colours, as 384
 * lowercase hex characters (64 cells × "rrggbb").
 *
 * dhash works on grey brightness, so the same photo shoot with the product in
 * another colour gets the same dhash. The dashboard calls two files the same
 * only when the dhash AND every colour cell are close.
 *
 * @param {Buffer} buffer any image Sharp can read
 * @returns {Promise<string>}
 */
async function chash(buffer) {
  // A straight resize to 8×8 samples the edges differently at each photo size
  // (the same photo at 300 and 150 px gave cells 60+ apart). A 64×64 resize
  // and then the average of each 8×8 block keeps one photo's cells close.
  const px = await sharp(buffer)
    .flatten({ background: "#ffffff" })
    .toColourspace("srgb")
    .resize(64, 64, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer();
  const out = Buffer.alloc(8 * 8 * 3);
  for (let cy = 0; cy < 8; cy++) {
    for (let cx = 0; cx < 8; cx++) {
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) sum += px[((cy * 8 + y) * 64 + cx * 8 + x) * 3 + c];
        }
        out[(cy * 8 + cx) * 3 + c] = Math.round(sum / 64);
      }
    }
  }
  return out.toString("hex");
}

module.exports = { dhash, chash };
