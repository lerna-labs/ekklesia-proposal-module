import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {
  areRoutesLoaded,
  createBoundedCheck,
  createReadinessHandler,
  liveHandler,
  setRoutesLoaded,
} from "../healthTiers.js";

async function withServer(readiness, run) {
  const app = express();
  app.get("/health/live", liveHandler);
  app.get("/health", readiness);
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function withNetwork(run) {
  const saved = { name: process.env.NETWORK_NAME, id: process.env.NETWORK_ID };
  process.env.NETWORK_NAME = "preprod";
  process.env.NETWORK_ID = "0";
  return Promise.resolve(run()).finally(() => {
    if (saved.name === undefined) delete process.env.NETWORK_NAME;
    else process.env.NETWORK_NAME = saved.name;
    if (saved.id === undefined) delete process.env.NETWORK_ID;
    else process.env.NETWORK_ID = saved.id;
  });
}

const BODY_KEYS = [
  "depositCosignerKeyHash",
  "maintenanceMessage",
  "network",
  "networkId",
  "proposalSignerTypes",
  "status",
  "walletSigner",
];
const DEFAULT_SETTINGS = {
  walletSigner: { userTypes: ["stake", "drep"], userDefault: "drep", multisig: false },
  proposalSignerTypes: ["stake"],
  maintenanceMessage: null,
};

const ready = (db, loaded) =>
  createReadinessHandler({ checkDatabase: () => db, routesLoaded: () => loaded });

test("database connected and routes loaded: both answer 200, readiness carries the network and sign-in settings", async () => {
  await withNetwork(() =>
    withServer(ready(true, true), async (base) => {
      const live = await fetch(`${base}/health/live`);
      assert.equal(live.status, 200);
      assert.deepEqual(await live.json(), { status: "alive" });

      const res = await fetch(`${base}/health`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(Object.keys(body).sort(), BODY_KEYS);
      assert.deepEqual(body, {
        status: "ready",
        network: "preprod",
        networkId: 0,
        ...DEFAULT_SETTINGS,
        depositCosignerKeyHash: null,
      });
    }),
  );
});

test("database disconnected: liveness 200, readiness 503 with no database detail", async () => {
  await withNetwork(() =>
    withServer(ready(false, true), async (base) => {
      assert.equal((await fetch(`${base}/health/live`)).status, 200);
      const res = await fetch(`${base}/health`);
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), {
        status: "unavailable",
        network: "preprod",
        networkId: 0,
        ...DEFAULT_SETTINGS,
        depositCosignerKeyHash: null,
      });
    }),
  );
});

test("routes not yet loaded: liveness 200, readiness 503", async () => {
  await withNetwork(() =>
    withServer(ready(true, false), async (base) => {
      assert.equal((await fetch(`${base}/health/live`)).status, 200);
      assert.equal((await fetch(`${base}/health`)).status, 503);
    }),
  );
});

test("a throwing connectivity check answers 503 with the same body shape", async () => {
  const handler = createReadinessHandler({
    checkDatabase: () => {
      throw new Error("mongodb://user:secret@host/db refused");
    },
    routesLoaded: () => true,
  });
  await withNetwork(() =>
    withServer(handler, async (base) => {
      const res = await fetch(`${base}/health`);
      assert.equal(res.status, 503);
      const text = await res.text();
      assert.doesNotMatch(text, /secret|mongodb/);
      assert.deepEqual(Object.keys(JSON.parse(text)).sort(), BODY_KEYS);
    }),
  );
});

test("readiness reports the configured sign-in settings and banner text", async () => {
  const saved = { ...process.env };
  Object.assign(process.env, {
    WALLETSIGNER_USER_TYPES: "drep,stake,pool",
    WALLETSIGNER_USER_DEFAULT: "stake",
    WALLETSIGNER_MULTISIG: "true",
    PROPOSAL_SIGNER_TYPES: "stake,drep",
    MAINTENANCE_MESSAGE: "Back at 20:00 UTC",
  });
  try {
    await withServer(ready(true, true), async (base) => {
      const body = await (await fetch(`${base}/health`)).json();
      assert.deepEqual(body.walletSigner, {
        userTypes: ["drep", "stake", "pool"],
        userDefault: "stake",
        multisig: true,
      });
      assert.deepEqual(body.proposalSignerTypes, ["stake", "drep"]);
      assert.equal(body.maintenanceMessage, "Back at 20:00 UTC");
    });
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test("the load flag starts false and follows setRoutesLoaded", () => {
  assert.equal(areRoutesLoaded(), false);
  setRoutesLoaded(true);
  assert.equal(areRoutesLoaded(), true);
  setRoutesLoaded(false);
  assert.equal(areRoutesLoaded(), false);
});

test("network is null, not absent, when NETWORK_NAME is unset", async () => {
  const saved = process.env.NETWORK_NAME;
  delete process.env.NETWORK_NAME;
  try {
    await withServer(ready(true, true), async (base) => {
      const body = await (await fetch(`${base}/health`)).json();
      assert.deepEqual(Object.keys(body).sort(), BODY_KEYS);
      assert.equal(body.network, null);
    });
  } finally {
    if (saved !== undefined) process.env.NETWORK_NAME = saved;
  }
});

test("a frozen database check times out as failed and is reused within the ttl", async () => {
  let calls = 0;
  let clock = 0;
  const check = createBoundedCheck(
    () => {
      calls += 1;
      return new Promise(() => {});
    },
    { ttlMs: 3000, timeoutMs: 20, now: () => clock },
  );
  const [a, b] = await Promise.all([check(), check()]);
  assert.equal(a, false);
  assert.equal(b, false);
  assert.equal(calls, 1);
  clock = 2999;
  assert.equal(await check(), false);
  assert.equal(calls, 1);
  clock = 3000;
  assert.equal(await check(), false);
  assert.equal(calls, 2);
});

test("a rejecting database check is a failed check", async () => {
  const check = createBoundedCheck(() => Promise.reject(new Error("boom")), { timeoutMs: 20 });
  assert.equal(await check(), false);
});

test("a passing database check is true and cached", async () => {
  let calls = 0;
  const check = createBoundedCheck(async () => {
    calls += 1;
    return true;
  });
  assert.equal(await check(), true);
  assert.equal(await check(), true);
  assert.equal(calls, 1);
});

test("a clock stepping backwards does not freeze the cached result", async () => {
  let calls = 0;
  let clock = 10_000;
  const check = createBoundedCheck(
    async () => {
      calls += 1;
      return true;
    },
    { ttlMs: 3000, now: () => clock },
  );
  assert.equal(await check(), true);
  clock = 5_000;
  assert.equal(await check(), true);
  assert.equal(calls, 2);
});

test("a connection that reports closed answers false at once, ignoring the cache", async () => {
  let open = true;
  let calls = 0;
  const check = createBoundedCheck(
    async () => {
      calls += 1;
      return true;
    },
    { precheck: () => open },
  );
  assert.equal(await check(), true);
  open = false;
  assert.equal(await check(), false);
  assert.equal(calls, 1);
  open = true;
  assert.equal(await check(), true);
});
