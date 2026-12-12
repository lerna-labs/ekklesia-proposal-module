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
  voteWindowOf,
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

// Each network's Shelley start as UNIX seconds and the slot it begins, from the network's genesis.
const SHELLEY_START = {
  mainnet: { unix: 1_596_059_091, slot: 4_492_800 },
  preprod: { unix: 1_655_769_600, slot: 86_400 },
  preview: { unix: 1_666_656_000, slot: 0 },
};

/** The UTC time at which a slot begins, from the network's Shelley start. */
function slotStartTime(slot, network) {
  const { unix, slot: first } = SHELLEY_START[network];
  return new Date((slot - first + unix) * 1000).toISOString().replace(".000Z", "Z");
}

test("voteWindowOf serves the time each slot begins, matching the slot on every network", () => {
  const dates = [
    ["2026-12-12T13:45:00.000Z", "2026-12-26T13:45:00.000Z"],
    ["2026-12-12T13:45:00.999Z", "2026-12-26T13:45:01.001Z"],
    ["2025-01-01T00:00:00Z", "2027-06-30T23:59:59.500Z"],
  ];
  for (const network of Object.keys(SHELLEY_START)) {
    for (const [start, end] of dates) {
      const window = voteWindowOf(
        { submissionStartDate: new Date(start), submissionEndDate: new Date(end) },
        { name: network },
      );
      assert.equal(window.invalidBeforeTime, slotStartTime(window.invalidBefore, network), network);
      assert.equal(
        window.invalidHereafterTime,
        slotStartTime(window.invalidHereafter, network),
        network,
      );
      assert.match(window.invalidBeforeTime, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      assert.match(window.invalidHereafterTime, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    }
  }
});

test("voteWindowOf names the same second in the time and the slot", () => {
  const network = { name: "mainnet" };
  const at = (iso) =>
    voteWindowOf({ submissionStartDate: new Date(iso), submissionEndDate: null }, network);
  assert.deepEqual(
    [
      at("2026-12-11T00:00:00.000Z").invalidBefore,
      at("2026-12-11T00:00:00.000Z").invalidBeforeTime,
    ],
    [205_380_909, "2026-12-11T00:00:00Z"],
  );
  // The last millisecond of a second is still that second's slot; the next millisecond is the next.
  const last = at("2026-12-11T00:00:00.999Z");
  const next = at("2026-12-11T00:00:01.000Z");
  assert.equal(last.invalidBefore, 205_380_909);
  assert.equal(last.invalidBeforeTime, "2026-12-11T00:00:00Z");
  assert.equal(next.invalidBefore, 205_380_910);
  assert.equal(next.invalidBeforeTime, "2026-12-11T00:00:01Z");
});

test("voteWindowOf gives a null time wherever the slot is null", () => {
  const dates = { submissionStartDate: new Date("2026-12-12T13:45:00Z") };
  const noEnd = voteWindowOf(dates, { name: "preview" });
  assert.equal(noEnd.invalidHereafter, null);
  assert.equal(noEnd.invalidHereafterTime, null);
  assert.equal(noEnd.invalidBeforeTime, "2026-12-12T13:45:00Z");
  assert.deepEqual(voteWindowOf(dates, null), {
    invalidBefore: null,
    invalidHereafter: null,
    invalidBeforeTime: null,
    invalidHereafterTime: null,
  });
  const beforeShelley = voteWindowOf(
    { submissionStartDate: new Date("2020-01-01Z") },
    { name: "mainnet" },
  );
  assert.equal(beforeShelley.invalidBefore, null);
  assert.equal(beforeShelley.invalidBeforeTime, null);
});
