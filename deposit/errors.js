import {
  DEPOSIT_MAX_INPUTS,
  ProviderAuthError,
  ProviderError,
  ProviderRateLimitError,
} from "@lerna-labs/ekklesia-helpers/cardano";

/** Seconds a client waits before retrying when the provider gave no Retry-After of its own. */
export const DEFAULT_RETRY_AFTER_SECONDS = 30;

/** Every refusal the deposit routes give: HTTP status and the message shown to the proposer. */
export const DEPOSIT_ERRORS = Object.freeze({
  INVALID_REQUEST: {
    status: 400,
    message:
      "The request did not reach the service in the form it expects, so nothing was done. Reload the page and try again.",
  },
  VOTE_NOT_FOUND: {
    status: 404,
    message: "There is no vote at this address. Check the link you followed.",
  },
  INTENT_NOT_FOUND: {
    status: 404,
    message:
      "None of your transactions for this vote matches this request. Reload the page to see your current transaction.",
  },
  NOT_VOTE_ADMIN: {
    status: 403,
    message: "Only this vote's administrators can see the list of its transactions.",
  },
  SESSION_TYPE_UNSUPPORTED: {
    status: 403,
    message:
      "Building a transaction from your wallet needs a sign-in with your wallet's stake key, and you are signed in another way. Use the transaction hash option instead.",
  },
  DEPOSIT_UNAVAILABLE: {
    status: 409,
    message:
      "Building a transaction from a wallet is not available for this vote. If the vote requires a transaction, use the transaction hash option instead.",
  },
  INSTANCE_ID_NOT_SET: {
    status: 503,
    message:
      "This service is not yet set up to check transactions, so no transaction can be made or checked here for now. Contact the service's operator.",
  },
  NETWORK_NOT_SET: {
    status: 503,
    message:
      "This service is not yet set up to check transactions, so no transaction can be made or checked here for now. Contact the service's operator.",
  },
  OUTSIDE_WINDOW: {
    status: 409,
    message:
      "A transaction from a wallet can be started only while this vote's submission window is open, and not in the last five minutes before it closes.",
  },
  ACKNOWLEDGEMENT_OUTDATED: {
    status: 409,
    message:
      "The acknowledgement for this vote has changed since you accepted it. Read the current version and accept it to continue.",
  },
  LIVE_INTENT_EXISTS: {
    status: 409,
    message:
      "You already have a transaction in progress for this vote. Wait until it is confirmed or has expired before starting another.",
  },
  INTENT_NOT_PREPARED: {
    status: 409,
    message:
      "This transaction is no longer waiting for your wallet's signature. Reload the page to see its current state.",
  },
  INTENT_BUSY: {
    status: 409,
    message:
      "This transaction is already being signed and sent, possibly from another tab or window. Reload the page in a moment to see its state.",
  },
  NO_ELIGIBLE_INPUTS: {
    status: 422,
    message:
      "Your wallet offered no funds held under the stake key you signed in with that can cover this transaction. Sign in with the wallet that holds the funds, or use the transaction hash option.",
  },
  INSUFFICIENT_FUNDS: {
    status: 422,
    message:
      "Your wallet does not hold enough ada under the stake key you signed in with to build this transaction and cover its fee. Add ada to the wallet and try again, or use the transaction hash option.",
  },
  TOO_MANY_INPUTS: {
    status: 422,
    message: `The ada in your wallet is split into too many small amounts: building this transaction would take more than ${DEPOSIT_MAX_INPUTS} of them. Gather enough ada for the transaction into one amount by sending it to yourself within your wallet, then try again, or use the transaction hash option.`,
  },
  TOO_MANY_TOKENS: {
    status: 422,
    message:
      "The funds your wallet offered carry more tokens than one transaction can send back to you. Use the transaction hash option instead.",
  },
  TX_TOO_LARGE: {
    status: 422,
    message:
      "A transaction built from the funds your wallet offered would be larger than the Cardano network accepts. Use the transaction hash option instead.",
  },
  VALIDITY_TOO_SHORT: {
    status: 409,
    message:
      "The time to sign this transaction ran out, so it has been cancelled and nothing was sent. Start a new transaction.",
  },
  WITNESS_UNDECODABLE: {
    status: 400,
    message:
      "Your wallet's answer to the signing request could not be read, so nothing was sent. Sign again, or use the transaction hash option.",
  },
  STAKE_KEY_NOT_SIGNED: {
    status: 422,
    message:
      "Your wallet did not sign with your stake key, which this transaction requires. This transaction has been cancelled and nothing was sent. Start a new transaction to try again, or use the transaction hash option.",
  },
  WITNESS_MISSING: {
    status: 422,
    message:
      "Your wallet did not sign for all of the funds this transaction uses, so nothing was sent. Sign again, or use the transaction hash option.",
  },
  PROVIDER_UNAVAILABLE: {
    status: 503,
    message: "The service cannot read the Cardano blockchain right now. Try again shortly.",
  },
  INTERNAL: {
    status: 500,
    message:
      "Something went wrong on the service's side. Reload the page to see where your transaction stands before trying again.",
  },
});

/** A refusal with a stable code. */
export class DepositRefusal extends Error {
  /**
   * @param {keyof typeof DEPOSIT_ERRORS} code
   * @param {{ retryAfterSeconds?: number, intent?: object|null, details?: object }} [extra]
   */
  constructor(code, extra = {}) {
    super(DEPOSIT_ERRORS[code]?.message ?? DEPOSIT_ERRORS.INTERNAL.message);
    this.name = "DepositRefusal";
    this.code = Object.hasOwn(DEPOSIT_ERRORS, code) ? code : "INTERNAL";
    this.retryAfterSeconds = extra.retryAfterSeconds;
    this.intent = extra.intent ?? null;
    this.details = extra.details ?? null;
  }
}

/**
 * The refusal for a provider failure. Raises the credentials alert when the provider refused the
 * credentials.
 *
 * @param {unknown} err
 * @returns {DepositRefusal|null} null when `err` is not a provider failure
 */
export function providerRefusal(err) {
  if (!(err instanceof ProviderError)) return null;
  if (err instanceof ProviderAuthError) {
    console.error("[deposit-alert] Chain data provider credentials rejected");
  }
  const retry =
    err instanceof ProviderRateLimitError &&
    Number.isFinite(err.retryAfterSeconds) &&
    err.retryAfterSeconds >= 0
      ? Math.ceil(err.retryAfterSeconds)
      : DEFAULT_RETRY_AFTER_SECONDS;
  return new DepositRefusal("PROVIDER_UNAVAILABLE", { retryAfterSeconds: retry });
}

/**
 * Sends a refusal. A provider failure always carries Retry-After.
 *
 * @param {import("express").Response} res
 * @param {DepositRefusal} refusal
 */
export function sendRefusal(res, refusal) {
  const { status, message } = DEPOSIT_ERRORS[refusal.code] ?? DEPOSIT_ERRORS.INTERNAL;
  if (refusal.code === "PROVIDER_UNAVAILABLE") {
    res.set("Retry-After", String(refusal.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS));
  }
  const body = { status: "error", code: refusal.code, message };
  if (refusal.intent) body.intent = refusal.intent;
  if (refusal.details) body.details = refusal.details;
  return res.status(status).json(body);
}
