const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

process.env.RATE_LIMIT_STORE = "memory";
process.env.LOG_LEVEL = "silent";
process.env.API_KEY = "secret-key";

const bucketObjects = new Map();

function seedBucket() {
  bucketObjects.clear();
  const entries = [
    {
      key: "originals/product/shoe-red.jpg",
      body: Buffer.from("fake-jpg-1"),
      contentType: "image/jpeg",
      lastModified: new Date("2026-12-20T10:00:00Z"),
    },
    {
      key: "originals/product/shoe-blue.png",
      body: Buffer.from("fake-png-2"),
      contentType: "image/png",
      lastModified: new Date("2026-12-21T10:00:00Z"),
    },
    {
      key: "originals/product/shoe-blue.json",
      body: Buffer.from(
        JSON.stringify({
          version: 1,
          image: "product/shoe-blue.png",
          updatedAt: "2026-12-21T11:00:00.000Z",
          regions: [
            {
              id: "r_1",
              shape: "circle",
              x: 0.5,
              y: 0.5,
              radius: 0.08,
              title: "النعل",
              material: "مطاط",
              feel: "مرن",
              description: "نعل مريح",
              color: "#38bdf8",
            },
          ],
        }),
      ),
      contentType: "application/json; charset=utf-8",
      lastModified: new Date("2026-12-21T11:00:00Z"),
    },
    {
      key: "originals/jackets/winter.coat.v2.webp",
      body: Buffer.from("fake-webp-3"),
      contentType: "image/webp",
      lastModified: new Date("2026-12-22T09:00:00Z"),
    },
    {
      key: "originals/product/clip.mp4",
      body: Buffer.from("fake-video"),
      contentType: "video/mp4",
      lastModified: new Date("2026-12-22T09:30:00Z"),
    },
    {
      key: "originals/chat/private-photo.jpg",
      body: Buffer.from("private-chat-photo"),
      contentType: "image/jpeg",
      lastModified: new Date("2026-12-22T10:00:00Z"),
    },
    {
      key: "originals/chat/private-photo.json",
      body: Buffer.from('{"secret":true}'),
      contentType: "application/json",
      lastModified: new Date("2026-12-22T10:00:00Z"),
    },
  ];
  for (const e of entries) {
    bucketObjects.set(e.key, e);
  }
}

const s3Path = path.join(__dirname, "..", "storage", "s3Client.js");
const realS3 = require(s3Path);

require.cache[s3Path] = {
  id: s3Path,
  filename: s3Path,
  loaded: true,
  exports: {
    ...realS3,
    BUCKET: "test-bucket",
    s3: {
      send: async (cmd) => {
        const prefix = cmd?.input?.Prefix || "";
        const contents = [];
        for (const [key, item] of bucketObjects.entries()) {
          if (key.startsWith(prefix)) {
            contents.push({
              Key: key,
              Size: item.body.length,
              LastModified: item.lastModified,
              ETag: `"etag-${key}"`,
            });
          }
        }
        return { Contents: contents, IsTruncated: false };
      },
    },
    getObjectBuffer: async (key) => {
      const item = bucketObjects.get(key);
      if (!item) {
        const err = new Error("NoSuchKey");
        err.name = "NoSuchKey";
        throw err;
      }
      return {
        buffer: item.body,
        contentType: item.contentType,
        contentLength: item.body.length,
        etag: `"etag-${key}"`,
      };
    },
    objectExists: async (key) => bucketObjects.has(key),
    putObject: async (key, buffer, contentType) => {
      bucketObjects.set(key, {
        key,
        body: Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer),
        contentType,
        lastModified: new Date(),
      });
      return {};
    },
  },
};

const { isHotspotsPath } = require("./hotspots");
const {
  sanitizeRelativePath,
  imagePathToJsonPath,
  clearIndexCache,
} = require("../services/hotspotService");
const { buildApp } = require("../app");

test("isHotspotsPath allows only /hotspots and /hotspots/*", () => {
  assert.equal(isHotspotsPath("/hotspots"), true);
  assert.equal(isHotspotsPath("/hotspots/"), true);
  assert.equal(isHotspotsPath("/hotspots/api/images"), true);
  assert.equal(isHotspotsPath("/hotspots/json/product/a.json"), true);
  assert.equal(isHotspotsPath("/hotspots2"), false);
  assert.equal(isHotspotsPath("/upload"), false);
});

test("sanitizeRelativePath and imagePathToJsonPath reject traversal and chat/", () => {
  assert.equal(imagePathToJsonPath("product/shoe-red.jpg"), "product/shoe-red.json");
  assert.equal(
    imagePathToJsonPath("jackets/winter.coat.v2.webp"),
    "jackets/winter.coat.v2.json",
  );
  assert.equal(sanitizeRelativePath("../etc/passwd"), null);
  assert.equal(sanitizeRelativePath("product/../secret.jpg"), null);
  assert.equal(sanitizeRelativePath("chat/private-photo.jpg"), null);
  assert.equal(sanitizeRelativePath("chat/private-photo.json"), null);
  assert.equal(sanitizeRelativePath("product\\win.jpg"), null);
});

test("GET /hotspots serves HTML UI and GET /hotspots/sam-worker.js serves JS worker without X-API-Key", async () => {
  seedBucket();
  clearIndexCache();
  const app = buildApp();
  try {
    const res = await app.inject({ method: "GET", url: "/hotspots" });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers["content-type"], /text\/html/);
    assert.match(res.body, /محرر لمس المنتجات/);
    assert.match(res.body, /data-tool="sam"/);

    const workerRes = await app.inject({ method: "GET", url: "/hotspots/sam-worker.js" });
    assert.equal(workerRes.statusCode, 200);
    assert.match(workerRes.headers["content-type"], /application\/javascript/);
    assert.match(workerRes.body, /Xenova\/slimsam-77-uniform/);
  } finally {
    await app.close();
  }
});

test("GET /hotspots/api/images lists product images with pagination, search, folder, and status filters", async () => {
  seedBucket();
  clearIndexCache();
  const app = buildApp();
  try {
    // 1) All product images (excludes chat/, video, and json sidecars)
    const allRes = await app.inject({
      method: "GET",
      url: "/hotspots/api/images?limit=2&page=1",
    });
    assert.equal(allRes.statusCode, 200);
    const allBody = allRes.json();
    assert.equal(allBody.stats.totalImages, 3);
    assert.equal(allBody.stats.annotatedCount, 1);
    assert.equal(allBody.items.length, 2);
    assert.equal(allBody.pagination.total, 3);
    assert.equal(allBody.pagination.totalPages, 2);
    assert.equal(allBody.pagination.hasNext, true);
    assert.deepEqual(allBody.folders, ["jackets", "product"]);

    // Page 2
    const page2 = (
      await app.inject({ method: "GET", url: "/hotspots/api/images?limit=2&page=2" })
    ).json();
    assert.equal(page2.items.length, 1);
    assert.equal(page2.pagination.hasPrev, true);
    assert.equal(page2.pagination.hasNext, false);

    // 2) Search by filename
    const searchRes = (
      await app.inject({ method: "GET", url: "/hotspots/api/images?q=winter" })
    ).json();
    assert.equal(searchRes.items.length, 1);
    assert.equal(searchRes.items[0].path, "jackets/winter.coat.v2.webp");
    assert.equal(searchRes.items[0].jsonPath, "jackets/winter.coat.v2.json");
    assert.equal(searchRes.items[0].hasJson, false);

    // 3) Status filter: annotated only
    const annRes = (
      await app.inject({ method: "GET", url: "/hotspots/api/images?status=annotated" })
    ).json();
    assert.equal(annRes.items.length, 1);
    assert.equal(annRes.items[0].path, "product/shoe-blue.png");
    assert.equal(annRes.items[0].hasJson, true);

    // 4) Folder filter
    const folderRes = (
      await app.inject({ method: "GET", url: "/hotspots/api/images?folder=product" })
    ).json();
    assert.equal(folderRes.items.length, 2);
  } finally {
    await app.close();
  }
});

test("POST /hotspots/api/descriptors/* saves v2 4-language JSON and upgrades legacy v1 files", async () => {
  seedBucket();
  clearIndexCache();
  const app = buildApp();
  try {
    // Reading legacy v1 flat JSON (shoe-blue.png) upgrades cleanly to v2 i18n.ar
    const legacyRead = await app.inject({
      method: "GET",
      url: "/hotspots/api/descriptors/product/shoe-blue.png",
    });
    assert.equal(legacyRead.statusCode, 200);
    const legacyDoc = legacyRead.json().data;
    assert.equal(legacyDoc.version, 2);
    assert.deepEqual(legacyDoc.languages, ["en", "ar", "tr", "ku"]);
    assert.equal(legacyDoc.regions[0].i18n.ar.title, "النعل");
    assert.equal(legacyDoc.regions[0].i18n.en.title, "");
    assert.equal(legacyDoc.regions[0].i18n.tr.title, "");
    assert.equal(legacyDoc.regions[0].i18n.ku.title, "");

    // Initially missing for shoe-red.jpg
    const before = await app.inject({
      method: "GET",
      url: "/hotspots/api/descriptors/product/shoe-red.jpg",
    });
    assert.equal(before.statusCode, 200);
    assert.equal(before.json().exists, false);
    assert.equal(before.json().data.version, 2);
    assert.deepEqual(before.json().data.regions, []);

    // Save both a circle (4 languages) and a polygon (legacy flat fallback)
    const saveRes = await app.inject({
      method: "POST",
      url: "/hotspots/api/descriptors/product/shoe-red.jpg",
      payload: {
        regions: [
          {
            id: "pt_1",
            shape: "circle",
            x: 0.35,
            y: 0.42,
            radius: 0.08,
            color: "#38bdf8",
            i18n: {
              ar: {
                title: "الخامة العلوية",
                material: "جلد طبيعي",
                feel: "ناعم ومرن",
                description: "مقاوم للماء والخدوش",
              },
              en: {
                title: "Upper Material",
                material: "Genuine Leather",
                feel: "Soft & Flexible",
                description: "Water and scratch resistant",
              },
              tr: {
                title: "Üst Malzeme",
                material: "Hakiki Deri",
                feel: "Yumuşak ve Esnek",
                description: "Suya ve çizilmeye dayanıklı",
              },
              ku: {
                title: "ماددەی سەرەوە",
                material: "چەرمی سروشتی",
                feel: "نەرم و لاستیکی",
                description: "بەرگری لە ئاو و خەت دەکات",
              },
            },
          },
          {
            id: "poly_1",
            shape: "polygon",
            points: [
              [0.1, 0.7],
              [0.9, 0.72],
              [0.88, 0.92],
              [0.12, 0.9],
            ],
            title: "النعل",
            material: "مطاط مضاد للانزلاق",
            feel: "ثابت ومريح",
            description: "يمتص الصدمات",
            color: "#22c55e",
          },
        ],
      },
    });
    assert.equal(saveRes.statusCode, 200);
    const saved = saveRes.json();
    assert.equal(saved.saved, true);
    assert.equal(saved.s3Key, "originals/product/shoe-red.json");
    assert.equal(saved.jsonPath, "product/shoe-red.json");
    assert.equal(saved.jsonUrl, "/hotspots/json/product/shoe-red.json");
    assert.equal(saved.data.version, 2);
    assert.deepEqual(saved.data.languages, ["en", "ar", "tr", "ku"]);
    assert.equal(saved.data.regions.length, 2);

    // S3 object actually stored under originals/product/shoe-red.json
    assert.ok(bucketObjects.has("originals/product/shoe-red.json"));

    // Public JSON delivery route returns exact v2 4-language JSON
    const pubRes = await app.inject({
      method: "GET",
      url: "/hotspots/json/product/shoe-red.json",
    });
    assert.equal(pubRes.statusCode, 200);
    assert.match(pubRes.headers["content-type"], /application\/json/);
    assert.equal(pubRes.headers["cross-origin-resource-policy"], "cross-origin");
    const pubDoc = pubRes.json();
    assert.equal(pubDoc.version, 2);
    assert.deepEqual(pubDoc.languages, ["en", "ar", "tr", "ku"]);
    assert.equal(pubDoc.image, "product/shoe-red.jpg");
    assert.equal(pubDoc.regions.length, 2);
    assert.equal(pubDoc.regions[0].i18n.ar.title, "الخامة العلوية");
    assert.equal(pubDoc.regions[0].i18n.en.title, "Upper Material");
    assert.equal(pubDoc.regions[0].i18n.tr.title, "Üst Malzeme");
    assert.equal(pubDoc.regions[0].i18n.ku.title, "ماددەی سەرەوە");
    assert.equal(pubDoc.regions[1].shape, "polygon");
    assert.equal(pubDoc.regions[1].i18n.ar.title, "النعل");

    // Gallery index reflects hasJson=true immediately
    const listAfter = (
      await app.inject({ method: "GET", url: "/hotspots/api/images?q=shoe-red" })
    ).json();
    assert.equal(listAfter.items[0].hasJson, true);
  } finally {
    await app.close();
  }
});

test("hotspots routes validate input and block chat/ or nonexistent JSON", async () => {
  seedBucket();
  clearIndexCache();
  const app = buildApp();
  try {
    // Polygon with fewer than 3 points -> 400
    const badPoly = await app.inject({
      method: "POST",
      url: "/hotspots/api/descriptors/product/shoe-red.jpg",
      payload: {
        regions: [{ shape: "polygon", points: [[0.1, 0.1], [0.2, 0.2]] }],
      },
    });
    assert.equal(badPoly.statusCode, 400);

    // Chat JSON blocked -> 400
    const chatJson = await app.inject({
      method: "GET",
      url: "/hotspots/json/chat/private-photo.json",
    });
    assert.equal(chatJson.statusCode, 400);

    // Non-JSON extension blocked on /hotspots/json/* -> 400
    const nonJson = await app.inject({
      method: "GET",
      url: "/hotspots/json/product/shoe-red.jpg",
    });
    assert.equal(nonJson.statusCode, 400);

    // Missing JSON -> 404
    const missing = await app.inject({
      method: "GET",
      url: "/hotspots/json/product/does-not-exist.json",
    });
    assert.equal(missing.statusCode, 404);
  } finally {
    await app.close();
  }
});
