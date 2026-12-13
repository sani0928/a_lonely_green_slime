import assert from "node:assert/strict";
import test from "node:test";
import { BALANCE } from "../../src/core/balance.js";
import { nearestTarget } from "../../src/core/cellRules.js";
import { enemySpeedFactorAt, moveEnemies } from "../../src/core/enemyRules.js";
import { createSim } from "../../src/core/sim/index.js";
import { spawnPosition } from "../../src/core/sim/spawn.js";
import { separationSums } from "../../src/core/sim/separation.js";

const options = { seed: "s4a", mode: "event", engineVersion: 2 };
function atTick(tick, overrides = {}) {
  const saved = createSim(options).serialize();
  return createSim({ ...options, restored: { ...saved, tick, elapsed: tick / 20, ...overrides } });
}

test("logical camera uses four edges, world bounds, margin and injected dimensions", () => {
  function position(side, x = 1600, y = 1600, balance = BALANCE) {
    const draws = [side / 4, 0.5];
    return spawnPosition({ player: { x, y }, balance, random: () => draws.shift() });
  }
  assert.deepEqual([0, 1, 2, 3].map(side => position(side)), [
    { x: 1600, y: 1250 }, { x: 2160, y: 1600 }, { x: 1600, y: 1950 }, { x: 1040, y: 1600 },
  ]);
  assert.deepEqual(position(0, 0, 0), { x: 480, y: -80 });
  assert.deepEqual(position(1, 3200, 3200), { x: 3280, y: 2930 });
  assert.deepEqual(position(3, 800, 800, { ...BALANCE, view: { width: 200, height: 160 }, ENEMY_SPAWN_MARGIN: 5 }),
    { x: 695, y: 800 });
});

test("shooter timer survives restart, respects cap, and switches to eight seconds at 20 minutes", () => {
  const sim = atTick(0);
  sim.spawnEnemy();
  assert.equal(sim.nextShooterSpawnTick, 200);
  const early = atTick(199, { nextShooterSpawnTick: 200 });
  early.spawnEnemy();
  assert.notEqual(early.enemies[0].enemyType, "shooter");
  early.step(0);
  const resumed = createSim({ ...options, restored: early.serialize() });
  for (const run of [early, resumed]) {
    run.spawnEnemy();
    assert.equal(run.enemies.at(-1).enemyType, "shooter");
    assert.equal(run.nextShooterSpawnTick, 400);
    run.spawnEnemy();
    assert.equal(run.enemies.filter(e => e.enemyType === "shooter").length, 1);
  }
  assert.deepEqual(early.serialize(), resumed.serialize());
  const shooter = early.enemies[1];
  for (const tick of [2999, 3000, 24000]) {
    const run = atTick(tick, { enemies: [shooter], nextShooterSpawnTick: 400, nextEnemyId: 3 });
    run.spawnEnemy();
    assert.equal(run.enemies[1].enemyType === "shooter", tick >= 3000);
    assert.equal(run.nextShooterSpawnTick, tick < 3000 ? 400 : tick + (tick === 24000 ? 160 : 200));
  }
});

test("five-minute endless HP steps, fixed integer spawn speed and culling before the cap", () => {
  const before = atTick(23999);
  const after = atTick(24000);
  for (const run of [before, after]) run.spawnEnemy();
  const enemy = after.enemies[0];
  assert.equal(enemy.hp, before.enemies[0].hp + 3);
  const multiplier = BALANCE.ENEMY_TYPES[enemy.enemyType].speedMultiplier * enemySpeedFactorAt(1200);
  assert.ok(Number.isInteger(enemy.speed));
  assert.ok(enemy.speed >= Math.ceil(50 * multiplier) && enemy.speed <= Math.floor(105 * multiplier));
  Object.assign(enemy, { x: after.player.x - 300, y: after.player.y, aggro: true });
  const x = enemy.x;
  moveEnemies(after, 0.05, 1, after.random, { ...BALANCE, ENDLESS_START_SEC: 2000 });
  assert.equal(enemy.x, x + enemy.speed * 0.05);

  const run = createSim({ ...options, balance: { ...BALANCE, PHASE_ENEMY_CAP_P1: 2 } });
  run.spawnAccumulator = 1;
  for (const distance of [2600, 2601]) {
    run.spawnEnemy();
    Object.assign(run.enemies.at(-1), { x: run.player.x + distance, y: run.player.y, speed: 0 });
  }
  run.step(0);
  assert.deepEqual(run.enemies.map(e => e.id), [1, 3]);
  assert.equal(run.killCount, 0);
  assert.equal(run.coins.length, 0);
});

test("two-phase separation sees pre-knockback positions and exact 72/96 boundaries", () => {
  function displacement(gap, shooter, reverse = false) {
    const sim = atTick(0);
    const enemy = { x: 0, y: 0, speed: 100, aggro: true, enemyType: shooter ? "shooter" : "runner", nextShotAt: 20 };
    const neighbor = { ...enemy, x: gap, knockbackUntil: 1, knockbackX: 1 };
    sim.player.x = 0;
    sim.enemies = reverse ? [neighbor, enemy] : [enemy, neighbor];
    moveEnemies(sim, 0.05, 1, sim.random);
    assert.equal(neighbor.x, gap + 7);
    return enemy.x;
  }
  for (const [radius, shooter] of [[72, false], [96, true]]) {
    assert.equal(displacement(radius, shooter), 0);
    assert.ok(displacement(radius - 1, shooter) < 0);
    assert.equal(displacement(radius - 1, shooter), displacement(radius - 1, shooter, true));
  }
  const tied = [{ id: 7, x: -5, y: 0 }, { id: 3, x: 5, y: 0 }];
  assert.equal(nearestTarget({ x: 0, y: 0 }, tied, 20).id, 7);
});

test("grid sums match an ordered full scan even across negative cells and mixed shooter groups", () => {
  const sim = atTick(0);
  const enemies = Array.from({ length: 120 }, (_, index) => ({
    x: sim.random() * 400 - 200, y: sim.random() * 400 - 200,
    enemyType: index % 3 ? "runner" : "shooter",
  }));
  const expected = enemies.map(enemy => {
    const sum = { x: 0, y: 0, shooterX: 0, shooterY: 0 };
    for (const other of enemies) {
      if (enemy === other) continue;
      const dx = enemy.x - other.x;
      const dy = enemy.y - other.y;
      const length = Math.hypot(dx, dy);
      if (length < 72) {
        sum.x += dx / length;
        sum.y += dy / length;
      }
      if (length < 96 && enemy.enemyType === "shooter" && other.enemyType === "shooter") {
        sum.shooterX += dx / length;
        sum.shooterY += dy / length;
      }
    }
    return sum;
  });
  assert.deepEqual(separationSums(enemies, BALANCE), expected);
});

test("shooter shot excludes its source, pushes the first overlap once, and deals no damage", () => {
  const sim = atTick(40);
  for (let i = 0; i < 3; i++) {
    sim.spawnEnemy();
    Object.assign(sim.enemies[i], { x: 500, y: 500, speed: 0, aggro: true });
  }
  const [source, first, second] = sim.enemies;
  const hp = first.hp;
  const shot = { x: 490, y: 500, vx: 200, vy: 0, expiresAt: 10, sourceEnemyId: source.id };
  sim.enemyProjectiles.push(shot);
  sim.step(0);
  assert.equal(sim.enemyProjectiles.length, 0);
  assert.equal(source.knockbackUntil, 0);
  assert.equal(second.knockbackUntil, 0);
  const until = first.knockbackUntil;
  assert.ok(until > sim.elapsed);
  sim.enemyProjectiles.push({ ...shot, x: 510, vx: -200 });
  sim.step(0);
  assert.equal(first.x, 507);
  assert.equal(first.knockbackUntil, until);
  assert.equal(first.hp, hp);
  assert.equal(sim.enemyProjectiles.length, 0);
});

test("clock clears exactly at 18000 and caps at 72000 even after migration", () => {
  const sim = atTick(17999);
  assert.equal(sim.result().is_clear, false);
  sim.step(0);
  assert.equal(sim.elapsed, 900);
  assert.equal(sim.result().is_clear, true);
  assert.deepEqual(sim.drainEvents().map(e => e.type), ["clearReached"]);
  const end = atTick(71999);
  end.step(0);
  assert.equal(end.endReason, "core_cap");
  const legacy = createSim({ ...options, engineVersion: 1 });
  legacy.spawnEnemy();
  const v2 = { ...legacy.serialize(), elapsed: 899.9999999997292, tick: 18000 };
  const migrated = createSim({ ...options, restored: v2 });
  assert.equal(migrated.elapsed, 900);
  assert.equal(migrated.enemies[0].speed, Math.round(v2.enemies[0].speed * enemySpeedFactorAt(900)));
  assert.equal(migrated.random.getState(), v2.randomState);
  const v3 = migrated.serialize();
  assert.deepEqual(createSim({ ...options, restored: v3 }).serialize(), v3);
  for (const invalid of [{ nextShooterSpawnTick: -1 }, { nextShooterSpawnTick: 1.5 }, { elapsed: 901 },
    { engineVersion: 1 }, { balanceHash: "unknown" }]) {
    assert.throws(() => createSim({ ...options, restored: { ...v3, ...invalid } }), /event checkpoint/);
  }
});
