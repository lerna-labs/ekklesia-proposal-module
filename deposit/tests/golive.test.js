import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

import { depositCode, resetProviders } from "@lerna-labs/ekklesia-helpers/cardano";
import mongoose from "mongoose";

import {
  SKIP_DB,
  connectTestDb,
  createVote,
  dropTestDb,
  freshTxHash,
  newWallet,
  sessionCookie,
  startApp,
  windowSlots,
} from "./harness.js";
import { Proposal } from "../../schema/Proposal.js";
import { Vote } from "../../schema/Vote.js";

const API_URL = "https://koios.deposit-tests.invalid/api/v1";

/** The two kinds of deposit a vote can require on its own, as vote settings. */
const DEPOSIT_KINDS = {
  "donation-only": () => ({}),
  "address-only": () => ({
    treasuryDonation: 0,
    depositAddress: newWallet().address,
    depositAmount: 500_000_000,
  }),
};

/** A live budget2026 proposal body for `vote` that passes the vote's validation script. */
function liveBody(vote, hash) {
  return {
    voteId: String(vote._id),
    status: "live",
    title: "Go-live test proposal",
    summary: "A proposal for the go-live tests",
    metaData: {
      estimatedDuration: 6,
      strategyFramework: {
        pillars: ["0123456789abcdef01234567"],
        pillarRationale: "Rationale",
        kpiAlignment: "Alignment",
      },
      proposalDetails: {
        conversionRate: 0.5,
        workPackages: [
          {
            name: "Package",
            summary: "Package summary",
            initiativeType: "Maintenance",
            proposalType: "Non-technical",
            coreObjectives: ["Objective"],
            expectedValue: "Value",
            metric: "Metric",
            noMilestonesBreakdown: true,
            milestoneAlternative: "Monthly reports",
            budgetBreakdown: [
              {
                costCategory: "Resources (Labor)",
                name: "Item",
                description: "Item description",
                quantity: 1,
                unitPrice: 1000,
              },
            ],
          },
        ],
      },
      proposerDetails: { name: "Proposer", email: "proposer@example.com" },
      treasuryRepayment: "No",
      priorFunding: "None",
      totalBudget: 1000,
      treasuryDonationTxHash: hash,
      treasuryDonationConfirmed: true,
      independentAudits: "None",
      administrator: "Other",
      otherAdministrator: "Administrator details",
      contractingParty: { legalEntityType: "individual" },
      legalDeclarations: {
        authorizationEntity: true,
        authorizationAttestation: true,
        submitterName: "Submitter",
        submitterRole: "Lead",
        submitterEmail: "submitter@example.com",
      },
    },
  };
}

/** The first error a response gives for `metaData.treasuryDonationTxHash`, if any. */
function hashFieldError(body) {
  return body?.errors?.properties?.metaData?.properties?.treasuryDonationTxHash?.errors?.[0];
}

describe("go-live deposit check", { skip: SKIP_DB }, () => {
  let validate;
  let checkGoLive;
  let sendFailure;
  let lateBody;
  let app;
  const originalFetch = globalThis.fetch;
  /** Transactions the stubbed provider knows, by hash. */
  let txs;

  before(async () => {
    process.env.API_URL = API_URL;
    process.env.API_TOKEN = "deposit-tests";
    delete process.env.BLOCKFROST_URL;
    delete process.env.BLOCKFROST_PROJECT_ID;
    resetProviders();
    await connectTestDb("golive");
    const mod = await import("../../routes/api/v0/proposals.js");
    validate = mod.validateProposalTreasuryTxHash;
    checkGoLive = mod.checkGoLiveDeposit;
    sendFailure = mod.sendTreasuryValidationFailure;
    lateBody = mod.lateGoLiveBody;
    app = await startApp();
  });
  after(async () => {
    globalThis.fetch = originalFetch;
    resetProviders();
    await app?.close();
    await dropTestDb();
  });
  beforeEach(() => {
    process.env.INSTANCE_ID = "6f1c2b9a-3d4e-4f50-8a1b-2c3d4e5f6a7b";
    txs = new Map();
    globalThis.fetch = async (url, init) => {
      const href = String(url);
      if (!href.startsWith(API_URL)) return originalFetch(url, init);
      const path = href.slice(API_URL.length);
      const [hash] = JSON.parse(init.body)._tx_hashes;
      const tx = txs.get(hash);
      if (tx === "down") return new Response("upstream down", { status: 502 });
      const json = (value) =>
        new Response(JSON.stringify(value), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      if (path === "/tx_info") return json(tx ? [tx.info] : []);
      if (path === "/tx_metadata")
        return json(tx ? [{ tx_hash: hash, metadata: tx.metadata }] : []);
      if (path === "/tx_status") {
        return json([{ tx_hash: hash, num_confirmations: tx ? tx.confirmations : null }]);
      }
      return new Response("not stubbed", { status: 404 });
    };
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /** A transaction from `wallet` that meets every part of `vote`'s deposit, with overrides. */
  function addTx(vote, wallet, overrides = {}) {
    const { invalidBefore } = windowSlots(vote);
    const code = depositCode(process.env.INSTANCE_ID, String(vote._id));
    const hash = freshTxHash();
    const outputs = [];
    if (vote.depositOptions.depositAddress) {
      outputs.push({
        payment_addr: { bech32: vote.depositOptions.depositAddress },
        value: String(overrides.paid ?? vote.depositOptions.depositAmount),
      });
    }
    txs.set(hash, {
      info: {
        tx_hash: hash,
        absolute_slot: overrides.slot ?? invalidBefore + 1000,
        treasury_donation: String(overrides.donation ?? vote.depositOptions.treasuryDonation),
        inputs: [{ stake_addr: wallet.stakeAddress }],
        outputs,
      },
      metadata: overrides.metadata ?? { 674: { msg: ["Deposit", code] } },
      confirmations: overrides.confirmations ?? 10,
    });
    return hash;
  }

  test("admits a transaction that meets every part of the deposit", async () => {
    const payee = newWallet();
    const vote = await createVote({
      depositAddress: payee.address,
      depositAmount: 500_000_000,
    });
    const wallet = newWallet();
    const hash = addTx(vote, wallet);
    const result = await validate(hash.toUpperCase(), wallet.stakeAddress, vote);
    assert.deepEqual(result, { ok: true, normalizedHash: hash });
  });

  test("refuses below 10 confirmations", async () => {
    const vote = await createVote();
    const wallet = newWallet();
    const hash = addTx(vote, wallet, { confirmations: 9 });
    const result = await validate(hash, wallet.stakeAddress, vote);
    assert.equal(result.ok, false);
    assert.equal(result.code, "TOO_FEW_CONFIRMATIONS");
  });

  test("checks each configured part of the deposit", async () => {
    const payee = newWallet();
    const wallet = newWallet();
    const donationOnly = await createVote();
    const addressAndAmount = await createVote({
      treasuryDonation: 0,
      depositAddress: payee.address,
      depositAmount: 500_000_000,
    });
    assert.equal(
      (await validate(addTx(donationOnly, wallet), wallet.stakeAddress, donationOnly)).ok,
      true,
    );
    const lowDonation = await validate(
      addTx(donationOnly, wallet, { donation: 999_999_999 }),
      wallet.stakeAddress,
      donationOnly,
    );
    assert.equal(lowDonation.ok, false);
    assert.match(lowDonation.error, /Treasury donation/);

    assert.equal(
      (await validate(addTx(addressAndAmount, wallet), wallet.stakeAddress, addressAndAmount)).ok,
      true,
    );
    const lowAmount = await validate(
      addTx(addressAndAmount, wallet, { paid: 499_999_999 }),
      wallet.stakeAddress,
      addressAndAmount,
    );
    assert.equal(lowAmount.ok, false);
    assert.match(lowAmount.error, /Deposit of/);

    const elsewhere = {
      ...addressAndAmount,
      depositOptions: { ...addressAndAmount.depositOptions },
    };
    const hash = addTx(addressAndAmount, wallet);
    txs.get(hash).info.outputs[0].payment_addr.bech32 = newWallet().address;
    const wrongAddress = await validate(hash, wallet.stakeAddress, elsewhere);
    assert.equal(wrongAddress.ok, false);
    assert.match(wrongAddress.error, /Deposit of 0 lovelace/);
  });

  test("one hash must satisfy both parts when the vote requires both", async () => {
    const payee = newWallet();
    const wallet = newWallet();
    const vote = await createVote({ depositAddress: payee.address, depositAmount: 500_000_000 });
    const noPayment = addTx(vote, wallet);
    txs.get(noPayment).info.outputs = [];
    assert.equal((await validate(noPayment, wallet.stakeAddress, vote)).ok, false);
    const noDonation = addTx(vote, wallet, { donation: 0 });
    assert.equal((await validate(noDonation, wallet.stakeAddress, vote)).ok, false);
  });

  test("requires the deposit code as the last message line", async () => {
    const vote = await createVote();
    const wallet = newWallet();
    const code = depositCode(process.env.INSTANCE_ID, String(vote._id));
    const last = addTx(vote, wallet, { metadata: { 674: { msg: ["one", code] } } });
    const earlier = addTx(vote, wallet, { metadata: { 674: { msg: [code, "after"] } } });
    const absent = addTx(vote, wallet, { metadata: { 1: "other" } });
    assert.equal((await validate(last, wallet.stakeAddress, vote)).ok, true);
    for (const hash of [earlier, absent]) {
      const result = await validate(hash, wallet.stakeAddress, vote);
      assert.equal(result.ok, false);
      assert.equal(result.code, "DEPOSIT_CODE_MISMATCH");
    }
  });

  test("requires the block's slot inside the vote's window, both ends included", async () => {
    const vote = await createVote();
    const wallet = newWallet();
    const { invalidBefore, invalidHereafter } = windowSlots(vote);
    const cases = [
      [invalidBefore - 1, "TOO_EARLY"],
      [invalidBefore, null],
      [invalidHereafter, null],
      [invalidHereafter + 1, "TOO_LATE"],
    ];
    for (const [slot, code] of cases) {
      const result = await validate(addTx(vote, wallet, { slot }), wallet.stakeAddress, vote);
      if (code) assert.equal(result.code, code, `slot ${slot}`);
      else assert.equal(result.ok, true, `slot ${slot}: ${result.error}`);
    }
  });

  test("one hash on two drafts: the first to go live is admitted and the second refused", async () => {
    const vote = await createVote();
    const wallet = newWallet();
    const hash = addTx(vote, wallet);
    const draft = (title) =>
      Proposal.collection.insertOne({
        proposerId: wallet.stakeAddress,
        voteId: vote._id,
        title,
        status: "draft",
        metaData: { treasuryDonationTxHash: hash },
      });
    const a = await draft("a");
    const b = await draft("b");
    const first = await validate(hash, wallet.stakeAddress, vote, {
      excludeProposalIds: [a.insertedId],
    });
    assert.equal(first.ok, true);
    await Proposal.collection.updateOne({ _id: a.insertedId }, { $set: { status: "live" } });
    const second = await validate(hash, wallet.stakeAddress, vote, {
      excludeProposalIds: [b.insertedId],
    });
    assert.equal(second.ok, false);
    assert.equal(second.code, "DEPOSIT_HASH_USED");
  });

  test("a hash whose proposal went live and was withdrawn stays used", async () => {
    const vote = await createVote();
    const wallet = newWallet();
    const hash = addTx(vote, wallet);
    for (const status of ["withdrawnByProposer", "withdrawnByAdmin"]) {
      const withdrawn = await Proposal.collection.insertOne({
        proposerId: wallet.stakeAddress,
        voteId: vote._id,
        title: status,
        status,
        metaData: { treasuryDonationTxHash: hash },
      });
      const result = await validate(hash, wallet.stakeAddress, vote);
      assert.equal(result.code, "DEPOSIT_HASH_USED", status);
      await Proposal.collection.deleteOne({ _id: withdrawn.insertedId });
    }
  });

  test("refuses as unavailable without the instance id, and never passes", async () => {
    const vote = await createVote();
    const wallet = newWallet();
    const hash = addTx(vote, wallet);
    for (const value of [undefined, "not-a-uuid"]) {
      if (value === undefined) delete process.env.INSTANCE_ID;
      else process.env.INSTANCE_ID = value;
      const result = await validate(hash, wallet.stakeAddress, vote);
      assert.equal(result.ok, false);
      assert.equal(result.unavailable, true);
      assert.equal(result.code, "INSTANCE_ID_NOT_SET");
      const res = fakeResponse();
      sendFailure(res, result);
      assert.equal(res.statusCode, 503);
      assert.equal(res.body.code, "INSTANCE_ID_NOT_SET");
    }
  });

  test("refuses as unavailable without a network that deposits support, and never passes", async () => {
    const vote = await createVote();
    const wallet = newWallet();
    const hash = addTx(vote, wallet);
    process.env.NETWORK_NAME = "sanchonet";
    try {
      const result = await validate(hash, wallet.stakeAddress, vote);
      assert.equal(result.ok, false);
      assert.equal(result.code, "NETWORK_NOT_SET");
      const res = fakeResponse();
      sendFailure(res, result);
      assert.equal(res.statusCode, 503);
      assert.equal(res.body.code, "NETWORK_NOT_SET");
      assert.match(res.body.message, /not yet set up to check payments/);
    } finally {
      process.env.NETWORK_NAME = "preprod";
    }
  });

  test("a provider failure answers 503 with the provider code", async () => {
    const vote = await createVote();
    const wallet = newWallet();
    const hash = freshTxHash();
    txs.set(hash, "down");
    const result = await validate(hash, wallet.stakeAddress, vote);
    assert.equal(result.unavailable, true);
    const res = fakeResponse();
    sendFailure(res, result);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, "PROVIDER_UNAVAILABLE");
  });

  test("a genuine failure answers 400 with its code and the field's error", async () => {
    const vote = await createVote();
    const wallet = newWallet();
    const result = await validate(
      addTx(vote, wallet, { confirmations: 2 }),
      wallet.stakeAddress,
      vote,
    );
    const res = fakeResponse();
    sendFailure(res, result);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, "TOO_FEW_CONFIRMATIONS");
    assert.ok(res.body.errors.properties.metaData.properties.treasuryDonationTxHash.errors[0]);
  });

  test("the go-live check requires a hash for either kind of deposit", async () => {
    for (const [kind, settings] of Object.entries(DEPOSIT_KINDS)) {
      const vote = await createVote(settings());
      const wallet = newWallet();
      for (const metaData of [{}, { treasuryDonationTxHash: "  " }]) {
        const result = await checkGoLive(vote, metaData, wallet.stakeAddress);
        assert.equal(result.ok, false, kind);
        assert.equal(result.code, "DEPOSIT_HASH_REQUIRED", kind);
        const res = fakeResponse();
        sendFailure(res, result);
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.code, "DEPOSIT_HASH_REQUIRED");
        assert.equal(res.body.message, "Validation failed");
        assert.equal(
          hashFieldError(res.body),
          "This vote requires a treasury donation or payment. Enter the transaction hash of your payment to submit the proposal.",
        );
      }
      const hash = addTx(vote, wallet);
      assert.deepEqual(
        await checkGoLive(vote, { treasuryDonationTxHash: hash }, wallet.stakeAddress),
        { ok: true, normalizedHash: hash },
        kind,
      );
    }
  });

  test("the go-live check passes a vote that requires no deposit without a hash", async () => {
    const vote = await createVote({ treasuryDonation: 0, walletPathEnabled: false });
    assert.deepEqual(await checkGoLive(vote, {}, newWallet().stakeAddress), {
      ok: true,
      normalizedHash: null,
    });
  });

  for (const [kind, settings] of Object.entries(DEPOSIT_KINDS)) {
    test(`creating a live proposal needs a verified deposit (${kind} vote)`, async () => {
      const vote = await createVote(settings());
      const wallet = newWallet();
      const cookie = await sessionCookie(wallet.stakeAddress);
      const post = (hash) =>
        app.request("POST", "/api/v0/proposals", { cookie, body: liveBody(vote, hash) });

      const missing = await post("");
      assert.equal(missing.status, 400, missing.text);
      assert.ok(hashFieldError(missing.body));
      const unconfirmed = await post(addTx(vote, wallet, { confirmations: 9 }));
      assert.equal(unconfirmed.status, 400, unconfirmed.text);
      assert.equal(unconfirmed.body.code, "TOO_FEW_CONFIRMATIONS");
      assert.equal(await Proposal.countDocuments({ voteId: vote._id }), 0);

      const hash = addTx(vote, wallet);
      const created = await post(hash.toUpperCase());
      assert.equal(created.status, 201, created.text);
      assert.equal(created.body.status, "live");
      assert.equal(created.body.metaData.treasuryDonationTxHash, hash);

      const again = await post(hash);
      assert.equal(again.status, 400, again.text);
      assert.equal(again.body.code, "DEPOSIT_HASH_USED");
    });

    test(`updating a draft to live needs a verified deposit (${kind} vote)`, async () => {
      const vote = await createVote(settings());
      const wallet = newWallet();
      const cookie = await sessionCookie(wallet.stakeAddress);
      const draft = async () => {
        const res = await app.request("POST", "/api/v0/proposals", {
          cookie,
          body: { voteId: String(vote._id), status: "draft", title: "Draft" },
        });
        assert.equal(res.status, 201, res.text);
        return res.body._id;
      };
      const put = (id, hash) =>
        app.request("PUT", `/api/v0/proposals/${id}`, { cookie, body: liveBody(vote, hash) });

      const id = await draft();
      const missing = await put(id, "");
      assert.equal(missing.status, 400, missing.text);
      assert.ok(hashFieldError(missing.body));
      const unconfirmed = await put(id, addTx(vote, wallet, { confirmations: 9 }));
      assert.equal(unconfirmed.status, 400, unconfirmed.text);
      assert.equal(unconfirmed.body.code, "TOO_FEW_CONFIRMATIONS");
      assert.equal((await Proposal.findById(id).lean()).status, "draft");

      const hash = addTx(vote, wallet);
      const updated = await put(id, hash.toUpperCase());
      assert.equal(updated.status, 200, updated.text);
      assert.equal(updated.body.status, "live");
      assert.equal(updated.body.metaData.treasuryDonationTxHash, hash);

      const other = await draft();
      const again = await put(other, hash);
      assert.equal(again.status, 400, again.text);
      assert.equal(again.body.code, "DEPOSIT_HASH_USED");
      assert.equal((await Proposal.findById(other).lean()).status, "draft");
    });
  }

  describe("after the submission window ends", () => {
    const ENDED = "The submission period for this vote has ended (submissionEndDate).";

    const MINUTE = 60_000;

    /**
     * A vote whose submission window ends at `end`. Without `settings.lateGoLiveMinutes` the vote
     * is stored without the field.
     */
    async function voteEndingAt(end, settings = {}) {
      const start = new Date(end.getTime() - 10 * 86_400_000);
      const vote = await createVote(settings, {
        fields: {
          submissionStartDate: start,
          submissionEndDate: end,
          feedbackStartDate: start,
          feedbackEndDate: end,
        },
      });
      if (!("lateGoLiveMinutes" in settings)) {
        await Vote.collection.updateOne(
          { _id: vote._id },
          { $unset: { "depositOptions.lateGoLiveMinutes": "" } },
        );
        delete vote.depositOptions.lateGoLiveMinutes;
      }
      return vote;
    }

    /** A whole second just past the current time, as the end of a test vote's window. */
    const nextSecond = () => new Date(Math.ceil(Date.now() / 1000) * 1000);

    /**
     * Saves a draft with every field a live budget2026 proposal needs, `hash` if given, and
     * `metaData` fields in place of liveBody's.
     */
    async function saveDraft(vote, cookie, hash = "", metaData = {}) {
      const body = { ...liveBody(vote, hash), status: "draft" };
      body.metaData = { ...body.metaData, ...metaData };
      const res = await app.request("POST", "/api/v0/proposals", { cookie, body });
      assert.equal(res.status, 201, res.text);
      return res.body._id;
    }

    const goLive = (id, vote, hash, cookie) =>
      app.request("PUT", `/api/v0/proposals/${id}`, { cookie, body: liveBody(vote, hash) });

    test("a stored draft goes live until the late go-live period ends, and not after", async (t) => {
      const end = nextSecond();
      const vote = await voteEndingAt(end);
      const wallet = newWallet();
      t.mock.timers.enable({ apis: ["Date"], now: end.getTime() - 60_000 });
      const cookie = await sessionCookie(wallet.stakeAddress);
      const first = await saveDraft(vote, cookie);
      const second = await saveDraft(vote, cookie);

      t.mock.timers.setTime(end.getTime() + 30 * MINUTE);
      const atEnd = await goLive(first, vote, addTx(vote, wallet), cookie);
      assert.equal(atEnd.status, 200, atEnd.text);
      assert.equal(atEnd.body.status, "live");

      t.mock.timers.setTime(end.getTime() + 30 * MINUTE + 1);
      const past = await goLive(second, vote, addTx(vote, wallet), cookie);
      assert.equal(past.status, 400, past.text);
      assert.equal(past.body.message, ENDED);
      assert.equal((await Proposal.findById(second).lean()).status, "draft");
    });

    test("a vote with lateGoLiveMinutes 0 refuses a draft one millisecond after the window", async (t) => {
      const end = nextSecond();
      const vote = await voteEndingAt(end, { lateGoLiveMinutes: 0 });
      const wallet = newWallet();
      t.mock.timers.enable({ apis: ["Date"], now: end.getTime() - 60_000 });
      const cookie = await sessionCookie(wallet.stakeAddress);
      const id = await saveDraft(vote, cookie);

      t.mock.timers.setTime(end.getTime() + 1);
      const res = await goLive(id, vote, addTx(vote, wallet), cookie);
      assert.equal(res.status, 400, res.text);
      assert.equal(res.body.message, ENDED);
      assert.equal((await Proposal.findById(id).lean()).status, "draft");
    });

    test("a vote with lateGoLiveMinutes 60 takes a draft live up to and including 60 minutes after", async (t) => {
      const end = nextSecond();
      const vote = await voteEndingAt(end, { lateGoLiveMinutes: 60 });
      const wallet = newWallet();
      t.mock.timers.enable({ apis: ["Date"], now: end.getTime() - 60_000 });
      const cookie = await sessionCookie(wallet.stakeAddress);
      const first = await saveDraft(vote, cookie);
      const second = await saveDraft(vote, cookie);

      t.mock.timers.setTime(end.getTime() + 60 * MINUTE);
      // A session lasts an hour, so sign in again after the clock moves.
      const later = await sessionCookie(wallet.stakeAddress);
      const atEnd = await goLive(first, vote, addTx(vote, wallet), later);
      assert.equal(atEnd.status, 200, atEnd.text);
      assert.equal(atEnd.body.status, "live");

      t.mock.timers.setTime(end.getTime() + 60 * MINUTE + 1);
      const past = await goLive(second, vote, addTx(vote, wallet), later);
      assert.equal(past.status, 400, past.text);
      assert.equal(past.body.message, ENDED);
      assert.equal((await Proposal.findById(second).lean()).status, "draft");
    });

    /** liveBody with a changed title, summary and proposer name. */
    function editedBody(vote, hash) {
      const body = liveBody(vote, hash);
      body.title = "Edited title";
      body.summary = "Edited summary";
      body.metaData.proposerDetails = { ...body.metaData.proposerDetails, name: "Edited name" };
      return body;
    }

    test("a late go-live keeps the stored title, summary and metaData, not the request's", async (t) => {
      const end = nextSecond();
      const vote = await voteEndingAt(end);
      const wallet = newWallet();
      t.mock.timers.enable({ apis: ["Date"], now: end.getTime() - 60_000 });
      const cookie = await sessionCookie(wallet.stakeAddress);
      const id = await saveDraft(vote, cookie);

      t.mock.timers.setTime(end.getTime() + MINUTE);
      const hash = addTx(vote, wallet);
      const res = await app.request("PUT", `/api/v0/proposals/${id}`, {
        cookie,
        body: editedBody(vote, hash),
      });
      assert.equal(res.status, 200, res.text);
      const stored = await Proposal.findById(id).lean();
      for (const proposal of [res.body, stored]) {
        assert.equal(proposal.status, "live");
        assert.equal(proposal.title, "Go-live test proposal");
        assert.equal(proposal.summary, "A proposal for the go-live tests");
        assert.equal(proposal.metaData.proposerDetails.name, "Proposer");
        assert.equal(proposal.metaData.treasuryDonationTxHash, hash);
      }
    });

    test("one millisecond before the window ends, an edited request goes live with its own text", async (t) => {
      const end = nextSecond();
      const vote = await voteEndingAt(end);
      const wallet = newWallet();
      t.mock.timers.enable({ apis: ["Date"], now: end.getTime() - 60_000 });
      const cookie = await sessionCookie(wallet.stakeAddress);
      const id = await saveDraft(vote, cookie);

      t.mock.timers.setTime(end.getTime() - 1);
      const res = await app.request("PUT", `/api/v0/proposals/${id}`, {
        cookie,
        body: editedBody(vote, addTx(vote, wallet)),
      });
      assert.equal(res.status, 200, res.text);
      const stored = await Proposal.findById(id).lean();
      for (const proposal of [res.body, stored]) {
        assert.equal(proposal.title, "Edited title");
        assert.equal(proposal.summary, "Edited summary");
        assert.equal(proposal.metaData.proposerDetails.name, "Edited name");
      }
    });

    test("a late go-live checks and stores the request's hash when the draft has none", async (t) => {
      const end = nextSecond();
      const vote = await voteEndingAt(end);
      const wallet = newWallet();
      t.mock.timers.enable({ apis: ["Date"], now: end.getTime() - 60_000 });
      const cookie = await sessionCookie(wallet.stakeAddress);
      const id = await saveDraft(vote, cookie);

      t.mock.timers.setTime(end.getTime() + MINUTE);
      const unconfirmed = await goLive(id, vote, addTx(vote, wallet, { confirmations: 9 }), cookie);
      assert.equal(unconfirmed.status, 400, unconfirmed.text);
      assert.equal(unconfirmed.body.code, "TOO_FEW_CONFIRMATIONS");

      const hash = addTx(vote, wallet);
      const res = await goLive(id, vote, hash, cookie);
      assert.equal(res.status, 200, res.text);
      assert.equal((await Proposal.findById(id).lean()).metaData.treasuryDonationTxHash, hash);
    });

    test("a late go-live checks and stores the request's hash in place of the draft's", async (t) => {
      const end = nextSecond();
      const vote = await voteEndingAt(end);
      const wallet = newWallet();
      t.mock.timers.enable({ apis: ["Date"], now: end.getTime() - 60_000 });
      const cookie = await sessionCookie(wallet.stakeAddress);
      const id = await saveDraft(vote, cookie, addTx(vote, wallet, { confirmations: 9 }));

      t.mock.timers.setTime(end.getTime() + MINUTE);
      const hash = addTx(vote, wallet);
      const res = await goLive(id, vote, hash, cookie);
      assert.equal(res.status, 200, res.text);
      assert.equal((await Proposal.findById(id).lean()).metaData.treasuryDonationTxHash, hash);
    });

    test("the late go-live body keeps each stored field the request has no value for", () => {
      const stored = {
        treasuryDonationTxHash: "a".repeat(64),
        treasuryDonationConfirmed: false,
        legalDeclarations: { submitterName: "" },
        totalBudget: 1000,
      };
      const draft = new Proposal({
        voteId: new mongoose.Types.ObjectId(),
        proposerId: "stake_test",
        status: "draft",
        title: "Stored title",
        summary: "Stored summary",
        metaData: stored,
      });
      const voteId = String(draft.voteId);
      const empty = { treasuryDonationTxHash: " ", treasuryDonationConfirmed: null };
      for (const requestMetaData of [empty, {}, undefined]) {
        assert.deepEqual(lateBody(draft, voteId, requestMetaData), {
          voteId,
          status: "live",
          title: "Stored title",
          summary: "Stored summary",
          metaData: stored,
        });
      }
      const declarations = { submitterName: "Submitter", authorizationEntity: true };
      const replaced = lateBody(draft, voteId, {
        treasuryDonationTxHash: "b".repeat(64),
        treasuryDonationConfirmed: true,
        legalDeclarations: declarations,
        totalBudget: 5,
      });
      assert.deepEqual(replaced.metaData, {
        treasuryDonationTxHash: "b".repeat(64),
        treasuryDonationConfirmed: true,
        legalDeclarations: declarations,
        totalBudget: 1000,
      });
    });

    /** The confirmations a draft saved before publication carries. */
    const UNCONFIRMED = {
      treasuryDonationConfirmed: false,
      legalDeclarations: {
        submitterName: "",
        submitterEmail: "",
        submitterRole: "",
        authorizationEntity: false,
        authorizationAttestation: false,
      },
    };

    test("a late go-live takes the confirmations from the request, and the rest from the draft", async (t) => {
      const end = nextSecond();
      const vote = await voteEndingAt(end);
      const wallet = newWallet();
      t.mock.timers.enable({ apis: ["Date"], now: end.getTime() - 60_000 });
      const cookie = await sessionCookie(wallet.stakeAddress);
      const id = await saveDraft(vote, cookie, "", UNCONFIRMED);

      t.mock.timers.setTime(end.getTime() + MINUTE);
      const body = editedBody(vote, addTx(vote, wallet));
      const res = await app.request("PUT", `/api/v0/proposals/${id}`, { cookie, body });
      assert.equal(res.status, 200, res.text);
      const stored = await Proposal.findById(id).lean();
      assert.equal(stored.status, "live");
      assert.equal(stored.metaData.treasuryDonationConfirmed, true);
      assert.deepEqual(stored.metaData.legalDeclarations, body.metaData.legalDeclarations);
      assert.equal(stored.title, "Go-live test proposal");
      assert.equal(stored.summary, "A proposal for the go-live tests");
      assert.equal(stored.metaData.proposerDetails.name, "Proposer");
    });

    test("a late go-live without the confirmations is refused and the draft is unchanged", async (t) => {
      const end = nextSecond();
      const vote = await voteEndingAt(end);
      const wallet = newWallet();
      t.mock.timers.enable({ apis: ["Date"], now: end.getTime() - 60_000 });
      const cookie = await sessionCookie(wallet.stakeAddress);
      const id = await saveDraft(vote, cookie, "", UNCONFIRMED);
      const before = await Proposal.findById(id).lean();

      t.mock.timers.setTime(end.getTime() + MINUTE);
      const body = liveBody(vote, addTx(vote, wallet));
      delete body.metaData.treasuryDonationConfirmed;
      delete body.metaData.legalDeclarations;
      const res = await app.request("PUT", `/api/v0/proposals/${id}`, { cookie, body });
      assert.equal(res.status, 400, res.text);
      assert.equal(res.body.message, "Validation failed");
      const fields = res.body.errors?.properties?.metaData?.properties ?? {};
      assert.ok(fields.treasuryDonationConfirmed, res.text);
      assert.ok(fields.legalDeclarations, res.text);
      assert.deepEqual(await Proposal.findById(id).lean(), before);
    });

    test("just after the window ends, a deposit in the block at invalidHereafter goes live", async (t) => {
      const end = nextSecond();
      const vote = await voteEndingAt(end);
      const wallet = newWallet();
      t.mock.timers.enable({ apis: ["Date"], now: end.getTime() - 60_000 });
      const cookie = await sessionCookie(wallet.stakeAddress);
      const id = await saveDraft(vote, cookie);

      t.mock.timers.setTime(end.getTime() + 1000);
      const { invalidHereafter } = windowSlots(vote);
      const hash = addTx(vote, wallet, { slot: invalidHereafter });
      const res = await goLive(id, vote, hash, cookie);
      assert.equal(res.status, 200, res.text);
      assert.equal(res.body.metaData.treasuryDonationTxHash, hash);
    });

    test("in the late go-live period the deposit check applies as on any go-live", async (t) => {
      const end = nextSecond();
      const vote = await voteEndingAt(end);
      const wallet = newWallet();
      t.mock.timers.enable({ apis: ["Date"], now: end.getTime() - 60_000 });
      const cookie = await sessionCookie(wallet.stakeAddress);
      const id = await saveDraft(vote, cookie);

      t.mock.timers.setTime(end.getTime() + 60_000);
      const { invalidHereafter } = windowSlots(vote);
      const late = await goLive(
        id,
        vote,
        addTx(vote, wallet, { slot: invalidHereafter + 1 }),
        cookie,
      );
      assert.equal(late.status, 400, late.text);
      assert.equal(late.body.code, "TOO_LATE");

      const hash = addTx(vote, wallet, { confirmations: 9 });
      const unconfirmed = await goLive(id, vote, hash, cookie);
      assert.equal(unconfirmed.status, 400, unconfirmed.text);
      assert.equal(unconfirmed.body.code, "TOO_FEW_CONFIRMATIONS");
      assert.equal((await Proposal.findById(id).lean()).status, "draft");

      txs.get(hash).confirmations = 10;
      const confirmed = await goLive(id, vote, hash, cookie);
      assert.equal(confirmed.status, 200, confirmed.text);
      assert.equal(confirmed.body.status, "live");
    });

    test("a vote with no deposit, creating live and saving a draft stay refused", async (t) => {
      const end = nextSecond();
      const vote = await voteEndingAt(end);
      const free = await voteEndingAt(end, { treasuryDonation: 0, walletPathEnabled: false });
      const wallet = newWallet();
      t.mock.timers.enable({ apis: ["Date"], now: end.getTime() - 60_000 });
      const cookie = await sessionCookie(wallet.stakeAddress);
      const freeDraft = await saveDraft(free, cookie);
      const draft = await saveDraft(vote, cookie);

      t.mock.timers.setTime(end.getTime() + 60_000);
      const noDeposit = await goLive(freeDraft, free, freshTxHash(), cookie);
      assert.equal(noDeposit.status, 400, noDeposit.text);
      assert.equal(noDeposit.body.message, ENDED);

      const created = await app.request("POST", "/api/v0/proposals", {
        cookie,
        body: liveBody(vote, addTx(vote, wallet)),
      });
      assert.equal(created.status, 400, created.text);
      assert.equal(created.body.message, ENDED);

      const saved = await app.request("PUT", `/api/v0/proposals/${draft}`, {
        cookie,
        body: { voteId: String(vote._id), status: "draft", title: "Saved late" },
      });
      assert.equal(saved.status, 400, saved.text);
      assert.equal(saved.body.message, ENDED);
      assert.equal(await Proposal.countDocuments({ voteId: vote._id, status: "live" }), 0);
    });

    test("a draft stored on another vote, or created after the window, does not go live late", async (t) => {
      const end = nextSecond();
      const vote = await voteEndingAt(end);
      const other = await createVote();
      const wallet = newWallet();
      t.mock.timers.enable({ apis: ["Date"], now: end.getTime() - 60_000 });
      const cookie = await sessionCookie(wallet.stakeAddress);
      const elsewhere = await saveDraft(other, cookie);
      const createdLate = await saveDraft(vote, cookie);
      const { _id } = await Proposal.findById(createdLate).lean();
      await Proposal.collection.updateOne(
        { _id },
        { $set: { createdAt: new Date(end.getTime() + 1) } },
      );

      t.mock.timers.setTime(end.getTime() + 60_000);
      for (const id of [elsewhere, createdLate]) {
        const res = await goLive(id, vote, addTx(vote, wallet), cookie);
        assert.equal(res.status, 400, res.text);
        assert.equal(res.body.message, ENDED);
        assert.equal((await Proposal.findById(id).lean()).status, "draft");
      }
    });
  });
});

/** Enough of an Express response for the go-live responses. */
function fakeResponse() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    set(name, value) {
      res.headers[name.toLowerCase()] = value;
      return res;
    },
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(value) {
      res.body = value;
      return res;
    },
  };
  return res;
}
