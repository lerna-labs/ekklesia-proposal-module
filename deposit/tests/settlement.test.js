import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

import mongoose from "mongoose";

import {
  SKIP_DB,
  connectTestDb,
  createVote,
  dropTestDb,
  freshTxHash,
  installCosigner,
  makeChain,
  newWallet,
  removeKeyFiles,
  sessionCookie,
  startApp,
  unloadCosignerKeys,
} from "./harness.js";
import { DepositIntent, INTENT_STATES } from "../../schema/DepositIntent.js";
import { Proposal } from "../../schema/Proposal.js";
import { TRANSITIONS, canTransition, transitionIntent } from "../intents.js";
import { settleIntent, sweepIntents } from "../settlement.js";

/** The state table: every allowed change, and nothing else. */
const TABLE = {
  prepared: ["submitting", "voided"],
  voided: [],
  submitting: ["submitted", "confirmed", "expired"],
  submitted: ["on_chain", "confirmed", "expired"],
  on_chain: ["confirmed", "submitted"],
  confirmed: [],
  expired: [],
};

describe("settlement", { skip: SKIP_DB }, () => {
  let chain;
  let alerts;
  const originalError = console.error;

  before(async () => {
    await connectTestDb("settlement");
  });
  after(async () => {
    await dropTestDb();
    removeKeyFiles();
  });
  beforeEach(() => {
    chain = makeChain();
    alerts = [];
    console.error = (...args) => {
      alerts.push(args.join(" "));
    };
  });
  afterEach(() => {
    console.error = originalError;
  });

  /** An intent in `state` whose validity ends `ttlFromTip` slots after the tip. */
  async function intentIn(state, { ttlFromTip = 1000, proposerId, voteId, inputs = 1 } = {}) {
    const refs = [];
    const stored = [];
    for (let i = 0; i < inputs; i++) {
      const txHash = freshTxHash();
      refs.push(chain.addUtxo({ address: "addr_test1stub", lovelace: 5_000_000_000n, txHash }));
      stored.push({ txHash, index: 0, address: "addr_test1stub", lovelace: "5000000000" });
    }
    const live = ["prepared", "submitting", "submitted", "on_chain"].includes(state);
    const doc = await DepositIntent.create({
      proposerId: proposerId ?? `stake_test1${new mongoose.Types.ObjectId()}`,
      voteId: voteId ?? new mongoose.Types.ObjectId(),
      state,
      ...(live ? { live: true } : {}),
      txId: freshTxHash(),
      unsignedTxHex: "84a0a0f5a0",
      bodyHex: "a0",
      auxiliaryDataHex: "a0",
      inputs: stored,
      paymentKeyHashes: ["11".repeat(28)],
      fee: "200000",
      invalidBefore: chain.state.tip.slot - 100_000,
      ttl: chain.state.tip.slot + ttlFromTip,
      validityEndTime: new Date(),
      cosignerKeyHash: "22".repeat(28),
      requirement: {
        networkId: 0,
        stakeKeyHash: "33".repeat(28),
        treasuryDonation: "1000000000",
        depositCode: "44".repeat(32),
      },
      protocolParams: {
        minFeeA: "44",
        minFeeB: "155381",
        coinsPerUtxoByte: "4310",
        maxTxSize: 16384,
        maxValueSize: 5000,
      },
      acknowledgement: {
        version: "v1",
        hash: "55".repeat(32),
        text: "text",
        checkboxLabel: "label",
        acceptedAt: new Date(),
        subject: "stake_test1",
      },
      signedTxHex: state === "prepared" ? null : "84a0a0f5a0",
    });
    return { intent: doc.toObject(), refs };
  }

  const reload = (intent) => DepositIntent.findById(intent._id).lean();

  test("the transition table allows exactly the changes in the state table", async () => {
    assert.deepEqual(Object.keys(TRANSITIONS).sort(), [...INTENT_STATES].sort());
    for (const from of INTENT_STATES) {
      for (const to of INTENT_STATES) {
        assert.equal(canTransition(from, to), TABLE[from].includes(to), `${from} to ${to}`);
      }
    }
    const { intent } = await intentIn("submitted");
    await assert.rejects(transitionIntent(intent._id, "submitted", "voided"));
    // A transition is conditional on the current state.
    assert.equal(await transitionIntent(intent._id, "prepared", "voided"), null);
    assert.equal((await reload(intent)).state, "submitted");
  });

  test("terminal states unset live and live states set it", async () => {
    const { intent } = await intentIn("submitted");
    const onChain = await transitionIntent(intent._id, "submitted", "on_chain");
    assert.equal(onChain.live, true);
    const confirmed = await transitionIntent(intent._id, "on_chain", "confirmed");
    assert.equal(confirmed.live, undefined);
  });

  test("prepared: voided when fewer than 300 slots of validity are left", async () => {
    const { intent: keep } = await intentIn("prepared", { ttlFromTip: 300 });
    const { intent: drop } = await intentIn("prepared", { ttlFromTip: 299 });
    await settleIntent(keep._id);
    await settleIntent(drop._id);
    assert.equal((await reload(keep)).state, "prepared");
    const voided = await reload(drop);
    assert.equal(voided.state, "voided");
    assert.equal(voided.voidReason, "validity");
  });

  test("submitting: submitted again while absent and valid; accepted moves it to submitted", async () => {
    const { intent } = await intentIn("submitting");
    chain.state.submitOutcome = "inputs_spent";
    await settleIntent(intent._id);
    let now = await reload(intent);
    assert.equal(now.state, "submitting");
    assert.equal(now.lastSubmitOutcome, "inputs_spent");
    assert.equal(chain.state.submits.length, 1);
    chain.state.submitOutcome = "accepted";
    await settleIntent(intent._id);
    now = await reload(intent);
    assert.equal(now.state, "submitted");
    assert.equal(now.submissionCount, 2);
    await settleIntent(intent._id);
    assert.equal(chain.state.submits.length, 3, "submitted and absent: submitted again");
  });

  test("submitting: first seen at 10 confirmations or more goes straight to confirmed", async () => {
    const { intent } = await intentIn("submitting");
    chain.state.status.set(intent.txId, 12);
    await settleIntent(intent._id);
    const now = await reload(intent);
    assert.equal(now.state, "confirmed");
    assert.equal(now.confirmations, 12);
    assert.equal(now.live, undefined);
  });

  test("submitting and submitted: in a block below 10 confirmations moves to on_chain", async () => {
    for (const state of ["submitting", "submitted"]) {
      const { intent } = await intentIn(state);
      chain.state.status.set(intent.txId, 3);
      await settleIntent(intent._id);
      const now = await reload(intent);
      assert.equal(now.state, "on_chain", state);
      assert.equal(now.confirmations, 3);
    }
  });

  test("on_chain: confirmed at 10 confirmations", async () => {
    const { intent } = await intentIn("on_chain");
    chain.state.status.set(intent.txId, 9);
    await settleIntent(intent._id);
    assert.equal((await reload(intent)).state, "on_chain");
    chain.state.status.set(intent.txId, 10);
    await settleIntent(intent._id);
    const now = await reload(intent);
    assert.equal(now.state, "confirmed");
    assert.ok(now.confirmedAt instanceof Date);
  });

  test("on_chain: a rollback returns it to submitted and submits again while valid", async () => {
    const { intent } = await intentIn("on_chain");
    chain.state.status.set(intent.txId, null);
    await settleIntent(intent._id);
    const now = await reload(intent);
    assert.equal(now.state, "submitted");
    assert.equal(chain.state.submits.length, 1);
  });

  test("on_chain: a rollback after the validity end returns it to submitted, from which it can expire", async () => {
    const { intent } = await intentIn("on_chain", { ttlFromTip: -400 });
    await settleIntent(intent._id);
    assert.equal((await reload(intent)).state, "submitted");
    assert.equal(chain.state.submits.length, 0);
    await settleIntent(intent._id);
    chain.state.tip.slot += 60;
    await settleIntent(intent._id);
    assert.equal((await reload(intent)).state, "expired");
  });

  test("expiry: more than 300 seconds past the validity end, inputs unspent, on two passes 60 seconds apart", async () => {
    const { intent } = await intentIn("submitted", { ttlFromTip: -301 });
    await settleIntent(intent._id);
    let now = await reload(intent);
    assert.equal(now.state, "submitted");
    assert.equal(now.expiryObservedSlot, chain.state.tip.slot);
    assert.equal(alerts.filter((a) => a.includes("[deposit-alert]")).length, 1);

    chain.state.tip.slot += 59;
    await settleIntent(intent._id);
    assert.equal((await reload(intent)).state, "submitted");

    chain.state.tip.slot += 1;
    await settleIntent(intent._id);
    now = await reload(intent);
    assert.equal(now.state, "expired");
    assert.equal(now.live, undefined);
    // The overdue alert is raised once.
    assert.equal(alerts.filter((a) => a.includes("[deposit-alert]")).length, 1);
    assert.equal(chain.state.submits.length, 0);
  });

  test("expiry: an input spent by another transaction counts", async () => {
    const { intent, refs } = await intentIn("submitting", { ttlFromTip: -500, inputs: 2 });
    chain.spend(refs[1]);
    await settleIntent(intent._id);
    chain.state.tip.slot += 60;
    await settleIntent(intent._id);
    assert.equal((await reload(intent)).state, "expired");
  });

  test("expiry: not at exactly 300 seconds past the validity end", async () => {
    const { intent } = await intentIn("submitted", { ttlFromTip: -300 });
    await settleIntent(intent._id);
    await settleIntent(intent._id);
    const now = await reload(intent);
    assert.equal(now.state, "submitted");
    assert.equal(now.expiryObservedSlot, null);
    assert.equal(alerts.filter((a) => a.includes("[deposit-alert]")).length, 0);
  });

  test("expiry: an input the provider does not know restarts the two passes", async () => {
    const { intent, refs } = await intentIn("submitted", { ttlFromTip: -400 });
    await settleIntent(intent._id);
    chain.state.utxos.delete(refs[0]);
    chain.state.tip.slot += 60;
    await settleIntent(intent._id);
    let now = await reload(intent);
    assert.equal(now.state, "submitted");
    assert.equal(now.expiryObservedSlot, null);
    chain.state.utxos.set(refs[0], {
      txHash: refs[0].split("#")[0],
      index: 0,
      address: "addr_test1stub",
      lovelace: 1n,
      assets: [],
      datumHash: null,
      inlineDatum: null,
      referenceScriptHash: null,
      spent: false,
    });
    await settleIntent(intent._id);
    chain.state.tip.slot += 60;
    await settleIntent(intent._id);
    now = await reload(intent);
    assert.equal(now.state, "expired");
  });

  test("a provider failure on any pass changes nothing and reports unknown", async () => {
    for (const what of ["tip", "txStatus", "utxos"]) {
      for (const state of ["prepared", "submitting", "submitted", "on_chain", "confirmed"]) {
        const ttlFromTip = state === "prepared" ? 10 : -400;
        const { intent } = await intentIn(state, { ttlFromTip });
        if (state === "submitted" && what === "utxos") {
          // A first expiry pass succeeds; the failure comes on the second.
          await settleIntent(intent._id);
          chain.state.tip.slot += 60;
        }
        const beforeState = await reload(intent);
        chain.state.failing = new Set([what]);
        const result = await settleIntent(intent._id);
        chain.state.failing = new Set();
        const now = await reload(intent);
        if (what === "utxos" && state !== "submitted" && state !== "submitting") continue;
        if (what === "txStatus" && state === "prepared") continue;
        assert.equal(result.outcome, "unknown", `${what} ${state}`);
        assert.equal(now.state, beforeState.state, `${what} ${state}`);
        assert.equal(now.expiryObservedSlot ?? null, beforeState.expiryObservedSlot ?? null);
      }
    }
  });

  test("confirmed: left the chain with its validity open, submitted again", async () => {
    const { intent } = await intentIn("confirmed", { ttlFromTip: 500 });
    await DepositIntent.updateOne({ _id: intent._id }, { $set: { includedHeight: 2_999_990 } });
    await settleIntent(intent._id);
    const now = await reload(intent);
    assert.equal(now.state, "confirmed");
    assert.equal(chain.state.submits.length, 1);
  });

  test("confirmed: left the chain after its validity closed, an operator alert and nothing else", async () => {
    const { intent } = await intentIn("confirmed", { ttlFromTip: -10 });
    await DepositIntent.updateOne({ _id: intent._id }, { $set: { includedHeight: 2_999_990 } });
    await settleIntent(intent._id);
    await settleIntent(intent._id);
    const now = await reload(intent);
    assert.equal(now.state, "confirmed");
    assert.equal(chain.state.submits.length, 0);
    assert.ok(now.alerts.leftChainAfterConfirmedAt instanceof Date);
    assert.equal(alerts.filter((a) => a.includes("left the chain")).length, 1);
  });

  test("confirmed: signed bytes kept for 2,160 blocks, then pruned", async () => {
    const { intent } = await intentIn("confirmed", { ttlFromTip: -10 });
    chain.state.status.set(intent.txId, 2159);
    await settleIntent(intent._id);
    assert.ok((await reload(intent)).signedTxHex);
    chain.state.status.set(intent.txId, 2160);
    await settleIntent(intent._id);
    const now = await reload(intent);
    assert.equal(now.signedTxHex, undefined);
    assert.ok(now.bytesPrunedAt instanceof Date);
    chain.state.calls.txStatus = 0;
    await settleIntent(intent._id);
    assert.equal(chain.state.calls.txStatus, 0, "no longer watched");
  });

  test("submitting or submitted more than 300 seconds past the validity end raises an alert once", async () => {
    for (const state of ["submitting", "submitted"]) {
      alerts.length = 0;
      const { intent } = await intentIn(state, { ttlFromTip: -301, inputs: 1 });
      chain.state.utxos.clear();
      await settleIntent(intent._id);
      await settleIntent(intent._id);
      assert.equal(alerts.filter((a) => a.includes("[deposit-alert]")).length, 1, state);
      assert.ok((await reload(intent)).alerts.overdueAt instanceof Date);
    }
  });

  test("the sweep advances every intent and counts the ones it could not read", async () => {
    const a = await intentIn("submitted");
    const b = await intentIn("on_chain");
    chain.state.status.set(a.intent.txId, 10);
    chain.state.status.set(b.intent.txId, 11);
    const result = await sweepIntents({ chain });
    assert.ok(result.seen >= 2);
    assert.equal((await reload(a.intent)).state, "confirmed");
    assert.equal((await reload(b.intent)).state, "confirmed");
  });
});

describe("state route settlement", { skip: SKIP_DB }, () => {
  let app;
  let chain;

  before(async () => {
    await connectTestDb("stateroute");
    app = await startApp();
  });
  after(async () => {
    await app?.close();
    await dropTestDb();
    removeKeyFiles();
  });
  beforeEach(() => {
    chain = makeChain();
    installCosigner();
  });
  afterEach(() => unloadCosignerKeys());

  async function signedIntent(vote, wallet, state = "submitted") {
    const doc = await DepositIntent.create({
      proposerId: wallet.stakeAddress,
      voteId: vote._id,
      state,
      ...(state === "confirmed" ? {} : { live: true }),
      txId: freshTxHash(),
      unsignedTxHex: "84a0a0f5a0",
      bodyHex: "a0",
      auxiliaryDataHex: "a0",
      inputs: [{ txHash: freshTxHash(), index: 0, address: wallet.address, lovelace: "1" }],
      paymentKeyHashes: [wallet.payment.keyHash],
      fee: "200000",
      invalidBefore: 0,
      ttl: chain.state.tip.slot + 1000,
      validityEndTime: new Date(Date.now() + 1_000_000),
      cosignerKeyHash: "22".repeat(28),
      requirement: {
        networkId: 0,
        stakeKeyHash: wallet.stake.keyHash,
        treasuryDonation: "1000000000",
        depositCode: "44".repeat(32),
      },
      protocolParams: {
        minFeeA: "44",
        minFeeB: "155381",
        coinsPerUtxoByte: "4310",
        maxTxSize: 16384,
        maxValueSize: 5000,
      },
      acknowledgement: {
        version: "v1",
        hash: "55".repeat(32),
        text: "t",
        checkboxLabel: "l",
        acceptedAt: new Date(),
        subject: wallet.stakeAddress,
      },
      signedTxHex: "84a0a0f5a0",
    });
    return doc.toObject();
  }

  test("reading the state settles the intent with no sweep running", async () => {
    const vote = await createVote();
    const wallet = newWallet();
    const cookie = await sessionCookie(wallet.stakeAddress);
    const intent = await signedIntent(vote, wallet);
    chain.state.status.set(intent.txId, 10);
    const res = await app.request("GET", `/api/v0/votes/${vote._id}/deposit`, { cookie });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.intent.id, String(intent._id));
    assert.equal(res.body.intent.state, "confirmed");
    assert.deepEqual(
      res.body.confirmedDeposits.map((d) => d.txHash),
      [intent.txId],
    );
  });

  /** A vote whose submission window ended an hour ago. */
  function endedVote() {
    const ended = new Date(Date.now() - 3_600_000);
    return createVote({}, { fields: { submissionEndDate: ended, feedbackEndDate: ended } });
  }

  test("after the submission window ends, reading the state settles the intent and lists the deposit", async () => {
    const vote = await endedVote();
    const wallet = newWallet();
    const cookie = await sessionCookie(wallet.stakeAddress);
    const intent = await signedIntent(vote, wallet);
    chain.state.status.set(intent.txId, 10);
    const res = await app.request("GET", `/api/v0/votes/${vote._id}/deposit`, { cookie });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.settlement, "settled");
    assert.equal(res.body.intent.state, "confirmed");
    assert.deepEqual(
      res.body.confirmedDeposits.map((d) => d.txHash),
      [intent.txId],
    );
    assert.equal(Object.hasOwn(res.body, "goLiveEndDate"), false);
  });

  test("after the submission window ends, the sweep settles a submitted intent", async () => {
    const vote = await endedVote();
    const wallet = newWallet();
    const intent = await signedIntent(vote, wallet);
    chain.state.status.set(intent.txId, 10);
    await sweepIntents({ chain });
    assert.equal((await DepositIntent.findById(intent._id).lean()).state, "confirmed");
  });

  test("a confirmed deposit leaves the list once a proposal carrying its hash goes live", async () => {
    const vote = await createVote();
    const wallet = newWallet();
    const cookie = await sessionCookie(wallet.stakeAddress);
    const intent = await signedIntent(vote, wallet, "confirmed");
    const proposalFor = (status) =>
      Proposal.collection.insertOne({
        proposerId: wallet.stakeAddress,
        voteId: vote._id,
        title: "p",
        status,
        metaData: { treasuryDonationTxHash: intent.txId.toUpperCase() },
      });
    await proposalFor("draft");
    await proposalFor("draft");
    let res = await app.request("GET", `/api/v0/votes/${vote._id}/deposit`, { cookie });
    assert.deepEqual(
      res.body.confirmedDeposits.map((d) => d.txHash),
      [intent.txId],
    );
    const live = await proposalFor("live");
    res = await app.request("GET", `/api/v0/votes/${vote._id}/deposit`, { cookie });
    assert.deepEqual(res.body.confirmedDeposits, []);
    await Proposal.collection.updateOne(
      { _id: live.insertedId },
      { $set: { status: "withdrawnByProposer" } },
    );
    res = await app.request("GET", `/api/v0/votes/${vote._id}/deposit`, { cookie });
    assert.deepEqual(res.body.confirmedDeposits, [], "a withdrawn proposal keeps its hash");
  });

  test("each confirmed deposit lists the proposer's own drafts that carry its hash", async () => {
    const vote = await createVote();
    const otherVote = await createVote();
    const wallet = newWallet();
    const other = newWallet();
    const cookie = await sessionCookie(wallet.stakeAddress);
    const first = await signedIntent(vote, wallet, "confirmed");
    const second = await signedIntent(vote, wallet, "confirmed");
    const draftFor = async (owner, hash, voteId = vote._id, status = "draft") =>
      String(
        (
          await Proposal.collection.insertOne({
            proposerId: owner.stakeAddress,
            voteId,
            title: "p",
            status,
            metaData: { treasuryDonationTxHash: hash },
          })
        ).insertedId,
      );
    const entries = async () => {
      const res = await app.request("GET", `/api/v0/votes/${vote._id}/deposit`, { cookie });
      assert.equal(res.status, 200, res.text);
      return Object.fromEntries(res.body.confirmedDeposits.map((d) => [d.txHash, d]));
    };

    let listed = await entries();
    assert.deepEqual(listed[first.txId].draftProposalIds, [], "no drafts");
    assert.deepEqual(listed[second.txId].draftProposalIds, []);

    const one = await draftFor(wallet, first.txId.toUpperCase());
    listed = await entries();
    assert.deepEqual(listed[first.txId].draftProposalIds, [one], "one draft, any hash case");
    assert.deepEqual(listed[second.txId].draftProposalIds, []);

    const two = await draftFor(wallet, first.txId);
    listed = await entries();
    assert.deepEqual(listed[first.txId].draftProposalIds, [one, two].sort(), "two drafts, sorted");

    await draftFor(other, first.txId);
    await draftFor(wallet, first.txId, otherVote._id);
    listed = await entries();
    assert.deepEqual(
      listed[first.txId].draftProposalIds,
      [one, two].sort(),
      "another proposer's draft, and a draft on another vote, are not listed",
    );

    await draftFor(wallet, second.txId, vote._id, "live");
    listed = await entries();
    assert.equal(Object.hasOwn(listed, second.txId), false, "a published proposal excludes it");
    assert.deepEqual(listed[first.txId].draftProposalIds, [one, two].sort());
  });

  test("intents of different proposers never wait on each other", async () => {
    const vote = await createVote();
    const slow = newWallet();
    const fast = newWallet();
    const slowCookie = await sessionCookie(slow.stakeAddress);
    const fastCookie = await sessionCookie(fast.stakeAddress);
    const held = await signedIntent(vote, slow);
    const free = await signedIntent(vote, fast);
    chain.state.status.set(free.txId, 10);
    let release;
    chain.state.hold = { txId: held.txId, promise: new Promise((r) => (release = r)) };
    const slowReq = app.request("GET", `/api/v0/votes/${vote._id}/deposit`, { cookie: slowCookie });
    const fastRes = await app.request("GET", `/api/v0/votes/${vote._id}/deposit`, {
      cookie: fastCookie,
    });
    assert.equal(fastRes.status, 200);
    assert.equal(fastRes.body.intent.state, "confirmed");
    release();
    const slowRes = await slowReq;
    assert.equal(slowRes.status, 200);
  });

  test("a provider failure while reading the state answers with the stored state", async () => {
    const vote = await createVote();
    const wallet = newWallet();
    const cookie = await sessionCookie(wallet.stakeAddress);
    const intent = await signedIntent(vote, wallet);
    chain.state.failing = new Set(["all"]);
    const res = await app.request("GET", `/api/v0/votes/${vote._id}/deposit`, { cookie });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.settlement, "unknown");
    assert.equal(res.body.intent.state, "submitted");
    assert.equal(res.body.intent.id, String(intent._id));
  });
});
