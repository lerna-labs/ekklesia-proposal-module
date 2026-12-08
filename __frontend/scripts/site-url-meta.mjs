/**
 * Post-build gate for the __SITE_URL__ shell meta tags (ekklesia-docs#101).
 *
 * Runs after `vite build` (wired as the `postbuild` npm script). SvelteKit
 * emits the prerendered shell from src/app.html without passing it through
 * Vite's transformIndexHtml hooks, so the placeholder can survive into
 * public/*.html. This script rewrites every emitted HTML file with the build's
 * VITE_SITE_URL and then verifies the result:
 *
 *   - no __SITE_URL__ placeholder remains in any emitted HTML file
 *   - VITE_SITE_URL set:   public/index.html carries og:url = <site>/ and
 *                          og:image / twitter:image = <site>/images/social.png
 *   - VITE_SITE_URL unset: the og:url, og:image, og:image:width,
 *                          og:image:height and twitter:image tags are absent
 *
 * Exits non-zero on any violation, so CI builds with either setting fail if
 * the placeholder remains or the tags are wrong.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "vite";
import { applySiteUrlMeta, resolveSiteUrl } from "../siteUrlMeta.js";

const frontendDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const publicDir = path.resolve(frontendDir, "../public");

// CI sets VITE_SITE_URL in the process env; local builds may carry it in a
// .env file, which vite build also reads (mode "production"). Process env wins.
const env = { ...loadEnv("production", frontendDir, ""), ...process.env };
const siteUrl = resolveSiteUrl(env);

function htmlFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...htmlFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".html")) out.push(full);
  }
  return out;
}

if (!fs.existsSync(publicDir)) {
  console.error(`site-url-meta: build output directory not found: ${publicDir}`);
  process.exit(1);
}

const files = htmlFiles(publicDir);
let rewritten = 0;
for (const file of files) {
  const original = fs.readFileSync(file, "utf8");
  const updated = applySiteUrlMeta(original, siteUrl);
  if (updated !== original) {
    fs.writeFileSync(file, updated);
    rewritten++;
  }
}

const failures = [];
for (const file of files) {
  const html = fs.readFileSync(file, "utf8");
  if (html.includes("__SITE_URL__")) {
    failures.push(`${path.relative(publicDir, file)}: __SITE_URL__ placeholder remains`);
  }
}

const indexFile = path.join(publicDir, "index.html");
const indexHtml = fs.existsSync(indexFile) ? fs.readFileSync(indexFile, "utf8") : "";

if (siteUrl) {
  const expected = [
    [`og:url`, `${siteUrl}/`],
    [`og:image`, `${siteUrl}/images/social.png`],
    [`twitter:image`, `${siteUrl}/images/social.png`],
  ];
  for (const [attr, content] of expected) {
    if (!indexHtml.includes(`content="${content}"`) || !indexHtml.includes(attr)) {
      // Do not log the URL itself: it comes from the process environment and
      // CodeQL flags clear-text logging of env-derived values.
      failures.push(`index.html: expected ${attr} tag with the configured VITE_SITE_URL`);
    }
  }
} else {
  const omitted = [
    'property="og:url"',
    'property="og:image"',
    'property="og:image:width"',
    'property="og:image:height"',
    'name="twitter:image"',
  ];
  for (const attr of omitted) {
    for (const file of files) {
      if (fs.readFileSync(file, "utf8").includes(attr)) {
        failures.push(
          `${path.relative(publicDir, file)}: ${attr} should be omitted when VITE_SITE_URL is unset`,
        );
      }
    }
  }
}

if (failures.length > 0) {
  // Log only whether VITE_SITE_URL is set, never its value (CodeQL: env data).
  console.error(`site-url-meta: verification failed (VITE_SITE_URL ${siteUrl ? "set" : "unset"}):`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}

console.log(
  `site-url-meta: OK (${rewritten} file(s) rewritten, VITE_SITE_URL ${siteUrl ? "set" : "unset"})`,
);
