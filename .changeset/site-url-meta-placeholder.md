---
"proposal-module-server": patch
---

Fix the `__SITE_URL__` placeholder leaking into the built frontend shell's `og:url`, `og:image`, `og:image:width`, `og:image:height` and `twitter:image` meta tags (lerna-labs/ekklesia-docs#101). SvelteKit does not support Vite's `transformIndexHtml` for `src/app.html`, so the previous plugin hook never reached the prerendered output and link-preview crawlers received a non-URL. The substitution now happens on the emitted `public/*.html` after `vite build` via a new `postbuild` script (`__frontend/scripts/site-url-meta.mjs`): with `VITE_SITE_URL` set the tags carry absolute URLs built from it (per-environment via the `preprod`/`production` GitHub environment variables in `staging-rc.yml`/`publish.yml`); when unset or empty the five tags are omitted. The script also verifies the build output and fails the build (CI included) if the placeholder remains or the tags are wrong.
