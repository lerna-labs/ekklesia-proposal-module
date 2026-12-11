import mongoose from "mongoose";
const { Schema } = mongoose;

/** Every state an intent can be in. */
export const INTENT_STATES = [
  "prepared",
  "voided",
  "submitting",
  "submitted",
  "on_chain",
  "confirmed",
  "expired",
];

/** States in which the intent is live: it carries `live: true` and blocks a second live intent for the vote. */
export const LIVE_INTENT_STATES = ["prepared", "submitting", "submitted", "on_chain"];

/** Name, key and filter of the index that allows one live intent per proposer and vote. */
export const LIVE_INTENT_INDEX = {
  name: "one_live_intent_per_proposer_and_vote",
  key: { proposerId: 1, voteId: 1 },
  partialFilterExpression: { live: true },
};

const assetSchema = new Schema(
  {
    policyId: { type: String, required: true },
    assetName: { type: String, default: "" },
    /** Quantity as a decimal string. */
    quantity: { type: String, required: true },
  },
  { _id: false },
);

/** An input as resolved on chain when the transaction was built. Amounts are decimal strings. */
const inputSchema = new Schema(
  {
    txHash: { type: String, required: true },
    index: { type: Number, required: true },
    address: { type: String, required: true },
    lovelace: { type: String, required: true },
    assets: { type: [assetSchema], default: () => [] },
    datumHash: { type: String, default: null },
    inlineDatum: { type: String, default: null },
    referenceScriptHash: { type: String, default: null },
  },
  { _id: false },
);

const paymentSchema = new Schema(
  {
    address: { type: String, required: true },
    amount: { type: String, required: true },
  },
  { _id: false },
);

/**
 * A deposit intent: one deposit transaction the backend built for a proposer and a vote, from
 * `prepared` to a terminal state. Every state change is a conditional update on the current state
 * (deposit/intents.js).
 */
const depositIntentSchema = new Schema(
  {
    proposerId: { type: String, required: true },
    voteId: { type: Schema.Types.ObjectId, ref: "Vote", required: true },
    state: { type: String, enum: INTENT_STATES, required: true },
    /** true in a live state; unset in a terminal one. */
    live: { type: Boolean, required: false },

    /** blake2b-256 of `bodyHex`; the transaction id. */
    txId: { type: String, required: true },
    unsignedTxHex: { type: String, required: true },
    bodyHex: { type: String, required: true },
    auxiliaryDataHex: { type: String, required: true },
    inputs: { type: [inputSchema], required: true },
    paymentKeyHashes: { type: [String], required: true },
    fee: { type: String, required: true },
    invalidBefore: { type: Number, default: null },
    /** First slot at which the transaction is no longer valid. */
    ttl: { type: Number, required: true },
    /** The time of `ttl`, from the provider's tip when the transaction was built. */
    validityEndTime: { type: Date, required: true },
    /** Hash of the co-signing key the transaction names as a required signer. */
    cosignerKeyHash: { type: String, required: true },
    /** An input of the proposer's previous intent that this transaction also spends, if any. */
    requiredInput: { type: String, default: null },

    requirement: {
      networkId: { type: Number, required: true },
      stakeKeyHash: { type: String, required: true },
      treasuryDonation: { type: String, required: true },
      payment: { type: paymentSchema, default: null },
      messageLines: { type: [String], default: () => [] },
      depositCode: { type: String, required: true },
    },
    /** Protocol parameters the transaction was priced with. Amounts are decimal strings. */
    protocolParams: {
      epochNo: { type: Number },
      minFeeA: { type: String, required: true },
      minFeeB: { type: String, required: true },
      coinsPerUtxoByte: { type: String, required: true },
      maxTxSize: { type: Number, required: true },
      maxValueSize: { type: Number, required: true },
    },

    /** What the proposer accepted before the transaction was built. */
    acknowledgement: {
      version: { type: String, required: true },
      hash: { type: String, required: true },
      text: { type: String, required: true },
      checkboxLabel: { type: String, required: true },
      acceptedAt: { type: Date, required: true },
      subject: { type: String, required: true },
    },
    walletName: { type: String, default: "" },

    /** Set by the one witness request allowed to ask for the co-signature. */
    signingClaim: { type: String, default: null },
    signingClaimedAt: { type: Date, default: null },
    /** The wallet's witnesses that passed the check, as a witness set. */
    walletWitnessSetHex: { type: String, default: null },
    /** The signed transaction: stored body, merged witness set, stored auxiliary data. */
    signedTxHex: { type: String, default: null },
    signedAt: { type: Date, default: null },

    submissionCount: { type: Number, default: 0 },
    lastSubmittedAt: { type: Date, default: null },
    lastSubmitOutcome: { type: String, default: null },
    lastSubmitDetail: { type: String, default: null },

    confirmations: { type: Number, default: null },
    /** Block height of the block holding the transaction, as last observed. */
    includedHeight: { type: Number, default: null },
    confirmedAt: { type: Date, default: null },
    voidedAt: { type: Date, default: null },
    voidReason: {
      type: String,
      enum: [null, "cancel", "replacement", "validity", "stake_key_not_signed"],
      default: null,
    },
    expiredAt: { type: Date, default: null },
    /** First pass that found the transaction unable to land; expiry needs a second one. */
    expiryObservedAt: { type: Date, default: null },
    /** Provider tip slot of that first pass. */
    expiryObservedSlot: { type: Number, default: null },
    bytesPrunedAt: { type: Date, default: null },

    /** Operator alerts raised for this intent, each once. */
    alerts: {
      overdueAt: { type: Date, default: null },
      leftChainAfterConfirmedAt: { type: Date, default: null },
      submitRejectedAt: { type: Date, default: null },
    },

    lastSettledAt: { type: Date, default: null },
    lastSettleError: { type: String, default: null },
  },
  {
    timestamps: true,
    versionKey: false,
    collection: "depositintents",
    // Indexes are created by __scripts/admin/ensure-deposit-intent-index.mjs and checked at startup.
    autoIndex: false,
  },
);

depositIntentSchema.index(LIVE_INTENT_INDEX.key, {
  name: LIVE_INTENT_INDEX.name,
  unique: true,
  partialFilterExpression: LIVE_INTENT_INDEX.partialFilterExpression,
});
depositIntentSchema.index({ proposerId: 1, voteId: 1, createdAt: -1 });
depositIntentSchema.index({ voteId: 1, createdAt: -1 });
depositIntentSchema.index({ state: 1, updatedAt: 1 });

const DepositIntent = mongoose.model("DepositIntent", depositIntentSchema);
export { DepositIntent };
