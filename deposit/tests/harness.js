// Shared setup for the deposit tests: a MongoDB database per test file, throwaway keys, a stubbed
// chain, a proposer wallet that signs, and an Express app with the vote and proposal routes.
//
// DB-backed tests need TEST_MONGODB_URI (for example mongodb://127.0.0.1:27017). CI runs a MongoDB
// service for them; without the variable they are skipped.

process.env.DISABLE_RATE_LIMIT = "1";
process.env.JWT_SECRET = process.env.JWT_SECRET || "deposit-tests-jwt-secret";
process.env.NETWORK_NAME = "preprod";
process.env.NETWORK_ID = "0";
process.env.INSTANCE_ID = "6f1c2b9a-3d4e-4f50-8a1b-2c3d4e5f6a7b";
delete process.env.DEPOSIT_WALLET_PATH_DISABLED;
delete process.env.PROPOSAL_SIGNER_TYPES;
delete process.env.WALLETSIGNER_USER_TYPES;

import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request as httpRequest } from "node:http";

import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import {
  AuxiliaryData,
  BaseAddress,
  BigNum,
  Credential,
  EnterpriseAddress,
  MetadataJsonSchema,
  PublicKey,
  RewardAddress,
  ScriptHash,
  decode_metadatum_to_json_str,
} from "@emurgo/cardano-serialization-lib-nodejs";
import { ProviderError, timeToSlot } from "@lerna-labs/ekklesia-helpers/cardano";

import { User } from "../../schema/User.js";
import { Vote } from "../../schema/Vote.js";
import { DepositIntent } from "../../schema/DepositIntent.js";
import { setDepositChain } from "../chain.js";
import { loadCosignerKeys, unloadCosignerKeys } from "../cosigner.js";
import { resetLiveIntentIndexCheck } from "../intents.js";

export const MONGO_URI = process.env.TEST_MONGODB_URI ?? "";
export const SKIP_DB = MONGO_URI ? false : "TEST_MONGODB_URI is not set";

/** Preprod protocol parameters with mainnet's fee settings. */
export const PARAMS = Object.freeze({
  epochNo: 200,
  minFeeA: 44n,
  minFeeB: 155381n,
  coinsPerUtxoByte: 4310n,
  maxTxSize: 16384,
  maxValueSize: 5000,
});

/** Connects mongoose to a database of its own for one test file. */
export async function connectTestDb(name) {
  const url = new URL(MONGO_URI);
  url.pathname = `/deposit_${name}_${process.pid}`;
  await mongoose.connect(url.toString(), { serverSelectionTimeoutMS: 5000 });
  await DepositIntent.createIndexes();
  resetLiveIntentIndexCheck();
}

/** Drops the test database and disconnects. */
export async function dropTestDb() {
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}

/** A throwaway Ed25519 key pair with its seed, public key and key hash as hex. */
export function newKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const vkey = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return {
    privateKey,
    seedHex: seed.toString("hex"),
    vkeyHex: vkey.toString("hex"),
    keyHash: PublicKey.from_bytes(vkey).hash().to_hex(),
    sign: (hashHex) => sign(null, Buffer.from(hashHex, "hex"), privateKey).toString("hex"),
  };
}

const keyDirs = [];

/**
 * Writes a key as a cardano-cli text envelope to a new file.
 *
 * @returns {string} the file path
 */
export function writeKeyFile(
  key,
  { mode = 0o600, type = "PaymentSigningKeyShelley_ed25519" } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "deposit-key-"));
  keyDirs.push(dir);
  const path = join(dir, "cosigner.skey");
  writeFileSync(path, JSON.stringify({ type, description: "", cborHex: `5820${key.seedHex}` }), {
    mode,
  });
  return path;
}

/** Removes every key file written by this process. */
export function removeKeyFiles() {
  for (const dir of keyDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** Loads a fresh co-signing key from a file and returns it. */
export function installCosigner() {
  const key = newKey();
  const path = writeKeyFile(key);
  process.env.DEPOSIT_COSIGNER_KEY_FILE = path;
  loadCosignerKeys();
  return { key, path };
}

export { unloadCosignerKeys };

/** A proposer's wallet on preprod: a payment key and a stake key. */
export function newWallet() {
  const payment = newKey();
  const stake = newKey();
  const paymentCred = Credential.from_keyhash(PublicKey.from_hex(payment.vkeyHex).hash());
  const stakeCred = Credential.from_keyhash(PublicKey.from_hex(stake.vkeyHex).hash());
  const address = BaseAddress.new(0, paymentCred, stakeCred).to_address().to_bech32();
  const stakeAddress = RewardAddress.new(0, stakeCred).to_address().to_bech32();
  return { payment, stake, address, stakeAddress };
}

/** An enterprise address of a key, which carries no stake key. */
export function enterpriseAddress(key) {
  return EnterpriseAddress.new(0, Credential.from_keyhash(PublicKey.from_hex(key.vkeyHex).hash()))
    .to_address()
    .to_bech32();
}

/** A base address paying to a script, with the wallet's stake key. */
export function scriptBaseAddress(wallet) {
  const script = Credential.from_scripthash(ScriptHash.from_hex("11".repeat(28)));
  const stakeCred = Credential.from_keyhash(PublicKey.from_hex(wallet.stake.vkeyHex).hash());
  return BaseAddress.new(0, script, stakeCred).to_address().to_bech32();
}

/** The CBOR of a witness set holding the given vkey witnesses. */
export function witnessSetHex(witnesses) {
  const items = witnesses.map(({ vkey, signature }) => `825820${vkey}5840${signature}`);
  if (items.length > 23) throw new Error("too many witnesses for this encoder");
  return `a100${(0x80 + items.length).toString(16)}${items.join("")}`;
}

/** The wallet's answer to signTx: witnesses of the listed keys over the transaction id. */
export function walletWitness(wallet, txId, { payment = true, stake = true } = {}) {
  const witnesses = [];
  if (payment)
    witnesses.push({ vkey: wallet.payment.vkeyHex, signature: wallet.payment.sign(txId) });
  if (stake) witnesses.push({ vkey: wallet.stake.vkeyHex, signature: wallet.stake.sign(txId) });
  return witnessSetHex(witnesses);
}

/** The label 674 `msg` lines of auxiliary data, or null without label 674. */
export function messageLinesOf(auxiliaryDataHex) {
  const entry = AuxiliaryData.from_hex(auxiliaryDataHex).metadata()?.get(BigNum.from_str("674"));
  if (!entry) return null;
  return JSON.parse(decode_metadatum_to_json_str(entry, MetadataJsonSchema.BasicConversions)).msg;
}

let utxoCounter = 0;

/** A UTxO reference that no other test uses. */
export function freshTxHash() {
  utxoCounter += 1;
  return `${process.pid.toString(16).padStart(8, "0")}${utxoCounter.toString(16).padStart(56, "0")}`;
}

/** A chain the routes read from, with state a test sets. */
export function makeChain({
  slot = slotOf(new Date()),
  blockHeight = 3_000_000,
  time = Math.floor(Date.now() / 1000),
} = {}) {
  const state = {
    tip: { hash: "ab".repeat(32), slot, blockHeight, epochNo: PARAMS.epochNo, time },
    params: { ...PARAMS },
    utxos: new Map(),
    status: new Map(),
    submits: [],
    submitOutcome: "accepted",
    failing: new Set(),
    calls: { utxos: 0, txStatus: 0, tip: 0 },
    hold: null,
  };
  const failIf = (what) => {
    if (state.failing.has(what) || state.failing.has("all")) {
      throw new ProviderError("stub", `${what} unavailable`);
    }
  };
  const chain = {
    state,
    async tip() {
      state.calls.tip += 1;
      failIf("tip");
      return { ...state.tip };
    },
    async protocolParams() {
      failIf("params");
      return { ...state.params };
    },
    async utxos(refs) {
      state.calls.utxos += 1;
      failIf("utxos");
      return refs
        .map((r) => state.utxos.get(r))
        .filter(Boolean)
        .map((u) => ({ ...u }));
    },
    async txStatus(txId) {
      state.calls.txStatus += 1;
      if (state.hold?.txId === txId) await state.hold.promise;
      failIf("txStatus");
      return { confirmations: state.status.has(txId) ? state.status.get(txId) : null };
    },
    async submit(txHex) {
      state.submits.push(txHex);
      if (state.failing.has("submit"))
        return { outcome: "unknown", txId: "ff".repeat(32), detail: "down" };
      return { outcome: state.submitOutcome, txId: "ee".repeat(32), detail: null };
    },
    /** Adds a UTxO and returns its reference. */
    addUtxo({
      address,
      lovelace,
      assets = [],
      datumHash = null,
      inlineDatum = null,
      referenceScriptHash = null,
      spent = false,
      txHash = freshTxHash(),
      index = 0,
    }) {
      const ref = `${txHash}#${index}`;
      state.utxos.set(ref, {
        txHash,
        index,
        address,
        lovelace: BigInt(lovelace),
        assets,
        datumHash,
        inlineDatum,
        referenceScriptHash,
        spent,
      });
      return ref;
    },
    spend(ref) {
      const u = state.utxos.get(ref);
      if (u) u.spent = true;
    },
  };
  setDepositChain(chain);
  return chain;
}

/** The preprod slot of a date. */
export function slotOf(date) {
  return timeToSlot(new Date(date), "preprod");
}

/**
 * A vote whose submission window holds the chain stub's default tip.
 *
 * @param {object} [depositOptions]
 * @param {object} [extra]
 */
export async function createVote(depositOptions = {}, extra = {}) {
  const now = Date.now();
  const start = new Date(now - 10 * 86_400_000);
  const end = new Date(now + 10 * 86_400_000);
  const vote = await Vote.create({
    title: "Deposit test vote",
    description: "A vote for the deposit tests",
    slug: `deposit-test-${new mongoose.Types.ObjectId()}`,
    admins: extra.admins ?? [],
    submissionStartDate: start,
    submissionEndDate: end,
    feedbackStartDate: start,
    feedbackEndDate: end,
    reviewStartDate: end,
    reviewEndDate: end,
    votingStartDate: end,
    votingEndDate: end,
    validationScript: "budget2026/validationScript.js",
    form: "default",
    commentsEnabled: true,
    depositOptions: {
      treasuryDonation: 1_000_000_000,
      depositAddress: "",
      depositAmount: 0,
      walletPathEnabled: true,
      acknowledgement: {
        version: "v1",
        text: "Donation {treasuryDonation} ada; deposit {depositAmount} ada to {depositAddress}; fee at most {feeCap} ada.",
        checkboxLabel: "I have read this",
      },
      ...depositOptions,
    },
    ...(extra.fields ?? {}),
  });
  return vote.toObject();
}

/** The vote's window in preprod slots. */
export function windowSlots(vote) {
  return {
    invalidBefore: slotOf(vote.submissionStartDate),
    invalidHereafter: slotOf(vote.submissionEndDate),
  };
}

/** A session cookie for a userId, with its User document. */
export async function sessionCookie(userId, { signType = "stake", multiSig = false } = {}) {
  await User.updateOne(
    { _id: userId },
    { $setOnInsert: { _id: userId, sessionVersion: 0 } },
    { upsert: true },
  );
  const payload = { userId, signType, sv: 0 };
  if (multiSig) payload.multiSig = true;
  const token = jwt.sign(payload, process.env.JWT_SECRET, { algorithm: "HS256", expiresIn: "1h" });
  return `token=${token}`;
}

/** Starts an app with the vote and proposal routes on a free port. */
export async function startApp() {
  const { default: votesRouter } = await import("../../routes/api/v0/votes.js");
  const { default: proposalsRouter } = await import("../../routes/api/v0/proposals.js");
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());
  app.use("/api/v0/votes", votesRouter);
  app.use("/api/v0/proposals", proposalsRouter);
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    close: () => new Promise((resolve) => server.close(resolve)),
    /**
     * Makes a request with Node's http module, so a test may stub fetch.
     *
     * @returns {Promise<{ status: number, headers: object, body: any, text: string }>}
     */
    request(method, path, { cookie, body } = {}) {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            method,
            path,
            headers: {
              ...(cookie ? { cookie } : {}),
              ...(payload
                ? { "content-type": "application/json", "content-length": payload.length }
                : {}),
            },
          },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => {
              const text = Buffer.concat(chunks).toString("utf8");
              let parsed;
              try {
                parsed = text ? JSON.parse(text) : null;
              } catch {
                parsed = null;
              }
              resolve({ status: res.statusCode, headers: res.headers, body: parsed, text });
            });
          },
        );
        req.on("error", reject);
        if (payload) req.write(payload);
        req.end();
      });
    },
  };
}
