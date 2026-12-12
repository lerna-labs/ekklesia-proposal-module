/**
 * Remembers the `window.cardano` key of the CIP-30 wallet used for the current wallet sign-in.
 * Only the key string is stored. Every function is a no-op when storage is unavailable.
 */

const SIGN_IN_WALLET_STORAGE_KEY = "walletSigner_signInWallet";

/**
 * Record the wallet key after a sign-in completes. An empty or non-string value clears the record.
 * @param {string|null|undefined} walletName - `window.cardano` key of the wallet
 */
export function setSignInWallet(walletName) {
  if (typeof window === "undefined") return;
  try {
    if (typeof walletName === "string" && walletName) {
      window.localStorage.setItem(SIGN_IN_WALLET_STORAGE_KEY, walletName);
    } else {
      window.localStorage.removeItem(SIGN_IN_WALLET_STORAGE_KEY);
    }
  } catch (_) {
    // ignore localStorage errors (private mode / quota)
  }
}

/**
 * The `window.cardano` key of the wallet used for the last sign-in, or null.
 * @returns {string|null}
 */
export function getSignInWallet() {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(SIGN_IN_WALLET_STORAGE_KEY) || null;
  } catch (_) {
    return null;
  }
}

/** Forget the remembered wallet. */
export function clearSignInWallet() {
  setSignInWallet(null);
}
