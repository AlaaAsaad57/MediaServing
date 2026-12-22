// Browser Web Worker for interactive product-part segmentation using SlimSAM
// via Transformers.js v3 (WebGPU with automatic WASM fallback).
// Runs 100% locally in the admin's browser — zero server GPU cost.

import {
  SamModel,
  AutoProcessor,
  RawImage,
  Tensor,
  env,
} from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3";

// Allow fetching ONNX weights from Hugging Face Hub and caching in browser Cache API.
env.allowLocalModels = false;
env.useBrowserCache = true;

const MODEL_ID = "Xenova/slimsam-77-uniform";

let model = null;
let processor = null;
let activeDevice = "wasm";
let loadingPromise = null;

// Cached embeddings for the currently opened image so every click is instant.
let currentImageUrl = null;
let currentImageInputs = null;
let currentEmbeddings = null;
let encodingPromise = null;

async function detectWebGPU() {
  try {
    if (!self.navigator?.gpu) return false;
    const adapter = await self.navigator.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

async function ensureModelLoaded() {
  if (model && processor) return;
  if (loadingPromise) return loadingPromise;

  loadingPromise = (async () => {
    const hasWebGPU = await detectWebGPU();
    const progress_callback = (info) => {
      if (!info) return;
      if (info.status === "progress" && typeof info.progress === "number") {
        self.postMessage({
          type: "progress",
          file: info.file || "",
          progress: Math.round(info.progress),
        });
      } else if (info.status === "initiate") {
        self.postMessage({
          type: "status",
          stage: "loading",
          message: `جاري تحميل ملفات نموذج SAM...`,
        });
      }
    };

    self.postMessage({
      type: "status",
      stage: "loading",
      message: hasWebGPU
        ? "جاري تحميل نموذج SlimSAM (WebGPU)..."
        : "جاري تحميل نموذج SlimSAM (WASM)...",
    });

    processor = await AutoProcessor.from_pretrained(MODEL_ID, {
      progress_callback,
    });

    if (hasWebGPU) {
      try {
        model = await SamModel.from_pretrained(MODEL_ID, {
          dtype: "fp16",
          device: "webgpu",
          progress_callback,
        });
        activeDevice = "webgpu";
      } catch (gpuErr) {
        console.warn("WebGPU SAM init failed, falling back to WASM:", gpuErr);
        model = null;
      }
    }

    if (!model) {
      model = await SamModel.from_pretrained(MODEL_ID, {
        device: "wasm",
        progress_callback,
      });
      activeDevice = "wasm";
    }

    self.postMessage({
      type: "model_ready",
      device: activeDevice,
      modelId: MODEL_ID,
    });
  })().catch((err) => {
    loadingPromise = null;
    throw err;
  });

  return loadingPromise;
}

async function ensureImageEncoded(imageUrl) {
  await ensureModelLoaded();

  if (currentImageUrl === imageUrl && currentEmbeddings && currentImageInputs) {
    return;
  }

  if (encodingPromise && currentImageUrl === imageUrl) {
    return encodingPromise;
  }

  currentImageUrl = imageUrl;
  currentEmbeddings = null;
  currentImageInputs = null;

  encodingPromise = (async () => {
    self.postMessage({
      type: "status",
      stage: "encoding",
      message: "جاري تحليل الصورة (Image Embedding)...",
    });

    const rawImage = await RawImage.read(imageUrl);
    const inputs = await processor(rawImage);
    const embeddings = await model.get_image_embeddings(inputs);

    if (currentImageUrl !== imageUrl) return; // superseded by another image

    currentImageInputs = inputs;
    currentEmbeddings = embeddings;

    self.postMessage({
      type: "image_ready",
      imageUrl,
      width: rawImage.width,
      height: rawImage.height,
      device: activeDevice,
    });
  })().catch((err) => {
    if (currentImageUrl === imageUrl) {
      currentImageUrl = null;
      currentEmbeddings = null;
      currentImageInputs = null;
    }
    throw err;
  }).finally(() => {
    encodingPromise = null;
  });

  return encodingPromise;
}

function readReshapedHW(reshapedSizes) {
  if (Array.isArray(reshapedSizes)) {
    const first = Array.isArray(reshapedSizes[0]) ? reshapedSizes[0] : reshapedSizes;
    return [Number(first[0]), Number(first[1])];
  }
  if (reshapedSizes?.data) {
    return [Number(reshapedSizes.data[0]), Number(reshapedSizes.data[1])];
  }
  return [1024, 1024];
}

// ─── Mask -> Simplified Normalized Polygon Conversion ────────────────────────

function downsampleMask(maskData, srcW, srcH, maskIndex, maxDim = 224) {
  const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
  const w = Math.max(8, Math.round(srcW * scale));
  const h = Math.max(8, Math.round(srcH * scale));
  const grid = new Uint8Array(w * h);
  const offset = maskIndex * srcW * srcH;

  for (let y = 0; y < h; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y + 0.5) / scale));
    const rowOff = offset + sy * srcW;
    for (let x = 0; x < w; x++) {
      const sx = Math.min(srcW - 1, Math.floor((x + 0.5) / scale));
      const v = maskData[rowOff + sx];
      if (v === true || v > 0) {
        grid[y * w + x] = 1;
      }
    }
  }
  return { grid, w, h };
}

/**
 * Keep the connected component containing the clicked positive point (or the
 * largest connected component if the click landed just off the mask).
 */
function isolateTargetComponent(grid, w, h, seedNormX, seedNormY) {
  const visited = new Uint8Array(w * h);
  const seedX = Math.min(w - 1, Math.max(0, Math.round(seedNormX * (w - 1))));
  const seedY = Math.min(h - 1, Math.max(0, Math.round(seedNormY * (h - 1))));

  const components = [];
  const queue = new Int32Array(w * h);

  for (let i = 0; i < w * h; i++) {
    if (!grid[i] || visited[i]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;
    let containsSeed = false;
    const pixels = [];

    while (head < tail) {
      const idx = queue[head++];
      pixels.push(idx);
      const x = idx % w;
      const y = (idx - x) / w;
      if (Math.abs(x - seedX) <= 2 && Math.abs(y - seedY) <= 2) {
        containsSeed = true;
      }
      if (x > 0 && grid[idx - 1] && !visited[idx - 1]) {
        visited[idx - 1] = 1;
        queue[tail++] = idx - 1;
      }
      if (x + 1 < w && grid[idx + 1] && !visited[idx + 1]) {
        visited[idx + 1] = 1;
        queue[tail++] = idx + 1;
      }
      if (y > 0 && grid[idx - w] && !visited[idx - w]) {
        visited[idx - w] = 1;
        queue[tail++] = idx - w;
      }
      if (y + 1 < h && grid[idx + w] && !visited[idx + w]) {
        visited[idx + w] = 1;
        queue[tail++] = idx + w;
      }
    }
    components.push({ pixels, containsSeed });
  }

  if (!components.length) return { isolated: grid, areaRatio: 0 };

  // Prefer the component containing the clicked point (if sizable), else largest.
  const seedMatches = components.filter((c) => c.containsSeed);
  let chosen;
  if (seedMatches.length) {
    seedMatches.sort((a, b) => b.pixels.length - a.pixels.length);
    chosen = seedMatches[0];
  } else {
    components.sort((a, b) => b.pixels.length - a.pixels.length);
    chosen = components[0];
  }

  const isolated = new Uint8Array(w * h);
  for (const idx of chosen.pixels) isolated[idx] = 1;
  return { isolated, areaRatio: chosen.pixels.length / (w * h) };
}

/**
 * Moore-Neighbor outer boundary tracing on a padded binary grid.
 * Returns an ordered loop of [x, y] coordinates in grid space.
 */
function traceOuterContour(grid, w, h) {
  // Pad by 1 pixel of 0s around edges so boundary tracing never goes out of bounds.
  const pw = w + 2;
  const ph = h + 2;
  const pad = new Uint8Array(pw * ph);
  let startX = -1;
  let startY = -1;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (grid[y * w + x]) {
        pad[(y + 1) * pw + (x + 1)] = 1;
        if (startX === -1) {
          startX = x + 1;
          startY = y + 1;
        }
      }
    }
  }

  if (startX === -1) return [];

  // 8-neighborhood clockwise starting from West (dx, dy)
  const dirs = [
    [-1, 0],  // 0: W
    [-1, -1], // 1: NW
    [0, -1],  // 2: N
    [1, -1],  // 3: NE
    [1, 0],   // 4: E
    [1, 1],   // 5: SE
    [0, 1],   // 6: S
    [-1, 1],  // 7: SW
  ];

  const contour = [[startX - 1, startY - 1]];
  let cx = startX;
  let cy = startY;
  // We entered (startX, startY) from West (which is guaranteed 0).
  let enterDir = 0;
  const maxSteps = pw * ph * 2;

  for (let step = 0; step < maxSteps; step++) {
    let found = false;
    for (let i = 0; i < 8; i++) {
      const d = (enterDir + i) % 8;
      const nx = cx + dirs[d][0];
      const ny = cy + dirs[d][1];
      if (pad[ny * pw + nx]) {
        cx = nx;
        cy = ny;
        // Backtrack to the previous empty neighbor before moving clockwise again.
        enterDir = (d + 5) % 8;
        if (cx === startX && cy === startY) {
          return contour;
        }
        contour.push([cx - 1, cy - 1]);
        found = true;
        break;
      }
    }
    if (!found) break;
  }

  return contour;
}

function perpDist(pt, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  if (dx === 0 && dy === 0) return Math.hypot(pt[0] - a[0], pt[1] - a[1]);
  const t = ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / (dx * dx + dy * dy);
  const projX = a[0] + t * dx;
  const projY = a[1] + t * dy;
  return Math.hypot(pt[0] - projX, pt[1] - projY);
}

function rdp(points, eps) {
  if (points.length <= 2) return points;
  let maxDist = 0;
  let idx = 0;
  const end = points.length - 1;
  for (let i = 1; i < end; i++) {
    const d = perpDist(points[i], points[0], points[end]);
    if (d > maxDist) {
      maxDist = d;
      idx = i;
    }
  }
  if (maxDist > eps) {
    const left = rdp(points.slice(0, idx + 1), eps);
    const right = rdp(points.slice(idx), eps);
    return left.slice(0, -1).concat(right);
  }
  return [points[0], points[end]];
}

function simplifyClosedContour(rawContour, w, h) {
  if (rawContour.length < 3) return [];

  // Split closed loop at the farthest point from index 0 so RDP preserves both halves.
  let farIdx = 0;
  let farDist = -1;
  const p0 = rawContour[0];
  for (let i = 1; i < rawContour.length; i++) {
    const d = Math.hypot(rawContour[i][0] - p0[0], rawContour[i][1] - p0[1]);
    if (d > farDist) {
      farDist = d;
      farIdx = i;
    }
  }

  const half1 = rawContour.slice(0, farIdx + 1);
  const half2 = rawContour.slice(farIdx).concat([p0]);

  // Adapt epsilon until polygon has a nice editable vertex count (<= 45 points).
  let eps = Math.max(1.2, Math.min(w, h) * 0.01);
  let simplified = [];
  for (let attempt = 0; attempt < 6; attempt++) {
    const s1 = rdp(half1, eps);
    const s2 = rdp(half2, eps);
    simplified = s1.slice(0, -1).concat(s2.slice(0, -1));
    if (simplified.length <= 45) break;
    eps *= 1.45;
  }

  if (simplified.length < 3) return [];

  return simplified.map(([x, y]) => [
    Math.round(Math.min(1, Math.max(0, x / (w - 1))) * 10000) / 10000,
    Math.round(Math.min(1, Math.max(0, y / (h - 1))) * 10000) / 10000,
  ]);
}

function maskToPolygons(masksTensor, iouScoresData, seedNormX, seedNormY) {
  const dims = masksTensor.dims;
  const srcH = dims[dims.length - 2];
  const srcW = dims[dims.length - 1];
  const numMasks = dims.length >= 3 ? dims[dims.length - 3] : 1;
  const data = masksTensor.data;

  const candidates = [];
  for (let m = 0; m < numMasks; m++) {
    const { grid, w, h } = downsampleMask(data, srcW, srcH, m, 224);
    const { isolated, areaRatio } = isolateTargetComponent(grid, w, h, seedNormX, seedNormY);
    if (areaRatio <= 0.0002) continue;
    const contour = traceOuterContour(isolated, w, h);
    const polygon = simplifyClosedContour(contour, w, h);
    if (polygon.length < 3) continue;
    const score = iouScoresData ? Number(iouScoresData[m] ?? 0) : 0;
    candidates.push({
      maskIndex: m,
      score: Math.round(score * 1000) / 1000,
      areaRatio: Math.round(areaRatio * 10000) / 10000,
      points: polygon,
    });
  }

  // Sort from smallest (most detailed part) to largest (whole object) for clear UI labels.
  candidates.sort((a, b) => a.areaRatio - b.areaRatio);

  // Pick the highest IoU score candidate as default selection.
  let bestIdx = 0;
  let bestScore = -Infinity;
  candidates.forEach((c, idx) => {
    if (c.score > bestScore) {
      bestScore = c.score;
      bestIdx = idx;
    }
  });

  return { candidates, bestIdx };
}

async function runSegment(imageUrl, points) {
  await ensureImageEncoded(imageUrl);
  if (!currentEmbeddings || !currentImageInputs) {
    throw new Error("Image embeddings are not ready");
  }

  const [reshapedH, reshapedW] = readReshapedHW(
    currentImageInputs.reshaped_input_sizes,
  );

  const flatPoints = [];
  const flatLabels = [];
  for (const pt of points) {
    flatPoints.push(pt.x * reshapedW, pt.y * reshapedH);
    flatLabels.push(BigInt(pt.label === 0 ? 0 : 1));
  }

  const input_points = new Tensor(
    "float32",
    new Float32Array(flatPoints),
    [1, 1, points.length, 2],
  );
  const input_labels = new Tensor(
    "int64",
    BigInt64Array.from(flatLabels),
    [1, 1, points.length],
  );

  const outputs = await model({
    ...currentEmbeddings,
    input_points,
    input_labels,
  });

  const masks = await processor.post_process_masks(
    outputs.pred_masks,
    currentImageInputs.original_sizes,
    currentImageInputs.reshaped_input_sizes,
  );

  // Use the last positive click as the seed point for connected-component selection.
  const lastPos =
    [...points].reverse().find((p) => p.label !== 0) || points[points.length - 1];
  const result = maskToPolygons(
    masks[0],
    outputs.iou_scores?.data,
    lastPos.x,
    lastPos.y,
  );

  self.postMessage({
    type: "segment_result",
    imageUrl,
    candidates: result.candidates,
    bestIdx: result.bestIdx,
  });
}

self.addEventListener("message", async (e) => {
  const msg = e.data || {};
  try {
    if (msg.type === "prepare") {
      await ensureImageEncoded(msg.imageUrl);
    } else if (msg.type === "segment") {
      await runSegment(msg.imageUrl, msg.points || []);
    }
  } catch (err) {
    self.postMessage({
      type: "error",
      message: err?.message || String(err),
    });
  }
});
