---
"proposal-module-server": patch
---

Raise `mongoose` from `^9.11.4` to `^9.12.2`, which resolves 9.13.2 in the lockfile, and refresh `minimatch` from 11.0.9 to 11.0.10 in both lockfiles. `mongoose` 9.12.2 fixes GHSA-xfcm-rmv3-crmq and GHSA-25v4-hrwm-qj9f, which affect 9.0.0 up to but not including 9.12.2. `minimatch` 11.0.10 fixes GHSA-3924-r96c-gp9w, which affects 11.0.6 through 11.0.9. The `mongodb` driver under `mongoose` moves from 7.7.0 to 7.9.1 and `sift` from 17.1.3 to 17.1.4, within the ranges `mongoose` declares.
