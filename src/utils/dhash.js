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

module.exports = { dhash };
