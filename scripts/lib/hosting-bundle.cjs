"use strict";

const fs = require("node:fs");
const path = require("node:path");

/**
 * Next inlines NEXT_PUBLIC_* values only when they exist at build time. A build
 * made without frontend/.env keeps the raw `NEXT_PUBLIC_FIREBASE_API_KEY` lookup,
 * which is undefined in the browser: every till then says "Firebase is not
 * configured" and sells from its stale local cache (30 Nov 2026).
 * Returns the offending files, empty when the bundle is configured.
 */
function unconfiguredChunks(outDir) {
  const root = path.join(outDir, "_next", "static");
  if (!fs.existsSync(root)) return [`${root} (missing: run the build first)`];
  return fs.readdirSync(root, { recursive: true })
    .map((file) => path.join(root, file))
    .filter((file) => file.endsWith(".js") && fs.statSync(file).isFile())
    .filter((file) => fs.readFileSync(file, "utf8").includes("NEXT_PUBLIC_FIREBASE_API_KEY"));
}

module.exports = { unconfiguredChunks };
