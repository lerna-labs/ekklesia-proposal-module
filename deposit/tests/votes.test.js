import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

import { depositCode, timeToSlot } from "@lerna-labs/ekklesia-helpers/cardano";
import mongoose from "mongoose";

import { SKIP_DB, connectTestDb, createVote, dropTestDb, startApp } from "./harness.js";
import { Vote } from "../../schema/Vote.js";

// Preprod's Shelley start (2022-06-21T00:00:00Z) begins slot 86,400, and a slot lasts one second.
const slotStartTime = (slot) =>
  new Date((slot - 86_400 + 1_655_769_600) * 1000).toISOString().replace(".000Z", "Z");
const wholeSecond = (date) =>
  new Date(Math.floor(new Date(date).getTime() / 1000) * 1000).toISOString().replace(".000Z", "Z");

describe("vote deposit fields", { skip: SKIP_DB }, () => {
  let app;
  let vote;

  before(async () => {
    await connectTestDb("votes");
    app = await startApp();
    vote = await createVote();
  });
  after(async () => {
    await app?.close();
    await dropTestDb();
  });
  beforeEach(() => {
    process.env.INSTANCE_ID = "6f1c2b9a-3d4e-4f50-8a1b-2c3d4e5f6a7b";
  });

  const routes = () => [
    ["GET /votes/:voteId", `/api/v0/votes/${vote._id}`, (b) => b],
    ["GET /votes/:slug", `/api/v0/votes/${vote.slug}`, (b) => b],
    [
      "GET /votes",
      `/api/v0/votes?slug=${vote.slug}`,
      (b) => b.data.find((v) => String(v._id) === String(vote._id)),
    ],
  ];

  test("each vote route serves the deposit code, the two slots and the go-live end", async () => {
    const expected = {
      depositCode: depositCode(process.env.INSTANCE_ID, String(vote._id)),
      invalidBefore: timeToSlot(new Date(vote.submissionStartDate), "preprod"),
      invalidHereafter: timeToSlot(new Date(vote.submissionEndDate), "preprod"),
      invalidBeforeTime: wholeSecond(vote.submissionStartDate),
      invalidHereafterTime: wholeSecond(vote.submissionEndDate),
      goLiveEndDate: new Date(
        new Date(vote.submissionEndDate).getTime() + 30 * 60_000,
      ).toISOString(),
    };
    for (const [name, path, pick] of routes()) {
      const res = await app.request("GET", path);
      assert.equal(res.status, 200, `${name}: ${res.text}`);
      const served = pick(res.body).depositOptions;
      assert.equal(served.depositCode, expected.depositCode, name);
      assert.equal(served.invalidBefore, expected.invalidBefore, name);
      assert.equal(served.invalidHereafter, expected.invalidHereafter, name);
      assert.equal(served.invalidBeforeTime, expected.invalidBeforeTime, name);
      assert.equal(served.invalidHereafterTime, expected.invalidHereafterTime, name);
      assert.equal(slotStartTime(served.invalidBefore), served.invalidBeforeTime, name);
      assert.equal(slotStartTime(served.invalidHereafter), served.invalidHereafterTime, name);
      assert.equal(served.goLiveEndDate, expected.goLiveEndDate, name);
      assert.equal(served.treasuryDonation, 1_000_000_000, name);
    }
  });

  test("goLiveEndDate follows the vote's lateGoLiveMinutes, 30 when the vote has none", async () => {
    const unset = await createVote();
    await Vote.collection.updateOne(
      { _id: unset._id },
      { $unset: { "depositOptions.lateGoLiveMinutes": "" } },
    );
    const cases = [
      [await createVote({ lateGoLiveMinutes: 0 }), 0, 0],
      [await createVote({ lateGoLiveMinutes: 60 }), 60, 60],
      [unset, undefined, 30],
    ];
    for (const [v, stored, minutes] of cases) {
      const expected = new Date(
        new Date(v.submissionEndDate).getTime() + minutes * 60_000,
      ).toISOString();
      const paths = [
        ["GET /votes/:voteId", `/api/v0/votes/${v._id}`, (b) => b],
        ["GET /votes/:slug", `/api/v0/votes/${v.slug}`, (b) => b],
        [
          "GET /votes",
          `/api/v0/votes?slug=${v.slug}`,
          (b) => b.data.find((x) => String(x._id) === String(v._id)),
        ],
      ];
      for (const [name, path, pick] of paths) {
        const served = pick((await app.request("GET", path)).body).depositOptions;
        assert.equal(served.goLiveEndDate, expected, `${name} ${minutes}`);
        assert.equal(served.lateGoLiveMinutes, stored, `${name} ${minutes}`);
      }
    }
  });

  test("without the instance id the code is null and the slots are still served", async () => {
    for (const value of [undefined, "not-a-uuid"]) {
      if (value === undefined) delete process.env.INSTANCE_ID;
      else process.env.INSTANCE_ID = value;
      for (const [name, path, pick] of routes()) {
        const served = pick((await app.request("GET", path)).body).depositOptions;
        assert.equal(served.depositCode, null, name);
        assert.equal(typeof served.invalidBefore, "number", name);
        assert.equal(typeof served.invalidHereafter, "number", name);
        assert.equal(typeof served.invalidBeforeTime, "string", name);
        assert.equal(typeof served.invalidHereafterTime, "string", name);
      }
    }
  });

  test("an instance id in another case serves the same code", async () => {
    process.env.INSTANCE_ID = "6F1C2B9A-3D4E-4F50-8A1B-2C3D4E5F6A7B";
    const res = await app.request("GET", `/api/v0/votes/${vote._id}`);
    assert.equal(
      res.body.depositOptions.depositCode,
      depositCode("6f1c2b9a-3d4e-4f50-8a1b-2c3d4e5f6a7b", String(vote._id)),
    );
  });

  test("nothing about the computed fields is stored", async () => {
    for (const [, path] of routes()) await app.request("GET", path);
    const raw = await Vote.collection.findOne({ _id: vote._id });
    for (const field of [
      "depositCode",
      "invalidBefore",
      "invalidHereafter",
      "invalidBeforeTime",
      "invalidHereafterTime",
      "goLiveEndDate",
    ]) {
      assert.equal(Object.hasOwn(raw.depositOptions, field), false, field);
    }
  });

  test("a message line over 64 bytes of UTF-8 is refused", async () => {
    const line64 = "a".repeat(64);
    const accepted = new Vote({ ...vote, _id: undefined, slug: "line-64" });
    accepted.depositOptions.messageLines = [line64, "é".repeat(32)];
    await accepted.validate();
    for (const line of ["a".repeat(65), "é".repeat(33)]) {
      const refused = new Vote({ ...vote, _id: undefined, slug: "line-65" });
      refused.depositOptions.messageLines = [line];
      await assert.rejects(refused.validate(), /at most 64 bytes/);
    }
  });

  test("lateGoLiveMinutes is a whole number from 0 to 1440, on create and on update", async () => {
    const field = "depositOptions.lateGoLiveMinutes";
    const create = (value) =>
      Vote.create({
        ...vote,
        _id: undefined,
        slug: `minutes-${new mongoose.Types.ObjectId()}`,
        depositOptions: { ...vote.depositOptions, lateGoLiveMinutes: value },
      });
    const updates = [
      (value) =>
        Vote.findOneAndUpdate(
          { _id: vote._id },
          { $set: { [field]: value } },
          { runValidators: true },
        ),
      (value) =>
        Vote.findOneAndUpdate(
          { _id: vote._id },
          { $set: { depositOptions: { ...vote.depositOptions, lateGoLiveMinutes: value } } },
          { runValidators: true },
        ),
    ];
    for (const value of [-1, 1.5, 1441, "60", "sixty"]) {
      await assert.rejects(create(value), (err) => Boolean(err.errors?.[field]), `create ${value}`);
      for (const update of updates) {
        await assert.rejects(
          update(value),
          (err) => Boolean(err.errors?.[field] ?? err.path === field),
          `update ${value}`,
        );
      }
    }
    for (const value of [0, 1440]) {
      const created = await create(value);
      assert.equal(created.depositOptions.lateGoLiveMinutes, value);
      for (const update of updates) {
        await update(value);
        const raw = await Vote.collection.findOne({ _id: vote._id });
        assert.equal(raw.depositOptions.lateGoLiveMinutes, value);
      }
    }
  });
});
