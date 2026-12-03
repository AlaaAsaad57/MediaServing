const sharp = require("sharp");
const mime = require("mime-types");

const FORMAT_MAP = {
  jpeg: "jpeg",
  jpg: "jpeg",
  png: "png",
  webp: "webp",
  avif: "avif",
};

async function getAutoBackground(buffer) {
  // Use Sharp dominant color as a practical approximation of "most appealing" color.
  const { dominant } = await sharp(buffer).stats();
  return {
    r: dominant.r,
    g: dominant.g,
    b: dominant.b,
    alpha: 1,
  };
}

/**
 * The box for `c_lpad` / `c_limit`: never bigger than the source.
 *
 * Both sides set: when the source would have to grow to fill the box, shrink
 * the box by the same factor instead. The shape stays the same, so the page
 * looks the same (the browser stretches the picture), but the file holds no
 * made-up pixels. One side set: that side stops at the source side.
 */
function noUpscaleBox(box, source) {
  const { w, h } = box;
  if (w && h) {
    const scale = Math.min(w / source.width, h / source.height);
    if (scale <= 1) return { w, h };
    return { w: Math.round(w / scale), h: Math.round(h / scale) };
  }
  if (w) return { w: Math.min(w, source.width) };
  if (h) return { h: Math.min(h, source.height) };
  return {};
}

const NO_UPSCALE_FITS = new Set(["lpad", "limit"]);

async function processImage(inputBuffer, params) {
  let pipeline = sharp(inputBuffer);

  // Resize
  let box = { w: params.w, h: params.h };
  if (NO_UPSCALE_FITS.has(params.c) && (box.w || box.h)) {
    const source = await sharp(inputBuffer).metadata();
    // An SVG is a vector file: drawing it bigger adds real detail.
    if (source.format !== "svg") box = noUpscaleBox(box, source);
  }
  const resizeOptions = {};
  if (box.w) resizeOptions.width = box.w;
  if (box.h) resizeOptions.height = box.h;

  // Cloudinary-like crop semantics:
  // c_fill/c_crop -> sharp cover, c_fit -> inside, c_scale -> fill (stretch), c_pad -> contain + background.
  const fitMap = {
    fill: "cover",
    crop: "cover",
    fit: "inside",
    scale: "fill",
    pad: "contain",
    lpad: "contain",
    limit: "inside",
  };
  if (params.c) resizeOptions.fit = fitMap[params.c] || params.c;

  if ((params.c === "pad" || params.c === "lpad") && params.b) {
    if (params.b === "auto") {
      resizeOptions.background = await getAutoBackground(inputBuffer);
    } else {
      resizeOptions.background = params.b;
    }
  }

  if (resizeOptions.width || resizeOptions.height) {
    pipeline = pipeline.resize(resizeOptions);
  }

  // Format conversion
  let format = params.f ? FORMAT_MAP[params.f] : null;
  const quality = params.q || undefined;

  // Default to webp if no format or auto format
  if (!format || params.f === "auto") {
    format = "webp";
  }

  // fl_lossy on PNG: re-encode as PNG with quality hint
  if (params.fl_lossy && (!format || format === "png")) {
    pipeline = pipeline.png({ quality: quality || 80, effort: 10 });
  } else if (format === "jpeg") {
    // mozjpeg produces ~10% smaller files at the same quality, free of charge
    pipeline = pipeline.jpeg({ mozjpeg: true, quality });
  } else if (format === "webp") {
    // effort 4 (default) balances encode speed vs compression ratio
    pipeline = pipeline.webp({ effort: 4, quality });
  } else if (format === "avif") {
    // effort 4 is a reasonable middle-ground; push to 6 for better compression
    // at the cost of ~2x encode time
    pipeline = pipeline.avif({ effort: 4, quality });
  } else if (format) {
    pipeline = pipeline.toFormat(format, quality ? { quality } : {});
  }

  const { data: buffer, info } = await pipeline.toBuffer({
    resolveWithObject: true,
  });
  // Use the explicit output format when set, otherwise ask Sharp what it
  // actually produced (preserves original format when no f_ param given).
  const outputFormat = format || (params.fl_lossy ? "png" : info.format);
  const contentType = outputFormat
    ? mime.lookup(outputFormat) || "application/octet-stream"
    : "application/octet-stream";

  return { buffer, contentType };
}

module.exports = { processImage, noUpscaleBox };
