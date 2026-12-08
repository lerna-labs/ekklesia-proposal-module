import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import Ajv from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { normalizeGitSha, versionDocument } from "../../__frontend/versionDocument.js";

// The bundled frontend writes static/version.json from versionDocument() at
// build time (see __frontend/vite.config.js). These tests pin the document to
// exactly { version, gitSha, buildTime } and to the shared static schema that
// the voter frontend and the console also publish.

const schema = JSON.parse(
  fs.readFileSync(new URL("./schemas/version-static.schema.json", import.meta.url), "utf8"),
);

function assertValid(doc) {
  const ajv = new Ajv({ strict: false });
  addFormats(ajv);
  assert.equal(ajv.validate(schema, doc), true, JSON.stringify(ajv.errors));
}

test("normalizeGitSha accepts 7 to 40 lowercase hex characters and shortens to 7", () => {
  assert.equal(normalizeGitSha("0123456"), "0123456");
  assert.equal(normalizeGitSha("0123456789abcdef"), "0123456");
  assert.equal(normalizeGitSha("0123456789abcdef0123456789abcdef01234567"), "0123456");
});

test("normalizeGitSha returns null for anything else", () => {
  const invalid = [
    undefined,
    null,
    "",
    "012345",
    "012345g",
    "ABCDEF1",
    "0x123456",
    "012345\n",
    "012345678901234567890123456789012345678901",
    1234567,
  ];
  for (const value of invalid) {
    assert.equal(normalizeGitSha(value), null, JSON.stringify(value));
  }
});

test("versionDocument carries exactly version, gitSha and buildTime and validates", () => {
  const doc = versionDocument({
    version: "2.1.5",
    gitSha: "abcdef1234567890fedcba0987654321",
    now: new Date("2026-10-23T12:00:00.000Z"),
  });
  assert.deepEqual(Object.keys(doc), ["version", "gitSha", "buildTime"]);
  assert.deepEqual(doc, {
    version: "2.1.5",
    gitSha: "abcdef1",
    buildTime: "2026-10-23T12:00:00.000Z",
  });
  assertValid(doc);
});

test("versionDocument carries a null gitSha when no build commit is given (local build)", () => {
  const doc = versionDocument({
    version: "2.1.5",
    gitSha: undefined,
    now: new Date("2026-10-23T12:00:00Z"),
  });
  assert.deepEqual(doc, {
    version: "2.1.5",
    gitSha: null,
    buildTime: "2026-10-23T12:00:00.000Z",
  });
  assertValid(doc);
});

test("versionDocument nulls a malformed GIT_SHA and still validates", () => {
  const doc = versionDocument({ version: "2.1.5", gitSha: "not-a-sha", now: new Date() });
  assert.equal(doc.gitSha, null);
  assertValid(doc);
});
