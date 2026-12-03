---
"proposal-module-server": patch
---

Rate limit token verification on the authenticated write routes for proposals, comments and notifications. A new per-IP limiter of 300 requests per minute runs before `isAuthenticated`, so a flood of requests carrying bad tokens is rejected with 429 before the token is verified. The per-user limiters after it are unchanged.
