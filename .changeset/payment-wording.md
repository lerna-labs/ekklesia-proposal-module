---
"proposal-module-server": patch
---

Reword the messages the server returns about wallet payments and treasury donations for a vote cycle, so they say "payment" instead of "deposit". This covers the refusals from the routes under `/api/v0/votes/:voteId/deposit` and the go-live refusals that name the payment. Error codes, field names and routes are unchanged.
