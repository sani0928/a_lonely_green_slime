import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { createClient } from "redis";
import WebSocket from "ws";
import { EventGameCore } from "./game-core.js";
import { persistGame, restoreCheckpoint } from "./checkpoint-store.js";
import { createResultStore, runKey } from "./result-store.js";
import { readCheckpoint as readS3a, S3A_BALANCE_HASH } from "./s3a-reader.fixture.js";
import { readCheckpoint as readS4a, S4A_BALANCE_HASH } from "./s4a-reader.fixture.js";
import { PreviousReader as V1OnlyReader } from "./v1-reader.fixture.js";

const redisUrl = process.env.EVENT_TEST_REDIS_URL;
const runProcess = promisify(execFile);

async function waitFor(check, timeout = 6000, diagnostics = () => "") {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(25);
  }
  assert.fail(`Timed out waiting for the event server. ${diagnostics()}`);
}

async function startServer(t, env) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./server.js", import.meta.url))], {
    cwd: fileURLToPath(new URL(".", import.meta.url)), env,
  });
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  t.after(stop);
  let log = "";
  child.stdout.on("data", chunk => { log += chunk; });
  child.stderr.on("data", chunk => { log += chunk; });
  const port = await waitFor(() => {
    if (child.exitCode !== null) assert.fail(log);
    return /listening on (\d+)/.exec(log)?.[1];
  }, 10_000, () => log);
  return { stop, port, log };
}

test("startup saves abandoned runs and restores the input sequence for returning sockets", {
  skip: redisUrl ? false : "Set EVENT_TEST_REDIS_URL to a test Redis database",
  timeout: 25_000,
}, async (t) => {
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  const createId = () => "test-" + randomUUID();
  const abandoned = createId();
  const returning = createId();
  const reservation = createId();
  const legacy = createId();
  const unknown = randomUUID();
  const corrupt = randomUUID();
  const incomplete = new Map();
  const replayed = randomUUID();
  const ticket = createId();
  t.after(async () => {
    for (const id of [abandoned, returning, reservation, replayed, legacy, unknown, corrupt, ...incomplete.keys()]) {
      await redis.del(["event:run:" + id, "event:finalize:saved:" + id]);
      await redis.hDel("event:finalize:pending", id);
      await redis.hDel("event:finalize:failed", id);
    }
    await redis.del("event:ticket:" + ticket);
    await redis.close();
  });

  const now = Date.now();
  const core = new EventGameCore("integration-seed");
  core.score = 720;
  core.elapsed = 150;
  core.player.hp = 4;
  core.spawnEnemy();
  Object.assign(core.enemies[0], { x: core.player.x + 500, y: core.player.y });
  core.spawnEnemy();
  Object.assign(core.enemies[1], {
    enemyType: "shooter", behavior: "shooter_behavior", x: core.player.x - 500, y: core.player.y,
    nextShotAt: core.elapsed + 0.05, preferredAngle: 0, roamAngle: null, baseAggroRadius: null,
  });
  const checkpoint = {
    seed: core.seed, stateGzip: gzipSync(core.serializeCheckpoint()).toString("base64"),
    startedAt: now - 150_000, savedAt: now,
    lastInputSequence: 41, pauseUsed: true,
  };
  await redis.set("event:run:" + abandoned, JSON.stringify({ ...checkpoint, reconnectUntil: now + 1500 }));
  // An explicit rollback to v1 writes must resume a v2 run, then persist it as v1.
  const returningCore = new EventGameCore(core.seed, JSON.parse(core.serializeCheckpoint()));
  await redis.set("event:run:" + returning, JSON.stringify({
    ...checkpoint, savedAt: now - 45_000, reconnectUntil: 0,
    stateGzip: gzipSync(returningCore.serializeCheckpoint(2)).toString("base64"),
  }));
  // These are valid envelopes, gzip streams and JSON documents. Only the v2
  // simulation state is incomplete. Recovery must not rewrite them as v1.
  const validV2 = returningCore.serialize();
  const required = [
    "score", "kills", "player", "cells", "enemies", "enemyProjectiles", "cellProjectiles",
    "coins", "items", "nextItemKillThreshold", "finished", "pendingChoice", "attackUpgradeCount",
  ];
  async function saveIncomplete(partial, missing) {
    const id = randomUUID();
    const stateGzip = gzipSync(JSON.stringify(partial)).toString("base64");
    const original = JSON.stringify({ ...checkpoint, stateGzip });
    incomplete.set(id, { missing, original });
    await redis.set(runKey(id), original, { EX: 3900 });
  }
  for (const missing of [...required.map(key => [key]), ["score", "player", "enemies"]]) {
    const partial = { ...validV2 };
    for (const key of missing) delete partial[key];
    await saveIncomplete(partial, missing.join(", "));
  }
  for (const [index, fields] of [
    [0, ["roamAngle", "baseAggroRadius", "aggro", "knockbackUntil"]],
    [1, ["nextShotAt", "preferredAngle", "aggro", "knockbackUntil"]],
  ]) {
    for (const field of fields) {
      const partial = structuredClone(validV2);
      delete partial.enemies[index][field];
      await saveIncomplete(partial, `enemies[${index}].${field}`);
    }
  }
  for (const field of ["knockbackX", "knockbackY"]) {
    const partial = structuredClone(validV2);
    Object.assign(partial.enemies[0], { knockbackUntil: partial.elapsed + 0.1, knockbackX: 1, knockbackY: 0 });
    delete partial.enemies[0][field];
    await saveIncomplete(partial, `enemies[0].${field}`);
  }
  await redis.set("event:run:" + reservation, JSON.stringify({ seed: core.seed, startedAt: now }));
  await redis.set("event:run:" + legacy, JSON.stringify({
    seed: core.seed, state: { ...core.snapshot(), enemies: [{}] }, startedAt: now - 150_000,
  }));
  const unknownState = JSON.stringify({ ...JSON.parse(core.serializeCheckpoint()), version: 999 });
  const unknownCheckpoint = JSON.stringify({ ...checkpoint, stateGzip: gzipSync(unknownState).toString("base64") });
  const corruptCheckpoint = JSON.stringify({ ...checkpoint, stateGzip: "not-gzip" });
  await redis.set("event:run:" + unknown, unknownCheckpoint, { EX: 3900 });
  await redis.set("event:run:" + corrupt, corruptCheckpoint, { EX: 3900 });
  await redis.set("event:ticket:" + ticket, JSON.stringify({ run_id: returning, seed: core.seed, resume: true }));

  const finalized = new Map();
  const replayPosts = [];
  let replayAvailable = false;
  const api = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const result = JSON.parse(raw);
    if (result.run_id === replayed) {
      replayPosts.push(raw);
      if (!replayAvailable) return response.writeHead(503).end();
    }
    finalized.set(result.run_id, result);
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ ok: true, status: "finished", score: result.score }));
  }).listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => api.close());

  const env = {
    ...process.env, EVENT_CHECKPOINT_WRITE_V2: "0", EVENT_CHECKPOINT_WRITE_V3: "1",
    PORT: "0", EVENT_REDIS_URL: redisUrl, EVENT_ALLOWED_ORIGIN: "",
    EVENT_FINALIZE_URL: "http://127.0.0.1:" + api.address().port, EVENT_INTERNAL_SECRET: "integration-key",
  };
  const { port, log } = await startServer(t, env);
  const recovered = await waitFor(async () => {
    const raw = await redis.get("event:run:" + returning);
    const saved = raw && JSON.parse(raw);
    return saved?.reconnectUntil ? saved : null;
  });
  assert.match(log, /Restored event run .*1\/legacy-v1 -> 1\/d744d975ef4c4895/);
  const state = JSON.parse(gunzipSync(Buffer.from(recovered.stateGzip, "base64")));
  assert.deepEqual(state, JSON.parse(core.serializeCheckpoint()));
  assert.equal(readS3a(state, S3A_BALANCE_HASH).state.score, 720);
  assert.equal(new V1OnlyReader(recovered.seed, state).score, 720);
  const resumed = new EventGameCore(recovered.seed, state);
  resumed.tick();
  returningCore.tick();
  assert.equal(resumed.enemies[0].aggro, false);
  assert.equal(resumed.enemyProjectiles.length, 1);
  assert.deepEqual(resumed.canonical(), returningCore.canonical());
  assert.equal(recovered.pauseUsed, true);
  assert.ok(recovered.reconnectUntil > Date.now() + 20_000);

  const socket = new WebSocket("ws://127.0.0.1:" + port);
  t.after(() => socket.terminate());
  const stateTimes = [];
  socket.on("message", raw => {
    const packet = JSON.parse(raw);
    if (packet.type === "state") stateTimes.push(packet.state.elapsed);
  });
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "auth", ticket }));
  const [message] = await once(socket, "message");
  const ready = JSON.parse(message.toString());
  assert.equal(ready.type, "ready");
  assert.equal(ready.last_input_sequence, 41);
  assert.equal(ready.state.score, 720);
  socket.send(JSON.stringify({ type: "input", sequence: 42, keys: { right: true } }));
  socket.send(JSON.stringify({ type: "input", sequence: 43, keys: { right: false } }));
  const saved = await waitFor(async () => {
    const raw = await redis.get("event:run:" + returning);
    const checkpoint = raw && JSON.parse(raw);
    return checkpoint?.lastInputSequence === 43 && stateTimes.length >= 3 && checkpoint;
  });
  const stopped = JSON.parse(gunzipSync(Buffer.from(saved.stateGzip, "base64")));
  assert.equal(stopped.input.right, false);
  // Verify simulation time, independent of real timer jitter on the CI host.
  for (let i = 1; i < stateTimes.length; i++) {
    assert.equal(Math.round((stateTimes[i] - stateTimes[i - 1]) * 1000), 100);
  }
  socket.close();
  await waitFor(() => finalized.has(returning));
  await waitFor(() => redis.get("event:finalize:saved:" + returning));

  await waitFor(() => finalized.has(abandoned));
  assert.deepEqual(finalized.get(abandoned), { run_id: abandoned, ...core.result(), pause_used: true });
  assert.equal(finalized.get(abandoned).score, 720);
  assert.equal(finalized.get(abandoned).play_seconds, 150);
  await waitFor(() => redis.get("event:finalize:saved:" + abandoned));
  assert.equal(await redis.get("event:run:" + abandoned), null);
  assert.ok(await redis.get("event:run:" + reservation));
  assert.equal(finalized.has(reservation), false);
  assert.equal(finalized.get(legacy).score, 720);
  await waitFor(() => redis.get("event:finalize:saved:" + legacy));
  for (const [id, { missing, original }] of incomplete) {
    const label = `v2 missing ${missing}`;
    assert.equal(await redis.get(runKey(id)), null, label);
    assert.equal(await redis.hExists("event:finalize:pending", id), 0, label);
    const archived = JSON.parse(await redis.hGet("event:finalize:failed", id));
    assert.equal(archived?.kind, "checkpoint", label);
    assert.equal(archived.checkpoint, original, label);
    assert.match(archived.reason, /Invalid event checkpoint/, label);
    assert.equal(finalized.has(id), false, label);
  }
  assert.match(log, /Unsupported event checkpoint version: 999/);
  for (const [id, original] of [[unknown, unknownCheckpoint], [corrupt, corruptCheckpoint]]) {
    const archived = JSON.parse(await redis.hGet("event:finalize:failed", id));
    assert.equal(archived.kind, "checkpoint");
    assert.equal(archived.checkpoint, original);
    assert.ok(archived.reason);
    assert.equal(await redis.get("event:run:" + id), null);
    assert.equal(finalized.has(id), false);
    await assert.rejects(
      runProcess(process.execPath, [fileURLToPath(new URL("./replay-result.js", import.meta.url)), id], { env }),
      /does not contain a verified result payload/,
    );
    assert.deepEqual(JSON.parse(await redis.hGet("event:finalize:failed", id)), archived);
  }

  const body = JSON.stringify({ run_id: replayed, ...core.result() });
  const failed = JSON.stringify({ body, reason: "Finalize retry limit reached" });
  await redis.hSet("event:finalize:failed", replayed, failed);
  const replay = () => runProcess(process.execPath, [fileURLToPath(new URL("./replay-result.js", import.meta.url)), replayed], { env });
  await assert.rejects(replay(), /Finalize failed: 503/);
  assert.equal(await redis.hGet("event:finalize:failed", replayed), failed);
  replayAvailable = true;
  assert.match((await replay()).stdout, /score 720/);
  assert.deepEqual(replayPosts, [body, body]);
  assert.equal(await redis.hExists("event:finalize:failed", replayed), 0);
  assert.deepEqual(JSON.parse(await redis.get("event:finalize:saved:" + replayed)), { score: 720 });
});

async function resumeSocket(t, core, writerVersion) {
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  const runId = randomUUID();
  const ticket = randomUUID();
  let server, socket;
  t.after(async () => {
    await server?.stop();
    socket?.terminate();
    await redis.del([runKey(runId), "event:ticket:" + ticket]);
    await redis.hDel("event:finalize:failed", runId);
    await redis.close();
  });
  await persistGame(redis, {
    core, runId, lastInputSequence: 41, checkpointRevision: 0, startedAt: Date.now(),
    pauseUsed: false, reconnectUntil: 0,
  }, core.engineVersion + 1);
  server = await startServer(t, {
    ...process.env, PORT: "0", EVENT_REDIS_URL: redisUrl, EVENT_ALLOWED_ORIGIN: "",
    EVENT_FINALIZE_URL: "http://127.0.0.1:1/", EVENT_INTERNAL_SECRET: "integration-key",
    EVENT_CHECKPOINT_WRITE_V2: "1", EVENT_CHECKPOINT_WRITE_V3: writerVersion >= 3 ? "1" : "0",
    EVENT_CHECKPOINT_WRITE_V4: writerVersion === 4 ? "1" : "0",
  });
  await redis.set("event:ticket:" + ticket, JSON.stringify({ run_id: runId, seed: core.seed, resume: true }), { EX: 60 });
  socket = new WebSocket("ws://127.0.0.1:" + server.port);
  const states = [];
  socket.on("message", raw => {
    const packet = JSON.parse(raw);
    if (packet.type === "state") states.push(packet.state);
  });
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "auth", ticket }));
  const [raw] = await once(socket, "message");
  const ready = JSON.parse(raw);
  assert.equal(ready.type, "ready");
  assert.equal(ready.last_input_sequence, 41);
  return { redis, runId, socket, ready, states };
}

test("a restored v4 choice accepts legacy messages and a second pickup between snapshots", {
  skip: redisUrl ? false : "Set EVENT_TEST_REDIS_URL to a test Redis database",
  timeout: 20_000,
}, async (t) => {
  const core = new EventGameCore("two-fragments", null, 4);
  for (let i = 0; i < 2; i++) {
    core.items.push({ id: core.nextEntityId++, kind: "fragment", x: core.player.x, y: core.player.y });
  }
  core.tick();
  const { redis, runId, socket, ready, states } = await resumeSocket(t, core, 4);
  assert.deepEqual(ready.state.pendingChoice, ["cell_count", "attack", "hp"]);
  assert.equal(ready.state.items.length, 1);
  const choose = choice => socket.send(JSON.stringify({ type: "choice", choice }));
  choose("cell_count");
  const second = await waitFor(() => states.find(s => s.cells.activeCount > core.cells.activeCount));
  assert.equal(second.cells.activeCount, core.cells.activeCount + 1);
  assert.deepEqual(second.pendingChoice, ready.state.pendingChoice);
  assert.equal(second.items.length, 0);
  choose("attack");
  const done = await waitFor(() => states.find(s => s.attackUpgradeCount === 1));
  assert.equal(done.pendingChoice, null);
  assert.ok(done.player.attack > core.player.attack);
  const checkpoint = await waitFor(async () => {
    const saved = JSON.parse(await redis.get(runKey(runId)));
    const state = JSON.parse(gunzipSync(Buffer.from(saved.stateGzip, "base64")));
    return state.attackUpgradeCount === 1 && state;
  });
  assert.equal(checkpoint.version, 4);
  assert.equal(checkpoint.pendingChoice, null);
  assert.equal(checkpoint.cells.activeCount, second.cells.activeCount);
});

test("a v4 returning cell resumes on a v3 writer and drops exactly one coin on the next tick", {
  skip: redisUrl ? false : "Set EVENT_TEST_REDIS_URL to a test Redis database",
  timeout: 20_000,
}, async (t) => {
  // The original S4b seed first diverges on the return leg of cell 2 at tick 75.
  const core = new EventGameCore("s4b-basic-600-5", null, 4);
  for (let i = 0; i < 74; i++) core.tick();
  assert.equal(core.cellProjectiles[1].returning, true);
  assert.equal(core.killCount, 0);
  const { redis, runId, ready, states } = await resumeSocket(t, core, 3);
  assert.deepEqual(ready.state, core.snapshot());

  core.tick();
  assert.equal(core.killCount, 1);
  assert.equal(core.coins.length, 1);
  assert.equal(core.coins[0].spawnTick, 75);
  assert.equal(core.score, 0);
  // The snapshot clock may already have advanced while recovery was paused.
  await waitFor(() => states.length >= 2);
  if (states[0].elapsed === 76 / 20) core.tick();
  assert.deepEqual(states[0], core.snapshot());
  core.tick();
  core.tick();
  assert.deepEqual(states[1], core.snapshot());

  const state = await waitFor(async () => {
    const saved = JSON.parse(await redis.get(runKey(runId)));
    const checkpoint = JSON.parse(gunzipSync(Buffer.from(saved.stateGzip, "base64")));
    return checkpoint.tick >= core.stepTick && checkpoint;
  });
  assert.equal(state.version, 4);
  while (core.stepTick < state.tick && !core.finished) core.tick();
  assert.deepEqual(state, core.serialize());
});

for (const [seedVersion, writerVersion, savedVersion] of [
  [2, 2, 2],
  [2, 3, 3],
  [3, 3, 3],
  [3, 2, 3],
  [3, 4, 4],
  [4, 4, 4],
  [4, 3, 4], // The read-first release keeps the rules of an existing v4 run.
]) {
  test(`v${seedVersion} recovery with v${writerVersion} writer keeps coin values, the latest release and two-tick snapshots`, {
    skip: redisUrl ? false : "Set EVENT_TEST_REDIS_URL to a test Redis database",
    timeout: 20_000,
  }, async (t) => {
    const core = new EventGameCore("coin-input", null, seedVersion);
    for (const value of [10, 30, 50, 100]) core.spawnCoin(100 + value, 200, value);
    const { redis, runId, socket, ready, states } = await resumeSocket(t, core, writerVersion);
    const visibleCoins = core.coins.map(({ id, x, y, value }) => ({ id, x, y, value }));
    assert.deepEqual(ready.state.coins, visibleCoins);
    for (const [sequence, right] of [[42, true], [43, false], [42, true]]) {
      socket.send(JSON.stringify({ type: "input", sequence, keys: { right } }));
    }
    const saved = await waitFor(async () => {
      const envelope = JSON.parse(await redis.get(runKey(runId)));
      return envelope?.lastInputSequence === 43 && states.length >= 3 && envelope;
    });
    const state = JSON.parse(gunzipSync(Buffer.from(saved.stateGzip, "base64")));
    assert.equal(state.version, savedVersion);
    assert.equal(state.inputMask, 0);
    assert.deepEqual(state.coins, savedVersion === 4
      ? visibleCoins.map(coin => ({ ...coin, spawnTick: 0 })) : visibleCoins);
    for (let i = 1; i < states.length; i++) {
      assert.equal(Math.round((states[i].elapsed - states[i - 1].elapsed) * 1000), 100);
      assert.deepEqual(states[i].coins, visibleCoins);
      assert.equal(states[i].score, 0);
    }
  });
}

async function verifyRestarts(t, redis, runId, core, writers) {
  const key = runKey(runId);
  const expected = JSON.parse(core.serializeCheckpoint());
  let saved = JSON.parse(await redis.get(key));
  assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(saved.stateGzip, "base64"))), expected);
  for (const flags of writers) {
    const server = await startServer(t, {
      ...process.env, PORT: "0", EVENT_REDIS_URL: redisUrl,
      EVENT_FINALIZE_URL: "http://127.0.0.1:1/", EVENT_INTERNAL_SECRET: "integration-key",
      EVENT_CHECKPOINT_WRITE_V2: "1", ...flags,
    });
    const previous = saved;
    saved = await waitFor(async () => {
      const envelope = JSON.parse(await redis.get(key));
      return envelope?.savedAt > previous.savedAt && envelope;
    });
    await server.stop();
    assert.equal(saved.seed, core.seed);
    assert.equal(saved.lastInputSequence, 43);
    assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(saved.stateGzip, "base64"))), expected);
  }
  for (const hash of ["event:finalize:pending", "event:finalize:failed"]) {
    assert.equal(await redis.hExists(hash, runId), 0);
  }
}

test("native v3 survives writer restart and read-first rollback through the next shooter spawn", {
  skip: redisUrl ? false : "Set EVENT_TEST_REDIS_URL to a test Redis database",
  timeout: 25_000,
}, async (t) => {
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  const runId = randomUUID();
  const key = runKey(runId);
  t.after(async () => {
    await redis.del(key);
    await redis.hDel("event:finalize:failed", runId);
    await redis.close();
  });

  // A migrated v2 checkpoint starts with a null schedule. Exercise an actual
  // v3 clock, with no held input for startup recovery to clear.
  const core = new EventGameCore("coin-input", null, 3);
  core.setInput({ down: true, right: true });
  for (let i = 0; i < 149; i++) core.tick();
  core.setInput({});
  core.tick();
  core.spawnCoin(100, 200, 50);
  const expected = JSON.parse(core.serializeCheckpoint());
  assert.equal(expected.version, 3);
  assert.ok(expected.nextShooterSpawnTick > expected.tick);
  assert.ok(expected.score > 0);
  await persistGame(redis, {
    core, runId, lastInputSequence: 43, checkpointRevision: 0, startedAt: Date.now(),
    pauseUsed: false, reconnectUntil: 0,
  }, 3);

  await verifyRestarts(t, redis, runId, core, [
    { EVENT_CHECKPOINT_WRITE_V3: "1", EVENT_CHECKPOINT_WRITE_V4: "0" },
    { EVENT_CHECKPOINT_WRITE_V3: "0", EVENT_CHECKPOINT_WRITE_V4: "0" },
  ]);

  const { core: restored } = await restoreCheckpoint(redis, createResultStore(redis, {}),
    { run_id: runId, resume: true }, true, { writeVersion: 2 });
  for (let i = 0; i < 100; i++) {
    core.tick();
    restored.tick();
    assert.deepEqual(restored.canonical(), core.canonical());
  }
  assert.ok(restored.nextShooterSpawnTick > expected.nextShooterSpawnTick);
  assert.ok(restored.enemies.some(enemy => enemy.enemyType === "shooter"));
});

test("v4 coin lifetime survives restart and read-first rollback without a free pickup", {
  skip: redisUrl ? false : "Set EVENT_TEST_REDIS_URL to a test Redis database",
  timeout: 25_000,
}, async (t) => {
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  const runId = randomUUID();
  const key = runKey(runId);
  t.after(async () => {
    await redis.del(key);
    await redis.hDel("event:finalize:failed", runId);
    await redis.close();
  });

  const initial = new EventGameCore("coin-expiry", null, 4);
  initial.spawnCoin(100, 100, 50);
  const state = { ...initial.serialize(), tick: 599, elapsed: 599 / 20 };
  const core = new EventGameCore(initial.seed, state, 4);
  await persistGame(redis, {
    core, runId, lastInputSequence: 43, checkpointRevision: 0,
    startedAt: Date.now() - 29_950, pauseUsed: false, reconnectUntil: 0,
  }, 4);

  await verifyRestarts(t, redis, runId, core, [
    { EVENT_CHECKPOINT_WRITE_V3: "1", EVENT_CHECKPOINT_WRITE_V4: "1" },
    { EVENT_CHECKPOINT_WRITE_V3: "1", EVENT_CHECKPOINT_WRITE_V4: "0" },
  ]);
  const { core: resumed } = await restoreCheckpoint(redis, createResultStore(redis, {}),
    { run_id: runId, resume: true }, true, { writeVersion: 3 });
  Object.assign(resumed.player, { x: resumed.coins[0].x, y: resumed.coins[0].y });
  resumed.tick();
  assert.equal(resumed.stepTick, 600);
  assert.deepEqual(resumed.coins, []);
  assert.equal(resumed.score, 0);
});

test("default writer upgrades recoverable v1, preserves sparse originals and restarts on v2", {
  skip: redisUrl ? false : "Set EVENT_TEST_REDIS_URL to a test Redis database",
  timeout: 30_000,
}, async (t) => {
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  const valid = randomUUID();
  const sparse = randomUUID();
  t.after(async () => {
    for (const id of [valid, sparse]) {
      await redis.del(runKey(id));
      await redis.hDel("event:finalize:failed", id);
    }
    await redis.close();
  });
  const core = new EventGameCore("sparse-v1");
  for (let i = 0; i < 50; i++) core.tick();
  const v1 = JSON.parse(core.serializeCheckpoint(1));
  delete v1.score; // The old reader supplies a deterministic default.
  const now = Date.now();
  const encode = state => JSON.stringify({
    seed: core.seed, startedAt: now, savedAt: now, lastInputSequence: 42,
    stateGzip: gzipSync(JSON.stringify(state)).toString("base64"),
  });
  await redis.set(runKey(valid), encode(v1));
  const partial = structuredClone(v1);
  // Match the sparse, already-aggro enemies in the mixed-combat v1 golden.
  const enemy = partial.enemies[0];
  assert.notEqual(enemy.enemyType, "shooter");
  enemy.aggro = true;
  delete enemy.roamAngle;
  delete enemy.baseAggroRadius;
  const unsafe = new EventGameCore(core.seed, partial).serialize();
  assert.throws(() => readS3a(unsafe, S3A_BALANCE_HASH), /Invalid event checkpoint enemies/);
  const original = encode(partial);
  await redis.set(runKey(sparse), original);
  const ticket = { run_id: sparse, resume: true };
  const results = createResultStore(redis, {});
  const rollback = await restoreCheckpoint(redis, results, ticket, false, { writeVersion: 1 });
  assert.deepEqual(rollback.core.serialize(), unsafe);
  assert.equal(await redis.get(runKey(sparse)), original);

  // A concurrent replacement must survive the failed migration on socket resume.
  const replacement = encode(v1);
  const raced = await restoreCheckpoint(redis, {
    async archiveCheckpoint(...args) {
      await redis.set(runKey(sparse), replacement);
      return results.archiveCheckpoint(...args);
    },
  }, ticket, false);
  assert.equal(raced, null);
  assert.equal(await redis.get(runKey(sparse)), replacement);
  assert.equal(await redis.hExists("event:finalize:failed", sparse), 0);
  await redis.set(runKey(sparse), original);

  const env = {
    ...process.env, PORT: "0", EVENT_REDIS_URL: redisUrl,
    EVENT_FINALIZE_URL: "http://127.0.0.1:1/", EVENT_INTERNAL_SECRET: "integration-key",
  };
  delete env.EVENT_CHECKPOINT_WRITE_V2;
  delete env.EVENT_CHECKPOINT_WRITE_V3;
  delete env.EVENT_CHECKPOINT_WRITE_V4;
  async function readAfter(savedAt) {
    const envelope = await waitFor(async () => {
      const saved = JSON.parse(await redis.get(runKey(valid)));
      return saved?.savedAt > savedAt && saved;
    });
    assert.equal(envelope.lastInputSequence, 42);
    const state = JSON.parse(gunzipSync(Buffer.from(envelope.stateGzip, "base64")));
    return state;
  }
  const first = await startServer(t, env);
  const upgraded = await readAfter(now);
  await first.stop();
  assert.deepEqual(upgraded, new EventGameCore(core.seed, v1).serialize());
  assert.deepEqual(readS3a(upgraded, S3A_BALANCE_HASH).state, upgraded);
  assert.equal(await redis.get(runKey(sparse)), null);
  const failed = JSON.parse(await redis.hGet("event:finalize:failed", sparse));
  assert.equal(failed.kind, "checkpoint");
  assert.equal(failed.checkpoint, original);
  assert.match(failed.reason, /Invalid event checkpoint enemies/);

  const restartAt = Date.now();
  const second = await startServer(t, { ...env, EVENT_CHECKPOINT_WRITE_V2: "1" });
  const restarted = await readAfter(restartAt);
  await second.stop();
  assert.deepEqual(restarted, upgraded);
  const switchAt = Date.now();
  const writer = await startServer(t, { ...env, EVENT_CHECKPOINT_WRITE_V3: "1" });
  const v3 = await readAfter(switchAt);
  await writer.stop();
  assert.equal(v3.version, 3);
  assert.deepEqual(v3, new EventGameCore(core.seed, upgraded, 3).serialize());
  const rollbackAt = Date.now();
  const reader = await startServer(t, env);
  assert.deepEqual(await readAfter(rollbackAt), v3, "rollback must not strip v3 state");
  await reader.stop();
  assert.equal(await redis.hExists("event:finalize:failed", valid), 0);
  assert.deepEqual(JSON.parse(await redis.hGet("event:finalize:failed", sparse)), failed);
});

test("Redis checkpoints round trip v1 through v4 and preserve unreadable originals on rollback", {
  skip: redisUrl ? false : "Set EVENT_TEST_REDIS_URL to a test Redis database",
  timeout: 15_000,
}, async (t) => {
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  const results = createResultStore(redis, {});
  const ids = [];
  t.after(async () => {
    for (const id of ids) {
      await redis.del(runKey(id));
      await redis.hDel("event:finalize:failed", id);
    }
    await redis.close();
  });

  async function save(version) {
    const runId = randomUUID();
    ids.push(runId);
    const core = new EventGameCore("checkpoint-redis", null, version);
    core.setInput({ down: true, right: true });
    for (let i = 0; i < 150; i++) core.tick();
    core.spawnCoin(100, 200, 50);
    const game = {
      runId, core, lastInputSequence: 84, checkpointRevision: 0,
      startedAt: Date.now(), pauseUsed: false, reconnectUntil: 0,
    };
    const pending = persistGame(redis, game, version);
    // Mutations while gzip is in flight must not leak into this revision.
    game.lastInputSequence++;
    core.tick();
    await pending;
    const raw = await redis.get(runKey(runId));
    const envelope = JSON.parse(raw);
    assert.equal(envelope.lastInputSequence, 84);
    const state = JSON.parse(gunzipSync(Buffer.from(envelope.stateGzip, "base64")));
    assert.equal(state.version, version);
    return { runId, core, raw, envelope, state };
  }

  async function assertArchived(runId, raw, reader, reason) {
    const loaded = await restoreCheckpoint(redis, results, { run_id: runId, resume: true }, true, { Reader: reader });
    assert.deepEqual(loaded, { finalMessage: { type: "save_failed" } });
    assert.equal(await redis.get(runKey(runId)), null);
    const failed = JSON.parse(await redis.hGet("event:finalize:failed", runId));
    assert.equal(failed.kind, "checkpoint");
    assert.equal(failed.checkpoint, raw);
    assert.match(failed.reason, reason);
  }

  // S3b retained S3a's reader unchanged.
  class S3bReader {
    constructor(seed, state) { readS3a(state, S3A_BALANCE_HASH); }
  }

  class S4aReader {
    constructor(seed, state) { readS4a(state, S4A_BALANCE_HASH); }
  }

  for (const version of [1, 2, 3, 4]) {
    const { runId, core, raw, state } = await save(version);
    const ticket = { run_id: runId, resume: true };
    const { core: restored } = await restoreCheckpoint(redis, results, ticket, true);
    assert.equal(restored.stepTick, 150);
    assert.deepEqual(JSON.parse(restored.serializeCheckpoint(version)), state);
    restored.tick();
    assert.deepEqual(restored.canonical(), core.canonical());
    if (version === 4) {
      await assertArchived(runId, raw, S4aReader, /Unsupported event checkpoint version: 4/);
      continue;
    }
    assert.equal(readS4a(state, S4A_BALANCE_HASH).state.tick, 150);
    const { core: upgraded } = await restoreCheckpoint(redis, results, ticket, true, { writeVersion: 4 });
    assert.equal(upgraded.serialize().version, 4);
    assert.equal(upgraded.nextShooterSpawnTick, state.nextShooterSpawnTick ?? null);
    assert.deepEqual(upgraded.coins, state.coins.map(coin => ({ ...coin, spawnTick: 150 })));
    assert.equal(await redis.get(runKey(runId)), raw);
    if (version === 3) {
      assert.ok(state.nextShooterSpawnTick > state.tick);
      await assertArchived(runId, raw, S3bReader, /Unsupported event checkpoint version: 3/);
      continue;
    }
    const s3a = readS3a(state, S3A_BALANCE_HASH);
    assert.equal(s3a.state.tick, 150);
    assert.equal(s3a.state.inputMask, 10);
    const { core: migrated } = await restoreCheckpoint(redis, results, ticket, true, { writeVersion: 3 });
    assert.equal(migrated.serialize().version, 3);
    assert.equal(migrated.nextShooterSpawnTick, null);
    assert.equal(migrated.stepTick, 150);
    assert.equal(await redis.get(runKey(runId)), raw);
    if (version === 1) {
      const { core: previous } = await restoreCheckpoint(redis, results, ticket, true, { Reader: V1OnlyReader, writeVersion: 1 });
      assert.deepEqual(previous.input, { up: false, down: true, left: false, right: true });
      assert.deepEqual(previous.player, state.player);
      assert.deepEqual(previous.enemies, state.enemies);
      assert.equal(previous.spawnAccumulator, state.spawnAccumulator);
      assert.equal(await redis.get(runKey(runId)), raw);
    } else {
      await assertArchived(runId, raw, V1OnlyReader, /Unsupported event checkpoint version: 2/);
    }
  }

  for (const version of [1, 3]) {
    const { runId, envelope, state } = await save(version);
    if (version === 1) delete state.enemies[0].aggro;
    else delete state.nextShooterSpawnTick;
    envelope.stateGzip = gzipSync(JSON.stringify(state)).toString("base64");
    const raw = JSON.stringify(envelope);
    await redis.set(runKey(runId), raw);
    const loaded = await restoreCheckpoint(redis, results, { run_id: runId, resume: true }, true, { writeVersion: 3 });
    assert.equal(loaded.finalMessage.type, "save_failed");
    assert.equal(JSON.parse(await redis.hGet("event:finalize:failed", runId)).checkpoint, raw);
  }

  for (const corrupt of [
    state => { delete state.coins[0].spawnTick; },
    state => { state.coins[0].spawnTick = state.tick + 1; },
    state => { delete state.enemies[0].knockbackUntilTick; },
    state => { state.enemies[0].knockbackUntilTick = 0.5; },
  ]) {
    const { runId, envelope, state } = await save(4);
    corrupt(state);
    envelope.stateGzip = gzipSync(JSON.stringify(state)).toString("base64");
    const raw = JSON.stringify(envelope);
    await redis.set(runKey(runId), raw);
    await assertArchived(runId, raw, EventGameCore, /Invalid event checkpoint (coins|enemies)/);
  }

  for (const invalid of [{ engineVersion: 2 }, { balanceHash: "unknown" }]) {
    const { runId, envelope, state } = await save(2);
    envelope.stateGzip = gzipSync(JSON.stringify({ ...state, ...invalid })).toString("base64");
    const raw = JSON.stringify(envelope);
    await redis.set(runKey(runId), raw);
    await assertArchived(runId, raw, EventGameCore, /Incompatible event checkpoint/);
  }
});

test("read-only checkpoint scan distinguishes v1 from reservations, snapshots and unreadable keys", {
  skip: redisUrl ? false : "Set EVENT_TEST_REDIS_URL to a test Redis database",
  timeout: 25_000,
}, async (t) => {
  const redis = createClient({ url: redisUrl });
  await redis.connect();
  const keys = new Map();
  t.after(async () => {
    for (const key of keys.keys()) await redis.del(key);
    await redis.close();
  });
  async function add(raw, prefix = "event:run:") {
    const key = prefix + randomUUID();
    keys.set(key, raw);
    await redis.set(key, raw, { EX: 120 });
  }
  const scan = () => runProcess(process.execPath, [fileURLToPath(new URL("./scan-checkpoints.js", import.meta.url))], {
    env: { ...process.env, EVENT_REDIS_URL: redisUrl },
  });
  const core = new EventGameCore("inventory");
  const encode = state => JSON.stringify({ seed: core.seed, stateGzip: gzipSync(state).toString("base64") });
  await add(encode(core.serializeCheckpoint(2)));
  await add(JSON.stringify({ seed: core.seed, startedAt: Date.now() }));
  await add(JSON.stringify({ state: core.snapshot() }));
  await add(encode(core.serializeCheckpoint(1)), "event:ticket:");
  await add(encode(new EventGameCore("inventory", null, 3).serializeCheckpoint()));
  await add(encode(new EventGameCore("inventory", null, 4).serializeCheckpoint()));
  const initial = { v1: 0, v2: 1, v3: 1, v4: 1, legacy: 1, reservations: 1, invalid: 0, unknown: 0, disappeared: 0 };
  assert.deepEqual(JSON.parse((await scan()).stdout), initial);
  await add(encode(core.serializeCheckpoint(1)));
  await assert.rejects(scan(), error => {
    assert.equal(error.code, 2);
    assert.deepEqual(JSON.parse(error.stdout), { ...initial, v1: 1 });
    return true;
  });
  await add(encode(JSON.stringify({ version: 99 })));
  await add(encode(JSON.stringify({ version: 2 })));
  await add(JSON.stringify({ stateGzip: "broken" }));
  await add("{");
  await assert.rejects(scan(), error => {
    assert.equal(error.code, 1);
    assert.deepEqual(JSON.parse(error.stdout), { ...initial, v1: 1, invalid: 3, unknown: 1 });
    return true;
  });
  for (const [key, raw] of keys) {
    assert.equal(await redis.get(key), raw);
    const ttl = await redis.ttl(key);
    assert.ok(ttl > 0 && ttl <= 120);
  }
});
