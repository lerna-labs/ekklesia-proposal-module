import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

import mongoose from "mongoose";

import {
  SKIP_DB,
  connectTestDb,
  createVote,
  dropTestDb,
  installCosigner,
  makeChain,
  newWallet,
  removeKeyFiles,
  sessionCookie,
  startApp,
  unloadCosignerKeys,
} from "./harness.js";

describe("deposit rate limits", { skip: SKIP_DB }, () => {
  let app;
  let savedDisable;

  before(async () => {
    await connectTestDb("limits");
    app = await startApp();
  });
  after(async () => {
    await app?.close();
    await dropTestDb();
    removeKeyFiles();
  });
  beforeEach(() => {
    process.env.INSTANCE_ID = "6f1c2b9a-3d4e-4f50-8a1b-2c3d4e5f6a7b";
    makeChain();
    installCosigner();
    savedDisable = process.env.DISABLE_RATE_LIMIT;
    process.env.DISABLE_RATE_LIMIT = "";
  });
  afterEach(() => {
    process.env.DISABLE_RATE_LIMIT = savedDisable;
    unloadCosignerKeys();
  });

  async function signedIn() {
    const wallet = newWallet();
    return sessionCookie(wallet.stakeAddress);
  }

  const read = (vote, cookie) =>
    app.request("GET", `/api/v0/votes/${vote._id}/deposit`, { cookie });
  const list = (vote, cookie) =>
    app.request("GET", `/api/v0/votes/${vote._id}/deposit/intents`, { cookie });
  const write = (vote, cookie) =>
    app.request(
      "DELETE",
      `/api/v0/votes/${vote._id}/deposit/intents/${new mongoose.Types.ObjectId()}`,
      { cookie },
    );

  test("the reads and the writes draw on separate per-user allowances", async () => {
    const vote = await createVote();

    const reader = await signedIn();
    for (let i = 0; i < 30; i++) {
      const res = await read(vote, reader);
      assert.equal(res.status, 200, `read ${i + 1}: ${res.text}`);
    }
    assert.equal((await read(vote, reader)).status, 429);
    assert.equal((await list(vote, reader)).status, 429, "the intent list shares the reads");
    for (let i = 0; i < 10; i++) {
      const res = await write(vote, reader);
      assert.equal(res.status, 404, `write ${i + 1} after the reads ran out: ${res.text}`);
      assert.equal(res.body.code, "INTENT_NOT_FOUND");
    }
    assert.equal((await write(vote, reader)).status, 429);

    const writer = await signedIn();
    for (let i = 0; i < 10; i++) {
      assert.equal((await write(vote, writer)).status, 404);
    }
    assert.equal((await write(vote, writer)).status, 429);
    const afterWrites = await read(vote, writer);
    assert.equal(afterWrites.status, 200, afterWrites.text);
    assert.equal((await list(vote, writer)).body.code, "NOT_VOTE_ADMIN");
  });
});
