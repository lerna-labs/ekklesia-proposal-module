---
"proposal-module-frontend": patch
---

After a wallet sign-in completes, the frontend remembers the `window.cardano` key of the CIP-30 wallet used, in `localStorage` under `walletSigner_signInWallet`, and `getSignInWallet()` in `src/lib/WalletSigner/signInWallet.js` returns it. Only the key string is stored. Pool sign-in and CardanoSigner sign-in store nothing and clear any earlier value. Signing out, an expired session, and a page load that finds no session clear it.
