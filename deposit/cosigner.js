import { readFileSync, statSync } from "node:fs";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { FixedTransactionBody, PublicKey } from "@emurgo/cardano-serialization-lib-nodejs";

import { DepositIntent } from "../schema/DepositIntent.js";
import { DepositSignature } from "../schema/DepositSignature.js";

/** The text envelope type cardano-cli writes for a payment signing key. */
const KEY_ENVELOPE_TYPE = "PaymentSigningKeyShelley_ed25519";

/** DER prefix of a PKCS #8 Ed25519 private key; the 32-byte seed follows (RFC 8410). */
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Loaded keys by key hash. The private key is a KeyObject, which never prints its material. */
const keys = new Map();
let currentKeyHash = null;

/** A refusal to co-sign, with a reason that names no key material. */
export class CosignRefusedError extends Error {
  constructor(message) {
    super(message);
    this.name = "CosignRefusedError";
  }
}

/**
 * Reads one key file. Every failure is logged without the file's content or a parser message,
 * which could quote it.
 *
 * @param {string} path
 * @returns {{ keyHash: string, vkey: Buffer, privateKey: import("node:crypto").KeyObject }|null}
 */
function readKeyFile(path) {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    console.error(`[deposit-key] Key file ${path} cannot be read; it is not loaded`);
    return null;
  }
  if (!stat.isFile()) {
    console.error(`[deposit-key] Key file ${path} is not a file; it is not loaded`);
    return null;
  }
  if ((stat.mode & 0o077) !== 0) {
    console.error(
      `[deposit-key] Key file ${path} is readable or writable by group or others (mode ${(stat.mode & 0o777).toString(8)}); it is not loaded. Set mode 600.`,
    );
    return null;
  }
  let seed;
  try {
    const envelope = JSON.parse(readFileSync(path, "utf8"));
    const cborHex = typeof envelope?.cborHex === "string" ? envelope.cborHex : "";
    if (envelope?.type !== KEY_ENVELOPE_TYPE || !/^5820[0-9a-fA-F]{64}$/.test(cborHex)) {
      console.error(
        `[deposit-key] Key file ${path} is not a ${KEY_ENVELOPE_TYPE} text envelope; it is not loaded`,
      );
      return null;
    }
    seed = Buffer.from(cborHex.slice(4), "hex");
  } catch {
    console.error(`[deposit-key] Key file ${path} is not valid JSON; it is not loaded`);
    return null;
  }
  const der = Buffer.concat([PKCS8_ED25519_PREFIX, seed]);
  try {
    const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    const vkey = Buffer.from(createPublicKey(privateKey).export({ format: "jwk" }).x, "base64url");
    const keyHash = PublicKey.from_bytes(vkey).hash().to_hex();
    return { keyHash, vkey, privateKey };
  } catch {
    console.error(`[deposit-key] Key file ${path} does not hold a usable key; it is not loaded`);
    return null;
  } finally {
    seed.fill(0);
    der.fill(0);
  }
}

/**
 * Loads the co-signing keys from the files the configuration names: the current key from
 * DEPOSIT_COSIGNER_KEY_FILE and retired keys from DEPOSIT_COSIGNER_RETIRED_KEY_FILES, which stay
 * loaded to sign intents built with them. The keys are never read from an environment variable.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ currentKeyHash: string|null, keyHashes: string[] }}
 */
export function loadCosignerKeys(env = process.env) {
  keys.clear();
  currentKeyHash = null;
  const currentPath = String(env.DEPOSIT_COSIGNER_KEY_FILE ?? "").trim();
  const retiredPaths = String(env.DEPOSIT_COSIGNER_RETIRED_KEY_FILES ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (currentPath) {
    const key = readKeyFile(currentPath);
    if (key) {
      keys.set(key.keyHash, key);
      currentKeyHash = key.keyHash;
    }
  }
  for (const path of retiredPaths) {
    const key = readKeyFile(path);
    if (key && !keys.has(key.keyHash)) keys.set(key.keyHash, key);
  }
  if (currentKeyHash) {
    console.info(`[deposit-key] Co-signing key ${currentKeyHash} loaded`);
  }
  return { currentKeyHash, keyHashes: [...keys.keys()] };
}

/** Drops every loaded key. */
export function unloadCosignerKeys() {
  keys.clear();
  currentKeyHash = null;
}

/** @returns {string|null} the hash of the current co-signing key, or null when none is loaded */
export function currentCosignerKeyHash() {
  return currentKeyHash;
}

/**
 * @param {string} keyHash
 * @returns {boolean} whether a key with this hash is loaded, current or retired
 */
export function isCosignerKeyLoaded(keyHash) {
  return keys.has(keyHash);
}

/** @returns {string[]} hashes of every loaded key */
export function loadedCosignerKeyHashes() {
  return [...keys.keys()];
}

/**
 * Logs, for each retired key, how many live intents were built with it (a retired key can be
 * unconfigured once none are), and raises an alert for live intents whose key is not loaded.
 *
 * @returns {Promise<{ retired: Record<string, number>, missing: string[] }>}
 */
export async function reportCosignerKeyUse() {
  const inUse = await DepositIntent.aggregate([
    { $match: { live: true } },
    { $group: { _id: "$cosignerKeyHash", count: { $sum: 1 } } },
  ]);
  const counts = new Map(inUse.map((row) => [row._id, row.count]));
  const retired = {};
  for (const keyHash of keys.keys()) {
    if (keyHash === currentKeyHash) continue;
    retired[keyHash] = counts.get(keyHash) ?? 0;
    console.info(
      `[deposit-key] Retired key ${keyHash} has ${retired[keyHash]} live intent(s)${retired[keyHash] === 0 ? "; it can be unconfigured" : ""}`,
    );
  }
  const missing = [...counts.keys()].filter((keyHash) => !keys.has(keyHash));
  for (const keyHash of missing) {
    console.error(
      `[deposit-alert] ${counts.get(keyHash)} live intent(s) were built with key ${keyHash}, which is not loaded`,
    );
  }
  return { retired, missing };
}

/**
 * The one function that signs. It takes an intent id, loads that intent's stored body, and signs
 * the body's hash with the key the intent was built with. The intent must be `prepared` and
 * claimed by the witness request that calls this. An audit record is written before the key signs.
 *
 * @param {import("mongoose").Types.ObjectId|string} intentId
 * @returns {Promise<{ vkey: string, signature: string }>} the co-signing witness, as hex
 * @throws {CosignRefusedError} when the intent cannot be signed
 */
export async function cosignIntent(intentId) {
  const intent = await DepositIntent.findById(intentId)
    .select("state signingClaim bodyHex txId proposerId cosignerKeyHash")
    .lean();
  if (!intent) throw new CosignRefusedError("Intent not found");
  if (intent.state !== "prepared" || !intent.signingClaim) {
    throw new CosignRefusedError("Intent is not waiting for its co-signature");
  }
  const key = keys.get(intent.cosignerKeyHash);
  if (!key) throw new CosignRefusedError("The key this intent was built with is not loaded");
  const bodyHash = FixedTransactionBody.from_hex(intent.bodyHex).tx_hash().to_hex();
  if (bodyHash !== intent.txId) {
    throw new CosignRefusedError("The stored body does not hash to the stored transaction id");
  }
  await DepositSignature.create({
    intentId: intent._id,
    txId: intent.txId,
    proposerId: intent.proposerId,
    keyHash: intent.cosignerKeyHash,
    signedAt: new Date(),
  });
  const signature = sign(null, Buffer.from(bodyHash, "hex"), key.privateKey);
  return { vkey: key.vkey.toString("hex"), signature: signature.toString("hex") };
}
