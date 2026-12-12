import {
  fetchChainTip,
  fetchProtocolParams,
  fetchTxStatus,
  fetchUtxosByRef,
  submitTransaction,
} from "@lerna-labs/ekklesia-helpers/cardano";

/**
 * Chain reads and submission for the deposit feature. Every read throws `ProviderError` when no
 * provider answers; `submit` reports `unknown` instead of throwing.
 *
 * @typedef {object} DepositChain
 * @property {() => Promise<{ slot: number, blockHeight: number, time: number }>} tip
 * @property {() => Promise<import("@lerna-labs/ekklesia-helpers/cardano").ProtocolParams>} protocolParams
 * @property {(refs: string[]) => Promise<import("@lerna-labs/ekklesia-helpers/cardano").ChainUtxo[]>} utxos
 * @property {(txId: string) => Promise<{ confirmations: number|null }>} txStatus
 * @property {(txHex: string) => Promise<{ outcome: string, txId: string, detail: string|null }>} submit
 */

/** @type {DepositChain} */
const providerChain = {
  tip: () => fetchChainTip(),
  protocolParams: () => fetchProtocolParams(),
  utxos: (refs) => fetchUtxosByRef(refs),
  txStatus: (txId) => fetchTxStatus(txId),
  submit: (txHex) => submitTransaction(txHex),
};

let chain = providerChain;

/** Protocol parameters change at epoch boundaries; a read is reused for this long. */
const PARAMS_TTL_MS = 60_000;
let paramsCache = null;

/** @returns {DepositChain} */
export function depositChain() {
  return chain;
}

/**
 * The current protocol parameters, reusing a read from the last minute.
 *
 * @returns {Promise<import("@lerna-labs/ekklesia-helpers/cardano").ProtocolParams>}
 * @throws ProviderError when no provider answers
 */
export async function currentProtocolParams() {
  if (paramsCache && Date.now() - paramsCache.at < PARAMS_TTL_MS) return paramsCache.params;
  const params = await chain.protocolParams();
  paramsCache = { params, at: Date.now() };
  return params;
}

/**
 * Replaces the chain access, for tests. Pass nothing to restore the providers.
 *
 * @param {DepositChain} [replacement]
 */
export function setDepositChain(replacement) {
  chain = replacement ?? providerChain;
  paramsCache = null;
}
