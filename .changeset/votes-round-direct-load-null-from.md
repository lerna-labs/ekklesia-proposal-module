---
"proposal-module-server": patch
---

Guard `navigation.from.url` in the votes round page's navigation callbacks. `__frontend/src/routes/votes/[voteSlug]/+page.svelte` read `navigation.from?.url.pathname` in `beforeNavigate` and `afterNavigate`; on a direct load of `/votes/<slug>` SvelteKit 2 passed `from` with a null `url`, so the optional chain guarded `from` but not `url` and threw `TypeError: Cannot read properties of null (reading 'pathname')` before the saved list state was cleared from localStorage (lerna-labs/ekklesia-docs#173). The move to SvelteKit 3 already passes `from: null` on enter navigations, which stops the throw; this change makes both reads `navigation.from?.url?.pathname` so the callbacks stay safe regardless of the runtime's `from` shape, and a direct load still clears the saved list state while returning from a proposal still restores it.
