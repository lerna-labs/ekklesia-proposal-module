---
"proposal-module-server": minor
---

Serve the UTC time at which each deposit window slot begins. Wherever the server serves `invalidBefore` and `invalidHereafter` (the vote cycle responses' `depositOptions` and `GET /api/v0/votes/:voteId/deposit`), it also serves `invalidBeforeTime` and `invalidHereafterTime`: ISO 8601 UTC strings in whole seconds with a `Z` suffix, such as `2026-12-12T13:45:00Z`, null where the slot is null. Slots last one second, so each time is the cycle's `submissionStartDate` or `submissionEndDate` truncated to the whole second. The slots and the window rule are unchanged.
