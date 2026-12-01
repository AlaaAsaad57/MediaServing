# MediaServing

A self-hosted, Cloudinary-like media processing and serving API. Upload an image or a video once, then request it at any size, format, or quality through a simple URL — the service processes and caches everything automatically.

---

## What Does This Do?

Think of it as your own private image CDN:

1. **You upload a photo** → it gets stored in your object storage (MinIO locally, or AWS S3 in production).
2. **You request the photo via a URL** with size/format instructions baked in (e.g., "give me this image at 300×300, WebP format, 80% quality").
3. **The service processes it on the first request**, saves the result, and serves it instantly on every request after that — no reprocessing needed.

No third-party image services, no per-image fees, no data leaving your infrastructure.

---

## Features

| Feature                   | Details                                                                      |
| ------------------------- | ---------------------------------------------------------------------------- |
| **Image upload**          | Single or bulk upload (JPEG, PNG, WebP, AVIF) via HTTP POST                  |
| **Video upload**          | Same endpoints; cheap poster/snapshot frames are made during the request, the heavier variants on a background worker |
| **Video variants**        | `?target=` selects a preset — `snapshot`, `webp`, `tiny`, `preview`, `story`, `story-fallback`, or the full render |
| **Video tiny poster**     | `?target=tiny` returns a 24 px wide WebP at quality 25 (a few hundred bytes) of the same frame as the poster. It is resized from the cached poster, so it needs no second FFmpeg run. Made at upload; `npm run preprocess-video-tiny` backfills old videos |
| **HLS stories**           | Multi-rendition vertical stories, playlists rewritten to serve segments back through the API |
| **AI lab upload**         | `POST /lab/upload` — open (no key) on purpose for the dashboard AI lab. Photos and videos only, stored under `lab/`. Returns a dHash per photo and 4 JPEG frames per video. Remove with the lab |
| **Excel upload**          | `POST /upload/excel` streams spreadsheets straight to storage, with magic-byte validation |
| **On-the-fly transforms** | Resize, crop, convert format, adjust quality — all via URL parameters (images only; video ignores URL params) |
| **Smart caching**         | Transformed results are stored and served without re-processing              |
| **Range requests**        | `206 Partial Content` for video playback and seeking                         |
| **Distributed locking**   | Prevents duplicate work when multiple requests arrive simultaneously         |
| **API key auth**          | The upload endpoints require an `X-API-Key` — all media serving is public     |
| **Rate limiting**         | Per-key and per-IP limits protect the service from abuse                     |
| **CORS support**          | Configurable allowed origins for browser-based clients                       |
| **Observability**         | Structured JSON logs to Loki, Prometheus metrics on `/metrics`, a stats dashboard on `/stats` |
| **Health check**          | `/health` endpoint — no auth required, useful for uptime monitoring          |

---

## Tech Stack

| Component            | Technology                                              |
| -------------------- | ------------------------------------------------------- |
| **Web framework**    | [Fastify](https://fastify.dev/)                         |
| **Image processing** | [Sharp](https://sharp.pixelplumbing.com/)               |
| **Video processing** | FFmpeg / ffprobe (must be on `PATH`, or set `FFMPEG_PATH` / `FFPROBE_PATH`) |
| **Job queue**        | [BullMQ](https://docs.bullmq.io/) on Redis — heavy video variants run on a separate worker process (`npm run worker`) |
| **Object storage**   | MinIO (local) / AWS S3 (production)                     |
| **Cache / Locking**  | Redis (falls back to in-memory if Redis is unavailable) |
| **Observability**    | Pino → Loki, `prom-client` metrics, Grafana             |
| **Runtime**          | Node.js 18+                                             |

---

## Project Structure

```
MediaServing/
├── src/
│   ├── index.js                  # Entry point — starts the server
│   ├── worker.js                 # BullMQ worker — heavy video variants
│   ├── app.js                    # App factory — plugins, routes, error handler
│   ├── api/
│   │   ├── upload.js             # POST /upload, POST /upload/bulk
│   │   ├── transform.js          # GET /:resourceType/upload/:transformations/*
│   │   ├── files.js              # POST /upload/excel, GET /file/upload/*
│   │   └── stats.js              # GET /stats + Loki/Grafana query proxy
│   ├── config/
│   │   └── env.js                # Environment variable loading
│   ├── middleware/
│   │   └── auth.js               # X-API-Key authentication hook
│   ├── processors/
│   │   ├── imageProcessor.js     # Sharp image processing pipeline
│   │   └── videoProcessor.js     # FFmpeg: variants, snapshots, HLS
│   ├── services/
│   │   ├── cacheService.js       # S3-based derived media cache
│   │   ├── lockService.js        # Redis SET NX EX lock + in-memory fallback
│   │   ├── videoQueue.js         # BullMQ queue — enqueues video jobs
│   │   ├── videoJobs.js          # What the worker runs per job
│   │   ├── videoPreprocessor.js  # full/preview/webp/snapshot presets, tiny poster
│   │   └── storyVideoService.js  # story / story-fallback presets
│   ├── storage/
│   │   └── s3Client.js           # S3 client helpers (get, put, exists)
│   └── utils/
│       ├── paramParser.js        # Parses transformation strings like w_300,h_300,f_webp
│       └── hashGenerator.js      # SHA256-based derived cache key generator
├── .env.development              # Local dev configuration
├── .env.production               # Production configuration (DO NOT commit secrets)
├── docker-compose.yml            # MinIO + Redis for local development
├── package.json
├── SETUP.md                      # Step-by-step setup guide
└── README.md                     # This file
```

---

## API Reference

### Authentication

The upload endpoints require authentication. Media delivery and the health check
are fully public.

Protected endpoints require an `X-API-Key` header:

```
X-API-Key: your-secret-api-key
```

Missing or incorrect key on a protected endpoint → `401 Unauthorized`.

**Public routes (no key needed):**

- `GET /health`, `GET /metrics`
- `GET /image/upload/...`, `GET /video/upload/...`, `GET /media/upload/...` — all delivery and transform URLs
- `GET /file/upload/...` — spreadsheet download
- `GET /test`, `GET /test.html`, `GET /compare`, `GET /compare.html`, `GET /stats`, `GET /stats.html`

**Protected routes (API key required):**

- `POST /upload`
- `POST /upload/bulk`
- `POST /upload/excel`

---

### `GET /health`

Health check. No authentication required.

**Response:**

```json
{ "status": "ok" }
```

---

### `POST /upload`

Upload an image to storage.

**Request:** `multipart/form-data`

| Field    | Type   | Required | Description                                                |
| -------- | ------ | -------- | ---------------------------------------------------------- |
| `file`   | file   | Yes      | The image file to upload                                   |
| `folder` | string | No       | Optional subfolder path (e.g., `avatars`, `products/2024`) |

**Example:**

```bash
curl -X POST http://localhost:3000/upload \
  -H "X-API-Key: your-api-key" \
  -F "file=@/path/to/photo.jpg" \
  -F "folder=products"
```

**Success Response (201):**

```json
{
  "key": "originals/products/1712001234567.jpg",
  "size": 204800,
  "url": "/media/upload/f_webp/products/1712001234567.jpg"
}
```

**Error Responses:**

- `400` — No file provided, or file is empty
- `401` — Missing or invalid API key
- `429` — Rate limit exceeded (default: 20 uploads/minute)

---

### `POST /upload/bulk`

Upload multiple images in one request. Response order matches the order of file parts in the multipart body.

**Request:** `multipart/form-data`

| Field    | Type   | Required | Description                                                                 |
| -------- | ------ | -------- | --------------------------------------------------------------------------- |
| `files`  | file[] | Yes      | One or more image files (repeat the `files` field for each file)           |
| `folder` | string | No       | Optional subfolder for **all** uploads in this request                      |

Place the `folder` field **before** the file parts when possible so parsers see it first (same guidance as `@fastify/multipart`).

**Example:**

```bash
curl -X POST http://localhost:3000/upload/bulk \
  -H "X-API-Key: your-api-key" \
  -F "folder=products" \
  -F "files=@/path/to/one.jpg" \
  -F "files=@/path/to/two.png"
```

**Success Response (201):**

```json
{
  "urls": [
    "/media/upload/f_webp/products/1712001234567.jpg",
    "/media/upload/f_webp/products/1712001234890.png"
  ],
  "items": [
    {
      "key": "originals/products/1712001234567.jpg",
      "size": 204800,
      "url": "/media/upload/f_webp/products/1712001234567.jpg"
    },
    {
      "key": "originals/products/1712001234890.png",
      "size": 51200,
      "url": "/media/upload/f_webp/products/1712001234890.png"
    }
  ]
}
```

The `urls` array is in the same order as the uploaded `files` parts.

**Error Responses:**

- `400` — No files provided, or one or more files are empty
- `401` — Missing or invalid API key
- `413` — Too many files (default max: 50, override with `UPLOAD_BULK_MAX_FILES`) or file / body too large
- `429` — Rate limit exceeded (same limits as `POST /upload`)

---

### `GET /media/upload/:transformations/*`

> **No authentication required.** This endpoint is fully public — browsers, `<img>` tags, and CDNs can fetch images directly without an API key.

Fetch an image with on-the-fly transformations applied. On the first request, the image is processed and cached. All subsequent identical requests are served from the cache.

**URL format:**

```
/media/upload/{transformation,transformation,...}/{path/to/image.ext}
```

**Example:**

```
GET /media/upload/w_800,h_600,f_webp,q_85/products/1712001234567.jpg
```

**Response headers:**

- `X-Cache: HIT` — served from cache (fast)
- `X-Cache: MISS` — freshly processed
- `X-Cache: BYPASS` — no transformations; original served directly
- `Cache-Control: public, max-age=31536000, immutable` — browser/CDN caching

**No transformations (serve original):**

```
GET /media/upload/products/1712001234567.jpg
```

### Placeholder images on failure

When the delivery route cannot produce an image, it sends a generated
placeholder image instead of a JSON error body. The placeholder matches the
requested size, so it fits the layout it was going to fill.

**When it is used**

| Case | Status | `X-Placeholder-Reason` |
|---|---|---|
| Original missing in S3 | `404` | `not-found` |
| S3 or Redis unreachable | `500` | `storage-error` |
| Sharp or FFmpeg failed on the original | `500` | `process-error` |

Video: only `?target=snapshot`, `?target=webp` and `?target=tiny` fall back to a placeholder.
`full`, `preview`, `story` and `story-fallback` keep their JSON errors, because
a `<video>` element cannot play a WebP. The lock-wait `503`, all `416` range
errors, and `400` validation errors also keep their JSON bodies.

**It is never cached.** A placeholder response keeps its real status code,
sends `Cache-Control: no-store`, and is never written to the S3 `derived/`
cache. So the moment the real image is available, the next request transforms
it normally and caches that instead. Nothing needs purging.

**At the CDN.** The live CDN is Cloudflare (`media.ramaaz.dev`), configured by
`cache.tf` in the sibling `cf-worker` repo. The two cache rules that cover
`/image/upload/*` and `/video/upload/*` set `edge_ttl = respect_origin`, so
Cloudflare obeys the `no-store` above and does not store the placeholder. Never
switch those rules to `override_origin` — that ignores `Cache-Control` and would
cache the placeholder.

Ignore `CLOUDFRONT_CDN_ROLLOUT.md` in this repo when reasoning about caching. It
describes a plan that was not adopted.

Placeholder responses carry `X-Placeholder: 1`, and their log line carries
`placeholder: "yes"` plus `placeholder_reason` for Loki queries. They are
labelled `transformed: bypass`, so they do not affect the warm/cold cache-ratio
dashboards.

**Size:** both `w` and `h` given uses them; one side gives a square; neither
gives 600×600. Each side is clamped to 16–2000 px.

**Environment variables** (every one is optional):

| Variable | Default | Meaning |
|---|---|---|
| `PLACEHOLDER_BG` | `#EDEEF0` | Panel colour |
| `PLACEHOLDER_FG` | `#B4B9C2` | Glyph colour |
| `PLACEHOLDER_DEFAULT_SIZE` | `600` | Side used when no `w`/`h` is given |
| `PLACEHOLDER_MAX_SIZE` | `2000` | Upper clamp on either side |
| `PLACEHOLDER_CACHE_CONTROL` | `no-store` | Cache header on placeholder responses |

**Checks** (neither needs MinIO, Redis or a running server):

```bash
npm run check:placeholder         # renders samples, asserts output dimensions
npm run check:placeholder-routes  # drives the routes with a stubbed S3 client
```

---

## Transformation Parameters

Parameters are comma-separated in the URL. Order does not matter.

| Parameter      | Format      | Range / Options                                 | Description                      | Example    |
| -------------- | ----------- | ----------------------------------------------- | -------------------------------- | ---------- |
| **Width**      | `w_{value}` | 1 – 10000                                       | Output width in pixels           | `w_300`    |
| **Height**     | `h_{value}` | 1 – 10000                                       | Output height in pixels          | `h_200`    |
| **Quality**    | `q_{value}` | 1 – 100                                         | Compression quality              | `q_80`     |
| **Format**     | `f_{value}` | `webp`, `jpeg`, `jpg`, `png`, `avif`            | Output image format              | `f_webp`   |
| **Fit / Crop** | `c_{value}` | `cover`, `contain`, `fill`, `inside`, `outside` | How to fit image into dimensions | `c_cover`  |
| **Background** | `b_{value}` | 3 or 6-digit hex, or `auto`                     | Fill color for `contain` mode    | `b_ffffff` |
| **Lossy flag** | `fl_lossy`  | —                                               | Enable lossy compression on PNG  | `fl_lossy` |

### Fit Modes Explained

| Mode      | Behavior                                                            |
| --------- | ------------------------------------------------------------------- |
| `cover`   | Fills the exact dimensions, cropping the excess (default behavior)  |
| `contain` | Fits within the dimensions, padding with background color if needed |
| `fill`    | Stretches or squishes to fill exactly — may distort the image       |
| `inside`  | Resizes so the image fits inside the box, never upscaling           |
| `outside` | Resizes so the image covers the box, never downscaling              |

### Common Transform Examples

```
# Square thumbnail, WebP
/media/upload/w_300,h_300,f_webp,c_cover/photo.jpg

# Max 1200px wide, keep aspect ratio, 85% quality
/media/upload/w_1200,q_85,f_jpeg/photo.jpg

# Avatar circle-ready: 100×100 WebP
/media/upload/w_100,h_100,f_webp,c_cover,q_90/avatar.jpg

# Full quality PNG with white background for transparent images
/media/upload/w_800,h_600,f_png,c_contain,b_ffffff/diagram.png

# Modern AVIF for maximum compression
/media/upload/w_1200,f_avif,q_70/banner.jpg
```

---

## Environment Variables

All configuration lives in `.env.development` (local) or `.env.production` (production). Copy and adapt as needed.

### Server

| Variable   | Default       | Description                                               |
| ---------- | ------------- | --------------------------------------------------------- |
| `PORT`     | `3000`        | Port the server listens on                                |
| `NODE_ENV` | `development` | Set automatically by npm scripts — do not change manually |

### S3 / Object Storage

| Variable              | Default                 | Description                              |
| --------------------- | ----------------------- | ---------------------------------------- |
| `S3_ENDPOINT`         | `http://localhost:9000` | S3 endpoint URL (omit for AWS S3)        |
| `S3_ACCESS_KEY`       | —                       | Access key ID                            |
| `S3_SECRET_KEY`       | —                       | Secret access key                        |
| `S3_REGION`           | `us-east-1`             | Storage region                           |
| `S3_BUCKET`           | `media`                 | Bucket name                              |
| `S3_FORCE_PATH_STYLE` | `true`                  | Set `true` for MinIO, `false` for AWS S3 |

### Redis

| Variable         | Default                  | Description                        |
| ---------------- | ------------------------ | ---------------------------------- |
| `REDIS_URL`      | `redis://localhost:6379` | Redis connection URL               |
| `REDIS_USERNAME` | —                        | Redis username (for Redis 6+ ACLs) |
| `REDIS_PASS`     | —                        | Redis password                     |

> If Redis is unavailable, the service falls back to in-memory locking automatically. Rate limiting may degrade gracefully.

### Authentication

| Variable  | Description                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------ |
| `API_KEY` | Required. A strong secret string. Send via the `X-API-Key` header for `POST /upload` and `POST /upload/bulk`. |

### Rate Limiting

| Variable                   | Default | Description                           |
| -------------------------- | ------- | ------------------------------------- |
| `RATE_LIMIT_MAX`           | `120`   | Max requests per time window (global) |
| `RATE_LIMIT_WINDOW_MS`     | `60000` | Time window in milliseconds (60s)     |
| `UPLOAD_RATE_LIMIT_MAX`    | `20`    | Max upload requests per window (`/upload` and `/upload/bulk` each count as one request) |
| `UPLOAD_BULK_MAX_FILES`    | `50`    | Max number of file parts per `/upload/bulk` request |
| `TRANSFORM_RATE_LIMIT_MAX` | `120`   | Max transform requests per window     |

### Networking

| Variable              | Default                               | Description                                                                       |
| --------------------- | ------------------------------------- | --------------------------------------------------------------------------------- |
| `CORS_ORIGIN`         | `true`                                | Allowed CORS origins. `true` = all, `*` = all, or comma-separated list of origins |
| `TRUST_PROXY`         | `true`                                | Set `false` only if the app is directly internet-facing without a reverse proxy   |
| `MEDIA_CACHE_CONTROL` | `public, max-age=31536000, immutable` | `Cache-Control` header sent with all media responses                              |

---

## How Caching Works

```
Client Request
     │
     ▼
Is derived image already in S3?
     │
  Yes (HIT) ──────────────────────► Serve from S3 instantly
     │
  No (MISS)
     │
     ▼
Acquire lock (Redis or in-memory)
     │
     ▼
Re-check cache (another worker may have finished)
     │
     ▼
Fetch original from S3
     │
     ▼
Process with Sharp (resize, convert, crop)
     │
     ▼
Save result to S3 under derived/{hash}/{filename}
     │
     ▼
Release lock → Send result to client
```

The derived key is a SHA256 hash of the original file path + all transformation parameters (alphabetically sorted), so `w_300,h_300` and `h_300,w_300` resolve to the same cache entry.

---

## Development vs. Production

| Aspect          | Development             | Production                                 |
| --------------- | ----------------------- | ------------------------------------------ |
| Storage         | MinIO (Docker, local)   | AWS S3 (or any S3-compatible)              |
| Redis           | Docker container        | Managed Redis (ElastiCache, Upstash, etc.) |
| Start command   | `npm run dev`           | `npm start`                                |
| Video worker    | `npm run worker`        | `npm run worker` (its own process/container) |
| Env file loaded | `.env.development`      | `.env.production`                          |
| Auto-restart    | Yes (Node.js `--watch`) | No                                         |

Without the worker running, uploads still succeed and posters/snapshots still
appear — but the polished video variants are never generated.

---

## Security Notes

- **Never commit `.env.production`** to version control. Add it to `.gitignore`.
- **Generate a strong `API_KEY`** — at least 32 random characters. You can generate one with:
  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
  ```
- **Change MinIO default credentials** (`minioadmin`/`minioadmin`) before any public-facing deployment.
- **Set `CORS_ORIGIN`** to your actual frontend domain(s) in production instead of `true`.
- **Set `TRUST_PROXY=false`** if the Node.js process is directly internet-facing without a load balancer or reverse proxy.

---

## Scope

Images, video (including HLS stories) and spreadsheet uploads are all supported.
Still out of scope:

- Signed / expiring URLs
- Multi-bucket support
- User management / per-user API keys — every caller shares one `API_KEY`
- Byte quotas or per-upload accounting
