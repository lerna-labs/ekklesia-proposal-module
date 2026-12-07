/**
 * Shared handling for the __SITE_URL__ placeholder in the shell meta tags
 * (ekklesia-docs#101). Used by scripts/site-url-meta.mjs, which rewrites the
 * emitted public/*.html after `vite build` and verifies the result. SvelteKit
 * builds the prerendered shell from src/app.html outside Vite's
 * transformIndexHtml pipeline (the hook is unsupported in SvelteKit), so the
 * substitution has to happen on the build output itself.
 */

/** Normalize VITE_SITE_URL: trim, drop trailing slashes, empty string when unset. */
export function resolveSiteUrl(env) {
  return String(env.VITE_SITE_URL ?? "")
    .trim()
    .replace(/\/+$/, "");
}

// Shell meta lines to drop when VITE_SITE_URL is unset: the three tags that
// carry the placeholder (og:url, og:image, twitter:image) plus the two image
// dimension tags that belong to og:image. Each sits on its own line in
// src/app.html; drop the whole line so no empty tag or stray whitespace
// remains.
const OMITTED_META_LINE =
  /^[ \t]*<meta\b[^>]*(?:__SITE_URL__|property="og:image:width"|property="og:image:height")[^>]*\/>[ \t]*\r?\n/gm;

/**
 * Apply the site URL to an HTML shell. When siteUrl is set, every
 * __SITE_URL__ placeholder becomes an absolute URL built from it. When unset
 * or empty, all meta tags still carrying the placeholder (og:url, og:image,
 * og:image:width, og:image:height, twitter:image) are removed entirely.
 */
export function applySiteUrlMeta(html, siteUrl) {
  if (siteUrl) {
    return html.replaceAll("__SITE_URL__/", `${siteUrl}/`).replaceAll("__SITE_URL__", siteUrl);
  }
  return html.replace(OMITTED_META_LINE, "");
}
