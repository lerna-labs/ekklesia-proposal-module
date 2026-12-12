import { createHash } from "node:crypto";
import { depositCode, timeToSlot } from "@lerna-labs/ekklesia-helpers/cardano";

import { goLiveEndDateOf } from "../helper/voteWindows.js";

/**
 * A non-negative lovelace amount from vote configuration as a bigint, or null when it is not a
 * non-negative safe integer.
 *
 * @param {unknown} value
 * @returns {bigint|null}
 */
export function lovelaceOf(value) {
  const n = Number(value ?? 0);
  return Number.isSafeInteger(n) && n >= 0 ? BigInt(n) : null;
}

/**
 * The treasury donation a vote requires, in lovelace; 0n for none.
 *
 * @param {object|null|undefined} vote
 * @returns {bigint|null} null when the configured value is not a lovelace amount
 */
export function treasuryDonationOf(vote) {
  return lovelaceOf(vote?.depositOptions?.treasuryDonation);
}

/**
 * The payment to an address a vote requires: present when both `depositAddress` and a positive
 * `depositAmount` are configured.
 *
 * @param {object|null|undefined} vote
 * @returns {{ address: string, amount: bigint }|null}
 */
export function depositPaymentOf(vote) {
  const address = String(vote?.depositOptions?.depositAddress ?? "").trim();
  const amount = lovelaceOf(vote?.depositOptions?.depositAmount);
  if (!address || amount === null || amount === 0n) return null;
  return { address, amount };
}

/**
 * Whether a vote requires a deposit: a treasury donation, a payment to an address, or both.
 *
 * @param {object|null|undefined} vote
 * @returns {boolean}
 */
export function requiresDeposit(vote) {
  const donation = Number(vote?.depositOptions?.treasuryDonation);
  return (Number.isFinite(donation) && donation > 0) || depositPaymentOf(vote) !== null;
}

/**
 * The vote's slot window: `invalidBefore` is the slot of `submissionStartDate` and
 * `invalidHereafter` the slot of `submissionEndDate` on the instance's network. Each slot comes
 * with the UTC time at which it begins, as an ISO 8601 string in whole seconds. Slots are one
 * second long, so a slot begins at the date truncated to the whole second.
 *
 * @param {object|null|undefined} vote
 * @param {{ name: string }|null} network
 * @returns {{ invalidBefore: number|null, invalidHereafter: number|null,
 *   invalidBeforeTime: string|null, invalidHereafterTime: string|null }}
 */
export function voteWindowOf(vote, network) {
  const edge = (date) => {
    if (!network || !date) return { slot: null, time: null };
    try {
      const at = new Date(date);
      const slot = timeToSlot(at, network.name);
      const whole = new Date(Math.floor(at.getTime() / 1000) * 1000);
      return { slot, time: whole.toISOString().replace(".000Z", "Z") };
    } catch {
      return { slot: null, time: null };
    }
  };
  const start = edge(vote?.submissionStartDate);
  const end = edge(vote?.submissionEndDate);
  return {
    invalidBefore: start.slot,
    invalidHereafter: end.slot,
    invalidBeforeTime: start.time,
    invalidHereafterTime: end.time,
  };
}

/**
 * The vote's deposit code: lowercase hex of blake2b-256 over the instance id followed by the
 * vote's `_id` as the vote API returns it.
 *
 * @param {object|null|undefined} vote
 * @param {string|null} instanceId - canonical lowercase UUID, or null when unset
 * @returns {string|null} null without an instance id
 */
export function voteDepositCodeOf(vote, instanceId) {
  if (!instanceId || !vote?._id) return null;
  return depositCode(instanceId, String(vote._id));
}

/**
 * The deposit fields served with a vote, computed when served and never stored.
 *
 * @param {object} vote
 * @param {{ instanceId: string|null, network: { name: string }|null }} settings
 * @returns {{ depositCode: string|null, invalidBefore: number|null, invalidHereafter: number|null,
 *   invalidBeforeTime: string|null, invalidHereafterTime: string|null }}
 */
export function voteDepositFields(vote, settings) {
  return {
    depositCode: voteDepositCodeOf(vote, settings.instanceId),
    ...voteWindowOf(vote, settings.network),
  };
}

/**
 * A copy of a lean vote with the computed deposit fields added to `depositOptions`, and
 * `goLiveEndDate`, the end of the late go-live period as an ISO 8601 UTC string or null.
 *
 * @param {object} vote
 * @param {{ instanceId: string|null, network: { name: string }|null }} settings
 * @returns {object}
 */
export function withDepositFields(vote, settings) {
  return {
    ...vote,
    depositOptions: {
      ...(vote.depositOptions ?? {}),
      ...voteDepositFields(vote, settings),
      goLiveEndDate: goLiveEndDateOf(vote)?.toISOString() ?? null,
    },
  };
}

/** Groups the digits of a whole number in threes with commas. */
function groupDigits(whole) {
  return whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Lovelace as ada, exact, with thousands separators and no trailing zeros: 1000000000n is
 * "1,000" and 1500000n is "1.5".
 *
 * @param {bigint} lovelace
 * @returns {string}
 */
export function formatAda(lovelace) {
  const whole = lovelace / 1_000_000n;
  const frac = lovelace % 1_000_000n;
  const fracText = frac === 0n ? "" : `.${frac.toString().padStart(6, "0").replace(/0+$/, "")}`;
  return `${groupDigits(whole)}${fracText}`;
}

/**
 * Lovelace as ada rounded up to two decimals: 876277n is "0.88".
 *
 * @param {bigint} lovelace
 * @returns {string}
 */
export function formatAdaRoundedUp(lovelace) {
  const hundredths = (lovelace + 9_999n) / 10_000n;
  return `${groupDigits(hundredths / 100n)}.${(hundredths % 100n).toString().padStart(2, "0")}`;
}

/**
 * The vote's acknowledgement configuration, when complete.
 *
 * @param {object|null|undefined} vote
 * @returns {{ version: string, text: string, checkboxLabel: string }|null}
 */
export function acknowledgementConfigOf(vote) {
  const ack = vote?.depositOptions?.acknowledgement;
  const version = typeof ack?.version === "string" ? ack.version.trim() : "";
  const text = typeof ack?.text === "string" ? ack.text : "";
  const checkboxLabel = typeof ack?.checkboxLabel === "string" ? ack.checkboxLabel : "";
  if (!version || !text.trim() || !checkboxLabel.trim()) return null;
  return { version, text, checkboxLabel };
}

/**
 * Fills the placeholders `{treasuryDonation}`, `{depositAmount}` and `{feeCap}` (in ada) and
 * `{depositAddress}` into a configured text.
 *
 * @param {string} template
 * @param {{ treasuryDonation: bigint, depositAmount: bigint, depositAddress: string, feeCap: bigint }} values
 * @returns {string}
 */
function fillPlaceholders(template, values) {
  const map = {
    treasuryDonation: formatAda(values.treasuryDonation),
    depositAmount: formatAda(values.depositAmount),
    depositAddress: values.depositAddress,
    feeCap: formatAdaRoundedUp(values.feeCap),
  };
  return template.replace(/\{(treasuryDonation|depositAmount|depositAddress|feeCap)\}/g, (_m, k) =>
    String(map[k]),
  );
}

/**
 * The hash of an acknowledgement as shown: SHA-256 over the UTF-8 JSON array
 * `[text, checkboxLabel]`, as lowercase hex.
 *
 * @param {string} text - the rendered text
 * @param {string} checkboxLabel - the rendered checkbox label
 * @returns {string}
 */
export function acknowledgementHash(text, checkboxLabel) {
  return createHash("sha256")
    .update(JSON.stringify([text, checkboxLabel]), "utf8")
    .digest("hex");
}

/**
 * The vote's acknowledgement as a proposer sees it: the text and checkbox label with the configured
 * amounts and the fee cap filled in, its version, and the hash over the rendered text and label.
 *
 * @param {object} vote
 * @param {bigint} feeCap - from `depositFeeCap` on the live protocol parameters
 * @returns {{ version: string, text: string, checkboxLabel: string, hash: string }|null} null when
 *   the vote has no complete acknowledgement or an amount is not a lovelace value
 */
export function renderAcknowledgement(vote, feeCap) {
  const config = acknowledgementConfigOf(vote);
  const treasuryDonation = treasuryDonationOf(vote);
  if (!config || treasuryDonation === null || typeof feeCap !== "bigint") return null;
  const payment = depositPaymentOf(vote);
  const values = {
    treasuryDonation,
    depositAmount: payment?.amount ?? 0n,
    depositAddress: payment?.address ?? "",
    feeCap,
  };
  const text = fillPlaceholders(config.text, values);
  const checkboxLabel = fillPlaceholders(config.checkboxLabel, values);
  return {
    version: config.version,
    text,
    checkboxLabel,
    hash: acknowledgementHash(text, checkboxLabel),
  };
}
