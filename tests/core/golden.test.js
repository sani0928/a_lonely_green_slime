import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import { EventGameCore } from "../../event-server/game-core.js";
import { ENEMY_TYPES } from "../../src/config/constants.js";
import { CANONICAL_ENTITY_FIELDS, CANONICAL_V3_FIELDS, EXCLUDED_FIELDS, canonicalV1, canonicalV2, canonicalV3, hashCanonicalV1 } from "./canonical.js";
import { replayEvent, replayGolden, s4bFixture } from "./replayHarness.js";

const directory = new URL("./golden/", import.meta.url);
const fixtures = new Map(readdirSync(directory).filter((name) => name.endsWith(".json")).sort().map((name) => [
  name, JSON.parse(readFileSync(new URL(name, directory), "utf8")),
]));

for (const [name, fixture] of fixtures) {
  test(`S4b canonical v3 golden ${name}`, () => {
    const { hash, traceHash } = replayGolden(s4bFixture(fixture));
    assert.equal(hash, fixture.s4b.hash);
    assert.equal(traceHash, fixture.s4b.traceHash);
  });
  test(`event golden ${name}`, () => {
    const { hash, traceHash } = replayGolden(fixture);
    assert.equal(hash, fixture.hash, `Canonical v2 hash for ${name}`);
    assert.equal(traceHash, fixture.traceHash, `Canonical v2 trace hash for ${name}`);
  });
}

test("the original basic seeds die before 600 with returning cell hits", () => {
  const { record } = fixtures.get("basic-600.json");
  for (const [seed, stopAt] of [[record.seed, 517], ["s4b-basic-600-5", 519]]) {
    const { core } = replayEvent({ ...record, seed, engineVersion: 3 }, { stopAt });
    assert.equal(core.stepTick, stopAt);
    assert.equal(core.endReason, "dead");
  }
});

test("original S3 seeds still reach 600 in S3 but die earlier under S4a", () => {
  for (const [name, seed, deathTick] of [
    ["basic-600.json", "s1-basic", 520],
    ["checkpoint-roundtrip.json", "s1-checkpoint-roundtrip", 542],
  ]) {
    const record = { ...fixtures.get(name).record, seed };
    const s3 = { ...record, engineVersion: 1, balanceHash: "legacy-v1" };
    assert.equal(replayEvent(s3, { stopAt: 600 }).core.finished, false);
    const { core } = replayEvent(record, { stopAt: deathTick });
    assert.equal(core.endReason, "dead");
    assert.equal(core.stepTick, deathTick);
  }
});

test("the mixed-combat golden reaches knockback, shooter hits, tier spawns and a natural fragment drop", () => {
  const { record, stopAt, expect } = fixtures.get("mixed-combat.json");
  const { checkpoint } = record.start;
  const { knockback, shooter, fragment, spawnedEnemyTypes } = expect.combat;
  const sample = (step) => replayEvent(record, { stopAt: step }).core;

  assert.equal(sample(knockback.step).enemies.find(({ id }) => id === knockback.id)?.x, knockback.x);

  // Check the seeded shooter against live tuning independently of the spawn clock.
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

test("separation golden includes the old two-cell gap at x=63 and x=128", () => {
  const { record } = fixtures.get("separation-boundary.json");
  const { core } = replayEvent(record, { stopAt: 1 });
  const [left, right] = core.enemies;
  assert.ok(left.x < 63 && right.x > 128);
  assert.equal(left.y, right.y);
});

function checkGoldenFields(project, fields, version, fixtureFor) {
  const allowed = {
    checkpoint: Object.keys(project(new EventGameCore("schema", null, version))),
    ...fields,
  };
  const seen = Object.fromEntries(Object.keys(allowed).map((section) => [section, new Set()]));

  function collectKeys(core) {
    const checkpoint = JSON.parse(core.serializeCheckpoint());
    for (const key of Object.keys(checkpoint)) seen.checkpoint.add(key);
    for (const section of Object.keys(fields)) {
      const value = checkpoint[section];
      for (const entry of Array.isArray(value) ? value : [value]) {
        for (const key of Object.keys(entry)) seen[section].add(key);
      }
    }
  }

  for (const fixture of fixtures.values()) {
    const { record, stopAt, checkpointAt } = fixtureFor(fixture);
    replayEvent(record, { stopAt, checkpointAt, onStep: collectKeys });
  }
  for (const [section, keys] of Object.entries(seen)) {
    const covered = new Set([...allowed[section], ...(EXCLUDED_FIELDS[section] ?? [])]);
    assert.deepEqual([...keys].filter((key) => !covered.has(key)).sort(), [],
      `Checkpoint ${section} has fields outside the canonical contract`);
  }
}

test("canonical v2 and v3 account for every checkpoint key seen during golden replays", () => {
  checkGoldenFields(canonicalV2, CANONICAL_ENTITY_FIELDS, 3, fixture => fixture);
  checkGoldenFields(canonicalV3, CANONICAL_V3_FIELDS, 4, s4bFixture);
});

test("the long replay restores a legacy v1 checkpoint above 2^53 before drawing more random values", () => {
  const { record, expect } = fixtures.get("long-random-state.json");
  const { checkpoint } = record.start;
  assert.equal(checkpoint.version, 1);
  assert.ok(checkpoint.randomState > 2 ** 53);
  const { core: initial } = replayEvent(record, { stopAt: 0 });
  const legacy = new EventGameCore(record.seed, checkpoint);
  assert.deepEqual(JSON.parse(legacy.serializeCheckpoint()), { ...checkpoint, randomState: expect.initialRandomState });
  assert.deepEqual(canonicalV1(initial), canonicalV1(legacy));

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
    start: { kind: "checkpoint", checkpoint: { ...initial, elapsed: 3599.95 } },
    endStepTick: 72000,
    endReason: "core_cap",
  };
  assert.equal(replayEvent(cap).core.finished, true);
  assert.throws(() => replayEvent({ ...cap, endReason: "dead" }), /Internal replay end reason/);
  assert.throws(() => replayEvent({ ...cap, endStepTick: 72001 }), /Core finished at step 72000/);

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
    endReason: "dead", endStepTick: 1,
  };
  assert.equal(replayEvent(dead).core.player.hp, 0);
  assert.throws(() => replayEvent({ ...dead, endReason: "core_cap" }), /Internal replay end reason/);
  assert.throws(() => replayEvent({ ...cap, start: { kind: "fresh" }, endStepTick: 1 }), /Internal replay end reason/);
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
