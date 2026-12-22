const path = require("path");
const { ListObjectsV2Command } = require("@aws-sdk/client-s3");
const s3Client = require("../storage/s3Client");
const { ValidationError } = require("../utils/paramParser");

const ORIGINALS_PREFIX = "originals/";
const CHAT_SEGMENT = "chat";
const INDEX_TTL_MS = 10 * 60_000;
const MAX_REGIONS = 100;
const SUPPORTED_LANGUAGES = ["en", "ar", "tr", "ku"];

const IMAGE_EXTENSIONS = new Set([
  "jpg",
  "jpeg",
  "jpe",
  "jfif",
  "png",
  "gif",
  "webp",
  "avif",
  "svg",
]);

/** @type {Map<string, { builtAt: number, images: any[], jsonSet: Set<string>, folders: string[] }>} */
const cacheByPrefix = new Map();
/** @type {Map<string, Promise<{ builtAt: number, images: any[], jsonSet: Set<string>, folders: string[] }>>} */
const inflightByPrefix = new Map();

function encodePathSegments(relPath) {
  return String(relPath)
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Sanitize a relative path inside `originals/`.
 * Rejects traversal (`..`, `.`), backslashes, NUL bytes, and anything under `chat/`.
 */
function sanitizeRelativePath(rawPath) {
  const cleaned = String(rawPath || "")
    .trim()
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");

  if (!cleaned || cleaned.includes("\\") || cleaned.includes("\0")) {
    return null;
  }

  const segments = cleaned.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) {
    return null;
  }

  if (segments[0].toLowerCase() === CHAT_SEGMENT) {
    return null;
  }

  return segments.join("/");
}

function getExtension(filePath) {
  const ext = path.posix.extname(String(filePath || "")).replace(/^\./, "");
  return ext.toLowerCase();
}

function isImagePath(relPath) {
  const safe = sanitizeRelativePath(relPath);
  if (!safe) return false;
  return IMAGE_EXTENSIONS.has(getExtension(safe));
}

function isJsonPath(relPath) {
  const safe = sanitizeRelativePath(relPath);
  if (!safe) return false;
  return getExtension(safe) === "json";
}

/**
 * Convert an image relative path (e.g. `product/shoe.jpg`) to its sidecar JSON
 * path (`product/shoe.json`). Keeps the exact same folder and base filename.
 */
function imagePathToJsonPath(relPath) {
  const safe = sanitizeRelativePath(relPath);
  if (!safe) return null;
  const ext = path.posix.extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  if (!stem) return null;
  return `${stem}.json`;
}

function round4(n) {
  return Math.round(n * 10_000) / 10_000;
}

function clamp01(value, fieldName) {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw new ValidationError(`Invalid numeric value for ${fieldName}`);
  }
  return round4(Math.min(1, Math.max(0, num)));
}

function cleanText(value, maxLen) {
  if (value == null) return "";
  return String(value).trim().slice(0, maxLen);
}

function cleanColor(value) {
  const str = String(value || "").trim();
  if (/^#[0-9a-fA-F]{6}$/.test(str)) return str;
  return "#38bdf8";
}

function emptyLangEntry() {
  return {
    title: "",
    material: "",
    feel: "",
    description: "",
  };
}

function normalizeLangEntry(raw) {
  if (!raw || typeof raw !== "object") return emptyLangEntry();
  return {
    title: cleanText(raw.title, 120),
    material: cleanText(raw.material, 160),
    feel: cleanText(raw.feel, 80),
    description: cleanText(raw.description, 1000),
  };
}

function detectLegacyLang(entry) {
  const combined = `${entry.title} ${entry.material} ${entry.feel} ${entry.description}`;
  return /[\u0600-\u06FF]/.test(combined) ? "ar" : "en";
}

function normalizeRegionI18n(raw) {
  const i18n = {};
  const hasExplicitI18n = raw && typeof raw.i18n === "object" && raw.i18n !== null;

  for (const lang of SUPPORTED_LANGUAGES) {
    i18n[lang] = hasExplicitI18n
      ? normalizeLangEntry(raw.i18n[lang])
      : emptyLangEntry();
  }

  // Backward compatibility for v1 flat fields (title, material, feel, description).
  if (!hasExplicitI18n) {
    const legacy = normalizeLangEntry(raw);
    const hasAny =
      legacy.title || legacy.material || legacy.feel || legacy.description;
    if (hasAny) {
      i18n[detectLegacyLang(legacy)] = legacy;
    }
  }

  return i18n;
}

/**
 * Upgrade a stored JSON document (v1 or v2) to the normalized v2 shape so
 * the editor always receives all 4 languages (`en`, `ar`, `tr`, `ku`).
 */
function upgradeDescriptorDoc(imagePath, rawDoc) {
  const rawRegions = Array.isArray(rawDoc?.regions) ? rawDoc.regions : [];
  const regions = rawRegions.map((raw, index) => {
    const base = {
      id: cleanText(raw?.id, 64) || `region_${index + 1}`,
      shape: raw?.shape === "polygon" ? "polygon" : "circle",
      color: cleanColor(raw?.color),
      i18n: normalizeRegionI18n(raw),
    };
    if (base.shape === "circle") {
      return {
        ...base,
        x: Number.isFinite(Number(raw?.x)) ? round4(Math.min(1, Math.max(0, Number(raw.x)))) : 0.5,
        y: Number.isFinite(Number(raw?.y)) ? round4(Math.min(1, Math.max(0, Number(raw.y)))) : 0.5,
        radius: Number.isFinite(Number(raw?.radius))
          ? round4(Math.min(0.5, Math.max(0.01, Number(raw.radius))))
          : 0.06,
      };
    }
    return {
      ...base,
      points: Array.isArray(raw?.points) ? raw.points : [],
    };
  });

  return {
    version: 2,
    image: rawDoc?.image || imagePath,
    languages: [...SUPPORTED_LANGUAGES],
    updatedAt: rawDoc?.updatedAt || null,
    regions,
  };
}

/**
 * Validate and normalize the JSON descriptor payload saved alongside an image.
 * Always saves version 2 with all 4 supported languages (`en`, `ar`, `tr`, `ku`).
 */
function normalizeDescriptorPayload(imagePath, body) {
  if (!body || typeof body !== "object") {
    throw new ValidationError("Request body must be a JSON object");
  }

  const rawRegions = Array.isArray(body.regions) ? body.regions : null;
  if (!rawRegions) {
    throw new ValidationError("regions must be an array");
  }
  if (rawRegions.length > MAX_REGIONS) {
    throw new ValidationError(`At most ${MAX_REGIONS} regions are allowed per image`);
  }

  const regions = rawRegions.map((raw, index) => {
    if (!raw || typeof raw !== "object") {
      throw new ValidationError(`Region at index ${index} must be an object`);
    }

    const shape = raw.shape === "polygon" ? "polygon" : "circle";
    const id = cleanText(raw.id, 64) || `region_${index + 1}`;
    const color = cleanColor(raw.color);
    const i18n = normalizeRegionI18n(raw);

    if (shape === "circle") {
      const x = clamp01(raw.x, `regions[${index}].x`);
      const y = clamp01(raw.y, `regions[${index}].y`);
      const radiusRaw = Number(raw.radius ?? 0.06);
      if (!Number.isFinite(radiusRaw)) {
        throw new ValidationError(`Invalid radius at regions[${index}]`);
      }
      const radius = round4(Math.min(0.5, Math.max(0.01, radiusRaw)));
      return {
        id,
        shape: "circle",
        x,
        y,
        radius,
        color,
        i18n,
      };
    }

    if (!Array.isArray(raw.points) || raw.points.length < 3) {
      throw new ValidationError(`Polygon at regions[${index}] needs at least 3 points`);
    }
    if (raw.points.length > 200) {
      throw new ValidationError(`Polygon at regions[${index}] has too many points`);
    }

    const points = raw.points.map((pt, ptIndex) => {
      if (!Array.isArray(pt) || pt.length < 2) {
        throw new ValidationError(
          `Invalid point at regions[${index}].points[${ptIndex}]`,
        );
      }
      return [
        clamp01(pt[0], `regions[${index}].points[${ptIndex}][0]`),
        clamp01(pt[1], `regions[${index}].points[${ptIndex}][1]`),
      ];
    });

    return {
      id,
      shape: "polygon",
      points,
      color,
      i18n,
    };
  });

  return {
    version: 2,
    image: imagePath,
    languages: [...SUPPORTED_LANGUAGES],
    updatedAt: new Date().toISOString(),
    regions,
  };
}

function clearIndexCache() {
  cacheByPrefix.clear();
  inflightByPrefix.clear();
}

function resolveScanPrefix(folderFilter) {
  if (!folderFilter || folderFilter === "__root__") {
    return ORIGINALS_PREFIX;
  }
  const safe = sanitizeRelativePath(folderFilter);
  if (!safe) return ORIGINALS_PREFIX;
  return `${ORIGINALS_PREFIX}${safe}/`;
}

async function scanOriginalsIndex(scanPrefix = ORIGINALS_PREFIX) {
  const images = [];
  const jsonSet = new Set();
  const folderSet = new Set();
  let continuationToken;

  do {
    const cmd = new ListObjectsV2Command({
      Bucket: s3Client.BUCKET,
      Prefix: scanPrefix,
      ContinuationToken: continuationToken,
    });
    const res = await s3Client.s3.send(cmd);
    for (const obj of res.Contents || []) {
      const key = obj.Key || "";
      if (!key.startsWith(ORIGINALS_PREFIX)) continue;
      const relPath = sanitizeRelativePath(key.slice(ORIGINALS_PREFIX.length));
      if (!relPath) continue;

      if (isJsonPath(relPath)) {
        jsonSet.add(relPath);
        continue;
      }

      if (!isImagePath(relPath)) continue;

      const dir = path.posix.dirname(relPath);
      const folder = dir === "." ? "" : dir;
      if (folder) {
        folderSet.add(folder);
        const top = folder.split("/")[0];
        if (top) folderSet.add(top);
      }

      const jsonPath = imagePathToJsonPath(relPath);
      const encodedImage = encodePathSegments(relPath);
      const encodedJson = encodePathSegments(jsonPath);

      images.push({
        path: relPath,
        name: path.posix.basename(relPath),
        folder,
        size: obj.Size ?? 0,
        lastModified: obj.LastModified ? new Date(obj.LastModified).toISOString() : null,
        etag: obj.ETag ? String(obj.ETag).replace(/"/g, "") : null,
        jsonPath,
        imageUrl: `/image/upload/${encodedImage}`,
        thumbnailUrl: `/image/upload/w_320,h_320,c_fit/q_auto:good/${encodedImage}`,
        jsonUrl: `/hotspots/json/${encodedJson}`,
      });
    }
    continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (continuationToken);

  images.sort((a, b) => {
    if (a.lastModified && b.lastModified && a.lastModified !== b.lastModified) {
      return a.lastModified < b.lastModified ? 1 : -1;
    }
    return a.path.localeCompare(b.path);
  });

  const folders = Array.from(folderSet).sort((a, b) => a.localeCompare(b));

  return {
    builtAt: Date.now(),
    images,
    jsonSet,
    folders,
  };
}

async function getOriginalsIndex(scanPrefix = ORIGINALS_PREFIX, forceRefresh = false) {
  // If the full originals/ index is already warm, reuse it even for subfolder queries!
  if (!forceRefresh && scanPrefix !== ORIGINALS_PREFIX) {
    const fullCached = cacheByPrefix.get(ORIGINALS_PREFIX);
    if (fullCached && Date.now() - fullCached.builtAt < INDEX_TTL_MS) {
      return fullCached;
    }
  }

  const cached = cacheByPrefix.get(scanPrefix);
  const now = Date.now();
  if (!forceRefresh && cached && now - cached.builtAt < INDEX_TTL_MS) {
    return cached;
  }

  // Deduplicate concurrent scans for the same prefix.
  if (inflightByPrefix.has(scanPrefix)) {
    return inflightByPrefix.get(scanPrefix);
  }

  const promise = scanOriginalsIndex(scanPrefix)
    .then((idx) => {
      cacheByPrefix.set(scanPrefix, idx);
      return idx;
    })
    .finally(() => {
      inflightByPrefix.delete(scanPrefix);
    });

  inflightByPrefix.set(scanPrefix, promise);

  // Stale-while-revalidate: if we have an older cache and caller didn't force refresh,
  // return it immediately while the background refresh completes.
  if (!forceRefresh && cached) {
    promise.catch(() => {});
    return cached;
  }

  return promise;
}

/**
 * List product images with search, folder filter, annotation status filter, and pagination.
 */
async function listProductImages({
  page = 1,
  limit = 24,
  q = "",
  folder = "",
  status = "all",
  refresh = false,
} = {}) {
  const folderFilter = String(folder || "")
    .trim()
    .replace(/^\/+|\/+$/g, "");
  const scanPrefix = resolveScanPrefix(folderFilter);
  const index = await getOriginalsIndex(scanPrefix, Boolean(refresh));

  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 24));
  const query = String(q || "").trim().toLowerCase();
  const statusFilter = ["annotated", "unannotated", "all"].includes(status)
    ? status
    : "all";

  let annotatedTotal = 0;
  const enriched = index.images.map((img) => {
    const hasJson = index.jsonSet.has(img.jsonPath);
    if (hasJson) annotatedTotal++;
    return { ...img, hasJson };
  });

  const filtered = enriched.filter((img) => {
    if (folderFilter === "__root__") {
      if (img.folder !== "") return false;
    } else if (folderFilter) {
      if (img.folder !== folderFilter && !img.folder.startsWith(`${folderFilter}/`)) {
        return false;
      }
    }

    if (statusFilter === "annotated" && !img.hasJson) return false;
    if (statusFilter === "unannotated" && img.hasJson) return false;

    if (query) {
      const hay = `${img.path} ${img.name}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }

    return true;
  });

  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const clampedPage = Math.min(safePage, totalPages);
  const start = (clampedPage - 1) * safeLimit;
  const items = filtered.slice(start, start + safeLimit);

  return {
    items,
    pagination: {
      page: clampedPage,
      limit: safeLimit,
      total,
      totalPages,
      hasPrev: clampedPage > 1,
      hasNext: clampedPage < totalPages,
    },
    folders: index.folders,
    stats: {
      totalImages: index.images.length,
      annotatedCount: annotatedTotal,
    },
  };
}

function isNotFoundError(err) {
  return err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404;
}

/**
 * Fetch saved descriptor JSON for an image path. Returns null if not yet saved.
 */
async function getDescriptorsForImage(rawImagePath) {
  const safeImagePath = sanitizeRelativePath(rawImagePath);
  if (!safeImagePath || !isImagePath(safeImagePath)) {
    throw new ValidationError("Invalid image path");
  }

  const jsonPath = imagePathToJsonPath(safeImagePath);
  const s3Key = `${ORIGINALS_PREFIX}${jsonPath}`;

  try {
    const obj = await s3Client.getObjectBuffer(s3Key);
    const parsed = JSON.parse(obj.buffer.toString("utf-8"));
    return {
      exists: true,
      s3Key,
      jsonPath,
      jsonUrl: `/hotspots/json/${encodePathSegments(jsonPath)}`,
      etag: obj.etag || null,
      data: upgradeDescriptorDoc(safeImagePath, parsed),
    };
  } catch (err) {
    if (isNotFoundError(err)) {
      return {
        exists: false,
        s3Key,
        jsonPath,
        jsonUrl: `/hotspots/json/${encodePathSegments(jsonPath)}`,
        etag: null,
        data: {
          version: 2,
          image: safeImagePath,
          languages: [...SUPPORTED_LANGUAGES],
          updatedAt: null,
          regions: [],
        },
      };
    }
    throw err;
  }
}

/**
 * Validate and save descriptor JSON alongside the original image in S3.
 */
async function saveDescriptorsForImage(rawImagePath, payload) {
  const safeImagePath = sanitizeRelativePath(rawImagePath);
  if (!safeImagePath || !isImagePath(safeImagePath)) {
    throw new ValidationError("Invalid image path");
  }

  const jsonPath = imagePathToJsonPath(safeImagePath);
  const s3Key = `${ORIGINALS_PREFIX}${jsonPath}`;
  const normalized = normalizeDescriptorPayload(safeImagePath, payload);
  const jsonText = JSON.stringify(normalized, null, 2);

  await s3Client.putObject(
    s3Key,
    Buffer.from(jsonText, "utf-8"),
    "application/json; charset=utf-8",
  );

  for (const idx of cacheByPrefix.values()) {
    idx.jsonSet.add(jsonPath);
  }

  return {
    saved: true,
    s3Key,
    jsonPath,
    jsonUrl: `/hotspots/json/${encodePathSegments(jsonPath)}`,
    data: normalized,
  };
}

/**
 * Fetch the raw JSON file directly by its `.json` relative path (for storefront delivery).
 */
async function getPublicJsonFile(rawJsonPath) {
  const safeJsonPath = sanitizeRelativePath(rawJsonPath);
  if (!safeJsonPath || !isJsonPath(safeJsonPath)) {
    throw new ValidationError("Path must reference a valid .json file");
  }

  const s3Key = `${ORIGINALS_PREFIX}${safeJsonPath}`;
  try {
    const obj = await s3Client.getObjectBuffer(s3Key);
    return {
      buffer: obj.buffer,
      etag: obj.etag || null,
      s3Key,
    };
  } catch (err) {
    if (isNotFoundError(err)) {
      return null;
    }
    throw err;
  }
}

module.exports = {
  SUPPORTED_LANGUAGES,
  sanitizeRelativePath,
  isImagePath,
  isJsonPath,
  imagePathToJsonPath,
  normalizeDescriptorPayload,
  upgradeDescriptorDoc,
  listProductImages,
  getDescriptorsForImage,
  saveDescriptorsForImage,
  getPublicJsonFile,
  clearIndexCache,
};
