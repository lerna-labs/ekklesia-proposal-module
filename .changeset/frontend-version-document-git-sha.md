---
"proposal-module-server": minor
---

The bundled frontend's static version document (`version.json`, which the update check polls) now carries exactly `version`, `gitSha` and `buildTime`, the same document the voter frontend and the console publish. Release builds stamp the first 7 characters of the build commit as `gitSha` (from `GIT_SHA` at build time); local and CI builds carry `null`. `buildTime` stays ISO 8601 UTC, and the update-available check still compares on `version` only, so adding the key does not prompt users to reload after a deployment.
