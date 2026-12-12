import { randomUUID } from "node:crypto";
import { Router } from "express";
import {
  assembleDepositTx,
  assertDepositTxShape,
  buildDepositTx,
  depositFeeCap,
} from "@lerna-labs/ekklesia-helpers/cardano";

import { Vote } from "../schema/Vote.js";
import { Proposal } from "../schema/Proposal.js";
import { DepositIntent } from "../schema/DepositIntent.js";
import { isAuthenticated, parsePagination, rejectDuplicateParams } from "../helper/middleWare.js";
import {
  authenticatedWriteLimiter,
  depositReadLimiter,
  preAuthLimiter,
} from "../helper/rateLimiters.js";
import { isProposalSigner, signerTypeOfUserId } from "../helper/signInSettings.js";
import { isDuplicateKeyError } from "../helper/mongoErrors.js";
import { currentProtocolParams, depositChain } from "./chain.js";
import {
  CosignRefusedError,
  cosignIntent,
  currentCosignerKeyHash,
  isCosignerKeyLoaded,
} from "./cosigner.js";
import { DEPOSIT_ERRORS, DepositRefusal, providerRefusal, sendRefusal } from "./errors.js";
import {
  adminIntent,
  expectationOf,
  inputsForStore,
  liveIntentIndexReady,
  publicIntent,
  refOfInput,
  transitionIntent,
  updateIntentInState,
} from "./intents.js";
import { MIN_VALIDITY_SLOTS, settleIntent, settleProposer, submitSigned } from "./settlement.js";
import { getDepositSettings } from "./settings.js";
import { stakeKeyHashOfUserId } from "./stakeKey.js";
import {
  acknowledgementConfigOf,
  depositPaymentOf,
  renderAcknowledgement,
  requiresDeposit,
  treasuryDonationOf,
  voteDepositCodeOf,
  voteDepositFields,
  voteWindowOf,
} from "./voteDeposit.js";

/** Most UTxO references `prepare` accepts. */
export const MAX_UTXO_REFS = 200;
/** Validity a new transaction gets after the tip, in slots, unless the vote's window ends first. */
const VALIDITY_SLOTS = 1800;
/** Longest wallet answer `witness` reads, in hex characters (a whole transaction at most 16 KiB). */
const MAX_WITNESS_HEX = 32_768;

const UTXO_REF = /^[0-9a-fA-F]{64}#(0|[1-9][0-9]{0,5})$/;
const HASH_HEX = /^[0-9a-f]{64}$/;
const HEX = /^(?:[0-9a-fA-F]{2})+$/;

/** Builder refusals a proposer can act on, and the code each answers with. */
const BUILD_REFUSALS = {
  NO_ELIGIBLE_INPUTS: "NO_ELIGIBLE_INPUTS",
  INSUFFICIENT_FUNDS: "INSUFFICIENT_FUNDS",
  TOO_MANY_INPUTS: "TOO_MANY_INPUTS",
  CHANGE_VALUE_TOO_LARGE: "TOO_MANY_TOKENS",
  TX_TOO_LARGE: "TX_TOO_LARGE",
  OUTSIDE_WINDOW: "OUTSIDE_WINDOW",
};
/** Builder refusals that come from the vote's configuration. */
const BUILD_CONFIG_REFUSALS = new Set([
  "INVALID_REQUEST",
  "MESSAGE_LINE_TOO_LONG",
  "PAYMENT_BELOW_MIN_UTXO",
]);

/** Runs a chain read; a provider failure becomes PROVIDER_UNAVAILABLE. */
async function chainCall(fn) {
  try {
    return await fn();
  } catch (err) {
    const refusal = providerRefusal(err);
    if (refusal) throw refusal;
    throw err;
  }
}

/** Wraps a handler: refusals are sent with their code, anything else as INTERNAL. */
function handle(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof DepositRefusal) return sendRefusal(res, err);
      const refusal = providerRefusal(err);
      if (refusal) return sendRefusal(res, refusal);
      console.error(`[deposit] ${req.method} ${req.originalUrl} failed: ${err?.name ?? "Error"}`);
      return sendRefusal(res, new DepositRefusal("INTERNAL"));
    }
  };
}

/** Loads the vote named in the path. */
async function loadVote(req) {
  const { voteId } = req.params;
  if (typeof voteId !== "string" || !/^[0-9a-fA-F]{24}$/.test(voteId)) {
    throw new DepositRefusal("VOTE_NOT_FOUND");
  }
  const vote = await Vote.findById(voteId)
    .select("-validationScript -excludeScript -listProjectionScript")
    .lean();
  if (!vote) throw new DepositRefusal("VOTE_NOT_FOUND");
  return vote;
}

/** Loads an intent of the session's proposer on this vote. */
async function loadOwnIntent(req, vote) {
  const { intentId } = req.params;
  if (typeof intentId !== "string" || !/^[0-9a-fA-F]{24}$/.test(intentId)) {
    throw new DepositRefusal("INTENT_NOT_FOUND");
  }
  const intent = await DepositIntent.findOne({
    _id: intentId,
    proposerId: req.userId,
    voteId: vote._id,
  }).lean();
  if (!intent) throw new DepositRefusal("INTENT_NOT_FOUND");
  return intent;
}

/**
 * Whether the session may use the wallet path: a stake key session allowed to submit proposals on
 * this instance, and not a multisig session.
 */
function isWalletSession(req) {
  return (
    req.multiSig !== true &&
    signerTypeOfUserId(req.userId) === "stake" &&
    isProposalSigner(req.userId, req.multiSig)
  );
}

/**
 * Why the wallet path is closed for a vote on this instance, or null when it is open.
 *
 * @returns {Promise<keyof typeof DEPOSIT_ERRORS|null>}
 */
async function walletPathRefusal(vote, settings) {
  if (!requiresDeposit(vote)) return "DEPOSIT_UNAVAILABLE";
  if (!settings.instanceId) return "INSTANCE_ID_NOT_SET";
  if (!settings.network) return "NETWORK_NOT_SET";
  if (vote.depositOptions?.walletPathEnabled !== true) return "DEPOSIT_UNAVAILABLE";
  if (settings.walletPathDisabled) return "DEPOSIT_UNAVAILABLE";
  if (!currentCosignerKeyHash()) return "DEPOSIT_UNAVAILABLE";
  if (!acknowledgementConfigOf(vote) || treasuryDonationOf(vote) === null) {
    return "DEPOSIT_UNAVAILABLE";
  }
  const { invalidBefore, invalidHereafter } = voteWindowOf(vote, settings.network);
  if (invalidBefore === null || invalidHereafter === null) return "DEPOSIT_UNAVAILABLE";
  if (!(await liveIntentIndexReady())) {
    console.error("[deposit] The one-live-intent index is missing; the wallet path is off");
    return "DEPOSIT_UNAVAILABLE";
  }
  return null;
}

/** The deposit a vote requires, as the helpers builder takes it. */
function requirementOf(vote, settings, stakeKeyHash, cosignerKeyHash) {
  return {
    networkId: settings.network.networkId,
    stakeKeyHash,
    cosignerKeyHash,
    treasuryDonation: treasuryDonationOf(vote),
    payment: depositPaymentOf(vote),
    message: {
      lines: [...(vote.depositOptions?.messageLines ?? [])],
      code: voteDepositCodeOf(vote, settings.instanceId),
    },
  };
}

/** The acknowledgement as served: the rendered text, its checkbox label, version and hash. */
function publicAcknowledgement(ack) {
  if (!ack) return null;
  return { version: ack.version, text: ack.text, label: ack.checkboxLabel, hash: ack.hash };
}

/** The response for an intent with its unsigned transaction. */
function preparedBody(intent) {
  return { intent: publicIntent(intent), tx: intent.unsignedTxHex };
}

/** Parses and checks the `prepare` body. */
function parsePrepareBody(body) {
  const { utxoRefs, walletName, acknowledgement } = body ?? {};
  if (!Array.isArray(utxoRefs) || utxoRefs.length === 0 || utxoRefs.length > MAX_UTXO_REFS) {
    throw new DepositRefusal("INVALID_REQUEST", {
      details: { field: "utxoRefs", reason: `between 1 and ${MAX_UTXO_REFS} references` },
    });
  }
  if (!utxoRefs.every((ref) => typeof ref === "string" && UTXO_REF.test(ref))) {
    throw new DepositRefusal("INVALID_REQUEST", {
      details: { field: "utxoRefs", reason: "each reference is txhash#index" },
    });
  }
  if (walletName !== undefined && (typeof walletName !== "string" || walletName.length > 64)) {
    throw new DepositRefusal("INVALID_REQUEST", {
      details: { field: "walletName", reason: "a string of at most 64 characters" },
    });
  }
  if (
    !acknowledgement ||
    typeof acknowledgement.version !== "string" ||
    typeof acknowledgement.hash !== "string"
  ) {
    throw new DepositRefusal("INVALID_REQUEST", {
      details: { field: "acknowledgement", reason: "the version and hash received" },
    });
  }
  return {
    refs: [...new Set(utxoRefs.map((ref) => ref.toLowerCase()))],
    walletName: (walletName ?? "").trim(),
    acknowledgement: {
      version: acknowledgement.version,
      hash: acknowledgement.hash.toLowerCase(),
    },
  };
}

/** Whether every input of an intent is still unspent on chain. */
async function inputsUnspent(intent, chain) {
  const refs = intent.inputs.map(refOfInput);
  const utxos = await chainCall(() => chain.utxos(refs));
  const unspent = new Set(
    utxos.filter((u) => !u.spent).map((u) => `${String(u.txHash).toLowerCase()}#${u.index}`),
  );
  return refs.every((ref) => unspent.has(ref));
}

/**
 * An input of the proposer's previous intent for this vote whose validity is still open, which the
 * new transaction must also spend so that at most one of the two can land. None when that input is
 * already spent, because the previous transaction can then never be valid.
 */
async function requiredInputFor(proposerId, voteId, tip, chain) {
  const previous = await DepositIntent.findOne({
    proposerId,
    voteId,
    state: "voided",
    ttl: { $gt: tip.slot },
  })
    .sort({ createdAt: -1 })
    .lean();
  if (!previous?.inputs?.length) return null;
  const ref = refOfInput(previous.inputs[0]);
  const [utxo] = await chainCall(() => chain.utxos([ref]));
  if (!utxo) {
    // The provider does not know an input it reported before: whether it is spent is unknown.
    throw new DepositRefusal("PROVIDER_UNAVAILABLE");
  }
  return utxo.spent ? null : ref;
}

/** Whether a live prepared intent can be handed back as the answer to a new `prepare`. */
async function reusable(intent, vote, ack, tip, chain) {
  return (
    intent.state === "prepared" &&
    !intent.signingClaim &&
    intent.ttl - tip.slot >= MIN_VALIDITY_SLOTS &&
    intent.acknowledgement?.hash === ack.hash &&
    intent.cosignerKeyHash === currentCosignerKeyHash() &&
    (await inputsUnspent(intent, chain))
  );
}

/**
 * Deals with the proposer's live intent for the vote before a new one is built: hands back a
 * reusable one, voids an unsigned one, and refuses while a signed one is in flight.
 *
 * @returns {Promise<object|null>} an intent to hand back, or null to build a new one
 */
async function resolveLiveIntent(proposerId, vote, ack, tip, chain) {
  const voteId = vote._id;
  for (let attempt = 0; attempt < 3; attempt++) {
    const found = await DepositIntent.findOne({ proposerId, voteId, live: true }).lean();
    if (!found) return null;
    const { intent: live, outcome } = await settleIntent(found._id, { chain });
    if (outcome === "unknown") throw new DepositRefusal("PROVIDER_UNAVAILABLE");
    if (!live?.live) continue;
    if (await reusable(live, vote, ack, tip, chain)) return live;
    if (live.state !== "prepared" || live.signingClaim) {
      throw new DepositRefusal("LIVE_INTENT_EXISTS", { intent: publicIntent(live) });
    }
    await transitionIntent(live._id, "prepared", "voided", {
      set: { voidedAt: new Date(), voidReason: "replacement" },
      filter: { signingClaim: null },
    });
  }
  const still = await DepositIntent.findOne({ proposerId, voteId, live: true }).lean();
  if (!still) return null;
  throw new DepositRefusal("LIVE_INTENT_EXISTS", { intent: publicIntent(still) });
}

/**
 * The proposer's confirmed deposits for a vote whose hash no proposal past draft carries. Each
 * entry lists `draftProposalIds`, the proposer's own drafts on the vote that carry its hash.
 */
async function unusedConfirmedDeposits(proposerId, voteId) {
  const confirmed = (
    await DepositIntent.find({ proposerId, voteId, state: "confirmed" })
      .select("txId confirmedAt confirmations")
      .sort({ confirmedAt: -1 })
      .lean()
  ).filter((c) => HASH_HEX.test(c.txId));
  if (confirmed.length === 0) return [];
  const hashes = { $in: confirmed.map((c) => new RegExp(`^${c.txId}$`, "i")) };
  const [used, drafts] = await Promise.all([
    Proposal.find({ "metaData.treasuryDonationTxHash": hashes, status: { $ne: "draft" } })
      .select("metaData.treasuryDonationTxHash")
      .lean(),
    Proposal.find({
      proposerId,
      voteId,
      status: "draft",
      "metaData.treasuryDonationTxHash": hashes,
    })
      .select("metaData.treasuryDonationTxHash")
      .lean(),
  ]);
  const hashOf = (p) => String(p.metaData?.treasuryDonationTxHash ?? "").toLowerCase();
  const usedHashes = new Set(used.map(hashOf));
  const draftIds = new Map();
  for (const draft of drafts) {
    const hash = hashOf(draft);
    draftIds.set(hash, [...(draftIds.get(hash) ?? []), String(draft._id)]);
  }
  return confirmed
    .filter((c) => !usedHashes.has(c.txId))
    .map((c) => ({
      txHash: c.txId,
      intentId: String(c._id),
      confirmedAt: c.confirmedAt,
      confirmations: c.confirmations,
      draftProposalIds: (draftIds.get(c.txId) ?? []).sort(),
    }));
}

/**
 * GET /api/v0/votes/:voteId/deposit
 * The session proposer's deposit state for a vote. Settles the proposer's intents first.
 */
async function getDepositState(req, res) {
  const vote = await loadVote(req);
  const settings = getDepositSettings();
  const chain = depositChain();
  const walletSession = isWalletSession(req);

  let settlement;
  try {
    settlement = await settleProposer(req.userId, vote._id, { chain });
  } catch (err) {
    settlement = "unknown";
    console.error(`[deposit] Settling ${req.userId} failed: ${err?.name ?? "Error"}`);
  }

  let feeCap = null;
  let acknowledgement = null;
  let providerDown = false;
  if (requiresDeposit(vote)) {
    try {
      feeCap = depositFeeCap(await currentProtocolParams());
      acknowledgement = renderAcknowledgement(vote, feeCap);
    } catch (err) {
      if (!providerRefusal(err)) throw err;
      providerDown = true;
    }
  }

  const intent =
    (await DepositIntent.findOne({
      proposerId: req.userId,
      voteId: vote._id,
      live: true,
    }).lean()) ??
    (await DepositIntent.findOne({ proposerId: req.userId, voteId: vote._id })
      .sort({ createdAt: -1 })
      .lean());

  let code = walletSession ? await walletPathRefusal(vote, settings) : "SESSION_TYPE_UNSUPPORTED";
  if (!code && !stakeKeyHashOfUserId(req.userId, settings.network.networkId)) {
    code = "SESSION_TYPE_UNSUPPORTED";
  }
  if (!code && providerDown) code = "PROVIDER_UNAVAILABLE";

  const payment = depositPaymentOf(vote);
  return res.status(200).json({
    voteId: String(vote._id),
    proposerId: req.userId,
    requiresDeposit: requiresDeposit(vote),
    requirement: {
      treasuryDonation: String(treasuryDonationOf(vote) ?? 0n),
      depositAddress: payment?.address ?? null,
      depositAmount: String(payment?.amount ?? 0n),
      messageLines: [...(vote.depositOptions?.messageLines ?? [])],
    },
    ...voteDepositFields(vote, settings),
    acknowledgement: publicAcknowledgement(acknowledgement),
    feeCap: feeCap === null ? null : String(feeCap),
    cosignerKeyHash: currentCosignerKeyHash(),
    walletPath: {
      available: code === null,
      reason: code,
      message: code ? DEPOSIT_ERRORS[code].message : null,
    },
    intent: publicIntent(intent),
    confirmedDeposits: await unusedConfirmedDeposits(req.userId, vote._id),
    settlement,
  });
}

/**
 * POST /api/v0/votes/:voteId/deposit/intents
 * Builds the deposit transaction from the UTxOs the wallet named and stores it as a prepared intent.
 */
async function prepareIntent(req, res) {
  if (!isWalletSession(req)) throw new DepositRefusal("SESSION_TYPE_UNSUPPORTED");
  const vote = await loadVote(req);
  const settings = getDepositSettings();
  const closed = await walletPathRefusal(vote, settings);
  if (closed) throw new DepositRefusal(closed);
  const stakeKeyHash = stakeKeyHashOfUserId(req.userId, settings.network.networkId);
  if (!stakeKeyHash) throw new DepositRefusal("SESSION_TYPE_UNSUPPORTED");
  const body = parsePrepareBody(req.body);
  const chain = depositChain();

  const params = await chainCall(() => currentProtocolParams());
  const ack = renderAcknowledgement(vote, depositFeeCap(params));
  if (!ack) throw new DepositRefusal("DEPOSIT_UNAVAILABLE");
  if (body.acknowledgement.version !== ack.version || body.acknowledgement.hash !== ack.hash) {
    throw new DepositRefusal("ACKNOWLEDGEMENT_OUTDATED", {
      details: { acknowledgement: publicAcknowledgement(ack) },
    });
  }

  const tip = await chainCall(() => chain.tip());
  const { invalidBefore, invalidHereafter } = voteWindowOf(vote, settings.network);
  // A built transaction's validity ends at invalidHereafter, a slot the ledger excludes.
  if (tip.slot < invalidBefore || tip.slot >= invalidHereafter) {
    throw new DepositRefusal("OUTSIDE_WINDOW");
  }
  if (Math.min(tip.slot + VALIDITY_SLOTS, invalidHereafter) - tip.slot < MIN_VALIDITY_SLOTS) {
    throw new DepositRefusal("OUTSIDE_WINDOW");
  }

  const existing = await resolveLiveIntent(req.userId, vote, ack, tip, chain);
  if (existing) return res.status(200).json(preparedBody(existing));

  const requiredInput = await requiredInputFor(req.userId, vote._id, tip, chain);
  const refs = requiredInput ? [...new Set([...body.refs, requiredInput])] : body.refs;
  const candidates = await chainCall(() => chain.utxos(refs));

  const cosignerKeyHash = currentCosignerKeyHash();
  const requirement = requirementOf(vote, settings, stakeKeyHash, cosignerKeyHash);
  const built = buildDepositTx({
    requirement,
    candidates,
    requiredInput,
    tipSlot: tip.slot,
    invalidBefore,
    invalidHereafter,
    protocolParams: params,
  });
  if (!built.ok) {
    if (BUILD_REFUSALS[built.code]) throw new DepositRefusal(BUILD_REFUSALS[built.code]);
    if (BUILD_CONFIG_REFUSALS.has(built.code)) {
      console.error(`[deposit] Vote ${vote._id} deposit configuration refused: ${built.code}`);
      throw new DepositRefusal("DEPOSIT_UNAVAILABLE");
    }
    console.error(`[deposit] Building a deposit for vote ${vote._id} failed: ${built.code}`);
    throw new DepositRefusal("INTERNAL");
  }
  const { tx } = built;
  const shape = assertDepositTxShape(tx.txHex, {
    requirement,
    inputs: tx.inputs,
    ttl: tx.ttl,
    invalidBefore: tx.invalidBefore,
    protocolParams: params,
  });
  if (!shape.ok || shape.txId !== tx.txId) {
    console.error(`[deposit] A built deposit for vote ${vote._id} failed the shape check`);
    throw new DepositRefusal("INTERNAL");
  }

  const now = new Date();
  let intent;
  try {
    const created = await DepositIntent.create({
      proposerId: req.userId,
      voteId: vote._id,
      state: "prepared",
      live: true,
      txId: tx.txId,
      unsignedTxHex: tx.txHex,
      bodyHex: tx.bodyHex,
      auxiliaryDataHex: tx.auxiliaryDataHex,
      inputs: inputsForStore(tx.inputs),
      paymentKeyHashes: tx.paymentKeyHashes,
      fee: tx.fee.toString(),
      invalidBefore: tx.invalidBefore,
      ttl: tx.ttl,
      validityEndTime: new Date((tip.time + (tx.ttl - tip.slot)) * 1000),
      cosignerKeyHash,
      requiredInput,
      requirement: {
        networkId: requirement.networkId,
        stakeKeyHash,
        treasuryDonation: requirement.treasuryDonation.toString(),
        payment: requirement.payment
          ? { address: requirement.payment.address, amount: requirement.payment.amount.toString() }
          : null,
        messageLines: requirement.message.lines,
        depositCode: requirement.message.code,
      },
      protocolParams: {
        epochNo: params.epochNo,
        minFeeA: params.minFeeA.toString(),
        minFeeB: params.minFeeB.toString(),
        coinsPerUtxoByte: params.coinsPerUtxoByte.toString(),
        maxTxSize: params.maxTxSize,
        maxValueSize: params.maxValueSize,
      },
      acknowledgement: {
        version: ack.version,
        hash: ack.hash,
        text: ack.text,
        checkboxLabel: ack.checkboxLabel,
        acceptedAt: now,
        subject: req.userId,
      },
      walletName: body.walletName,
    });
    intent = created.toObject();
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    const winner = await DepositIntent.findOne({
      proposerId: req.userId,
      voteId: vote._id,
      live: true,
    }).lean();
    if (winner && (await reusable(winner, vote, ack, tip, chain))) {
      return res.status(200).json(preparedBody(winner));
    }
    throw new DepositRefusal("LIVE_INTENT_EXISTS", { intent: publicIntent(winner) });
  }
  return res.status(201).json(preparedBody(intent));
}

/** Clears a witness request's claim on an intent it could not finish signing. */
async function releaseClaim(intentId, token) {
  await updateIntentInState(intentId, "prepared", {
    set: { signingClaim: null, signingClaimedAt: null, walletWitnessSetHex: null },
    filter: { signingClaim: token },
  });
}

/** The refusal for an intent that left `prepared` while a request was working on it. */
async function notPreparedRefusal(intentId) {
  const now = await DepositIntent.findById(intentId).lean();
  if (now?.state === "prepared")
    return new DepositRefusal("INTENT_BUSY", { intent: publicIntent(now) });
  if (now?.state === "voided" && now.voidReason === "validity") {
    return new DepositRefusal("VALIDITY_TOO_SHORT", { intent: publicIntent(now) });
  }
  return new DepositRefusal("INTENT_NOT_PREPARED", { intent: publicIntent(now) });
}

/**
 * POST /api/v0/votes/:voteId/deposit/intents/:intentId/witness
 * Checks the wallet's witnesses against the stored body, co-signs, and submits.
 */
async function witnessIntent(req, res) {
  const vote = await loadVote(req);
  const settings = getDepositSettings();
  if (requiresDeposit(vote) && !settings.instanceId)
    throw new DepositRefusal("INSTANCE_ID_NOT_SET");
  if (requiresDeposit(vote) && !settings.network) throw new DepositRefusal("NETWORK_NOT_SET");
  const intent = await loadOwnIntent(req, vote);
  const witness = req.body?.witness;
  if (typeof witness !== "string" || witness.length > MAX_WITNESS_HEX || !HEX.test(witness)) {
    throw new DepositRefusal("INVALID_REQUEST", {
      details: { field: "witness", reason: "the wallet's answer as hex" },
    });
  }
  if (intent.state !== "prepared") {
    throw new DepositRefusal("INTENT_NOT_PREPARED", { intent: publicIntent(intent) });
  }
  if (
    !requiresDeposit(vote) ||
    vote.depositOptions?.walletPathEnabled !== true ||
    settings.walletPathDisabled ||
    !isCosignerKeyLoaded(intent.cosignerKeyHash) ||
    voteDepositCodeOf(vote, settings.instanceId) !== intent.requirement.depositCode
  ) {
    throw new DepositRefusal("DEPOSIT_UNAVAILABLE");
  }
  const chain = depositChain();

  const tip = await chainCall(() => chain.tip());
  if (intent.ttl - tip.slot < MIN_VALIDITY_SLOTS) {
    const voided = await transitionIntent(intent._id, "prepared", "voided", {
      set: { voidedAt: new Date(), voidReason: "validity" },
    });
    throw new DepositRefusal("VALIDITY_TOO_SHORT", { intent: publicIntent(voided) });
  }

  const expected = expectationOf(intent);
  const shape = assertDepositTxShape(intent.unsignedTxHex, expected);
  if (!shape.ok || shape.txId !== intent.txId) {
    console.error(`[deposit] Stored intent ${intent._id} fails the shape check`);
    throw new DepositRefusal("INTERNAL");
  }

  const checked = assembleDepositTx({
    expected,
    bodyHex: intent.bodyHex,
    auxiliaryDataHex: intent.auxiliaryDataHex,
    walletWitness: witness,
  });
  if (!checked.ok) {
    if (checked.code === "STAKE_KEY_NOT_SIGNED") {
      const voided = await transitionIntent(intent._id, "prepared", "voided", {
        set: { voidedAt: new Date(), voidReason: "stake_key_not_signed" },
        filter: { signingClaim: null },
      });
      throw new DepositRefusal("STAKE_KEY_NOT_SIGNED", { intent: publicIntent(voided ?? intent) });
    }
    if (checked.code === "WITNESS_MISSING") throw new DepositRefusal("WITNESS_MISSING");
    if (checked.code === "WITNESS_UNDECODABLE") throw new DepositRefusal("WITNESS_UNDECODABLE");
    console.error(`[deposit] Checking witnesses for intent ${intent._id} failed: ${checked.code}`);
    throw new DepositRefusal("INTERNAL");
  }

  // Only the request that sets the claim asks for the co-signature.
  const token = randomUUID();
  const claimed = await updateIntentInState(intent._id, "prepared", {
    set: {
      signingClaim: token,
      signingClaimedAt: new Date(),
      walletWitnessSetHex: checked.witnessSetHex,
    },
    filter: { signingClaim: null },
  });
  if (!claimed) throw await notPreparedRefusal(intent._id);

  let final;
  try {
    const cosignerWitness = await cosignIntent(intent._id);
    final = assembleDepositTx({
      expected,
      bodyHex: intent.bodyHex,
      auxiliaryDataHex: intent.auxiliaryDataHex,
      walletWitness: checked.witnessSetHex,
      cosignerWitness,
    });
  } catch (err) {
    await releaseClaim(intent._id, token);
    if (err instanceof CosignRefusedError) throw await notPreparedRefusal(intent._id);
    throw err;
  }
  if (!final.ok || final.stage !== "assembled" || final.txId !== intent.txId) {
    await releaseClaim(intent._id, token);
    console.error(
      `[deposit] Assembling intent ${intent._id} failed: ${final.ok ? "unexpected result" : final.code}`,
    );
    throw new DepositRefusal("INTERNAL");
  }

  const submitting = await transitionIntent(intent._id, "prepared", "submitting", {
    set: { signedTxHex: final.txHex, signedAt: new Date() },
    filter: { signingClaim: token },
  });
  if (!submitting) throw await notPreparedRefusal(intent._id);

  const after = await submitSigned(submitting, chain);
  return res.status(200).json({ intent: publicIntent(after), tx: final.txHex });
}

/**
 * DELETE /api/v0/votes/:voteId/deposit/intents/:intentId
 * Voids a prepared intent. A signed one cannot be cancelled.
 */
async function cancelIntent(req, res) {
  const vote = await loadVote(req);
  const intent = await loadOwnIntent(req, vote);
  if (intent.state !== "prepared") {
    throw new DepositRefusal("INTENT_NOT_PREPARED", { intent: publicIntent(intent) });
  }
  if (intent.signingClaim)
    throw new DepositRefusal("INTENT_BUSY", { intent: publicIntent(intent) });
  const voided = await transitionIntent(intent._id, "prepared", "voided", {
    set: { voidedAt: new Date(), voidReason: "cancel" },
    filter: { signingClaim: null },
  });
  if (!voided) throw await notPreparedRefusal(intent._id);
  return res.status(200).json({ intent: publicIntent(voided) });
}

/**
 * GET /api/v0/votes/:voteId/deposit/intents
 * The vote's intents with their states, for the vote's administrators.
 */
async function listIntents(req, res) {
  const vote = await loadVote(req);
  const admins = Array.isArray(vote.admins) ? vote.admins.map((a) => String(a).trim()) : [];
  if (!admins.includes(String(req.userId ?? "").trim())) {
    throw new DepositRefusal("NOT_VOTE_ADMIN");
  }
  const { state } = req.query;
  if (
    state !== undefined &&
    (typeof state !== "string" || !DepositIntent.schema.path("state").enumValues.includes(state))
  ) {
    throw new DepositRefusal("INVALID_REQUEST", { details: { field: "state" } });
  }
  const query = { voteId: vote._id, ...(state ? { state } : {}) };
  const { page, limit } = req.pagination;
  const [intents, total] = await Promise.all([
    DepositIntent.find(query)
      .select(
        "-unsignedTxHex -bodyHex -auxiliaryDataHex -signedTxHex -walletWitnessSetHex -signingClaim",
      )
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    DepositIntent.countDocuments(query),
  ]);
  const totalPages = Math.ceil(total / limit);
  return res.status(200).json({
    data: intents.map(adminIntent),
    meta: {
      page,
      limit,
      total,
      totalPages,
      hasNextPage: page < totalPages,
      hasPreviousPage: page > 1,
    },
  });
}

/** The reads and the writes draw on separate per-user allowances. */
const readAuth = [preAuthLimiter, isAuthenticated, depositReadLimiter];
const writeAuth = [preAuthLimiter, isAuthenticated, authenticatedWriteLimiter];

/** Router for `/api/v0/votes/:voteId/deposit`. */
const router = Router({ mergeParams: true });
router.get("/", ...readAuth, handle(getDepositState));
router.get(
  "/intents",
  ...readAuth,
  rejectDuplicateParams("state"),
  parsePagination,
  handle(listIntents),
);
router.post("/intents", ...writeAuth, handle(prepareIntent));
router.post("/intents/:intentId/witness", ...writeAuth, handle(witnessIntent));
router.delete("/intents/:intentId", ...writeAuth, handle(cancelIntent));

export default router;
