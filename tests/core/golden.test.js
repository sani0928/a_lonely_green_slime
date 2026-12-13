import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import { EventGameCore } from "../../event-server/game-core.js";
import { ENEMY_TYPES } from "../../src/config/constants.js";
import { CANONICAL_ENTITY_FIELDS, EXCLUDED_FIELDS, canonicalV1, hashCanonicalV1 } from "./canonical.js";
import { replayEvent, replayGolden } from "./replayHarness.js";

const directory = new URL("./golden/", import.meta.url);
const fixtures = new Map(readdirSync(directory).filter((name) => name.endsWith(".json")).sort().map((name) => [
  name, JSON.parse(readFileSync(new URL(name, directory), "utf8")),
]));

for (const [name, fixture] of fixtures) {
  test(`event golden ${name}`, () => {
    const { hash, traceHash } = replayGolden(fixture);
    assert.equal(hash, fixture.hash, `Canonical v1 hash for ${name}`);
    assert.equal(traceHash, fixture.traceHash, `Canonical v1 trace hash for ${name}`);
  });
}

test("the mixed-combat golden reaches knockback, shooter hits, tier spawns and a natural fragment drop", () => {
  const { record, stopAt, expect } = fixtures.get("mixed-combat.json");
  const { checkpoint } = record.start;
  const { knockback, shooter, fragment, spawnedEnemyTypes } = expect.combat;
  const sample = (step) => replayEvent(record, { stopAt: step }).core;

  assert.equal(sample(knockback.step).enemies.find(({ id }) => id === knockback.id)?.x, knockback.x);

  // The event spawner has no shooter tier entry, so its fixed checkpoint stats
  // must be checked against the live tuning explicitly.
  const seededShooter = checkpoint.enemies.find(({ id }) => id === shooter.id);
  assert.equal(seededShooter.enemyType, "shooter");
  assert.equal(ENEMY_TYPES.shooter.score, seededShooter.scoreValue, "Mixed-combat golden shooter score");

  const fired = sample(shooter.firedAtStep);
  const projectile = fired.enemyProjectiles.find(({ id }) => id === shooter.projectileId);
  assert.equal(projectile?.sourceEnemyId, shooter.id);
  assert.notEqual(fired.enemies.find(({ id }) => id === shooter.id)?.y, seededShooter.y, "Shooter steered before firing");
  const beforeHit = sample(shooter.hitAtStep - 1);
  const afterHit = sample(shooter.hitAtStep);
  assert.ok(beforeHit.enemyProjectiles.find(({ id }) => id === projectile.id)?.x < projectile.x, "Projectile moved toward player");
  assert.ok(afterHit.elapsed < projectile.expiresAt);
  assert.ok(!afterHit.enemyProjectiles.some(({ id }) => id === projectile.id));
  assert.ok(afterHit.enemies.every(({ x, y }) => Math.hypot(x - afterHit.player.x, y - afterHit.player.y) > 28));
  assert.equal(afterHit.player.hp, beforeHit.player.hp - 1, "Projectile hit the player");

  const beforeDrop = sample(fragment.droppedAtStep - 1);
  const afterDrop = sample(fragment.droppedAtStep);
  assert.equal(beforeDrop.items.length, 0);
  assert.equal(beforeDrop.killCount, checkpoint.nextItemKillThreshold - 1);
  assert.equal(afterDrop.killCount, checkpoint.nextItemKillThreshold);
  assert.deepEqual(afterDrop.items.map(({ id, kind }) => ({ id, kind })), [{ id: fragment.id, kind: "fragment" }]);
  assert.equal(afterDrop.nextItemKillThreshold, fragment.nextKillThreshold);

  const final = sample(stopAt);
  const spawned = final.enemies.filter(({ id }) => id >= checkpoint.nextEnemyId);
  assert.deepEqual([...new Set(spawned.map(({ enemyType }) => enemyType))].sort(), spawnedEnemyTypes);
  assert.ok(!final.enemies.some(({ id }) => id === shooter.id));
  assert.equal(final.coins.find(({ id }) => id === shooter.coinId)?.value, seededShooter.scoreValue);
});

test("canonical v1 accounts for every checkpoint key seen during the golden replays", () => {
  const allowed = {
    checkpoint: Object.keys(canonicalV1(new EventGameCore("schema"))),
    ...CANONICAL_ENTITY_FIELDS,
  };
  const seen = Object.fromEntries(Object.keys(allowed).map((section) => [section, new Set()]));

  function collectKeys(core) {
    const checkpoint = JSON.parse(core.serializeCheckpoint());
    for (const key of Object.keys(checkpoint)) seen.checkpoint.add(key);
    for (const section of Object.keys(CANONICAL_ENTITY_FIELDS)) {
      const value = checkpoint[section];
      for (const entry of Array.isArray(value) ? value : [value]) {
        for (const key of Object.keys(entry)) seen[section].add(key);
      }
    }
  }

  for (const { record, stopAt, checkpointAt } of fixtures.values()) {
    replayEvent(record, { stopAt, checkpointAt, onStep: collectKeys });
  }
  for (const [section, keys] of Object.entries(seen)) {
    const covered = new Set([...allowed[section], ...(EXCLUDED_FIELDS[section] ?? [])]);
    assert.deepEqual([...keys].filter((key) => !covered.has(key)).sort(), [],
      `Checkpoint ${section} has fields outside the canonical v1 contract`);
  }
});

test("the long replay restores a legacy v1 checkpoint above 2^53 before drawing more random values", () => {
  const { record, expect } = fixtures.get("long-random-state.json");
  const { checkpoint } = record.start;
  assert.equal(checkpoint.version, 1);
  assert.ok(checkpoint.randomState > 2 ** 53);
  const { core: initial } = replayEvent(record, { stopAt: 0 });
  assert.deepEqual(JSON.parse(initial.serializeCheckpoint()), { ...checkpoint, randomState: expect.initialRandomState });

  const { core: progressed } = replayEvent(record, { stopAt: 60 });
  assert.notEqual(progressed.random.getState(), expect.initialRandomState, "The simulation consumed the restored RNG");
});

test("the final boundary applies commands in sequence order before external termination", () => {
  const { record } = fixtures.get("fragment-choice.json");
  const [step, seq, choice] = record.commands[0];
  const replay = {
    ...record,
    inputs: record.inputs.filter(([stepTick]) => stepTick <= step),
    commands: [[step, seq + 1, { ...choice, choice: "cell_count" }], [step, seq, choice]],
    endStepTick: step,
    endReason: "wallclock",
  };

  const { core, commandResults } = replayEvent(replay);
  assert.deepEqual(commandResults.map(({ seq, accepted }) => [seq, accepted]), [[seq, true], [seq + 1, false]]);
  assert.equal(core.player.attack, 17);
  assert.equal(core.pendingChoice, null);
  assert.equal(core.result().state.finished, true);
  assert.equal(replayEvent(replay, { stopAt: step }).core.finished, false);

  for (const reason of ["reconnect_expired", "second_disconnect", "abandoned"]) {
    assert.equal(replayEvent({ ...replay, endReason: reason }).core.result().state.finished, false);
  }
});

test("internal end reasons must be reached by a core tick", () => {
  const { record } = fixtures.get("basic-600.json");
  const initial = JSON.parse(new EventGameCore(record.seed).serializeCheckpoint());
  const cap = {
    ...record,
    inputs: [],
    start: { kind: "checkpoint", checkpoint: { ...initial, elapsed: 3599.98 } },
    endStepTick: 1,
    endReason: "core_cap",
  };
  assert.equal(replayEvent(cap).core.finished, true);
  assert.throws(() => replayEvent({ ...cap, endReason: "dead" }), /Internal replay end reason/);
  assert.throws(() => replayEvent({ ...cap, endStepTick: 2 }), /Core finished at step 1/);

  const { x, y } = initial.player;
  const dead = {
    ...cap,
    start: {
      kind: "checkpoint",
      checkpoint: {
        ...initial,
        player: { ...initial.player, hp: 1 },
        enemies: [{ id: 1, enemyType: "runner", x, y, speed: 0, hp: 100, aggro: true }],
        nextEnemyId: 2,
      },
    },
    endReason: "dead",
  };
  assert.equal(replayEvent(dead).core.player.hp, 0);
  assert.throws(() => replayEvent({ ...dead, endReason: "core_cap" }), /Internal replay end reason/);
  assert.throws(() => replayEvent({ ...cap, start: { kind: "fresh" } }), /Internal replay end reason/);
});

test("canonical v1 preserves unrounded game state and entity order and omits view fields", () => {
  const core = new EventGameCore("projection");
  core.elapsed = 3599.995;
  core.spawnCoin(85.625, 90, 10);
  core.spawnCoin(80.875, 95, 10);
  const projection = canonicalV1(core);
  const hash = hashCanonicalV1(core);

  assert.equal(projection.elapsed, 3599.995);
  assert.deepEqual(projection.coins.map(({ x }) => x), [85.625, 80.875]);
  core.coins[0].alpha = 0.5;
  core.player.sprite = { texture: "slime" };
  core.setInput({ left: true });
  core.tickCount = 100;
  assert.deepEqual(canonicalV1(core), projection);
  assert.equal(hashCanonicalV1(core), hash);
  core.coins.reverse();
  assert.notEqual(hashCanonicalV1(core), hash);
});
