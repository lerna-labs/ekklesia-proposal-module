import { ProviderError } from "@lerna-labs/ekklesia-helpers/cardano";

import { DepositIntent, LIVE_INTENT_STATES } from "../schema/DepositIntent.js";
import { depositChain } from "./chain.js";
import { refOfInput, transitionIntent, updateIntentInState } from "./intents.js";

/** Confirmations at which a deposit counts. */
export const CONFIRMATIONS_REQUIRED = 10;
/** Slots of validity the wallet needs to sign and the witness step needs to submit. */
export const MIN_VALIDITY_SLOTS = 300;
/** Seconds past the validity end before a transaction can be declared expired, or is overdue. */
export const EXPIRY_GRACE_SECONDS = 300;
/** Seconds of provider tip between the two passes that declare an intent expired. */
export const EXPIRY_PASS_GAP_SECONDS = 60;
/** Blocks past inclusion for which a confirmed transaction's signed bytes are kept and watched. */
export const SIGNED_BYTES_KEEP_BLOCKS = 2160;

/** Forgets a first expiry observation, so that expiry needs two fresh passes. */
const CLEAR_EXPIRY = Object.freeze({ expiryObservedAt: null, expiryObservedSlot: null });

/** States the sweep and the state route advance. */
export const SETTLEABLE_STATES = [...LIVE_INTENT_STATES, "confirmed"];

/**
 * Raises an operator alert for an intent, once: the alert's time is recorded on the intent with a
 * conditional update, and only the update that sets it logs.
 */
async function alertOnce(intent, alert, message) {
  const updated = await DepositIntent.findOneAndUpdate(
    { _id: intent._id, state: intent.state, [`alerts.${alert}`]: null },
    { $set: { [`alerts.${alert}`]: new Date() } },
    { returnDocument: "after" },
  ).lean();
  if (updated) {
    console.error(
      `[deposit-alert] ${message} (intent ${intent._id}, transaction ${intent.txId}, state ${intent.state})`,
    );
  }
  return updated ?? intent;
}

/**
 * Submits an intent's stored signed bytes and records what the node said. `accepted` moves a
 * `submitting` intent to `submitted`; `inputs_spent`, `rejected` and `unknown` change no state and
 * are settled by reading the chain.
 *
 * @param {object} intent - a lean intent in `submitting`, `submitted` or `confirmed`
 * @param {import("./chain.js").DepositChain} chain
 * @returns {Promise<object>} the intent as stored afterwards
 */
export async function submitSigned(intent, chain) {
  let result;
  try {
    result = await chain.submit(intent.signedTxHex);
  } catch {
    result = { outcome: "unknown", detail: "submission failed" };
  }
  const record = {
    lastSubmittedAt: new Date(),
    lastSubmitOutcome: result.outcome,
    lastSubmitDetail: result.detail ? String(result.detail).slice(0, 500) : null,
  };
  const inc = { submissionCount: 1 };
  if (result.outcome === "accepted" && intent.state === "submitting") {
    const moved = await transitionIntent(intent._id, "submitting", "submitted", {
      set: record,
      inc,
    });
    if (moved) return moved;
  }
  const updated = await updateIntentInState(intent._id, intent.state, { set: record, inc });
  if (result.outcome === "rejected" && updated) {
    return alertOnce(updated, "submitRejectedAt", "A node rejected the deposit transaction");
  }
  return updated ?? intent;
}

/** Moves an intent seen on chain to `on_chain` or `confirmed`. */
async function recordOnChain(intent, confirmations, tip) {
  const includedHeight = tip.blockHeight - confirmations;
  if (confirmations >= CONFIRMATIONS_REQUIRED) {
    return transitionIntent(intent._id, intent.state, "confirmed", {
      set: { ...CLEAR_EXPIRY, confirmations, includedHeight, confirmedAt: new Date() },
    });
  }
  let current = intent;
  if (current.state === "submitting") {
    current =
      (await transitionIntent(current._id, "submitting", "submitted", {
        set: { lastSubmitOutcome: "accepted" },
      })) ?? null;
    if (!current) return null;
  }
  if (current.state === "submitted") {
    return transitionIntent(current._id, "submitted", "on_chain", {
      set: { ...CLEAR_EXPIRY, confirmations, includedHeight },
    });
  }
  return updateIntentInState(current._id, "on_chain", { set: { confirmations, includedHeight } });
}

/**
 * The expiry check for a transaction absent from the chain more than 300 seconds past its validity
 * end: every input must be unspent or spent by another transaction, on two passes whose provider
 * tips are at least 60 slots apart.
 */
async function checkExpiry(intent, tip, chain) {
  const refs = intent.inputs.map(refOfInput);
  const utxos = await chain.utxos(refs);
  // Read after the inputs: an input seen spent while the transaction is still absent was spent by another.
  const status = await chain.txStatus(intent.txId);
  if (status.confirmations !== null) return recordOnChain(intent, status.confirmations, tip);
  const known = new Set(utxos.map((u) => `${String(u.txHash).toLowerCase()}#${u.index}`));
  const allKnown = refs.every((ref) => known.has(ref));
  if (!allKnown) {
    return (await updateIntentInState(intent._id, intent.state, { set: CLEAR_EXPIRY })) ?? intent;
  }
  if (intent.expiryObservedSlot == null) {
    return (
      (await updateIntentInState(intent._id, intent.state, {
        set: { expiryObservedAt: new Date(), expiryObservedSlot: tip.slot },
        filter: { expiryObservedSlot: null },
      })) ?? intent
    );
  }
  if (tip.slot - intent.expiryObservedSlot < EXPIRY_PASS_GAP_SECONDS) return intent;
  return transitionIntent(intent._id, intent.state, "expired", {
    set: { expiredAt: new Date() },
    filter: { expiryObservedSlot: intent.expiryObservedSlot },
  });
}

/** `submitting` or `submitted`: follow the transaction until it lands or provably cannot. */
async function settleInFlight(intent, tip, chain) {
  const status = await chain.txStatus(intent.txId);
  if (status.confirmations !== null) return recordOnChain(intent, status.confirmations, tip);
  if (tip.slot < intent.ttl) {
    // Absent while its validity is open: submit the same bytes again.
    return submitSigned(intent, chain);
  }
  let current = intent;
  if (tip.slot - intent.ttl > EXPIRY_GRACE_SECONDS) {
    current = await alertOnce(
      current,
      "overdueAt",
      "Deposit transaction not on chain more than 300 seconds after its validity end",
    );
    if (current.state !== intent.state) return current;
    return checkExpiry(current, tip, chain);
  }
  return current;
}

/** `on_chain`: count confirmations, or return to `submitted` after a rollback. */
async function settleOnChain(intent, tip, chain) {
  const status = await chain.txStatus(intent.txId);
  if (status.confirmations !== null) return recordOnChain(intent, status.confirmations, tip);
  const back = await transitionIntent(intent._id, "on_chain", "submitted", {
    set: { confirmations: null, includedHeight: null },
  });
  if (!back) return null;
  return tip.slot < back.ttl ? submitSigned(back, chain) : back;
}

/** `confirmed`: keep the signed bytes for 2,160 blocks and watch the transaction until then. */
async function settleConfirmed(intent, tip, chain) {
  if (!intent.signedTxHex) return intent;
  const status = await chain.txStatus(intent.txId);
  if (status.confirmations !== null) {
    const includedHeight = tip.blockHeight - status.confirmations;
    if (status.confirmations >= SIGNED_BYTES_KEEP_BLOCKS) {
      return updateIntentInState(intent._id, "confirmed", {
        set: { confirmations: status.confirmations, includedHeight, bytesPrunedAt: new Date() },
        unset: { signedTxHex: "", walletWitnessSetHex: "" },
      });
    }
    return updateIntentInState(intent._id, "confirmed", {
      set: { confirmations: status.confirmations, includedHeight },
    });
  }
  if (
    intent.includedHeight != null &&
    tip.blockHeight - intent.includedHeight >= SIGNED_BYTES_KEEP_BLOCKS
  ) {
    return updateIntentInState(intent._id, "confirmed", {
      set: { bytesPrunedAt: new Date() },
      unset: { signedTxHex: "", walletWitnessSetHex: "" },
    });
  }
  if (tip.slot < intent.ttl) return submitSigned(intent, chain);
  return alertOnce(
    intent,
    "leftChainAfterConfirmedAt",
    "Confirmed deposit transaction left the chain after its validity closed",
  );
}

/** `prepared`: void the intent once too little validity is left to sign and submit it. */
async function settlePrepared(intent, tip) {
  if (intent.ttl - tip.slot >= MIN_VALIDITY_SLOTS) return intent;
  return transitionIntent(intent._id, "prepared", "voided", {
    set: { voidedAt: new Date(), voidReason: "validity" },
  });
}

/**
 * Advances one intent from provider data. Idempotent: every change is a conditional update on the
 * state the intent was read in, so concurrent callers make each change once.
 *
 * A provider failure changes nothing and reports `unknown`: it is never read as "not found",
 * "unspent" or "expired".
 *
 * @param {object|import("mongoose").Types.ObjectId|string} intentOrId - a lean intent or its id
 * @param {{ chain?: import("./chain.js").DepositChain }} [options]
 * @returns {Promise<{ intent: object|null, outcome: "settled"|"unknown" }>} the intent as stored
 *   after this pass
 */
export async function settleIntent(intentOrId, { chain = depositChain() } = {}) {
  const id = intentOrId?._id ?? intentOrId;
  const intent = await DepositIntent.findById(id).lean();
  if (!intent || !SETTLEABLE_STATES.includes(intent.state)) return { intent, outcome: "settled" };
  if (intent.state === "confirmed" && !intent.signedTxHex) return { intent, outcome: "settled" };
  try {
    const tip = await chain.tip();
    let next;
    switch (intent.state) {
      case "prepared":
        next = await settlePrepared(intent, tip);
        break;
      case "submitting":
      case "submitted":
        next = await settleInFlight(intent, tip, chain);
        break;
      case "on_chain":
        next = await settleOnChain(intent, tip, chain);
        break;
      case "confirmed":
        next = await settleConfirmed(intent, tip, chain);
        break;
      default:
        next = intent;
    }
    const after = next ?? (await DepositIntent.findById(id).lean());
    if (after) {
      await DepositIntent.updateOne(
        { _id: id, state: after.state },
        { $set: { lastSettledAt: new Date(), lastSettleError: null } },
      );
    }
    return { intent: (await DepositIntent.findById(id).lean()) ?? after, outcome: "settled" };
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    await DepositIntent.updateOne(
      { _id: id, state: intent.state },
      { $set: { lastSettleError: "provider unavailable" } },
    );
    return { intent: await DepositIntent.findById(id).lean(), outcome: "unknown" };
  }
}

/**
 * Advances every intent of one proposer on one vote that the sweep would advance.
 *
 * @param {string} proposerId
 * @param {import("mongoose").Types.ObjectId|string} voteId
 * @param {{ chain?: import("./chain.js").DepositChain }} [options]
 * @returns {Promise<"settled"|"unknown">} `unknown` when any intent could not be read from the chain
 */
export async function settleProposer(proposerId, voteId, options = {}) {
  const intents = await DepositIntent.find({
    proposerId,
    voteId,
    $or: [{ live: true }, { state: "confirmed", signedTxHex: { $type: "string" } }],
  })
    .select("_id")
    .lean();
  const results = await Promise.all(intents.map((i) => settleIntent(i._id, options)));
  return results.some((r) => r.outcome === "unknown") ? "unknown" : "settled";
}

/**
 * One sweep: advances every live intent and every confirmed intent whose signed bytes are still
 * kept, a few at a time, each on its own.
 *
 * @param {{ chain?: import("./chain.js").DepositChain, concurrency?: number }} [options]
 * @returns {Promise<{ seen: number, unknown: number, failed: number }>}
 */
export async function sweepIntents({ chain, concurrency = 4 } = {}) {
  const ids = await DepositIntent.find({
    $or: [{ live: true }, { state: "confirmed", signedTxHex: { $type: "string" } }],
  })
    .select("_id")
    .lean();
  let next = 0;
  let unknown = 0;
  let failed = 0;
  async function worker() {
    while (next < ids.length) {
      const { _id } = ids[next++];
      try {
        const { outcome } = await settleIntent(_id, chain ? { chain } : {});
        if (outcome === "unknown") unknown++;
      } catch (err) {
        failed++;
        console.error(
          `[deposit-settle] Intent ${_id} could not be settled: ${err?.name ?? "Error"}`,
        );
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return { seen: ids.length, unknown, failed };
}

const SWEEP_INTERVAL_MS = 60_000;
let sweepTimer = null;
let sweeping = false;

/**
 * Starts the periodic sweep in one process of a cluster: where `NODE_APP_INSTANCE` is unset or
 * `0`. Nothing depends on it; the state route settles a proposer's intents when it is read.
 *
 * @param {{ isReady?: () => boolean }} [options] - skip a pass while this answers false
 * @returns {boolean} whether this process runs the sweep
 */
export function startSettlementSweep({ isReady = () => true } = {}) {
  const instance = String(process.env.NODE_APP_INSTANCE ?? "").trim();
  if (instance !== "" && instance !== "0") return false;
  if (sweepTimer) return true;
  sweepTimer = setInterval(async () => {
    if (sweeping || !isReady()) return;
    sweeping = true;
    try {
      const result = await sweepIntents();
      if (result.failed > 0) {
        console.error(`[deposit-settle] Sweep: ${result.failed} of ${result.seen} intents failed`);
      }
    } catch (err) {
      console.error(`[deposit-settle] Sweep failed: ${err?.name ?? "Error"}`);
    } finally {
      sweeping = false;
    }
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
  return true;
}

/** Stops the periodic sweep. */
export function stopSettlementSweep() {
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
}
