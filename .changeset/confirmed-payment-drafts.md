---
"proposal-module-server": minor
---

Each entry in `confirmedDeposits` on `GET /api/v0/votes/:voteId/deposit` now lists `draftProposalIds`: the ids, sorted, of the signed-in proposer's own draft proposals on the cycle whose `metaData.treasuryDonationTxHash` is the entry's transaction hash, compared without regard to case. It is an empty array when no draft carries the hash, and another proposer's drafts are never listed. A transaction whose hash a proposal past draft carries is still not listed.
