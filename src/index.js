require("./config/env");

// Upload replies build absolute URLs from this value, and the URL check in
// publicUrl() runs only after the file is stored. So stop here, at startup.
const mediaBase = (
  process.env.MEDIA_PUBLIC_BASE_URL || process.env.PUBLIC_BASE_URL || ""
).trim();
if (!/^https?:\/\/[^/\s]+\/?$/.test(mediaBase)) {
  console.error(
    "Set MEDIA_PUBLIC_BASE_URL to the public media origin, for example https://new-media.ramaaz.dev",
  );
  process.exit(1);
}
const { buildApp } = require("./app");
const { logCrashes } = require("./utils/logging");

const PORT = process.env.PORT || 3000;

const app = buildApp();
logCrashes(app.log);

app.listen({ port: PORT, host: "0.0.0.0" }, (err, address) => {
  if (err) {
    app.log.error(err);
    process.exit(1);
  }
  app.log.info(`Server listening on ${address}`);
});
