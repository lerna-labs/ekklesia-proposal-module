import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import {
  CONTENT_SECURITY_POLICY,
  contentSecurityPolicyReportOnly,
} from "../contentSecurityPolicy.js";

const EXPECTED_POLICY =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: https:; font-src 'self'; connect-src 'self'; object-src 'none'; " +
  "base-uri 'self'; form-action 'self'";

async function withServer(run) {
  const dir = mkdtempSync(join(tmpdir(), "csp-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>x</title>");
  const app = express();
  app.use(contentSecurityPolicyReportOnly);
  app.use(express.static(dir));
  app.get("/votes/example", (req, res) => res.type("html").send("<!doctype html><title>x</title>"));
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("the policy is the expected string", () => {
  assert.equal(CONTENT_SECURITY_POLICY, EXPECTED_POLICY);
});

for (const path of ["/", "/votes/example"]) {
  test(`HTML response at ${path} is report-only and never enforcing`, async () => {
    await withServer(async (base) => {
      const res = await fetch(base + path);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type"), /text\/html/);
      assert.equal(res.headers.get("content-security-policy-report-only"), EXPECTED_POLICY);
      assert.equal(res.headers.get("content-security-policy"), null);
    });
  });
}
