const {
  objectExists,
  putObject,
  getObjectBuffer,
  getObjectMetadata,
} = require("../storage/s3Client");

async function checkCache(derivedKey) {
  return objectExists(derivedKey);
}

async function getFromCache(derivedKey, opts = {}) {
  return getObjectBuffer(derivedKey, opts);
}

/**
 * Read a cached object in one S3 call, or null when it is not cached yet.
 *
 * checkCache + getFromCache cost two S3 round trips in a row (HEAD, then
 * GET) for every cached image. A GET alone answers both questions.
 */
async function getFromCacheIfExists(derivedKey) {
  try {
    return await getObjectBuffer(derivedKey);
  } catch (err) {
    if (err.name === "NoSuchKey" || err.$metadata?.httpStatusCode === 404) {
      return null;
    }
    throw err;
  }
}

async function getCacheMetadata(derivedKey) {
  return getObjectMetadata(derivedKey);
}

async function saveToCache(derivedKey, buffer, contentType) {
  return putObject(derivedKey, buffer, contentType);
}

module.exports = {
  checkCache,
  getFromCache,
  getFromCacheIfExists,
  getCacheMetadata,
  saveToCache,
};
