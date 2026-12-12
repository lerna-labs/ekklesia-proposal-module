import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  Credential,
  PublicKey,
  RewardAddress,
  ScriptHash,
} from "@emurgo/cardano-serialization-lib-nodejs";

import { newKey, newWallet } from "./harness.js";
import { depositNetworkOf, instanceIdOf, walletPathDisabledOf } from "../settings.js";
import { stakeKeyHashOfUserId } from "../stakeKey.js";
import {
  acknowledgementHash,
  formatAda,
  formatAdaRoundedUp,
  requiresDeposit,
} from "../voteDeposit.js";

test("the instance id is a UUID in its canonical lowercase form", () => {
  assert.equal(
    instanceIdOf({ INSTANCE_ID: " 6F1C2B9A-3D4E-4F50-8A1B-2C3D4E5F6A7B " }),
    "6f1c2b9a-3d4e-4f50-8a1b-2c3d4e5f6a7b",
  );
  for (const value of [undefined, "", "6f1c2b9a3d4e4f508a1b2c3d4e5f6a7b", "not-a-uuid"]) {
    assert.equal(instanceIdOf({ INSTANCE_ID: value }), null, String(value));
  }
});

test("the network comes from NETWORK_NAME and must agree with NETWORK_ID", () => {
  assert.deepEqual(depositNetworkOf({ NETWORK_NAME: "mainnet", NETWORK_ID: "1" }), {
    name: "mainnet",
    networkId: 1,
  });
  assert.deepEqual(depositNetworkOf({ NETWORK_NAME: "preview" }), {
    name: "preview",
    networkId: 0,
  });
  assert.equal(depositNetworkOf({ NETWORK_NAME: "preprod", NETWORK_ID: "1" }), null);
  assert.equal(depositNetworkOf({ NETWORK_NAME: "sanchonet" }), null);
});

test("the instance switch turns the wallet path off, and an unknown value keeps it off", () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(walletPathDisabledOf({}), false);
    assert.equal(walletPathDisabledOf({ DEPOSIT_WALLET_PATH_DISABLED: "false" }), false);
    assert.equal(walletPathDisabledOf({ DEPOSIT_WALLET_PATH_DISABLED: "true" }), true);
    assert.equal(walletPathDisabledOf({ DEPOSIT_WALLET_PATH_DISABLED: "maybe" }), true);
  } finally {
    console.warn = warn;
  }
});

test("the stake key hash comes from a key-hash reward address on the instance's network", () => {
  const wallet = newWallet();
  assert.equal(stakeKeyHashOfUserId(wallet.stakeAddress, 0), wallet.stake.keyHash);
  assert.equal(stakeKeyHashOfUserId(wallet.stakeAddress, 1), null, "network tag");
  const mainnet = RewardAddress.new(
    1,
    Credential.from_keyhash(PublicKey.from_hex(newKey().vkeyHex).hash()),
  )
    .to_address()
    .to_bech32();
  assert.equal(stakeKeyHashOfUserId(mainnet, 0), null);
  assert.equal(typeof stakeKeyHashOfUserId(mainnet, 1), "string");
  const scriptStake = RewardAddress.new(
    0,
    Credential.from_scripthash(ScriptHash.from_hex("11".repeat(28))),
  )
    .to_address()
    .to_bech32();
  assert.equal(stakeKeyHashOfUserId(scriptStake, 0), null, "header type 15 carries a script hash");
  assert.equal(stakeKeyHashOfUserId(wallet.address, 0), null, "a base address");
  assert.equal(stakeKeyHashOfUserId("drep1abc", 0), null);
  assert.equal(stakeKeyHashOfUserId(undefined, 0), null);
});

test("amounts are rendered in ada, and the fee cap rounded up", () => {
  assert.equal(formatAda(1_000_000_000n), "1,000");
  assert.equal(formatAda(2_500_000n), "2.5");
  assert.equal(formatAda(1_234_567_890_123n), "1,234,567.890123");
  assert.equal(formatAda(0n), "0");
  assert.equal(formatAdaRoundedUp(876_277n), "0.88");
  assert.equal(formatAdaRoundedUp(870_000n), "0.87");
  assert.equal(formatAdaRoundedUp(1_000_000n), "1.00");
});

test("the acknowledgement hash covers the text together with the checkbox label", () => {
  const expected = createHash("sha256")
    .update(JSON.stringify(["text", "label"]))
    .digest("hex");
  assert.equal(acknowledgementHash("text", "label"), expected);
  assert.notEqual(acknowledgementHash("text", "other"), expected);
  assert.notEqual(acknowledgementHash("textl", "abel"), acknowledgementHash("text", "label"));
});

test("a vote requires a deposit with a donation, a payment, or both", () => {
  const vote = (depositOptions) => ({ depositOptions });
  assert.equal(requiresDeposit(vote({ treasuryDonation: 1 })), true);
  assert.equal(
    requiresDeposit(vote({ treasuryDonation: 0, depositAddress: "addr_test1x", depositAmount: 1 })),
    true,
  );
  assert.equal(
    requiresDeposit(vote({ treasuryDonation: 0, depositAddress: "addr_test1x", depositAmount: 0 })),
    false,
  );
  assert.equal(
    requiresDeposit(vote({ treasuryDonation: 0, depositAddress: "", depositAmount: 5 })),
    false,
  );
});
