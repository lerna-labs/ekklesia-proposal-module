import mongoose from "mongoose";
const { Schema } = mongoose;

/**
 * Audit record of one co-signature: written by deposit/cosigner.js before the key signs.
 */
const depositSignatureSchema = new Schema(
  {
    intentId: { type: Schema.Types.ObjectId, ref: "DepositIntent", required: true },
    txId: { type: String, required: true },
    proposerId: { type: String, required: true },
    keyHash: { type: String, required: true },
    signedAt: { type: Date, required: true },
  },
  { versionKey: false, collection: "depositsignatures" },
);

depositSignatureSchema.index({ intentId: 1 });

const DepositSignature = mongoose.model("DepositSignature", depositSignatureSchema);
export { DepositSignature };
