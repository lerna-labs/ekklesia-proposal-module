---
"proposal-module-server": patch
---

`PUT /api/v0/proposals/:proposalId` now returns 400 for a proposal whose status is `withdrawnByProposer` or `withdrawnByAdmin`, as it already does for an archived one, and changes nothing. This matches the documented lifecycle, where withdrawn proposals are read-only.
