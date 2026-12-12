import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createResultStore, runKey } from "./result-store.js";

const pendingKey = "event:finalize:pending";
const failedKey = "event:finalize:failed";
const result = { run_id: "run-1", score: 240, play_seconds: 59, state: { kills: 7 } };

function fakeRedis() {
  const pending = {};
  const failed = {};
  const keys = new Map([[runKey(result.run_id), "checkpoint"]]);
  return {
    pending,
    failed,
    keys,
    async hSet(key, field, value) {
      assert.ok([pendingKey, failedKey].includes(key));
      (key === pendingKey ? pending : failed)[field] = value;
    },
    async hGetAll(key) {
      assert.equal(key, pendingKey);
      return { ...pending };
    },
    async get(key) { return keys.get(key); },
    async hExists(key, field) { return Object.hasOwn(key === pendingKey ? pending : failed, field); },
    multi() {
      const operations = [];
      return {
        set(key, value) { operations.push(() => keys.set(key, value)); return this; },
        del(key) { operations.push(() => keys.delete(key)); return this; },
        hDel(key, field) {
          assert.equal(key, pendingKey);
          operations.push(() => delete pending[field]);
          return this;
        },
        async exec() { operations.forEach((operation) => operation()); },
      };
    },
  };
}

const settings = { finalizeUrl: "https://example.test/finalize/", internalSecret: "test-key", retryDelayMs: 5 };
const acknowledged = () => Response.json({ ok: true, score: result.score });

test("the first send waits for the Redis write and uses the stored body", async () => {
  const redis = fakeRedis();
  const write = redis.hSet;
  const gate = Promise.withResolvers();
  const done = Promise.withResolvers();
  redis.hSet = async (...args) => {
    await gate.promise;
    await write(...args);
  };
  const store = createResultStore(redis, {
    ...settings,
    onStatus() {},
    onComplete: (_, message) => done.resolve(message),
    async fetchResult(url, request) {
      assert.equal(url, settings.finalizeUrl);
      assert.equal(JSON.parse(redis.pending[result.run_id]).body, request.body);
      const signature = createHmac("sha256", settings.internalSecret).update(request.body).digest("hex");
      assert.equal(request.headers["X-Event-Signature"], signature);
      return acknowledged();
    },
  });

  store.enqueue(result);
  assert.equal(store.status(result.run_id), "saving");
  assert.deepEqual(redis.pending, {});
  gate.resolve();
  assert.deepEqual(await done.promise, { type: "finished", result: { score: 240 } });
  assert.deepEqual(redis.pending, {});
  assert.equal(redis.keys.has(runKey(result.run_id)), false);
  assert.deepEqual(await store.receipt(result.run_id), { type: "finished", result: { score: 240 } });
});

test("startup recovery retries a Django error and a hung request without changing the result", async () => {
  const redis = fakeRedis();
  const body = JSON.stringify(result);
  await redis.hSet(pendingKey, result.run_id, body);
  const done = Promise.withResolvers();
  const statuses = [];
  const bodies = [];
  const store = createResultStore(redis, {
    ...settings,
    requestTimeoutMs: 15,
    onStatus: (_, status) => statuses.push(status),
    onComplete: (_, message) => done.resolve(message),
    async fetchResult(_, request) {
      bodies.push(request.body);
      assert.equal(JSON.parse(redis.pending[result.run_id]).body, body);
      assert.equal(redis.keys.has(runKey(result.run_id)), true);
      if (bodies.length === 1) return { ok: false, status: 503 };
      if (bodies.length === 2) await delay(1000, undefined, { signal: request.signal });
      return acknowledged();
    },
  });

  await store.recover();
  assert.deepEqual(await Promise.race([done.promise, delay(1000, "timed out", { ref: false })]), { type: "finished", result: { score: 240 } });
  assert.deepEqual(bodies, [body, body, body]);
  assert.deepEqual(statuses, ["saving", "retrying", "retrying"]);
  assert.deepEqual(redis.pending, {});
  assert.equal(redis.keys.has(runKey(result.run_id)), false);
});

test("a permanent 404 and a held run are retained for diagnosis without a score receipt", async () => {
  for (const response of [new Response(null, { status: 404 }), Response.json({ ok: true, status: "held", score: 999 })]) {
    const redis = fakeRedis();
    const done = Promise.withResolvers();
    let requests = 0;
    const store = createResultStore(redis, {
      ...settings,
      onStatus() {},
      onComplete: (_, message) => done.resolve(message),
      fetchResult: async () => { requests += 1; return response; },
    });
    store.enqueue(result);
    assert.deepEqual(await done.promise, { type: "save_failed" });
    assert.deepEqual(await store.receipt(result.run_id), { type: "save_failed" });
    assert.equal(JSON.parse(redis.failed[result.run_id]).body, JSON.stringify(result));
    assert.deepEqual(redis.pending, {});
    assert.equal(requests, 1);
  }
});

test("recovery respects the original retry count and duration", async () => {
  for (const job of [{ queuedAt: Date.now(), attempts: 2 }, { queuedAt: Date.now() - 60_000, attempts: 1 }]) {
    const redis = fakeRedis();
    await redis.hSet(pendingKey, result.run_id, JSON.stringify({ body: JSON.stringify(result), ...job }));
    const done = Promise.withResolvers();
    let requests = 0;
    const store = createResultStore(redis, {
      ...settings, maxAttempts: 2, retryWindowMs: 30_000,
      onStatus() {},
      onComplete: (_, message) => done.resolve(message),
      fetchResult: async () => { requests += 1; return acknowledged(); },
    });
    await store.recover();
    assert.deepEqual(await done.promise, { type: "save_failed" });
    assert.equal(JSON.parse(redis.failed[result.run_id]).attempts, job.attempts);
    assert.equal(requests, 0);
  }
});

test("Redis cleanup stops at its own limit and leaves the durable result intact", async () => {
  const redis = fakeRedis();
  const multi = redis.multi;
  const done = Promise.withResolvers();
  let cleanupAttempts = 0;
  let requests = 0;
  redis.multi = () => {
    const transaction = multi();
    transaction.exec = async () => {
      cleanupAttempts += 1;
      throw new Error("Redis failed during cleanup");
    };
    return transaction;
  };
  const store = createResultStore(redis, {
    ...settings, maxCleanupAttempts: 2,
    onStatus() {},
    onComplete: (_, message) => done.resolve(message),
    fetchResult: async () => { requests += 1; return acknowledged(); },
  });

  store.enqueue(result);
  assert.deepEqual(await Promise.race([done.promise, delay(1000, "timed out")]), { type: "finished", result: { score: 240 } });
  assert.equal(cleanupAttempts, 2);
  assert.equal(requests, 1);
  assert.equal(JSON.parse(redis.pending[result.run_id]).body, JSON.stringify(result));
  assert.equal(redis.keys.has(runKey(result.run_id)), true);
  assert.equal(store.status(result.run_id), undefined);
});
