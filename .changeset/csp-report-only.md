---
"proposal-module-server": minor
---

The Express server now sends a `Content-Security-Policy-Report-Only` header on every response, so browsers report what a policy for the module's pages would block and block nothing. The policy allows the module's own origin for scripts, styles, fonts and API calls, inline scripts and styles for the SvelteKit shell, and `data:` and `https:` images for images in rendered markdown. No enforcing `Content-Security-Policy` header is sent. The frontend sets zod to `jitless` at start-up (`__frontend/src/hooks.client.js`) so its parser does not probe `eval`, which the policy does not allow; zod takes the same non-`eval` path whenever `eval` is unavailable.
