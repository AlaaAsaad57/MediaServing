// Interactive Product Touch-Magnifier & Hotspot Descriptors MVP.
//
// Open on purpose for local/staging MVP testing (no authentication for now).
//   GET  /hotspots                    — Admin gallery, point/polygon editor, and live magnifier preview UI
//   GET  /hotspots/api/images         — Paginated & searchable list of product images in S3 (`originals/`)
//   GET  /hotspots/api/descriptors/*  — Fetch saved sidecar JSON for an image path
//   POST /hotspots/api/descriptors/*  — Save sidecar JSON (`<same-name>.json`) alongside the image in S3
//   GET  /hotspots/json/*             — Public JSON delivery for web storefronts (mirrors `/image/upload/*`)

const fs = require("fs");
const path = require("path");
const {
  listProductImages,
  getDescriptorsForImage,
  saveDescriptorsForImage,
  getPublicJsonFile,
} = require("../services/hotspotService");
const { setErrorCode } = require("../utils/logging");

const VIEW_PATH = path.join(__dirname, "..", "views", "hotspots.html");
const SAM_WORKER_PATH = path.join(__dirname, "..", "views", "sam-worker.js");

/** @param {string} pathname */
function isHotspotsPath(pathname) {
  return pathname === "/hotspots" || pathname.startsWith("/hotspots/");
}

function readViewHtml() {
  return fs.readFileSync(VIEW_PATH, "utf-8");
}

function readSamWorkerJs() {
  return fs.readFileSync(SAM_WORKER_PATH, "utf-8");
}

const mvpRateLimit = {
  max: 300,
  timeWindow: 60_000,
};

async function hotspotRoutes(fastify) {
  // ── UI Entry ───────────────────────────────────────────────────────────────
  const serveUi = async (_request, reply) => {
    const html = readViewHtml();
    reply.header("Content-Type", "text/html; charset=utf-8");
    reply.header("Cache-Control", "no-store");
    return reply.send(html);
  };

  fastify.get("/hotspots", { config: { rateLimit: mvpRateLimit } }, serveUi);
  fastify.get("/hotspots/", { config: { rateLimit: mvpRateLimit } }, serveUi);

  // Browser Web Worker for in-browser SlimSAM interactive segmentation (no server GPU)
  fastify.get(
    "/hotspots/sam-worker.js",
    { config: { rateLimit: mvpRateLimit } },
    async (_request, reply) => {
      reply.header("Content-Type", "application/javascript; charset=utf-8");
      reply.header("Cache-Control", "no-store");
      return reply.send(readSamWorkerJs());
    },
  );

  // ── List Product Images (Search + Folder + Status + Pagination) ───────────
  fastify.get(
    "/hotspots/api/images",
    { config: { rateLimit: mvpRateLimit } },
    async (request, reply) => {
      const { page, limit, q, folder, status, refresh } = request.query || {};
      const result = await listProductImages({
        page,
        limit,
        q,
        folder,
        status,
        refresh: refresh === "1" || refresh === "true",
      });

      request._logExtra = {
        component: "HotspotsRoute",
        resource_type: "hotspots_list",
      };

      return reply.send(result);
    },
  );

  // ── Read Sidecar JSON Descriptors for an Image ────────────────────────────
  fastify.get(
    "/hotspots/api/descriptors/*",
    { config: { rateLimit: mvpRateLimit } },
    async (request, reply) => {
      const imagePath = request.params["*"];
      const result = await getDescriptorsForImage(imagePath);

      request._logExtra = {
        component: "HotspotsRoute",
        resource_type: "hotspots_read",
        s3_key: result.s3Key,
      };

      reply.header("Cache-Control", "no-store");
      return reply.send(result);
    },
  );

  // ── Save Sidecar JSON Descriptors (`<same-name>.json`) ────────────────────
  fastify.post(
    "/hotspots/api/descriptors/*",
    { config: { rateLimit: mvpRateLimit } },
    async (request, reply) => {
      const imagePath = request.params["*"];
      const result = await saveDescriptorsForImage(imagePath, request.body);

      request._logExtra = {
        component: "HotspotsRoute",
        resource_type: "hotspots_save",
        s3_key: result.s3Key,
      };

      return reply.code(200).send(result);
    },
  );

  // ── Public Sidecar JSON Delivery for Storefront Web Clients ───────────────
  // Example:
  //   Image: /image/upload/product/shoe-123.jpg
  //   JSON:  /hotspots/json/product/shoe-123.json
  fastify.get(
    "/hotspots/json/*",
    { config: { rateLimit: mvpRateLimit } },
    async (request, reply) => {
      const jsonPath = request.params["*"];
      const file = await getPublicJsonFile(jsonPath);

      if (!file) {
        setErrorCode(request, "file_not_found");
        return reply.code(404).send({ error: "Descriptor JSON not found" });
      }

      request._logExtra = {
        component: "HotspotsRoute",
        resource_type: "hotspots_json",
        s3_key: file.s3Key,
      };

      reply.header("Content-Type", "application/json; charset=utf-8");
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Cross-Origin-Resource-Policy", "cross-origin");
      reply.header("Cache-Control", "public, max-age=60, must-revalidate");
      if (file.etag) {
        reply.header("ETag", file.etag);
      }

      return reply.send(file.buffer);
    },
  );
}

module.exports = hotspotRoutes;
module.exports.isHotspotsPath = isHotspotsPath;
