import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { verify, createPublicKey } from "node:crypto";

import mongoose from "mongoose";

import {
  SKIP_DB,
  connectTestDb,
  createVote,
  dropTestDb,
  installCosigner,
  makeChain,
  newKey,
  newWallet,
  removeKeyFiles,
  sessionCookie,
  startApp,
  unloadCosignerKeys,
  walletWitness,
  writeKeyFile,
} from "./harness.js";
import * as cosignerModule from "../cosigner.js";
import {
  CosignRefusedError,
  cosignIntent,
  currentCosignerKeyHash,
  isCosignerKeyLoaded,
  loadCosignerKeys,
  loadedCosignerKeyHashes,
  reportCosignerKeyUse,
} from "../cosigner.js";
import { DepositIntent } from "../../schema/DepositIntent.js";
import { createReadinessHandler } from "../../helper/healthTiers.js";

const ADA = 1_000_000n;

describe("co-signing key", () => {
  afterEach(() => {
    unloadCosignerKeys();
    delete process.env.DEPOSIT_COSIGNER_KEY_FILE;
    delete process.env.DEPOSIT_COSIGNER_RETIRED_KEY_FILES;
  });
  after(() => removeKeyFiles());

  test("is read from the file the configuration names", () => {
    const key = newKey();
    process.env.DEPOSIT_COSIGNER_KEY_FILE = writeKeyFile(key);
    const loaded = loadCosignerKeys();
    assert.equal(loaded.currentKeyHash, key.keyHash);
    assert.equal(currentCosignerKeyHash(), key.keyHash);
  });

  test("is not loaded from a file others can read, a wrong envelope, or a missing file", () => {
    const quiet = console.error;
    const logged = [];
    console.error = (...args) => logged.push(args.join(" "));
    try {
      const key = newKey();
      for (const path of [
        writeKeyFile(key, { mode: 0o644 }),
        writeKeyFile(key, { mode: 0o640 }),
        writeKeyFile(key, { type: "StakeSigningKeyShelley_ed25519" }),
        "/nonexistent/deposit-cosigner.skey",
      ]) {
        process.env.DEPOSIT_COSIGNER_KEY_FILE = path;
        assert.equal(loadCosignerKeys().currentKeyHash, null, path);
      }
      assert.equal(logged.length, 4);
      for (const line of logged) assert.ok(!line.includes(key.seedHex));
    } finally {
      console.error = quiet;
    }
  });

  test("a retired key stays loaded beside the current one", () => {
    const retired = newKey();
    const current = newKey();
    process.env.DEPOSIT_COSIGNER_KEY_FILE = writeKeyFile(current);
    process.env.DEPOSIT_COSIGNER_RETIRED_KEY_FILES = `${writeKeyFile(retired)}, `;
    loadCosignerKeys();
    assert.equal(currentCosignerKeyHash(), current.keyHash);
    assert.ok(isCosignerKeyLoaded(retired.keyHash));
    assert.deepEqual(loadedCosignerKeyHashes().sort(), [current.keyHash, retired.keyHash].sort());
  });

  test("the module signs only through cosignIntent, which takes an intent id", () => {
    const exported = Object.keys(cosignerModule).sort();
    assert.deepEqual(exported, [
      "CosignRefusedError",
      "cosignIntent",
      "currentCosignerKeyHash",
      "isCosignerKeyLoaded",
      "loadCosignerKeys",
      "loadedCosignerKeyHashes",
      "reportCosignerKeyUse",
      "unloadCosignerKeys",
    ]);
    assert.equal(cosignIntent.length, 1);
  });

  test("/health publishes the key hash", async () => {
    const key = newKey();
    process.env.DEPOSIT_COSIGNER_KEY_FILE = writeKeyFile(key);
    loadCosignerKeys();
    const handler = createReadinessHandler({ checkDatabase: () => true, routesLoaded: () => true });
    let body;
    await handler({}, { status: () => ({ json: (b) => (body = b) }) });
    assert.equal(body.depositCosignerKeyHash, key.keyHash);
  });
});

describe("co-signing", { skip: SKIP_DB }, () => {
  let app;
  let chain;
  let cosigner;

  before(async () => {
    await connectTestDb("cosigner");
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

  async function prepared() {
    const vote = await createVote();
    const wallet = newWallet();
    const ref = chain.addUtxo({ address: wallet.address, lovelace: 2000n * ADA });
    const cookie = await sessionCookie(wallet.stakeAddress);
    const state = await app.request("GET", `/api/v0/votes/${vote._id}/deposit`, { cookie });
    const { version, hash } = state.body.acknowledgement;
    const res = await app.request("POST", `/api/v0/votes/${vote._id}/deposit/intents`, {
      cookie,
      body: { utxoRefs: [ref], walletName: "w", acknowledgement: { version, hash } },
    });
    return { vote, wallet, cookie, ref, intent: res.body.intent };
  }

  test("refuses an intent that is not prepared and claimed, or whose body does not match", async () => {
    const p = await prepared();
    await assert.rejects(cosignIntent(p.intent.id), CosignRefusedError);
    await DepositIntent.updateOne({ _id: p.intent.id }, { $set: { signingClaim: "x" } });
    const witness = await cosignIntent(p.intent.id);
    const publicKey = createPublicKey({
      key: {
        kty: "OKP",
        crv: "Ed25519",
        x: Buffer.from(witness.vkey, "hex").toString("base64url"),
      },
      format: "jwk",
    });
    assert.ok(
      verify(
        null,
        Buffer.from(p.intent.txId, "hex"),
        publicKey,
        Buffer.from(witness.signature, "hex"),
      ),
    );
    await DepositIntent.updateOne({ _id: p.intent.id }, { $set: { txId: "00".repeat(32) } });
    await assert.rejects(cosignIntent(p.intent.id), CosignRefusedError);
    await assert.rejects(cosignIntent(new mongoose.Types.ObjectId()), CosignRefusedError);
  });

  test("startup reports retired keys still in use and live intents whose key is missing", async () => {
    await DepositIntent.deleteMany({});
    const p = await prepared();
    const builtWith = cosigner;
    const retiredPath = process.env.DEPOSIT_COSIGNER_KEY_FILE;
    const quiet = { info: console.info, error: console.error };
    const lines = [];
    console.info = (...a) => lines.push(a.join(" "));
    console.error = (...a) => lines.push(a.join(" "));
    try {
      installCosigner();
      let report = await reportCosignerKeyUse();
      assert.deepEqual(report.missing, [builtWith.key.keyHash]);
      process.env.DEPOSIT_COSIGNER_RETIRED_KEY_FILES = retiredPath;
      loadCosignerKeys();
      report = await reportCosignerKeyUse();
      assert.deepEqual(report.retired, { [builtWith.key.keyHash]: 1 });
      assert.deepEqual(report.missing, []);
      await DepositIntent.updateOne(
        { _id: p.intent.id },
        { $set: { state: "voided" }, $unset: { live: "" } },
      );
      report = await reportCosignerKeyUse();
      assert.deepEqual(report.retired, { [builtWith.key.keyHash]: 0 });
    } finally {
      console.info = quiet.info;
      console.error = quiet.error;
      delete process.env.DEPOSIT_COSIGNER_RETIRED_KEY_FILES;
    }
  });

  test("the key appears in no log line, response, error message or environment value", async () => {
    const seed = Buffer.from(cosigner.key.seedHex, "hex");
    const forms = [
      cosigner.key.seedHex,
      cosigner.key.seedHex.toUpperCase(),
      seed.toString("base64"),
      seed.toString("base64url"),
      `5820${cosigner.key.seedHex}`,
    ];
    const output = [];
    const saved = {};
    for (const level of ["log", "info", "warn", "error", "debug"]) {
      saved[level] = console[level];
      console[level] = (...args) => {
        output.push(
          args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(" "),
        );
      };
    }
    const savedStdout = process.stdout.write.bind(process.stdout);
    const savedStderr = process.stderr.write.bind(process.stderr);
    process.stdout.write = (chunk, ...rest) => {
      output.push(String(chunk));
      return savedStdout(chunk, ...rest);
    };
    process.stderr.write = (chunk, ...rest) => {
      output.push(String(chunk));
      return savedStderr(chunk, ...rest);
    };
    const record = (res) => {
      output.push(JSON.stringify(res.headers), res.text);
      return res;
    };
    try {
      // Key loading, including refusals.
      loadCosignerKeys();
      process.env.DEPOSIT_COSIGNER_RETIRED_KEY_FILES = writeKeyFile(cosigner.key, { mode: 0o644 });
      loadCosignerKeys();
      delete process.env.DEPOSIT_COSIGNER_RETIRED_KEY_FILES;
      await reportCosignerKeyUse();

      const admin = newWallet();
      const vote = await createVote({}, { admins: [admin.stakeAddress] });
      const adminCookie = await sessionCookie(admin.stakeAddress);
      const wallet = newWallet();
      const ref = chain.addUtxo({ address: wallet.address, lovelace: 2000n * ADA });
      const cookie = await sessionCookie(wallet.stakeAddress);
      const base = `/api/v0/votes/${vote._id}`;
      const drep = await sessionCookie("drep1deposittestsession", { signType: "drep" });

      // Vote routes and the state route.
      record(await app.request("GET", base));
      record(await app.request("GET", `/api/v0/votes/${vote.slug}`));
      record(await app.request("GET", `/api/v0/votes?slug=${vote.slug}`));
      const state = record(await app.request("GET", `${base}/deposit`, { cookie }));
      record(await app.request("GET", `${base}/deposit`, { cookie: drep }));
      record(await app.request("GET", `${base}/deposit`));
      const ack = {
        version: state.body.acknowledgement.version,
        hash: state.body.acknowledgement.hash,
      };
      const prepare = (body, who = cookie) =>
        app.request("POST", `${base}/deposit/intents`, { cookie: who, body });

      // prepare refusals.
      record(await prepare({ utxoRefs: [ref], acknowledgement: ack }, drep));
      record(await prepare({ utxoRefs: [ref], acknowledgement: { version: "x", hash: "y" } }));
      record(await prepare({ utxoRefs: ["nope"], acknowledgement: ack }));
      record(await prepare({ utxoRefs: [`${"ab".repeat(32)}#0`], acknowledgement: ack }));
      chain.state.failing = new Set(["tip"]);
      record(await prepare({ utxoRefs: [ref], acknowledgement: ack }));
      chain.state.failing = new Set();
      const savedId = process.env.INSTANCE_ID;
      delete process.env.INSTANCE_ID;
      record(await prepare({ utxoRefs: [ref], acknowledgement: ack }));
      process.env.INSTANCE_ID = savedId;

      // prepare, then witness refusals and success.
      const ok = record(await prepare({ utxoRefs: [ref], walletName: "w", acknowledgement: ack }));
      const { id, txId } = ok.body.intent;
      const witness = (hex) =>
        app.request("POST", `${base}/deposit/intents/${id}/witness`, {
          cookie,
          body: { witness: hex },
        });
      record(await witness("zz"));
      record(await witness("deadbeef"));
      record(await witness(walletWitness(wallet, txId, { payment: false })));
      await DepositIntent.updateOne({ _id: id }, { $set: { signingClaim: "held" } });
      record(await witness(walletWitness(wallet, txId)));
      await DepositIntent.updateOne({ _id: id }, { $set: { signingClaim: null } });
      const signed = record(await witness(walletWitness(wallet, txId)));
      assert.equal(ok.status, 201);
      assert.equal(signed.status, 200);
      record(await witness(walletWitness(wallet, txId)));
      record(await app.request("DELETE", `${base}/deposit/intents/${id}`, { cookie }));
      record(
        await app.request("DELETE", `${base}/deposit/intents/${new mongoose.Types.ObjectId()}`, {
          cookie,
        }),
      );
      record(await app.request("GET", `${base}/deposit/intents`, { cookie: adminCookie }));
      record(await app.request("GET", `${base}/deposit/intents`, { cookie }));
      record(await app.request("GET", `${base}/deposit`, { cookie }));

      // A second intent refused for its stake key witness.
      const ref2 = chain.addUtxo({ address: wallet.address, lovelace: 2000n * ADA });
      const voteB = await createVote();
      const stateB = await app.request("GET", `/api/v0/votes/${voteB._id}/deposit`, { cookie });
      const okB = record(
        await app.request("POST", `/api/v0/votes/${voteB._id}/deposit/intents`, {
          cookie,
          body: {
            utxoRefs: [ref2],
            acknowledgement: {
              version: stateB.body.acknowledgement.version,
              hash: stateB.body.acknowledgement.hash,
            },
          },
        }),
      );
      record(
        await app.request(
          "POST",
          `/api/v0/votes/${voteB._id}/deposit/intents/${okB.body.intent.id}/witness`,
          {
            cookie,
            body: { witness: walletWitness(wallet, okB.body.intent.txId, { stake: false }) },
          },
        ),
      );

      // Refusals raised inside the signer.
      for (const intentId of [okB.body.intent.id, new mongoose.Types.ObjectId()]) {
        try {
          await cosignIntent(intentId);
        } catch (err) {
          output.push(`${err.message}\n${err.stack}`);
        }
      }

      // Health.
      const handler = createReadinessHandler({
        checkDatabase: () => true,
        routesLoaded: () => true,
      });
      await handler({}, { status: () => ({ json: (b) => output.push(JSON.stringify(b)) }) });
    } finally {
      for (const [level, fn] of Object.entries(saved)) console[level] = fn;
      process.stdout.write = savedStdout;
      process.stderr.write = savedStderr;
    }

    const text = output.join("\n");
    assert.ok(output.length > 30, "the run produced output to search");
    assert.ok(text.includes(cosigner.key.keyHash), "the key hash is published");
    for (const form of forms) {
      assert.equal(text.includes(form), false, `key bytes found in output as ${form.slice(0, 6)}…`);
      for (const [name, value] of Object.entries(process.env)) {
        assert.equal(String(value).includes(form), false, `key bytes found in ${name}`);
      }
    }
  });
});
