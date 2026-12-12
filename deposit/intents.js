import { isDeepStrictEqual } from "node:util";

import { DepositIntent, LIVE_INTENT_INDEX, LIVE_INTENT_STATES } from "../schema/DepositIntent.js";

/** The only state changes an intent can make. */
export const TRANSITIONS = Object.freeze({
  prepared: Object.freeze(["submitting", "voided"]),
  voided: Object.freeze([]),
  submitting: Object.freeze(["submitted", "confirmed", "expired"]),
  submitted: Object.freeze(["on_chain", "confirmed", "expired"]),
  on_chain: Object.freeze(["confirmed", "submitted"]),
  confirmed: Object.freeze([]),
  expired: Object.freeze([]),
});

/**
 * @param {string} from
 * @param {string} to
 * @returns {boolean} whether the table allows the change
 */
export function canTransition(from, to) {
  return Boolean(TRANSITIONS[from]?.includes(to));
}

/**
 * Moves an intent from one state to another with a conditional update on its current state. Live
 * states get `live: true`; terminal states unset it.
 *
 * @param {import("mongoose").Types.ObjectId|string} intentId
 * @param {string} from - the state the intent must be in
 * @param {string} to
 * @param {{ set?: object, unset?: object, inc?: object, filter?: object }} [options] - further
 *   fields to set, unset or increment, and further conditions the update requires
 * @returns {Promise<object|null>} the updated intent, or null when it was not in `from` (or did not
 *   meet `filter`)
 * @throws {Error} when the table has no such transition
 */
export async function transitionIntent(
  intentId,
  from,
  to,
  { set = {}, unset = {}, inc = {}, filter = {} } = {},
) {
  if (!canTransition(from, to)) throw new Error(`No intent transition from ${from} to ${to}`);
  const $set = { ...set, state: to };
  const $unset = { ...unset };
  if (LIVE_INTENT_STATES.includes(to)) $set.live = true;
  else $unset.live = "";
  const update = { $set };
  if (Object.keys($unset).length > 0) update.$unset = $unset;
  if (Object.keys(inc).length > 0) update.$inc = inc;
  return DepositIntent.findOneAndUpdate({ ...filter, _id: intentId, state: from }, update, {
    returnDocument: "after",
  }).lean();
}

/**
 * Updates fields of an intent only while it is in `state`. Never changes the state.
 *
 * @param {import("mongoose").Types.ObjectId|string} intentId
 * @param {string} state
 * @param {{ set?: object, unset?: object, inc?: object, filter?: object }} [options]
 * @returns {Promise<object|null>} the updated intent, or null when it was not in `state`
 */
export async function updateIntentInState(
  intentId,
  state,
  { set = {}, unset = {}, inc = {}, filter = {} } = {},
) {
  if (Object.hasOwn(set, "state") || Object.hasOwn(set, "live") || Object.hasOwn(unset, "live")) {
    throw new Error("updateIntentInState never changes the state");
  }
  const update = {};
  if (Object.keys(set).length > 0) update.$set = set;
  if (Object.keys(unset).length > 0) update.$unset = unset;
  if (Object.keys(inc).length > 0) update.$inc = inc;
  return DepositIntent.findOneAndUpdate({ ...filter, _id: intentId, state }, update, {
    returnDocument: "after",
  }).lean();
}

/** `txhash#index` of an input. */
export function refOfInput(input) {
  return `${String(input.txHash).toLowerCase()}#${input.index}`;
}

/**
 * Inputs as resolved on chain, for storing: amounts become decimal strings.
 *
 * @param {import("@lerna-labs/ekklesia-helpers/cardano").ChainUtxo[]} utxos
 */
export function inputsForStore(utxos) {
  return utxos.map((u) => ({
    txHash: u.txHash,
    index: u.index,
    address: u.address,
    lovelace: u.lovelace.toString(),
    assets: u.assets.map((a) => ({
      policyId: a.policyId,
      assetName: a.assetName,
      quantity: a.quantity.toString(),
    })),
    datumHash: u.datumHash,
    inlineDatum: u.inlineDatum,
    referenceScriptHash: u.referenceScriptHash,
  }));
}

/**
 * Stored inputs as the helpers take them: amounts as bigints, unspent as they were at build time.
 *
 * @param {object[]} inputs
 * @returns {import("@lerna-labs/ekklesia-helpers/cardano").ChainUtxo[]}
 */
export function inputsFromStore(inputs) {
  return inputs.map((u) => ({
    txHash: u.txHash,
    index: u.index,
    address: u.address,
    lovelace: BigInt(u.lovelace),
    assets: (u.assets ?? []).map((a) => ({
      policyId: a.policyId,
      assetName: a.assetName ?? "",
      quantity: BigInt(a.quantity),
    })),
    datumHash: u.datumHash ?? null,
    inlineDatum: u.inlineDatum ?? null,
    referenceScriptHash: u.referenceScriptHash ?? null,
    spent: false,
  }));
}

/**
 * The requirement, inputs, validity and protocol parameters stored on an intent, as the helpers'
 * shape and witness checks take them.
 *
 * @param {object} intent
 * @returns {import("@lerna-labs/ekklesia-helpers/cardano").DepositTxExpectation}
 */
export function expectationOf(intent) {
  const r = intent.requirement;
  const pp = intent.protocolParams;
  return {
    requirement: {
      networkId: r.networkId,
      stakeKeyHash: r.stakeKeyHash,
      cosignerKeyHash: intent.cosignerKeyHash,
      treasuryDonation: BigInt(r.treasuryDonation),
      payment: r.payment ? { address: r.payment.address, amount: BigInt(r.payment.amount) } : null,
      message: { lines: [...(r.messageLines ?? [])], code: r.depositCode },
    },
    inputs: inputsFromStore(intent.inputs),
    ttl: intent.ttl,
    invalidBefore: intent.invalidBefore,
    protocolParams: {
      minFeeA: BigInt(pp.minFeeA),
      minFeeB: BigInt(pp.minFeeB),
      coinsPerUtxoByte: BigInt(pp.coinsPerUtxoByte),
      maxTxSize: pp.maxTxSize,
      maxValueSize: pp.maxValueSize,
    },
  };
}

/**
 * The intent as a proposer sees it.
 *
 * @param {object|null} intent
 * @returns {object|null}
 */
export function publicIntent(intent) {
  if (!intent) return null;
  return {
    id: String(intent._id),
    voteId: String(intent.voteId),
    state: intent.state,
    txId: intent.txId,
    validityEndTime: intent.validityEndTime ? new Date(intent.validityEndTime).toISOString() : null,
    validityEndSlot: intent.ttl,
    invalidBefore: intent.invalidBefore ?? null,
    cosignerKeyHash: intent.cosignerKeyHash,
    fee: intent.fee,
    treasuryDonation: intent.requirement?.treasuryDonation ?? "0",
    depositAddress: intent.requirement?.payment?.address ?? null,
    depositAmount: intent.requirement?.payment?.amount ?? "0",
    inputs: (intent.inputs ?? []).map(refOfInput),
    acknowledgement: intent.acknowledgement
      ? {
          version: intent.acknowledgement.version,
          hash: intent.acknowledgement.hash,
          acceptedAt: intent.acknowledgement.acceptedAt,
        }
      : null,
    confirmations: intent.confirmations ?? null,
    voidReason: intent.voidReason ?? null,
    createdAt: intent.createdAt,
    signedAt: intent.signedAt ?? null,
    confirmedAt: intent.confirmedAt ?? null,
    voidedAt: intent.voidedAt ?? null,
    expiredAt: intent.expiredAt ?? null,
  };
}

/**
 * The intent as a vote administrator sees it in the intent list: the proposer, the key, and the
 * submission and settlement record, without transaction bytes.
 *
 * @param {object} intent
 * @returns {object}
 */
export function adminIntent(intent) {
  return {
    ...publicIntent(intent),
    proposerId: intent.proposerId,
    walletName: intent.walletName ?? "",
    requiredInput: intent.requiredInput ?? null,
    submissionCount: intent.submissionCount ?? 0,
    lastSubmittedAt: intent.lastSubmittedAt ?? null,
    lastSubmitOutcome: intent.lastSubmitOutcome ?? null,
    lastSubmitDetail: intent.lastSubmitDetail ?? null,
    includedHeight: intent.includedHeight ?? null,
    expiryObservedAt: intent.expiryObservedAt ?? null,
    signedBytesKept: Boolean(intent.signedTxHex),
    alerts: {
      overdueAt: intent.alerts?.overdueAt ?? null,
      leftChainAfterConfirmedAt: intent.alerts?.leftChainAfterConfirmedAt ?? null,
      submitRejectedAt: intent.alerts?.submitRejectedAt ?? null,
    },
    lastSettledAt: intent.lastSettledAt ?? null,
    lastSettleError: intent.lastSettleError ?? null,
    updatedAt: intent.updatedAt,
  };
}

let liveIndexCheck = null;

/**
 * Checks that the index allowing one live intent per proposer exists with its key, uniqueness and
 * filter. The result is kept; the wallet path stays off until a check passes.
 *
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function checkLiveIntentIndex() {
  let indexes;
  try {
    indexes = await DepositIntent.collection.indexes();
  } catch {
    liveIndexCheck = {
      ok: false,
      reason: "the depositintents collection or its indexes are missing",
    };
    return liveIndexCheck;
  }
  const found = indexes.some(
    (ix) =>
      isDeepStrictEqual({ ...ix.key }, LIVE_INTENT_INDEX.key) &&
      ix.unique === true &&
      isDeepStrictEqual(
        { ...ix.partialFilterExpression },
        LIVE_INTENT_INDEX.partialFilterExpression,
      ),
  );
  liveIndexCheck = found
    ? { ok: true }
    : {
        ok: false,
        reason: `no unique index on { proposerId: 1, voteId: 1 } with the filter { live: true }`,
      };
  return liveIndexCheck;
}

/**
 * Whether the live-intent index has been found, checking once if no check has passed yet.
 *
 * @returns {Promise<boolean>}
 */
export async function liveIntentIndexReady() {
  if (liveIndexCheck?.ok) return true;
  const result = await checkLiveIntentIndex();
  return result.ok;
}

/** Forgets the last index check, for tests. */
export function resetLiveIntentIndexCheck() {
  liveIndexCheck = null;
}
