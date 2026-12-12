import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createResultStore, runKey } from "./result-store.js";

const pendingKey = "event:finalize:pending";
const result = { run_id: "run-1", score: 240, play_seconds: 59, state: { kills: 7 } };

function fakeRedis() {
  const pending = {};
  const keys = new Map([[runKey(result.run_id), "checkpoint"]]);
  return {
    pending,
    keys,
    async hSet(key, field, value) {
      assert.equal(key, pendingKey);
      pending[field] = value;
    },
    async hGetAll(key) {
      assert.equal(key, pendingKey);
      return { ...pending };
    },
    async get(key) { return keys.get(key); },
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
    onSaved: (_, saved) => done.resolve(saved),
    async fetchResult(url, request) {
      assert.equal(url, settings.finalizeUrl);
      assert.equal(redis.pending[result.run_id], request.body);
      const signature = createHmac("sha256", settings.internalSecret).update(request.body).digest("hex");
      assert.equal(request.headers["X-Event-Signature"], signature);
      return { ok: true };
    },
  });

  store.enqueue(result);
  assert.equal(store.status(result.run_id), "saving");
  assert.deepEqual(redis.pending, {});
  gate.resolve();
  assert.deepEqual(await done.promise, result);
  assert.deepEqual(redis.pending, {});
  assert.equal(redis.keys.has(runKey(result.run_id)), false);
  assert.deepEqual(await store.receipt(result.run_id), { score: 240 });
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
    onSaved: (_, saved) => done.resolve(saved),
    async fetchResult(_, request) {
      bodies.push(request.body);
      assert.equal(redis.pending[result.run_id], body);
      assert.equal(redis.keys.has(runKey(result.run_id)), true);
      if (bodies.length === 1) return { ok: false, status: 503 };
      if (bodies.length === 2) await delay(1000, undefined, { signal: request.signal });
      return { ok: true };
    },
  });

  await store.recover();
  assert.deepEqual(await Promise.race([done.promise, delay(1000, "timed out", { ref: false })]), result);
  assert.deepEqual(bodies, [body, body, body]);
  assert.deepEqual(statuses, ["saving", "retrying", "retrying"]);
  assert.deepEqual(redis.pending, {});
  assert.equal(redis.keys.has(runKey(result.run_id)), false);
});
