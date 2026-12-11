#!/usr/bin/env node
/**
 * Create the deposit intent indexes, including the unique partial index on
 * { proposerId, voteId } with the filter { live: true } that allows one live
 * intent per proposer and vote. The server checks at startup that this index
 * exists and keeps the wallet deposit path off until it does.
 *
 * Creating an index never drops one. Run it once per database before the
 * wallet deposit path is switched on, and again after an upgrade that adds an
 * index to schema/DepositIntent.js.
 *
 * Loads env from the repo root: `.env` (optional), then `.env.production`
 * when present (same pattern as other admin scripts).
 *
 * Usage (from repo root):
 *   node __scripts/admin/ensure-deposit-intent-index.mjs
 *   node __scripts/admin/ensure-deposit-intent-index.mjs --check-only
 */

import { existsSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import mongoose from "mongoose";

import { DepositIntent } from "../../schema/DepositIntent.js";
import { checkLiveIntentIndex } from "../../deposit/intents.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

mongoose.set("strictQuery", true);

/** Same rules as helper/dbManager.js / MONGO_URI. */
function buildMongoUri() {
  if (process.env.MONGO_URI) return process.env.MONGO_URI;
  const host = process.env.MONGODB_HOST || "localhost";
  const port = process.env.MONGODB_PORT || "27017";
  const database = process.env.MONGODB_DATABASE;
  const username = process.env.MONGODB_USERNAME;
  const password = process.env.MONGODB_PASSWORD;
  const authSource = process.env.MONGODB_AUTH_SOURCE || "admin";
  if (!database) throw new Error("MONGODB_DATABASE or MONGO_URI must be set");
  let uri = "mongodb://";
  if (username && password) {
    uri += `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`;
  }
  uri += `${host}:${port}/${database}`;
  if (username && password) uri += `?authSource=${authSource}`;
  return uri;
}

function loadEnv() {
  const envPath = path.join(repoRoot, ".env");
  const prodPath = path.join(repoRoot, ".env.production");
  if (existsSync(envPath)) dotenv.config({ path: envPath });
  if (existsSync(prodPath)) dotenv.config({ path: prodPath, override: true });
}

function parseArgs(argv) {
  let checkOnly = false;
  for (const a of argv.slice(2)) {
    if (a === "--help" || a === "-h") return { help: true };
    if (a === "--check-only") {
      checkOnly = true;
      continue;
    }
    console.error(`Unknown argument: ${a}`);
    process.exit(1);
  }
  return { checkOnly };
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    console.log(`Usage:
  node __scripts/admin/ensure-deposit-intent-index.mjs
  node __scripts/admin/ensure-deposit-intent-index.mjs --check-only

Creates the deposit intent indexes (unless --check-only), then reports whether
the one-live-intent index exists with its key and filter.`);
    process.exit(0);
  }

  loadEnv();
  await mongoose.connect(buildMongoUri());
  console.info("Connected to MongoDB");

  try {
    if (!opts.checkOnly) {
      await DepositIntent.createIndexes();
      console.info("DepositIntent.createIndexes() completed.");
    }
    const check = await checkLiveIntentIndex();
    if (!check.ok) {
      console.error(`One-live-intent index check failed: ${check.reason}`);
      process.exitCode = 1;
      return;
    }
    console.info("One-live-intent index present.");
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
