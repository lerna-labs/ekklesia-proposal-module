---
"proposal-module-server": patch
---

After a wallet sign-in completes, the frontend remembers the `window.cardano` key of the CIP-30 wallet used, in `localStorage` under `walletSigner_signInWallet`, and `getSignInWallet()` in `__frontend/src/lib/WalletSigner/signInWallet.js` returns it. Only the key string is stored. CardanoSigner sign-in stores nothing and clears any earlier value. Signing out, an expired session, and a page load that finds no session clear it.
