---
layout: default
title: Vote Cycles
description: The date windows that govern a round of proposals.
---

A vote cycle is the container for one round of proposals. Everything in the
module hangs off it: proposals belong to a cycle, comments belong to a proposal,
and the cycle's dates decide what is allowed at any moment.

Cycles are addressed by slug or by id. The slug is the stable, readable
identifier used in URLs.

## Windows

Each cycle carries four pairs of dates.

| Window     | Opens                 | Closes              | What it controls                                                                        |
| ---------- | --------------------- | ------------------- | --------------------------------------------------------------------------------------- |
| Submission | `submissionStartDate` | `submissionEndDate` | Creating proposals and submitting drafts, with late go-live under [Deposits](#deposits) |
| Feedback   | `feedbackStartDate`   | `feedbackEndDate`   | Comments, replies and likes                                                             |
| Review     | `reviewStartDate`     | `reviewEndDate`     | Proposer edits and proposer withdrawals                                                 |
| Voting     | `votingStartDate`     | `votingEndDate`     | Voting, which runs on the voting platform                                               |

The windows are enforced by the server, not just reflected in the interface.
Apart from late go-live, a request that arrives outside its window is rejected
with a message naming the window that closed.

Two rules cross the boundaries. A proposer can edit or withdraw a live proposal
until the review period ends, which is later than the submission window. An
admin can withdraw a proposal until voting starts.

## What a cycle configures

Beyond dates, a cycle defines how its proposals behave:

- **Form.** Which proposal form the frontend renders, and which validation rules
  the server applies on submit. Different cycles collect different fields.
- **Deposit options.** The treasury donation amount, and any deposit address and
  amount, both in lovelace, whether proposers can pay the deposit from a wallet,
  and how long after `submissionEndDate` a draft can still go live. See
  [Deposits](#deposits).
- **Comments.** A flag declaring whether the cycle intends to collect comments.
  Clients read it to decide what to show.
- **Sort, filter and search options.** The sort keys, filters and searchable
  fields that the proposal list exposes for this cycle. These are returned with
  the cycle, so a client can build its own listing UI without hardcoding them.
- **Admins.** The stake addresses that hold admin rights on this cycle, and only
  this cycle.
- **Voting and results URLs.** Optional links out to the voting platform and to
  a published results page.

List responses (`GET /api/v0/votes`) omit the cycle's server-side scripts
(`validationScript`, `excludeScript`, `listProjectionScript`) and its `admins`
list. A single-cycle response (`GET /api/v0/votes/{identifier}`) omits only
`validationScript` and still returns `excludeScript`, `listProjectionScript` and
`admins`.

## Deposits

A cycle requires a deposit when its `depositOptions` set a treasury donation, a
payment of at least `depositAmount` lovelace to `depositAddress`, or both. A
proposal on such a cycle goes live only with the hash of a transaction that
makes the whole deposit.

Every response that returns a cycle adds six fields to its `depositOptions`.
They are computed when the cycle is served and are never stored.

| Field                  | Value                                                                                                                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `depositCode`          | The cycle's deposit code, or `null` when the instance has no instance id.                                                                                                               |
| `invalidBefore`        | The slot of `submissionStartDate` on the instance's network.                                                                                                                            |
| `invalidHereafter`     | The slot of `submissionEndDate` on the instance's network.                                                                                                                              |
| `invalidBeforeTime`    | The UTC time at which slot `invalidBefore` begins, as an ISO 8601 UTC string in whole seconds with a `Z` suffix, for example `2026-12-12T13:45:00Z`, or `null` when the slot is `null`. |
| `invalidHereafterTime` | The UTC time at which slot `invalidHereafter` begins, in the same form, or `null` when the slot is `null`.                                                                              |
| `goLiveEndDate`        | The end of late go-live (see below) as an ISO 8601 UTC time, or `null` when the cycle has no `submissionEndDate`.                                                                       |

The deposit code is the lowercase hex of
`blake2b-256(utf8(instanceId) || utf8(voteId))`, where `instanceId` is the
instance's id as a lowercase 36-character UUID and `voteId` is the cycle's `_id`
as the API returns it. Anyone can build a matching transaction from
`depositCode`, `invalidBefore` and `invalidHereafter`. The transaction need not
carry either slot in its own body: what is checked is the slot of the block that
holds it.

When a proposal goes live, the server checks its transaction hash against all of
the following, with the same rules for a hash entered by hand and a hash from a
wallet deposit:

- An input of the transaction belongs to the proposer's stake address.
- The transaction carries at least the treasury donation and pays at least
  `depositAmount` to `depositAddress`, each where the cycle sets it.
- Its metadata under label 674 (CIP-20) holds a `msg` array whose last line is
  exactly the cycle's `depositCode`.
- The slot of the block that holds it is at or above `invalidBefore` and at or
  below `invalidHereafter`.
- It has at least 10 confirmations.

A hash is used by the first proposal that goes live with it, and stays used if
that proposal is later withdrawn. The same hash may sit on several drafts. On an
instance without an instance id, the check answers `503` with the code
`INSTANCE_ID_NOT_SET` and passes no deposit. On an instance whose network is not
`mainnet`, `preprod` or `preview`, it answers `503` with the code
`NETWORK_NOT_SET` and passes no deposit.

A deposit can land in a block up to the slot of `submissionEndDate`, and going
live needs 10 confirmations, so a draft on a cycle that requires a deposit can
still go live after `submissionEndDate` for the cycle's
`depositOptions.lateGoLiveMinutes`, up to and including `goLiveEndDate`. The
field is a whole number of minutes from 0 to 1440, and a cycle without it uses
30; with 0, `goLiveEndDate` equals `submissionEndDate` and there is no late
go-live. This applies only to a draft created on that cycle no later than
`submissionEndDate` whose request keeps it on that cycle, and its deposit passes
the same check. The draft goes live as it was last saved: the request's title,
summary and `metaData` are not applied, apart from
`metaData.treasuryDonationTxHash`, `metaData.treasuryDonationConfirmed` and
`metaData.legalDeclarations`, each of which replaces the saved value when the
request carries one, and the result has to pass the cycle's validation. Saving a
draft, creating a proposal and taking any other draft live are refused after
`submissionEndDate`, so save the draft before the submission window ends.

### Paying from a wallet

When the cycle's `depositOptions.walletPathEnabled` is `true`, the instance has
not turned wallet deposits off, and the instance holds a co-signing key, a
proposer signed in with a stake key can pay the deposit from a CIP-30 wallet.
The routes live under `/api/v0/votes/{voteId}/deposit`:

- `GET` returns the proposer's deposit state for the cycle: the requirement, the
  deposit code and slots, the acknowledgement to accept, the co-signing key
  hash, the proposer's live or last deposit intent, and the proposer's confirmed
  deposits that no proposal has gone live with.
- `POST /intents` builds the deposit transaction from the UTxOs the wallet
  names, after the proposer has accepted the current acknowledgement.
- `POST /intents/{intentId}/witness` takes the wallet's signatures, co-signs and
  submits the transaction.
- `DELETE /intents/{intentId}` cancels a deposit the server has not signed.

The transaction the server builds carries the deposit code as the last line of
its label 674 message, after any `messageLines` the cycle sets. Its validity
starts at `invalidBefore` and ends 1,800 slots after the chain tip, or at
`invalidHereafter` if that is earlier. The ledger accepts a transaction only in
a slot below its validity end, so a block that holds a built transaction is
always inside the cycle's window. Once confirmed, its hash is entered on a draft
like any other deposit hash.

A cycle's `acknowledgement` holds a `version`, a `text` and a `checkboxLabel`.
The server fills `{depositAddress}` and, in ada, `{treasuryDonation}`,
`{depositAmount}` and `{feeCap}` into the text and label before serving them.
`{feeCap}` is the fee of a transaction of the maximum size under the current
protocol parameters, rounded up to two decimals.

## Reading a cycle

`GET /api/v0/votes` lists cycles with pagination, and accepts either a free-text
`search` over the title or an exact `slug`. `GET /api/v0/votes/{identifier}`
accepts either the 24-character id or the slug in the same position.

See the [API overview]({{ '/api/' | relative_url }}) for parameters and
responses.
