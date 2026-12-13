import assert from "node:assert/strict";
import test from "node:test";
import { EventGameCore } from "../../event-server/game-core.js";
import { BALANCE } from "../../src/core/balance.js";
import { contactTime, enemyRadius } from "../../src/core/sim/combat.js";
import { createSim } from "../../src/core/sim/index.js";

function arena() {
  const sim = createSim({ seed: "s4b", mode: "event" });
  Object.assign(sim.player, { x: 300, y: 300 });
  sim.cells.activeCount = 0;
  return sim;
}

function enemy(sim, x, y, enemyType = "runner") {
  sim.spawnEnemy();
  return Object.assign(sim.enemies.at(-1), {
    enemyType, x, y, speed: 0, aggro: true, hp: 100, maxHp: 100,
  });
}

function shoot(sim, x, y, vx, sourceEnemyId = 999) {
  sim.enemyProjectiles.push({ id: 90, x, y, vx, vy: 0, sourceEnemyId, expiresAt: 2 });
}

function aim(sim, target, x, y) {
  sim.cells.activeCount = 1;
  sim.cellProjectiles.push({ id: 1, x, y, homing: true, returning: false, targetId: target.id, chainCount: 0 });
}

function returningCell(sim, x) {
  Object.assign(sim.cells, { activeCount: 1, angle: 0, rotationSpeed: 0 });
  const cell = { id: 1, x, y: sim.player.y, homing: false, returning: true, targetId: null, chainCount: 0 };
  sim.cellProjectiles.push(cell);
  return cell;
}

test("segment contact includes tangents, stationary overlap and map-edge endpoints", () => {
  const edge = { x: 0, y: 0 };
  const t = (start, end, y) => contactTime({ x: start, y }, { x: end, y }, edge, 10);
  assert.equal(t(20, -20, 0), 0.25);
  assert.equal(t(20, -20, 10), 0.5);
  assert.equal(t(20, -20, 10.01), Infinity);
  assert.equal(t(20, 10, 0), 1);
  assert.equal(t(20, 11, 0), Infinity);
  assert.equal(t(20, 30, 0), Infinity);
  assert.equal(t(0, 0, 0), 0);
  assert.equal(t(11, 11, 0), Infinity);
  const sim = arena();
  sim.player.x = 0;
  shoot(sim, 40, 300, -2000);
  sim.step(0);
  assert.equal(sim.player.hp, 4);
  assert.equal(sim.enemyProjectiles.length, 0);
});

test("player contact uses the enemy size and preserves invincibility", () => {
  for (const [type, radius] of [["mite", 12], ["soldier", 14], ["brute", 20]]) {
    const sim = arena();
    const body = enemy(sim, 300 + 16 + radius + 1, 300, type);
    assert.equal(enemyRadius(body, BALANCE), radius);
    sim.step(0);
    assert.equal(sim.player.hp, 5);
    body.x--;
    sim.step(0);
    sim.step(0);
    assert.equal(sim.player.hp, 4);
  }
});

test("a fast enemy shot tests tick-start centers, excludes its source and hits the nearer edge", () => {
  const sim = arena();
  const source = enemy(sim, 160, 300);
  const small = enemy(sim, 222, 300);
  const large = enemy(sim, 225, 300, "titan");
  shoot(sim, 160, 300, 4000, source.id);
  sim.step(0);
  assert.equal(sim.player.hp, 5);
  assert.equal(source.knockbackUntilTick, 0);
  assert.equal(small.knockbackUntilTick, 0);
  assert.equal(large.knockbackUntilTick, 4);
  assert.equal(large.hp, 100);
  assert.equal(sim.enemyProjectiles.length, 0);

  const moving = arena();
  shoot(moving, 200, 280, 4000);
  moving.step(2);
  assert.ok(moving.player.y > 300);
  assert.equal(moving.player.hp, 4);
});

test("equal contact times prefer player, then enemy array order", () => {
  const sim = arena();
  const first = enemy(sim, 296, 300);
  const second = enemy(sim, 296, 300);
  shoot(sim, 200, 300, 4000);
  sim.step(0);
  assert.equal(first.knockbackUntilTick, 0);
  assert.equal(second.knockbackUntilTick, 0);
  assert.equal(sim.drainEvents().find(e => e.type === "playerHit").source, "projectile");
  sim.player.y = 500;
  shoot(sim, 200, 300, 4000);
  sim.step(0);
  assert.equal(first.knockbackUntilTick, 5);
  assert.equal(second.knockbackUntilTick, 0);
});

test("cell shots hit the first crossed enemy even if it moves away, preferring target only on a tie", () => {
  for (const tie of [false, true]) {
    const balance = structuredClone(BALANCE);
    balance.cells.homingSpeed = 4000;
    const sim = createSim({ seed: "sweep", balance });
    Object.assign(sim.player, { x: 200, y: 600 });
    const blocker = enemy(sim, 200, 300);
    blocker.speed = 1000;
    const secondBlocker = enemy(sim, 200, 300);
    const target = enemy(sim, tie ? 200 : 270, 300);
    aim(sim, target, 100, 300);
    sim.step(0);
    assert.ok(blocker.y > 320);
    assert.ok((tie ? target : blocker).hp < 100);
    assert.equal((tie ? blocker : target).hp, 100);
    assert.equal(secondBlocker.hp, 100, "Array order breaks ties between non-targets");
    assert.equal(sim.cellProjectiles[0].returning, true);
  }
});

test("a returning cell hits the first enemy once and keeps returning, only under S4b", () => {
  for (const version of [3, 4]) {
    const sim = new EventGameCore("return", null, version);
    Object.assign(sim.player, { x: 400, y: 500, attack: 10 });
    const farther = enemy(sim, 490, 500);
    const first = enemy(sim, 495, 500);
    const tied = enemy(sim, 495, 500);
    first.hp = 23;
    const cell = returningCell(sim, 515);
    let draws = 0;
    sim.random = () => { draws++; return 0.5; };
    sim.tick();
    assert.equal(cell.x, 493);
    assert.equal(cell.returning, true);
    assert.equal(cell.homing, false);
    assert.equal(cell.targetId, null);
    assert.equal(first.hp, version === 4 ? 13 : 23);
    assert.equal(draws, version === 4 ? 1 : 0);
    assert.equal(farther.hp, 100);
    assert.equal(tied.hp, 100);
    if (version === 4) assert.equal(first.knockbackUntilTick, 4);
  }
});

test("a hit starts the return on the next tick, never a second hit on the outbound tick", () => {
  const sim = arena();
  const body = enemy(sim, 400, 300);
  aim(sim, body, 370, 300);
  sim.player.attack = 10;
  sim.random = () => 0.5;
  sim.step(0);
  assert.equal(body.hp, 90);
  assert.equal(sim.cellProjectiles[0].x, 386);
  assert.equal(sim.cellProjectiles[0].returning, true);
});

test("a lost target starts a return that ignores the player even at the segment start", () => {
  const sim = arena();
  aim(sim, { id: 999 }, 300, 300);
  const body = enemy(sim, 335, 300);
  sim.step(0);
  assert.equal(sim.player.hp, 5);
  assert.ok(body.hp < 100);
  assert.equal(sim.cellProjectiles[0].targetId, null);
  assert.equal(sim.cellProjectiles[0].returning, true);
});

test("a return snap checks the endpoint without starting another attack in that tick", () => {
  const sim = arena();
  const orbitX = sim.player.x + sim.cells.radius;
  const cell = returningCell(sim, orbitX + 20);
  const body = enemy(sim, orbitX - 15, sim.player.y);
  sim.step(0);
  assert.equal(cell.x, orbitX);
  assert.equal(cell.returning, false);
  assert.equal(cell.homing, false);
  assert.ok(body.hp < 100);
});

test("two returning cells cannot kill the same enemy twice or duplicate rewards", () => {
  const sim = arena();
  const body = enemy(sim, 395, 300);
  body.hp = 1;
  sim.nextItemKillThreshold = 1;
  const cell = returningCell(sim, 415);
  sim.cells.activeCount = 2;
  sim.cellProjectiles.push({ ...cell, id: 2 });
  sim.step(0);
  assert.equal(sim.killCount, 1);
  assert.equal(sim.enemies.length, 0);
  assert.equal(sim.coins.length, 1);
  assert.equal(sim.items.length, 1);
  assert.equal(sim.score, 0);
  assert.equal(sim.drainEvents().filter(e => e.type === "enemyKilled").length, 1);
  Object.assign(sim.player, { x: sim.coins[0].x, y: sim.coins[0].y });
  sim.step(0);
  sim.step(0);
  assert.equal(sim.score, body.scoreValue);
  assert.equal(sim.drainEvents().filter(e => e.type === "coinPicked").length, 1);
});

test("a cell hit pushes away from the player on exactly the next three moves across a restore", () => {
  const sim = arena();
  const body = enemy(sim, 400, 300);
  aim(sim, body, 370, 300);
  sim.step(0);
  assert.equal(body.x, 400);
  assert.equal(body.knockbackUntilTick, 4);
  sim.cells.activeCount = 0;
  const restored = createSim({ seed: sim.seed, restored: sim.serialize() });
  for (const x of [407, 414, 421, 421]) {
    sim.step(0);
    restored.step(0);
    assert.equal(body.x, x);
    assert.deepEqual(restored.canonical(), sim.canonical());
  }
});

test("a kill only drops a coin, with two seeded inclusive jitter draws and one pickup", () => {
  const sim = arena();
  const body = enemy(sim, 400, 300);
  body.hp = 1;
  aim(sim, body, 370, 300);
  const draws = [0.5, 0, 1 - Number.EPSILON];
  sim.random = () => draws.shift();
  sim.step(0);
  assert.equal(draws.length, 0);
  assert.equal(sim.killCount, 1);
  assert.equal(sim.score, 0);
  assert.equal(sim.coins.length, 1);
  const [coin] = sim.coins;
  assert.deepEqual([coin.x, coin.y, coin.spawnTick, coin.value], [396, 304, 1, body.scoreValue]);
  sim.player.x = coin.x;
  sim.step(0);
  sim.step(0);
  assert.equal(sim.score, body.scoreValue);
  assert.equal(sim.coins.length, 0);
  assert.equal(sim.drainEvents().filter(e => e.type === "coinPicked").length, 1);
});

test("coin pickup wins at age 599 but expiry precedes magnet and score at age 600", () => {
  const sim = arena();
  sim.spawnCoin(600, 600, 30);
  const state = sim.serialize();
  for (const tick of [598, 599]) {
    const game = createSim({ seed: sim.seed, restored: { ...state, tick, elapsed: tick / 20 } });
    game.coins[0].x = game.player.x + 40;
    game.coins[0].y = game.player.y;
    game.step(0);
    assert.equal(game.score, tick === 598 ? 30 : 0);
    assert.equal(game.coins.length, 0);
  }
});

test("fragment cap consumes no RNG or ID and carries the threshold from the correct boundary", () => {
  const sim = arena();
  sim.killCount = 120;
  sim.nextItemKillThreshold = 118;
  sim.onEnemyKilled();
  assert.equal(sim.nextItemKillThreshold, 148);
  for (let i = 0; i < 2; i++) {
    sim.killCount = sim.nextItemKillThreshold;
    sim.onEnemyKilled();
  }
  assert.equal(sim.items.length, 3);
  for (const { x, y } of sim.items) {
    assert.ok(Number.isInteger(x) && Number.isInteger(y));
    assert.ok(x >= BALANCE.ITEM_SPAWN_MARGIN && x <= BALANCE.WORLD_WIDTH - BALANCE.ITEM_SPAWN_MARGIN);
    assert.ok(y >= BALANCE.ITEM_SPAWN_MARGIN && y <= BALANCE.WORLD_HEIGHT - BALANCE.ITEM_SPAWN_MARGIN);
  }
  const rng = sim.random.getState();
  const nextId = sim.nextEntityId;
  sim.killCount = sim.nextItemKillThreshold + 5;
  sim.onEnemyKilled();
  assert.equal(sim.items.length, 3);
  assert.equal(sim.nextItemKillThreshold, sim.killCount + 30);
  assert.equal(sim.nextEntityId, nextId);
  assert.equal(sim.random.getState(), rng);
});

test("v1–v3 coins start their lifetime at migration, v4 restores keep their original age", () => {
  for (const version of [1, 2, 3]) {
    const core = new EventGameCore("ages", null, version);
    core.spawnCoin(100, 100, 10);
    for (let i = 0; i < 50; i++) core.tick();
    const old = JSON.parse(core.serializeCheckpoint(version));
    const upgraded = new EventGameCore(core.seed, old, 4);
    assert.equal(upgraded.coins[0].spawnTick, 50);
    assert.equal(upgraded.nextShooterSpawnTick, old.nextShooterSpawnTick ?? null);
    assert.ok(upgraded.enemies.every(e => e.knockbackUntilTick === 0));
    assert.equal(upgraded.random.getState(), old.randomState);
    upgraded.tick();
    const state = upgraded.serialize();
    assert.equal(state.version, 4);
    const reader = new EventGameCore(core.seed, state, 3);
    assert.deepEqual(reader.serialize(), state);
    assert.equal(reader.coins[0].spawnTick, 50);
    assert.throws(() => reader.serializeCheckpoint(3), /Cannot discard/);
  }
});
