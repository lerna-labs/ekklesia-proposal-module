import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import {
  Credential,
  FixedTransaction,
  PublicKey,
  RewardAddress,
} from "@emurgo/cardano-serialization-lib-nodejs";
import { depositCode, depositFeeCap } from "@lerna-labs/ekklesia-helpers/cardano";

import {
  SKIP_DB,
  PARAMS,
  connectTestDb,
  createVote,
  dropTestDb,
  enterpriseAddress,
  installCosigner,
  makeChain,
  messageLinesOf,
  newKey,
  newWallet,
  removeKeyFiles,
  scriptBaseAddress,
  sessionCookie,
  startApp,
  unloadCosignerKeys,
  windowSlots,
} from "./harness.js";
import { DepositIntent } from "../../schema/DepositIntent.js";
import { acknowledgementHash, renderAcknowledgement } from "../voteDeposit.js";
import { resetLiveIntentIndexCheck } from "../intents.js";
import { setDepositChain } from "../chain.js";

const ADA = 1_000_000n;

/** `count` distinct tokens under one new policy, each with a 32-byte name. */
function tokens(count) {
  const policyId = randomBytes(28).toString("hex");
  return Array.from({ length: count }, () => ({
    policyId,
    assetName: randomBytes(32).toString("hex"),
    quantity: 1n,
  }));
}

describe("prepare", { skip: SKIP_DB }, () => {
  let app;
  let chain;
  let cosigner;

  before(async () => {
    await connectTestDb("prepare");
    app = await startApp();
  });
  after(async () => {
    await app?.close();
    await dropTestDb();
    removeKeyFiles();
  });
  beforeEach(() => {
    process.env.INSTANCE_ID = "6f1c2b9a-3d4e-4f50-8a1b-2c3d4e5f6a7b";
    delete process.env.DEPOSIT_WALLET_PATH_DISABLED;
    delete process.env.PROPOSAL_SIGNER_TYPES;
    delete process.env.WALLETSIGNER_USER_TYPES;
    chain = makeChain();
    cosigner = installCosigner();
  });
  afterEach(() => unloadCosignerKeys());

  /** A wallet with one UTxO of `ada` ada, signed in. */
  async function proposer(ada = 2000n) {
    const wallet = newWallet();
    const ref = chain.addUtxo({ address: wallet.address, lovelace: ada * ADA });
    const cookie = await sessionCookie(wallet.stakeAddress);
    return { wallet, ref, cookie };
  }

  async function stateOf(vote, cookie) {
    return app.request("GET", `/api/v0/votes/${vote._id}/deposit`, { cookie });
  }

  async function prepare(vote, who, extra = {}) {
    const state = await stateOf(vote, who.cookie);
    const ack = state.body?.acknowledgement ?? { version: "v1", hash: "00".repeat(32) };
    return app.request("POST", `/api/v0/votes/${vote._id}/deposit/intents`, {
      cookie: who.cookie,
      body: {
        utxoRefs: [who.ref],
        walletName: "testwallet",
        acknowledgement: { version: ack.version, hash: ack.hash },
        ...extra,
      },
    });
  }

  test("builds, stores and returns a treasury donation deposit", async () => {
    const vote = await createVote();
    const who = await proposer();
    const res = await prepare(vote, who);
    assert.equal(res.status, 201, res.text);
    assert.deepEqual(Object.keys(res.body).sort(), ["intent", "tx"]);
    const { intent, tx } = res.body;
    assert.equal(intent.state, "prepared");
    assert.match(intent.validityEndTime, /^\d{4}-\d{2}-\d{2}T/);

    const stored = await DepositIntent.findById(intent.id).lean();
    assert.equal(stored.proposerId, who.wallet.stakeAddress);
    assert.equal(String(stored.voteId), String(vote._id));
    assert.equal(stored.unsignedTxHex, tx);
    assert.equal(stored.cosignerKeyHash, cosigner.key.keyHash);
    assert.equal(stored.live, true);

    const fixed = FixedTransaction.from_hex(tx);
    assert.equal(Buffer.from(fixed.raw_body()).toString("hex"), stored.bodyHex);
    assert.equal(Buffer.from(fixed.raw_auxiliary_data()).toString("hex"), stored.auxiliaryDataHex);
    assert.equal(fixed.transaction_hash().to_hex(), stored.txId);
    assert.equal(intent.txId, stored.txId);

    const body = fixed.body();
    assert.equal(body.donation().to_str(), "1000000000");
    const { invalidBefore, invalidHereafter } = windowSlots(vote);
    assert.equal(Number(body.validity_start_interval_bignum().to_str()), invalidBefore);
    assert.equal(
      Number(body.ttl_bignum().to_str()),
      Math.min(chain.state.tip.slot + 1800, invalidHereafter),
    );
    assert.equal(stored.ttl, Number(body.ttl_bignum().to_str()));
    const signers = body.required_signers();
    const signerHashes = [];
    for (let i = 0; i < signers.len(); i++) signerHashes.push(signers.get(i).to_hex());
    assert.ok(signerHashes.includes(cosigner.key.keyHash));
    assert.ok(signerHashes.includes(who.wallet.stake.keyHash));

    const code = depositCode(process.env.INSTANCE_ID, String(vote._id));
    assert.deepEqual(messageLinesOf(stored.auxiliaryDataHex), [code]);
  });

  test("puts the vote's message lines before the deposit code", async () => {
    const vote = await createVote({ messageLines: ["Ekklesia deposit", "Second line"] });
    const who = await proposer();
    const res = await prepare(vote, who);
    assert.equal(res.status, 201, res.text);
    const stored = await DepositIntent.findById(res.body.intent.id).lean();
    assert.deepEqual(messageLinesOf(stored.auxiliaryDataHex), [
      "Ekklesia deposit",
      "Second line",
      depositCode(process.env.INSTANCE_ID, String(vote._id)),
    ]);
  });

  test("builds a payment to the deposit address alone, and both parts together", async () => {
    const payee = newWallet();
    const paymentOnly = await createVote({
      treasuryDonation: 0,
      depositAddress: payee.address,
      depositAmount: 500_000_000,
    });
    const both = await createVote({
      treasuryDonation: 1_000_000_000,
      depositAddress: payee.address,
      depositAmount: 500_000_000,
    });
    for (const [vote, donation] of [
      [paymentOnly, null],
      [both, "1000000000"],
    ]) {
      const who = await proposer();
      const res = await prepare(vote, who);
      assert.equal(res.status, 201, res.text);
      const body = FixedTransaction.from_hex(res.body.tx).body();
      assert.equal(body.donation()?.to_str() ?? null, donation);
      const outputs = body.outputs();
      let paid = 0n;
      for (let i = 0; i < outputs.len(); i++) {
        const out = outputs.get(i);
        if (out.address().to_bech32() === payee.address) {
          paid += BigInt(out.amount().coin().to_str());
        }
      }
      assert.equal(paid, 500_000_000n);
    }
  });

  test("refuses sessions that cannot use the wallet path", async () => {
    const vote = await createVote();
    const drep = await sessionCookie("drep1ygr9tuapcanc3kpeyy4dc3vmrz9cfe5q7v9wj3x9j0ap3tswtre9j", {
      signType: "drep",
    });
    const wallet = newWallet();
    const multisig = await sessionCookie(wallet.stakeAddress, { multiSig: true });
    const mainnetStake = await sessionCookie(
      RewardAddress.new(1, Credential.from_keyhash(PublicKey.from_hex(newKey().vkeyHex).hash()))
        .to_address()
        .to_bech32(),
    );
    for (const cookie of [drep, multisig, mainnetStake]) {
      const res = await app.request("POST", `/api/v0/votes/${vote._id}/deposit/intents`, {
        cookie,
        body: { utxoRefs: [], acknowledgement: { version: "v1", hash: "00" } },
      });
      assert.equal(res.status, 403, res.text);
      assert.equal(res.body.code, "SESSION_TYPE_UNSUPPORTED");
    }
    process.env.WALLETSIGNER_USER_TYPES = "stake,drep";
    process.env.PROPOSAL_SIGNER_TYPES = "drep";
    const who = await proposer();
    const res = await prepare(vote, who);
    assert.equal(res.body.code, "SESSION_TYPE_UNSUPPORTED");
  });

  test("the state route tells a DRep session the wallet path is not for it", async () => {
    const vote = await createVote();
    const drep = await sessionCookie("drep1ygr9tuapcanc3kpeyy4dc3vmrz9cfe5q7v9wj3x9j0ap3tswtre9j", {
      signType: "drep",
    });
    const res = await stateOf(vote, drep);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body.walletPath.available, false);
    assert.equal(res.body.walletPath.reason, "SESSION_TYPE_UNSUPPORTED");
    assert.equal(typeof res.body.depositCode, "string");
  });

  test("refuses a vote that does not exist, requires no deposit, or has the wallet path off", async () => {
    const who = await proposer();
    const missing = await app.request(
      "POST",
      `/api/v0/votes/0123456789abcdef01234567/deposit/intents`,
      { cookie: who.cookie, body: {} },
    );
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, "VOTE_NOT_FOUND");

    const none = await createVote({ treasuryDonation: 0, depositAddress: "", depositAmount: 0 });
    const off = await createVote({ walletPathEnabled: false });
    for (const vote of [none, off]) {
      const res = await prepare(vote, who);
      assert.equal(res.status, 409, res.text);
      assert.equal(res.body.code, "DEPOSIT_UNAVAILABLE");
    }
  });

  test("refuses when the instance turns the wallet path off or no key is loaded", async () => {
    const vote = await createVote();
    const who = await proposer();
    process.env.DEPOSIT_WALLET_PATH_DISABLED = "true";
    let res = await prepare(vote, who);
    assert.equal(res.body.code, "DEPOSIT_UNAVAILABLE");
    let state = await stateOf(vote, who.cookie);
    assert.equal(state.body.walletPath.available, false);
    assert.equal(state.body.walletPath.reason, "DEPOSIT_UNAVAILABLE");

    delete process.env.DEPOSIT_WALLET_PATH_DISABLED;
    unloadCosignerKeys();
    res = await prepare(vote, who);
    assert.equal(res.body.code, "DEPOSIT_UNAVAILABLE");
    state = await stateOf(vote, who.cookie);
    assert.equal(state.body.walletPath.reason, "DEPOSIT_UNAVAILABLE");
    assert.equal(state.body.cosignerKeyHash, null);
    // The hash option's fields are still served.
    assert.equal(typeof state.body.depositCode, "string");
  });

  test("refuses as unavailable without a valid instance id", async () => {
    const vote = await createVote();
    const who = await proposer();
    for (const value of [undefined, "not-a-uuid"]) {
      if (value === undefined) delete process.env.INSTANCE_ID;
      else process.env.INSTANCE_ID = value;
      const res = await prepare(vote, who);
      assert.equal(res.status, 503, res.text);
      assert.equal(res.body.code, "INSTANCE_ID_NOT_SET");
      assert.equal(await DepositIntent.countDocuments({ proposerId: who.wallet.stakeAddress }), 0);
    }
  });

  test("refuses as unavailable without a network that deposits support", async () => {
    const vote = await createVote();
    const who = await proposer();
    const state = await stateOf(vote, who.cookie);
    process.env.NETWORK_NAME = "sanchonet";
    try {
      const after = await stateOf(vote, who.cookie);
      assert.equal(after.body.walletPath.available, false);
      assert.equal(after.body.walletPath.reason, "NETWORK_NOT_SET");
      const res = await app.request("POST", `/api/v0/votes/${vote._id}/deposit/intents`, {
        cookie: who.cookie,
        body: {
          utxoRefs: [who.ref],
          acknowledgement: {
            version: state.body.acknowledgement.version,
            hash: state.body.acknowledgement.hash,
          },
        },
      });
      assert.equal(res.status, 503, res.text);
      assert.equal(res.body.code, "NETWORK_NOT_SET");
      assert.equal(await DepositIntent.countDocuments({ proposerId: who.wallet.stakeAddress }), 0);
    } finally {
      process.env.NETWORK_NAME = "preprod";
    }
  });

  test("refuses outside the vote's slot window and with less than 300 slots of validity", async () => {
    const vote = await createVote();
    const { invalidBefore, invalidHereafter } = windowSlots(vote);
    const cases = [
      [invalidBefore - 1, "OUTSIDE_WINDOW"],
      [invalidBefore, null],
      [invalidHereafter - 300, null],
      [invalidHereafter - 299, "OUTSIDE_WINDOW"],
      [invalidHereafter, "OUTSIDE_WINDOW"],
    ];
    for (const [slot, code] of cases) {
      chain.state.tip.slot = slot;
      const who = await proposer();
      const res = await prepare(vote, who);
      if (code) {
        assert.equal(res.status, 409, `slot ${slot}: ${res.text}`);
        assert.equal(res.body.code, code);
      } else {
        assert.equal(res.status, 201, `slot ${slot}: ${res.text}`);
        const body = FixedTransaction.from_hex(res.body.tx).body();
        assert.equal(Number(body.ttl_bignum().to_str()), Math.min(slot + 1800, invalidHereafter));
        assert.equal(Number(body.validity_start_interval_bignum().to_str()), invalidBefore);
      }
    }
  });

  test("renders the acknowledgement with the amounts and fee cap, and hashes text with label", async () => {
    const payee = newWallet();
    const vote = await createVote({
      depositAddress: payee.address,
      depositAmount: 2_500_000,
      acknowledgement: {
        version: "2026-12",
        text: "{treasuryDonation} / {depositAmount} / {depositAddress} / {feeCap}",
        checkboxLabel: "Accept {treasuryDonation}",
      },
    });
    const who = await proposer();
    const res = await stateOf(vote, who.cookie);
    assert.equal(res.status, 200, res.text);
    const feeCap = depositFeeCap(PARAMS);
    assert.equal(feeCap, 876_277n);
    assert.equal(res.body.feeCap, "876277");
    assert.deepEqual(res.body.acknowledgement, {
      version: "2026-12",
      text: `1,000 / 2.5 / ${payee.address} / 0.88`,
      label: "Accept 1,000",
      hash: acknowledgementHash(`1,000 / 2.5 / ${payee.address} / 0.88`, "Accept 1,000"),
    });
    const window = windowSlots(vote);
    assert.equal(res.body.invalidBefore, window.invalidBefore);
    assert.equal(res.body.invalidHereafter, window.invalidHereafter);
    // Preprod's Shelley start, 2022-06-21T00:00:00Z, begins slot 86,400; a slot lasts one second.
    const timeOf = (slot) =>
      new Date((slot - 86_400 + 1_655_769_600) * 1000).toISOString().replace(".000Z", "Z");
    assert.equal(res.body.invalidBeforeTime, timeOf(window.invalidBefore));
    assert.equal(res.body.invalidHereafterTime, timeOf(window.invalidHereafter));
    assert.deepEqual(res.body.requirement, {
      treasuryDonation: "1000000000",
      depositAddress: payee.address,
      depositAmount: "2500000",
      messageLines: [],
    });
    assert.equal(res.body.cosignerKeyHash, cosigner.key.keyHash);
    assert.equal(res.body.walletPath.available, true);
    assert.deepEqual(renderAcknowledgement(vote, feeCap).hash, res.body.acknowledgement.hash);
  });

  test("refuses an outdated acknowledgement and records the accepted one", async () => {
    const vote = await createVote();
    const who = await proposer();
    const state = await stateOf(vote, who.cookie);
    const { version, hash } = state.body.acknowledgement;
    for (const ack of [
      { version: "v0", hash },
      { version, hash: "00".repeat(32) },
    ]) {
      const res = await app.request("POST", `/api/v0/votes/${vote._id}/deposit/intents`, {
        cookie: who.cookie,
        body: { utxoRefs: [who.ref], walletName: "w", acknowledgement: ack },
      });
      assert.equal(res.status, 409, res.text);
      assert.equal(res.body.code, "ACKNOWLEDGEMENT_OUTDATED");
    }
    const before = Date.now();
    const res = await prepare(vote, who);
    assert.equal(res.status, 201, res.text);
    const stored = await DepositIntent.findById(res.body.intent.id).lean();
    assert.equal(stored.acknowledgement.version, version);
    assert.equal(stored.acknowledgement.hash, hash);
    assert.equal(stored.acknowledgement.subject, who.wallet.stakeAddress);
    assert.ok(stored.acknowledgement.acceptedAt.getTime() >= before - 1000);
  });

  test("a second prepare returns the live prepared intent, and never builds a second transaction", async () => {
    const vote = await createVote();
    const who = await proposer();
    const first = await prepare(vote, who);
    assert.equal(first.status, 201, first.text);
    const second = await prepare(vote, who);
    assert.equal(second.status, 200, second.text);
    assert.equal(second.body.intent.id, first.body.intent.id);
    assert.equal(second.body.tx, first.body.tx);
    assert.equal(await DepositIntent.countDocuments({ proposerId: who.wallet.stakeAddress }), 1);

    // A signed intent in flight is not replaced.
    await DepositIntent.updateOne(
      { _id: first.body.intent.id },
      { $set: { state: "submitted", signedTxHex: first.body.tx } },
    );
    chain.state.status.set(first.body.intent.txId, null);
    const third = await prepare(vote, who);
    assert.equal(third.status, 409, third.text);
    assert.equal(third.body.code, "LIVE_INTENT_EXISTS");
    assert.equal(third.body.intent.id, first.body.intent.id);
  });

  test("a live intent in one vote does not block a deposit in another", async () => {
    const voteA = await createVote();
    const voteB = await createVote();
    const who = await proposer();
    const a = await prepare(voteA, who);
    assert.equal(a.status, 201, a.text);
    who.ref = chain.addUtxo({ address: who.wallet.address, lovelace: 2000n * ADA });
    const b = await prepare(voteB, who);
    assert.equal(b.status, 201, b.text);
    assert.equal(
      await DepositIntent.countDocuments({ proposerId: who.wallet.stakeAddress, live: true }),
      2,
    );
  });

  test("replaces a prepared intent whose inputs were spent", async () => {
    const vote = await createVote();
    const who = await proposer();
    const first = await prepare(vote, who);
    chain.spend(who.ref);
    who.ref = chain.addUtxo({ address: who.wallet.address, lovelace: 2000n * ADA });
    const second = await prepare(vote, who);
    assert.equal(second.status, 201, second.text);
    assert.notEqual(second.body.intent.id, first.body.intent.id);
    const old = await DepositIntent.findById(first.body.intent.id).lean();
    assert.equal(old.state, "voided");
    assert.equal(old.voidReason, "replacement");
    assert.equal(old.live, undefined);
  });

  test("spends an input of the previous intent while its validity is open", async () => {
    const vote = await createVote();
    const who = await proposer();
    const first = await prepare(vote, who);
    const cancel = await app.request(
      "DELETE",
      `/api/v0/votes/${vote._id}/deposit/intents/${first.body.intent.id}`,
      { cookie: who.cookie },
    );
    assert.equal(cancel.status, 200, cancel.text);
    assert.equal(cancel.body.intent.state, "voided");
    const otherRef = chain.addUtxo({ address: who.wallet.address, lovelace: 2000n * ADA });
    const second = await prepare(vote, who, { utxoRefs: [otherRef] });
    assert.equal(second.status, 201, second.text);
    const stored = await DepositIntent.findById(second.body.intent.id).lean();
    assert.equal(stored.requiredInput, who.ref);
    assert.ok(stored.inputs.some((i) => `${i.txHash}#${i.index}` === who.ref));
  });

  test("accepts at most 200 references, and drops every input it cannot spend", async () => {
    const vote = await createVote();
    const who = await proposer();
    const tooMany = Array.from({ length: 201 }, (_, i) => `${"aa".repeat(32)}#${i}`);
    const res = await prepare(vote, who, { utxoRefs: tooMany });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "INVALID_REQUEST");

    const stranger = newWallet();
    const unusable = [
      chain.addUtxo({ address: who.wallet.address, lovelace: 5000n * ADA, spent: true }),
      `${"cd".repeat(32)}#0`,
      chain.addUtxo({ address: enterpriseAddress(who.wallet.payment), lovelace: 5000n * ADA }),
      chain.addUtxo({ address: stranger.address, lovelace: 5000n * ADA }),
      chain.addUtxo({
        address: who.wallet.address,
        lovelace: 5000n * ADA,
        datumHash: "dd".repeat(32),
      }),
      chain.addUtxo({
        address: who.wallet.address,
        lovelace: 5000n * ADA,
        referenceScriptHash: "ee".repeat(28),
      }),
      chain.addUtxo({ address: scriptBaseAddress(who.wallet), lovelace: 5000n * ADA }),
    ];
    const none = await prepare(vote, who, { utxoRefs: unusable });
    assert.equal(none.status, 422, none.text);
    assert.equal(none.body.code, "NO_ELIGIBLE_INPUTS");

    const small = chain.addUtxo({ address: who.wallet.address, lovelace: 5n * ADA });
    const poor = await prepare(vote, who, { utxoRefs: [...unusable, small] });
    assert.equal(poor.status, 422, poor.text);
    assert.equal(poor.body.code, "INSUFFICIENT_FUNDS");
  });

  test("refuses with TOO_MANY_INPUTS when covering the deposit takes more than 20 inputs", async () => {
    const vote = await createVote();
    const who = await proposer(10n);
    const refs = [who.ref];
    for (let i = 0; i < 24; i++) {
      refs.push(chain.addUtxo({ address: who.wallet.address, lovelace: 10n * ADA }));
    }
    const res = await prepare(vote, who, { utxoRefs: refs });
    assert.equal(res.status, 422, res.text);
    assert.equal(res.body.code, "TOO_MANY_INPUTS");
    assert.equal(await DepositIntent.countDocuments({ proposerId: who.wallet.stakeAddress }), 0);
  });

  test("refuses with TOO_MANY_TOKENS when the required input's tokens no longer fit in the change", async () => {
    const vote = await createVote();
    const wallet = newWallet();
    const ref = chain.addUtxo({
      address: wallet.address,
      lovelace: 3000n * ADA,
      assets: tokens(128),
    });
    const who = { wallet, ref, cookie: await sessionCookie(wallet.stakeAddress) };
    const first = await prepare(vote, who);
    assert.equal(first.status, 201, first.text);
    const cancelled = await app.request(
      "DELETE",
      `/api/v0/votes/${vote._id}/deposit/intents/${first.body.intent.id}`,
      { cookie: who.cookie },
    );
    assert.equal(cancelled.status, 200, cancelled.text);

    // The maximum value size drops while the cancelled intent is still valid, so its input, which
    // the next transaction must spend, carries more tokens than one change output may now hold.
    chain.state.params.maxValueSize = 4000;
    setDepositChain(chain);
    const res = await prepare(vote, who);
    assert.equal(res.status, 422, res.text);
    assert.equal(res.body.code, "TOO_MANY_TOKENS");
  });

  test("refuses with TX_TOO_LARGE when the transaction would exceed the maximum size", async () => {
    const line = "m".repeat(64);
    const vote = await createVote({ messageLines: Array.from({ length: 120 }, () => line) });
    const who = await proposer(10n);
    const heavy = [1, 2].map(() =>
      chain.addUtxo({ address: who.wallet.address, lovelace: 600n * ADA, assets: tokens(128) }),
    );
    const res = await prepare(vote, who, { utxoRefs: [who.ref, ...heavy] });
    assert.equal(res.status, 422, res.text);
    assert.equal(res.body.code, "TX_TOO_LARGE");

    const plain = chain.addUtxo({ address: who.wallet.address, lovelace: 2000n * ADA });
    const built = await prepare(vote, who, { utxoRefs: [plain] });
    assert.equal(built.status, 201, built.text);
  });

  test("takes amounts and addresses from the chain, never from the request", async () => {
    const vote = await createVote();
    const who = await proposer(1500n);
    const res = await prepare(vote, who, {
      utxoRefs: [who.ref],
      amounts: { [who.ref]: "999999999999" },
      address: newWallet().address,
    });
    assert.equal(res.status, 201, res.text);
    const stored = await DepositIntent.findById(res.body.intent.id).lean();
    assert.equal(stored.inputs[0].lovelace, String(1500n * ADA));
    assert.equal(stored.inputs[0].address, who.wallet.address);
  });

  test("a provider failure answers 503 with Retry-After", async () => {
    const vote = await createVote();
    const who = await proposer();
    const state = await stateOf(vote, who.cookie);
    for (const what of ["tip", "utxos", "params"]) {
      setDepositChain(chain); // forgets the parameters read for the state route
      chain.state.failing = new Set([what]);
      const res = await app.request("POST", `/api/v0/votes/${vote._id}/deposit/intents`, {
        cookie: who.cookie,
        body: {
          utxoRefs: [who.ref],
          walletName: "w",
          acknowledgement: {
            version: state.body.acknowledgement.version,
            hash: state.body.acknowledgement.hash,
          },
        },
      });
      assert.equal(res.status, 503, `${what}: ${res.text}`);
      assert.equal(res.body.code, "PROVIDER_UNAVAILABLE");
      assert.ok(Number(res.headers["retry-after"]) > 0);
    }
  });

  test("cancel voids only a prepared intent", async () => {
    const vote = await createVote();
    const who = await proposer();
    const first = await prepare(vote, who);
    await DepositIntent.updateOne(
      { _id: first.body.intent.id },
      { $set: { state: "submitting", signedTxHex: first.body.tx } },
    );
    const res = await app.request(
      "DELETE",
      `/api/v0/votes/${vote._id}/deposit/intents/${first.body.intent.id}`,
      { cookie: who.cookie },
    );
    assert.equal(res.status, 409, res.text);
    assert.equal(res.body.code, "INTENT_NOT_PREPARED");
    const other = await proposer();
    const foreign = await app.request(
      "DELETE",
      `/api/v0/votes/${vote._id}/deposit/intents/${first.body.intent.id}`,
      { cookie: other.cookie },
    );
    assert.equal(foreign.status, 404);
  });

  test("lists a vote's intents with their states for its administrators only", async () => {
    const admin = newWallet();
    const vote = await createVote({}, { admins: [admin.stakeAddress] });
    const who = await proposer();
    await prepare(vote, who);
    const adminCookie = await sessionCookie(admin.stakeAddress);
    const res = await app.request("GET", `/api/v0/votes/${vote._id}/deposit/intents`, {
      cookie: adminCookie,
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.length, 1);
    assert.equal(res.body.data[0].state, "prepared");
    assert.equal(res.body.data[0].proposerId, who.wallet.stakeAddress);
    assert.equal(res.body.data[0].tx, undefined);
    assert.ok(!res.text.includes((await DepositIntent.findOne().lean()).bodyHex));
    const filtered = await app.request(
      "GET",
      `/api/v0/votes/${vote._id}/deposit/intents?state=voided`,
      { cookie: adminCookie },
    );
    assert.equal(filtered.body.data.length, 0);
    const refused = await app.request("GET", `/api/v0/votes/${vote._id}/deposit/intents`, {
      cookie: who.cookie,
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, "NOT_VOTE_ADMIN");
  });

  test("keeps the wallet path off while the one-live-intent index is missing", async () => {
    const vote = await createVote();
    const who = await proposer();
    await DepositIntent.collection.dropIndex("one_live_intent_per_proposer_and_vote");
    resetLiveIntentIndexCheck();
    try {
      const res = await prepare(vote, who);
      assert.equal(res.body.code, "DEPOSIT_UNAVAILABLE");
    } finally {
      await DepositIntent.createIndexes();
      resetLiveIntentIndexCheck();
    }
  });
});
