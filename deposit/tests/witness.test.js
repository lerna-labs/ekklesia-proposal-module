import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

import { FixedTransaction } from "@emurgo/cardano-serialization-lib-nodejs";

import {
  SKIP_DB,
  PARAMS,
  connectTestDb,
  createVote,
  dropTestDb,
  installCosigner,
  makeChain,
  newWallet,
  removeKeyFiles,
  sessionCookie,
  startApp,
  unloadCosignerKeys,
  walletWitness,
} from "./harness.js";
import { DepositIntent } from "../../schema/DepositIntent.js";
import { DepositSignature } from "../../schema/DepositSignature.js";

const ADA = 1_000_000n;

describe("witness", { skip: SKIP_DB }, () => {
  let app;
  let chain;
  let cosigner;

  before(async () => {
    await connectTestDb("witness");
    app = await startApp();
  });
  after(async () => {
    await app?.close();
    await dropTestDb();
    removeKeyFiles();
  });
  beforeEach(() => {
    process.env.INSTANCE_ID = "6f1c2b9a-3d4e-4f50-8a1b-2c3d4e5f6a7b";
    chain = makeChain();
    cosigner = installCosigner();
  });
  afterEach(() => unloadCosignerKeys());

  /** A signed-in proposer with a prepared intent on a new vote. */
  async function prepared(depositOptions = {}) {
    const vote = await createVote(depositOptions);
    const wallet = newWallet();
    const ref = chain.addUtxo({ address: wallet.address, lovelace: 2000n * ADA });
    const cookie = await sessionCookie(wallet.stakeAddress);
    const state = await app.request("GET", `/api/v0/votes/${vote._id}/deposit`, { cookie });
    const { version, hash } = state.body.acknowledgement;
    const res = await app.request("POST", `/api/v0/votes/${vote._id}/deposit/intents`, {
      cookie,
      body: { utxoRefs: [ref], walletName: "w", acknowledgement: { version, hash } },
    });
    assert.equal(res.status, 201, res.text);
    return { vote, wallet, cookie, intent: res.body.intent, unsignedTx: res.body.tx };
  }

  function witness(p, witnessHex, cookie = p.cookie) {
    return app.request(
      "POST",
      `/api/v0/votes/${p.vote._id}/deposit/intents/${p.intent.id}/witness`,
      { cookie, body: { witness: witnessHex } },
    );
  }

  test("co-signs the stored body, assembles it unchanged, and submits it", async () => {
    const p = await prepared();
    const res = await witness(p, walletWitness(p.wallet, p.intent.txId));
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(Object.keys(res.body).sort(), ["intent", "tx"]);
    assert.equal(res.body.intent.state, "submitted");

    const stored = await DepositIntent.findById(p.intent.id).lean();
    const final = FixedTransaction.from_hex(res.body.tx);
    assert.equal(Buffer.from(final.raw_body()).toString("hex"), stored.bodyHex);
    assert.equal(Buffer.from(final.raw_auxiliary_data()).toString("hex"), stored.auxiliaryDataHex);
    assert.equal(final.transaction_hash().to_hex(), stored.txId);
    const vkeys = final.witness_set().vkeys();
    const signers = [];
    for (let i = 0; i < vkeys.len(); i++)
      signers.push(vkeys.get(i).vkey().public_key().hash().to_hex());
    assert.deepEqual(
      signers.sort(),
      [cosigner.key.keyHash, p.wallet.payment.keyHash, p.wallet.stake.keyHash].sort(),
    );
    // The ledger sizes the transaction without its one-byte validity flag.
    const sizedBytes = res.body.tx.length / 2 - 1;
    const minFee = PARAMS.minFeeA * BigInt(sizedBytes) + PARAMS.minFeeB;
    assert.ok(minFee <= BigInt(stored.fee), `min fee ${minFee} above ${stored.fee}`);

    assert.deepEqual(chain.state.submits, [res.body.tx]);
    // The submission's own answer names another id; the intent keeps the body hash.
    assert.equal(res.body.intent.txId, stored.txId);
    assert.equal(stored.signedTxHex, res.body.tx);

    const audit = await DepositSignature.find({ intentId: p.intent.id }).lean();
    assert.equal(audit.length, 1);
    assert.equal(audit[0].txId, stored.txId);
    assert.equal(audit[0].proposerId, p.wallet.stakeAddress);
    assert.equal(audit[0].keyHash, cosigner.key.keyHash);
    assert.ok(audit[0].signedAt instanceof Date);
  });

  test("accepts a whole transaction as the wallet's answer", async () => {
    const p = await prepared();
    const unsigned = FixedTransaction.from_hex(p.unsignedTx);
    const witnessHex = walletWitness(p.wallet, p.intent.txId);
    const whole = `84${Buffer.from(unsigned.raw_body()).toString("hex")}${witnessHex}f5${Buffer.from(
      unsigned.raw_auxiliary_data(),
    ).toString("hex")}`;
    const res = await witness(p, whole);
    assert.equal(res.status, 200, res.text);
  });

  test("a submission that is not accepted leaves the intent submitting", async () => {
    const p = await prepared();
    chain.state.submitOutcome = "inputs_spent";
    const res = await witness(p, walletWitness(p.wallet, p.intent.txId));
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.intent.state, "submitting");
  });

  test("a missing stake key witness voids the intent and points to the hash option", async () => {
    const p = await prepared();
    const res = await witness(p, walletWitness(p.wallet, p.intent.txId, { stake: false }));
    assert.equal(res.status, 422, res.text);
    assert.equal(res.body.code, "STAKE_KEY_NOT_SIGNED");
    assert.match(res.body.message, /did not sign with your stake key/);
    assert.match(res.body.message, /Start a new transaction/);
    assert.match(res.body.message, /transaction hash option/);
    const stored = await DepositIntent.findById(p.intent.id).lean();
    assert.equal(stored.state, "voided");
    assert.equal(stored.voidReason, "stake_key_not_signed");
    assert.equal(await DepositSignature.countDocuments({ intentId: p.intent.id }), 0);
    assert.equal(chain.state.submits.length, 0);
  });

  test("a missing payment key witness is refused and the intent stays prepared", async () => {
    const p = await prepared();
    const res = await witness(p, walletWitness(p.wallet, p.intent.txId, { payment: false }));
    assert.equal(res.status, 422, res.text);
    assert.equal(res.body.code, "WITNESS_MISSING");
    assert.equal((await DepositIntent.findById(p.intent.id).lean()).state, "prepared");
    assert.equal(await DepositSignature.countDocuments({ intentId: p.intent.id }), 0);
  });

  test("refuses an answer that is not a witness set", async () => {
    const p = await prepared();
    const res = await witness(p, "deadbeef");
    assert.equal(res.status, 400, res.text);
    assert.equal(res.body.code, "WITNESS_UNDECODABLE");
    const notHex = await witness(p, "zz");
    assert.equal(notHex.body.code, "INVALID_REQUEST");
  });

  test("refuses an intent of another proposer, or one that is not prepared", async () => {
    const p = await prepared();
    const other = newWallet();
    const res = await witness(
      p,
      walletWitness(other, p.intent.txId),
      await sessionCookie(other.stakeAddress),
    );
    assert.equal(res.status, 404);
    assert.equal(res.body.code, "INTENT_NOT_FOUND");

    await app.request("DELETE", `/api/v0/votes/${p.vote._id}/deposit/intents/${p.intent.id}`, {
      cookie: p.cookie,
    });
    const voided = await witness(p, walletWitness(p.wallet, p.intent.txId));
    assert.equal(voided.status, 409);
    assert.equal(voided.body.code, "INTENT_NOT_PREPARED");
  });

  test("with fewer than 300 slots of validity left, voids the intent and asks to start again", async () => {
    const p = await prepared();
    const stored = await DepositIntent.findById(p.intent.id).lean();
    chain.state.tip.slot = stored.ttl - 299;
    const res = await witness(p, walletWitness(p.wallet, p.intent.txId));
    assert.equal(res.status, 409, res.text);
    assert.equal(res.body.code, "VALIDITY_TOO_SHORT");
    assert.match(res.body.message, /Start a new transaction/);
    const after = await DepositIntent.findById(p.intent.id).lean();
    assert.equal(after.state, "voided");
    assert.equal(after.voidReason, "validity");
  });

  test("refuses as unavailable without the instance id", async () => {
    const p = await prepared();
    delete process.env.INSTANCE_ID;
    const res = await witness(p, walletWitness(p.wallet, p.intent.txId));
    assert.equal(res.status, 503, res.text);
    assert.equal(res.body.code, "INSTANCE_ID_NOT_SET");
    assert.equal((await DepositIntent.findById(p.intent.id).lean()).state, "prepared");
  });

  test("refuses as unavailable without a network that deposits support", async () => {
    const p = await prepared();
    process.env.NETWORK_NAME = "sanchonet";
    try {
      const res = await witness(p, walletWitness(p.wallet, p.intent.txId));
      assert.equal(res.status, 503, res.text);
      assert.equal(res.body.code, "NETWORK_NOT_SET");
      assert.equal((await DepositIntent.findById(p.intent.id).lean()).state, "prepared");
    } finally {
      process.env.NETWORK_NAME = "preprod";
    }
  });

  test("a provider failure answers 503 with Retry-After and changes nothing", async () => {
    const p = await prepared();
    chain.state.failing = new Set(["tip"]);
    const res = await witness(p, walletWitness(p.wallet, p.intent.txId));
    assert.equal(res.status, 503, res.text);
    assert.equal(res.body.code, "PROVIDER_UNAVAILABLE");
    assert.ok(Number(res.headers["retry-after"]) > 0);
    assert.equal((await DepositIntent.findById(p.intent.id).lean()).state, "prepared");
  });

  test("two simultaneous witness calls produce one co-signature and one submission", async () => {
    const p = await prepared();
    const answer = walletWitness(p.wallet, p.intent.txId);
    const results = await Promise.all([witness(p, answer), witness(p, answer), witness(p, answer)]);
    const ok = results.filter((r) => r.status === 200);
    assert.equal(ok.length, 1, results.map((r) => r.text).join("\n"));
    for (const r of results.filter((x) => x.status !== 200)) {
      assert.equal(r.status, 409);
      assert.ok(["INTENT_BUSY", "INTENT_NOT_PREPARED"].includes(r.body.code), r.text);
    }
    assert.equal(await DepositSignature.countDocuments({ intentId: p.intent.id }), 1);
    assert.equal(chain.state.submits.length, 1);
  });

  test("two simultaneous prepare calls for one proposer produce one intent", async () => {
    const vote = await createVote();
    const wallet = newWallet();
    const refs = [
      chain.addUtxo({ address: wallet.address, lovelace: 2000n * ADA }),
      chain.addUtxo({ address: wallet.address, lovelace: 2000n * ADA }),
    ];
    const cookie = await sessionCookie(wallet.stakeAddress);
    const state = await app.request("GET", `/api/v0/votes/${vote._id}/deposit`, { cookie });
    const { version, hash } = state.body.acknowledgement;
    const send = (ref) =>
      app.request("POST", `/api/v0/votes/${vote._id}/deposit/intents`, {
        cookie,
        body: { utxoRefs: [ref], walletName: "w", acknowledgement: { version, hash } },
      });
    const results = await Promise.all([send(refs[0]), send(refs[1]), send(refs[0])]);
    assert.equal(
      await DepositIntent.countDocuments({ proposerId: wallet.stakeAddress, live: true }),
      1,
    );
    const live = await DepositIntent.findOne({
      proposerId: wallet.stakeAddress,
      live: true,
    }).lean();
    for (const r of results) {
      assert.ok([200, 201, 409].includes(r.status), r.text);
      if (r.status === 409) assert.equal(r.body.code, "LIVE_INTENT_EXISTS");
      else assert.equal(r.body.intent.id, String(live._id));
    }
  });

  test("the database refuses a second live intent for one proposer and vote", async () => {
    const p = await prepared();
    const stored = await DepositIntent.findById(p.intent.id).lean();
    const { _id: _storedId, createdAt: _created, updatedAt: _updated, ...copy } = stored;
    await assert.rejects(
      DepositIntent.create({ ...copy, txId: "00".repeat(32) }),
      (err) => err?.code === 11000,
    );
    await DepositIntent.create({
      ...copy,
      state: "voided",
      live: undefined,
      txId: "01".repeat(32),
    });
  });

  test("an intent built with a retired key is signed with that key", async () => {
    const p = await prepared();
    const retiredPath = process.env.DEPOSIT_COSIGNER_KEY_FILE;
    const next = installCosigner();
    process.env.DEPOSIT_COSIGNER_RETIRED_KEY_FILES = retiredPath;
    const { loadCosignerKeys } = await import("../cosigner.js");
    loadCosignerKeys();
    try {
      const res = await witness(p, walletWitness(p.wallet, p.intent.txId));
      assert.equal(res.status, 200, res.text);
      const audit = await DepositSignature.findOne({ intentId: p.intent.id }).lean();
      assert.equal(audit.keyHash, cosigner.key.keyHash);
      assert.notEqual(audit.keyHash, next.key.keyHash);
    } finally {
      delete process.env.DEPOSIT_COSIGNER_RETIRED_KEY_FILES;
    }
  });
});
