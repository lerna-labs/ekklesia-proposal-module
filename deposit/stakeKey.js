import { Address } from "@emurgo/cardano-serialization-lib-nodejs";

/** Bech32 prefix of a stake address by network tag (CIP-0005 §Specification, Miscellaneous). */
const STAKE_PREFIX = { 0: "stake_test", 1: "stake" };

/** Header type of a reward address whose credential is a stake key hash (CIP-0019 §Stake Addresses). */
const KEY_HASH_REWARD_ADDRESS = 0b1110;

/**
 * The stake key hash of a stake session's userId, decoded with explicit checks: the bech32 prefix
 * for the network, a 29-byte address, header type 14 (a reward address carrying a stake key hash,
 * CIP-0019 §Stake Addresses), and the network tag in the header's low four bits (CIP-0019 §Network
 * Tag) equal to the instance's.
 *
 * @param {unknown} userId - the session's verified userId, a bech32 stake address
 * @param {0|1} networkId - the instance's network tag
 * @returns {string|null} the 28-byte stake key hash as lowercase hex, or null if any check fails
 */
export function stakeKeyHashOfUserId(userId, networkId) {
  if (typeof userId !== "string") return null;
  const prefix = STAKE_PREFIX[networkId];
  if (!prefix || !userId.startsWith(`${prefix}1`) || userId.lastIndexOf("1") !== prefix.length) {
    return null;
  }
  let bytes;
  try {
    bytes = Buffer.from(Address.from_bech32(userId).to_bytes());
  } catch {
    return null;
  }
  if (bytes.length !== 29) return null;
  if (bytes[0] >> 4 !== KEY_HASH_REWARD_ADDRESS) return null;
  if ((bytes[0] & 0x0f) !== networkId) return null;
  return bytes.subarray(1).toString("hex");
}
