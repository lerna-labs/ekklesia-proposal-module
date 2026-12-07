/**
 * Static version document written to static/version.json at build time and
 * served at /version.json. It carries exactly { version, gitSha, buildTime } -
 * the same static version document the voter frontend and the console publish -
 * and validates against docs/schemas/version-static.schema.json in the
 * ekklesia-backend repository.
 *
 * gitSha follows the rule every service shares: 7 to 40 lowercase hex
 * characters are accepted and shortened to 7, anything else is null. Release
 * builds pass the build commit as GIT_SHA; local builds pass nothing and
 * carry null. buildTime is ISO 8601 UTC.
 *
 * Plain ESM with no imports on purpose: vite.config.js loads this file in Node
 * at build time, and the backend's tests import it directly.
 */

const SHA_PATTERN = /^[0-9a-f]{7,40}$/;

/** 7 to 40 lowercase hex characters, shortened to 7; anything else is null. */
export function normalizeGitSha(value) {
  if (typeof value !== "string" || !SHA_PATTERN.test(value)) return null;
  return value.slice(0, 7);
}

/** Build the static version document. `now` is injectable for tests. */
export function versionDocument({ version, gitSha, now = new Date() }) {
  return {
    version,
    gitSha: normalizeGitSha(gitSha),
    buildTime: now.toISOString(),
  };
}
