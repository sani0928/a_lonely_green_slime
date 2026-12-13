import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";

import { EventGameCore } from "./game-core.js";
import { createSeededRandom } from "../src/core/random.js";

test("event core uses only server input to move the player", () => {
  const core = new EventGameCore("test-seed");
  const before = core.snapshot().player.x;
  core.setInput({ right: true });
  core.tick(1);
  assert.ok(core.snapshot().player.x > before);
});

test("15-minute clear bonus is applied to the final score", () => {
  const core = new EventGameCore("bonus-seed");
  core.elapsed = 15 * 60;
  core.score = 101;
  assert.equal(core.result().score, 152);
  assert.equal(core.result().is_clear, true);
});

test("a run cannot advance beyond the 60-minute server cap", () => {
  const core = new EventGameCore("cap-seed");
  core.elapsed = 3599.9;
  core.tick(0.25);
  assert.equal(core.finished, true);
  assert.equal(core.result().play_seconds, 3600);
});

test("a restored run preserves server-owned cell and choice state", () => {
  const first = new EventGameCore("restore-seed");
  first.cells.angle = 3.14;
  first.pendingChoice = ["attack", "hp"];
  const restored = new EventGameCore(first.seed, JSON.parse(first.serializeCheckpoint()));
  assert.equal(restored.cells.angle, 3.14);
  assert.deepEqual(restored.pendingChoice, ["attack", "hp"]);
});

test("a serialized checkpoint at 150 ticks restores the random stream and subsequent ticks", () => {
  const original = new EventGameCore("restart-check");
  for (let tick = 0; tick < 150; tick += 1) original.tick();
  assert.ok(original.enemies.length > 0);
  assert.ok(original.spawnAccumulator > 0);
  original.setInput({ right: true });

  const checkpoint = JSON.parse(original.serializeCheckpoint());
  const restored = new EventGameCore(original.seed, checkpoint);
  const coreKeys = Object.keys(original).filter((key) => key !== "seed" && key !== "random");
  const checkpointKeys = coreKeys.map((key) => key === "killCount" ? "kills" : key).concat("version", "randomState");
  assert.deepStrictEqual(Object.keys(checkpoint).sort(), checkpointKeys.sort());

  assert.deepStrictEqual(JSON.parse(restored.serializeCheckpoint()), checkpoint);
  assert.equal(restored.random(), original.random());
  for (let tick = 0; tick < 150; tick += 1) {
    original.tick();
    restored.tick();
    assert.deepStrictEqual(JSON.parse(restored.serializeCheckpoint()), JSON.parse(original.serializeCheckpoint()));
  }
});

test("checkpoints keep precise AI timers, all rewards and the original entity counters", () => {
  const original = new EventGameCore("checkpoint-seed");
  original.enemies.push({
    id: 11, enemyType: "shooter", type: "enemy", x: 28.25, y: 42.875,
    nextShotAt: 1.465, preferredAngle: 0.37, baseAggroRadius: null,
  });
  original.enemies.push({
    id: 12, enemyType: "runner", type: "enemy", x: 29.25, y: 44.875,
    roamAngle: 1.2, aggro: true, baseAggroRadius: 307,
    knockbackUntil: 1.324, knockbackX: 0.12, knockbackY: 0.39,
  });
  for (let coin = 0; coin < 181; coin += 1) original.spawnCoin(12.25, 17.75, 10);
  original.nextEnemyId = 120;
  original.nextEntityId = 240;
  original.spawnAccumulator = 0.12456789;

  const restored = new EventGameCore(original.seed, JSON.parse(original.serializeCheckpoint()));
  assert.deepStrictEqual(restored.enemies, original.enemies);
  assert.deepStrictEqual(restored.coins, original.coins);
  assert.equal(restored.nextEnemyId, 120);
  assert.equal(restored.nextEntityId, 240);
  assert.equal(restored.spawnAccumulator, original.spawnAccumulator);
});

test("legacy, unknown and malformed checkpoints cannot restart the simulation", () => {
  const original = new EventGameCore("checkpoint-seed");
  const checkpoint = JSON.parse(original.serializeCheckpoint());
  assert.throws(() => new EventGameCore(original.seed, original.snapshot()), /Unsupported event checkpoint version/);
  assert.throws(() => new EventGameCore(original.seed, { ...checkpoint, version: 99 }), /Unsupported event checkpoint version/);
  for (const invalid of [{ spawnAccumulator: "1" }, { nextEnemyId: 1.5 }, { nextEntityId: 0 }, { randomState: null }]) {
    assert.throws(() => new EventGameCore(original.seed, { ...checkpoint, ...invalid }), /Invalid event checkpoint/);
  }
});

test("enemy kills advance the authoritative difficulty counter", () => {
  const core = new EventGameCore("kill-seed");
  core.enemies.push({ id: 1, enemyType: "runner", x: core.player.x + 50, y: core.player.y, hp: 1, maxHp: 1, speed: 0, scoreValue: 10 });
  core.moveAndResolveEnemies(0.25);
  core.moveAndResolveEnemies(0.25);
  assert.equal(core.killCount, 1);
  assert.equal(core.score, 0);
  assert.equal(core.coins.length, 1);
});

test("event core consumes the same seeded random stream as the shared client core", () => {
  const core = new EventGameCore("shared-seed");
  const random = createSeededRandom("shared-seed");
  assert.equal(core.random(), random());
  assert.equal(core.random(), random());
});

test("server-owned shooter projectiles are created and restored", () => {
  const core = new EventGameCore("shooter-seed");
  core.enemies.push({
    id: 1, enemyType: "shooter", x: core.player.x + 300, y: core.player.y,
    hp: 10, maxHp: 10, speed: 0, scoreValue: 50, preferredAngle: 0,
    nextShotAt: 0, baseAggroRadius: null,
  });
  core.moveAndResolveEnemies(0.1);
  assert.equal(core.enemyProjectiles.length, 1);
  const restored = new EventGameCore(core.seed, JSON.parse(core.serializeCheckpoint()));
  assert.equal(restored.enemyProjectiles.length, 1);
});

test("score is awarded only when a server-owned coin reaches the player", () => {
  const core = new EventGameCore("coin-seed");
  core.spawnCoin(core.player.x + 40, core.player.y, 20);
  assert.equal(core.score, 0);
  core.updateRewards(0.1);
  assert.equal(core.score, 20);
  assert.equal(core.coins.length, 0);
});

test("default v1 checkpoint and Django payload match master 00c5e82 byte for byte", () => {
  const core = new EventGameCore("result-v1");
  core.setInput({ right: true });
  for (let i = 0; i < 150; i++) core.tick();
  const sha256 = text => createHash("sha256").update(text).digest("hex");
  assert.equal(sha256(core.serializeCheckpoint()), "3d81412552ef0fccc74ad7de5e7655a922cd08d70bd6d7a8fe80f921e1565b5e");
  assert.equal(sha256(JSON.stringify(core.result())), "73359fdd09d6f5f97207a49818d4bda8927641ec75b864079c36283cd0b54f3a");
});

test("result uses raw elapsed for clear and capped snapshot precision for play_seconds", () => {
  const core = new EventGameCore("elapsed");
  core.score = 101;
  for (const [elapsed, rounded, seconds, clear] of [
    [899.994, 899.99, 899.99, false],
    [899.995, 900, 900, false],
    [900, 900, 900, true],
    [3599.994, 3599.99, 3599.99, true],
    [3599.995, 3599.99, 3599.99, true],
    [3599.996, 3600, 3600, true],
    [3600.05, 3600.05, 3600, true],
  ]) {
    core.elapsed = elapsed;
    const state = core.snapshot();
    assert.equal(state.elapsed, rounded);
    assert.deepEqual(core.result(), { score: clear ? 152 : 101, is_clear: clear, play_seconds: seconds, state });
  }
});

test("result projection always rounds and truncates in array order", () => {
  const core = new EventGameCore("limits");
  for (const [key, limit] of Object.entries({ enemies: 120, items: 8, coins: 180, enemyProjectiles: 80 })) {
    core[key] = Array.from({ length: limit + 1 }, (_, id) => ({ id, x: 10.125 + id, y: 9.875 + id }));
    const full = core.view()[key];
    const result = core.result().state[key];
    assert.equal(full.length, limit + 1);
    assert.equal(full[0].x, 10.125);
    assert.deepEqual(result.map(({ id }) => id), Array.from({ length: limit }, (_, id) => id));
    assert.equal(result[0].x, 10);
    assert.equal(result[0].y, 10);
  }
});
