# Ekklesia Proposal Module

## Overview

Full-stack Cardano governance proposal platform for collecting proposals and
facilitating public comment and revision. Users authenticate by signing a nonce
challenge with their Cardano wallet (Ed25519/CIP-30 signatures).

**Stack:** Express.js backend, MongoDB (Mongoose), SvelteKit frontend.

## Getting Started

Requires **Node.js 24.5+**.

1. Copy `.env.example` to `.env` and fill in required variables
2. Set `INSTANCE_ID` to a new UUID (for example from `node -e "console.log(crypto.randomUUID())"`). It identifies the instance in every vote's deposit code. Set it once, before the first deposit, and never change it: changing it stops every earlier deposit verifying. While it is unset or not a UUID, a proposal cannot go live on any vote that requires a deposit; the deposit check answers 503 with `INSTANCE_ID_NOT_SET`. Votes that require no deposit are not affected.
3. `npm install`
4. Create the deposit intent indexes in the deployment's database: `node __scripts/admin/ensure-deposit-intent-index.mjs` from the repository root. It reads the database settings from `.env`, overridden by `.env.production` when that file exists. When the one-live-intent index is missing, the server still starts, logs an error naming this script, and keeps the wallet deposit path off until the index exists; it needs no restart after the script has run.
5. `npm start`

### Deposits at go-live

A vote requires a deposit when its `depositOptions` set a treasury donation, a payment of `depositAmount` to `depositAddress`, or both. A proposal on such a vote goes live only with the hash of one transaction that pays each amount the vote sets, has at least 10 confirmations, carries the vote's deposit code as the last line of its label 674 message, and sits in a block whose slot is at or above `invalidBefore` and at or below `invalidHereafter`. The vote API serves the deposit code, the two slots and the UTC time at which each slot begins (`invalidBeforeTime` and `invalidHereafterTime`) in `depositOptions`. The same check applies to a pasted hash and to a hash from a wallet deposit. It needs `NETWORK_NAME` to be `mainnet`, `preprod` or `preview` and to agree with `NETWORK_ID`; otherwise it answers 503 with `NETWORK_NOT_SET`.

After `submissionEndDate`, a draft on a vote that requires a deposit can still go live for the vote's `depositOptions.lateGoLiveMinutes` (30 minutes by default, 0 for none), up to and including the time the vote API serves as `depositOptions.goLiveEndDate`, so that a deposit made near the end of the window can reach its 10 confirmations. This applies only to a draft created on that vote no later than `submissionEndDate` whose request keeps it on that vote, and its deposit passes the same check. The draft goes live as it was last saved: the request's title, summary and `metaData` are not applied, apart from `metaData.treasuryDonationTxHash`, `metaData.treasuryDonationConfirmed` and `metaData.legalDeclarations`, each of which replaces the saved value when the request carries one, and the result has to pass the vote's validation. Saving a draft, creating a proposal and taking any other draft live are refused after `submissionEndDate`, so a proposer has to save a draft before the submission window ends.

### Wallet deposits (optional)

A vote whose `depositOptions.walletPathEnabled` is `true` lets a proposer pay its deposit from a CIP-30 wallet. The backend builds the transaction, checks the wallet's signatures, co-signs and submits it. To offer it:

1. Generate a co-signing key with `cardano-cli address key-gen`, keep the signing key file with mode 600, and set `DEPOSIT_COSIGNER_KEY_FILE` to its path. Use one key per instance and network, only for co-signing deposits: it never appears in an address and never holds funds.
2. Make sure the deposit intent indexes exist (Getting Started, step 4).
3. To replace the key, move the old path to `DEPOSIT_COSIGNER_RETIRED_KEY_FILES` and set the new one. The server logs at start how many live intents each retired key still has; remove a retired key once it has none.

`DEPOSIT_WALLET_PATH_DISABLED=true` turns the wallet path off for every vote without a release. Proposers can always enter the hash of a deposit transaction made another way.

### Frontend

The SvelteKit frontend lives in `__frontend/` and installs and runs separately:

```bash
cd __frontend
npm install
npm run dev
```

It builds to `../public`, which the Express backend serves in production, so
run `npm run build` there before `npm start` will serve current frontend
assets. See [`__frontend/README.md`](__frontend/README.md) for its structure,
scripts, and environment variables.

### Vote setup (database)

Create or update vote documents in MongoDB. Requires a working MongoDB connection (`MONGODB_*` in `.env` or `.env.development`).

Fill `ADMINS` in each setup script with Bech32 stake addresses before running. Seed countries and regions first so form dropdowns work:

```bash
node __scripts/seedCountries.js
node __scripts/seedRegions.js
node __scripts/setup-budget2026.js
node __scripts/setup-cc-vote2026.js
```

- **Budget 2026** (`slug: cardano-budget-2026`): official 2026 UTC windows, `budget2026` validation scripts, 1000 ADA treasury donation in lovelace. On first run, pillars load from `__scripts/categories.csv`. Re-running updates dates and settings but keeps existing pillar ids.
- **CC Vote 2026** (`slug: cc-vote-2026`): fixed UTC phase windows and `cc-vote2026` validation scripts.

See [System Architecture](docs/system-architecture.md) for a full overview of
components and deployment.

## Testing and checks

```bash
npm test            # runs test:guards, test:mailer, test:helper, and test:deposit
npm run lint
npm run format:check
```

The deposit tests in `deposit/tests/` need a MongoDB they can create and drop databases in, named by `TEST_MONGODB_URI` (for example `mongodb://127.0.0.1:27017`); without it they are skipped. CI runs them against a `mongo:7` service.

The frontend has no automated test suite. From `__frontend/`:

```bash
npm run check        # svelte-kit sync + svelte-check, type checking only
npm run lint
npm run format:check
```

## Documentation

Public API documentation is published from `docs-site/` to
<https://proposals.docs.ekklesia.vote>. Update `docs-site/api/openapi.yaml` in
the same pull request as any change to `routes/`.

The documents below are internal references for working on the module itself.
Update the relevant document below when a change affects an API contract,
schema, auth flow, or route.

| Document                                               | Description                                                                              |
|--------------------------------------------------------|------------------------------------------------------------------------------------------|
| [System Architecture](docs/system-architecture.md)     | Components, data flows, role-based access control, and infrastructure                    |
| [API Specification](docs/api-specification.md)         | All public, authenticated, and admin API endpoints with request/response formats         |
| [Login Flow](docs/login-flow.md)                       | Wallet-based authentication flow (nonce challenge, signature verification, JWT issuance) |
| [User Flows](docs/user-flows.md)                       | User journeys for public viewers, proposers, DReps, and admins                           |
| [Proposal Flow](docs/proposal-flow.md)                 | Proposal lifecycle state machine (draft, live, withdrawn, archived)                      |
| [Proposal Schema](docs/proposal-schema-description.md) | Complete field reference for proposals including validation rules and enums              |
| [Vote Schema](docs/vote-schema-description.md)         | Vote (funding cycle) schema with submission, feedback, and review date windows           |
| [Comment Schema](docs/comment-schema-description.md)   | Comment and reply schema including likes and withdrawal details                          |
| [User Schema](docs/user-schema-description.md)         | User schema with Bech32 address keys and runtime role derivation                         |
| [Notifications](docs/notification-system-implementation.md) | Email notifications, preferences API, cron milestones, and mail transport           |
| [Proposal List Projection](docs/proposal-list-projection-contract.md) | Vote-specific `GET /proposals` list field contract                         |
| [Releasing](docs/releasing.md) | Release flow: the `chore: release` pull request, the maintainer's signed tag, and the checks `publish.yml` runs on it |

