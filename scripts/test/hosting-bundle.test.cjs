"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { unconfiguredChunks } = require("../lib/hosting-bundle.cjs");

function bundle(source) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "out-"));
  fs.mkdirSync(path.join(out, "_next", "static", "chunks"), { recursive: true });
  fs.writeFileSync(path.join(out, "_next", "static", "chunks", "a.js"), source);
  return out;
}

test("a bundle with the Firebase config inlined passes", () => {
  const out = bundle('const cfg={apiKey:"AIza",projectId:"vanbransa-pos"}');
  fs.mkdirSync(path.join(out, "_next", "static", "chunks", "route.js")); // directories can end in .js
  assert.deepEqual(unconfiguredChunks(out), []);
});

test("a bundle built without frontend/.env is refused", () => {
  assert.equal(unconfiguredChunks(bundle("const cfg={apiKey:t.default.env.NEXT_PUBLIC_FIREBASE_API_KEY}")).length, 1);
});

test("a missing build is refused", () => {
  assert.equal(unconfiguredChunks(path.join(os.tmpdir(), "no-such-out")).length, 1);
});
