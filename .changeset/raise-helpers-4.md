---
"proposal-module-server": minor
---

Raise `@lerna-labs/ekklesia-helpers` from `^2.1.0` to `^4.0.0`, which resolves 4.0.0 in the lockfile. Pool sign-in now accepts the pool's cold key whether or not the pool has a calidus key, and refuses a retired or never-registered pool with the usual authentication error. `isPartyToScript` now accepts a script whose root is a single `sig`. `mongoose` becomes a peer dependency of the helpers (`^9.12.2`), which the module already declares.
