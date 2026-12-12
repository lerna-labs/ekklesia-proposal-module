// Instance settings the deposit feature reads from the deployment's env:
//   INSTANCE_ID                          UUID naming this instance; set once and never changed
//   NETWORK_NAME, NETWORK_ID             the network (mainnet, preprod or preview) and its id
//   DEPOSIT_WALLET_PATH_DISABLED         true turns the wallet path off for every vote
//   DEPOSIT_COSIGNER_KEY_FILE            path of the co-signing key file (read by cosigner.js)
//   DEPOSIT_COSIGNER_RETIRED_KEY_FILES   comma-separated paths of retired co-signing key files

/** A UUID in 8-4-4-4-12 hex groups. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Networks whose slots the deposit window is computed on, with their network tag (CIP-0019 §Network Tag). */
const NETWORKS = { mainnet: 1, preprod: 0, preview: 0 };

const FLAG_OFF = new Set(["", "0", "false", "no", "off"]);
const FLAG_ON = new Set(["1", "true", "yes", "on"]);

let warnedFlag = false;

/**
 * The instance id in its canonical lowercase 36-character form.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {string|null} null when the setting is unset or not a UUID
 */
export function instanceIdOf(env = process.env) {
  const raw = String(env.INSTANCE_ID ?? "")
    .trim()
    .toLowerCase();
  return UUID.test(raw) ? raw : null;
}

/**
 * The instance's network for deposits: its name for slot conversion and its network tag.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ name: "mainnet"|"preprod"|"preview", networkId: 0|1 }|null} null when NETWORK_NAME
 *   is not one of the three, or NETWORK_ID is set and names the other network tag
 */
export function depositNetworkOf(env = process.env) {
  const name = String(env.NETWORK_NAME ?? "")
    .trim()
    .toLowerCase();
  if (!Object.hasOwn(NETWORKS, name)) return null;
  const networkId = NETWORKS[name];
  const rawId = String(env.NETWORK_ID ?? "").trim();
  if (rawId !== "" && Number(rawId) !== networkId) return null;
  return { name, networkId };
}

/**
 * Whether the instance-wide setting turns the wallet path off. An unrecognised value turns it off.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {boolean}
 */
export function walletPathDisabledOf(env = process.env) {
  const raw = String(env.DEPOSIT_WALLET_PATH_DISABLED ?? "")
    .trim()
    .toLowerCase();
  if (FLAG_OFF.has(raw)) return false;
  if (!FLAG_ON.has(raw) && !warnedFlag) {
    warnedFlag = true;
    console.warn(
      `DEPOSIT_WALLET_PATH_DISABLED has an unrecognised value; the wallet path is off until it is true or false`,
    );
  }
  return true;
}

/**
 * Every deposit setting at once.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ instanceId: string|null, network: { name: string, networkId: 0|1 }|null, walletPathDisabled: boolean }}
 */
export function getDepositSettings(env = process.env) {
  return {
    instanceId: instanceIdOf(env),
    network: depositNetworkOf(env),
    walletPathDisabled: walletPathDisabledOf(env),
  };
}
