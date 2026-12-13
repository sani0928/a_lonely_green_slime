import assert from "node:assert/strict";
import test from "node:test";
import { EventGameCore } from "../../event-server/game-core.js";
import { BALANCE, balanceHash } from "../../src/core/balance.js";
import { createSim, ENGINE_VERSION } from "../../src/core/sim/index.js";
import { readCheckpoint } from "../../src/core/sim/checkpoint.js";
import { replayEvent } from "./replayHarness.js";

const options = { seed: "s3a", mode: "event" };

test("custom balance drives initialization, movement, spawning, damage, upgrades and result metadata", () => {
  const custom = structuredClone(BALANCE);
  custom.WORLD_WIDTH = 2000;
  custom.PLAYER_BASE_SPEED = custom.PLAYER_SPEED_CAP = 100;
  custom.PLAYER_BASE_HP = 9;
  custom.PHASE_SPAWN_DELAY_MAX[1] = custom.PHASE_SPAWN_DELAY_MIN[1] = 50;
  custom.PHASE_ENEMY_CAP_P1 = 1;
  custom.enemies.typesByTier.weak = ["runner"];
  custom.ENEMY_TYPES.runner.baseHp = 900;
  custom.modes.event.spawnDistance = custom.modes.event.spawnDistanceRange = 0;
  custom.damage.contact = 3;
  custom.DAMAGE_INVINCIBLE_DURATION_MS = 7500;
  custom.ATTACK_UPGRADE_AMOUNTS[0] = 101;
  custom.CLEAR_TIME_SEC = 0.05;
  custom.clearScoreMultiplier = 4;
  const hash = balanceHash(custom);
  const sim = createSim({ ...options, balance: custom });
  custom.PLAYER_SPEED_CAP = 0;
  sim.score = 12;
  sim.pendingChoice = ["attack"];
  sim.enqueue({ type: "choose", choice: "attack" });
  sim.step(8);
  assert.equal(sim.player.x, 1005);
  assert.equal(sim.player.hp, 6);
  assert.equal(sim.player.invincibleUntil, 7.55);
  assert.equal(sim.player.attack, BALANCE.PLAYER_BASE_ATTACK + 101);
  assert.equal(sim.enemies.length, 1);
  assert.equal(sim.enemies[0].hp, 900);
  assert.equal(sim.result().score, 48);
  assert.equal(sim.result().balanceHash, hash);
  assert.equal(sim.serialize().balanceHash, hash);
  assert.notEqual(hash, balanceHash());
  const defaults = createSim(options);
  const explicit = createSim({ ...options, balance: BALANCE });
  defaults.step(8);
  explicit.step(8);
  assert.deepEqual(defaults.result(), explicit.result());
  assert.equal(defaults.result().balanceHash, balanceHash());
  assert.notDeepEqual(defaults.canonical(), sim.canonical());
});

test("v1 migration preserves float drift and int32 state, v2 restores only compatible metadata", () => {
  const core = new EventGameCore(options.seed);
  const v1 = JSON.parse(core.serializeCheckpoint());
  v1.elapsed = 899.9999999997292;
  v1.input = { up: true, right: true, left: 1 };
  v1.randomState = 2 ** 53 + 100;
  const { state } = readCheckpoint(v1, balanceHash());
  assert.equal(state.balanceHash, "legacy-v1");
  assert.equal(state.engineVersion, 1);
  assert.equal(state.inputMask, 9);
  const sim = createSim({ ...options, restored: v1 });
  assert.equal(sim.stepTick, 18000);
  assert.equal(sim.gameTick, sim.stepTick);
  assert.equal(sim.elapsed, v1.elapsed);
  assert.equal(sim.result().is_clear, false);
  const v2 = sim.serialize();
  assert.equal(v2.version, 2);
  assert.equal(v2.tick, 18000);
  assert.equal(v2.inputMask, 9);
  assert.equal(v2.randomState, v1.randomState | 0);
  assert.equal(v2.balanceHash, balanceHash());
  assert.equal(v2.engineVersion, ENGINE_VERSION);
  const restored = createSim({ ...options, restored: JSON.parse(JSON.stringify(v2)) });
  sim.step(9);
  restored.step(9);
  assert.equal(sim.result().is_clear, true);
  assert.deepEqual(sim.drainEvents().map(e => e.type), ["clearReached"]);
  assert.deepEqual(sim.canonical(), restored.canonical());
  assert.notEqual(v2.player.x, sim.player.x);
  assert.deepEqual(sim.serialize(), restored.serialize());
  for (const invalid of [{ inputMask: -1 }, { inputMask: 16 }, { tick: 1.2 }, { randomState: 2 ** 32 }]) {
    assert.throws(() => createSim({ ...options, restored: { ...v2, ...invalid } }), /Invalid event checkpoint/);
  }
  for (const saved of [v1, v2]) {
    assert.throws(() => createSim({ ...options, restored: saved, balance: { ...BALANCE, TICK_HZ: 21 } }), /Incompatible/);
  }
});

test("commands run at the completed step boundary, without a choice pause or an extra game tick", () => {
  const sim = createSim(options);
  sim.items.push({ id: 1, kind: "fragment", x: sim.player.x, y: sim.player.y });
  sim.step(0);
  sim.step(0);
  assert.equal(sim.stepTick, 2);
  assert.equal(sim.gameTick, 2);
  assert.equal(sim.enqueue({ type: "choose" }).accepted, false);
  const invalid = sim.enqueue({ type: "choose", choice: "missing" });
  const valid = sim.enqueue({ type: "choose", choice: "attack" });
  const stale = sim.enqueue({ type: "choose", choice: "hp" });
  assert.ok(invalid.accepted && valid.accepted && stale.accepted);
  sim.flushCommands();
  const events = sim.drainEvents();
  assert.deepEqual(events.map(e => e.type), ["choiceOpened", "commandResult", "commandResult", "choiceResolved", "commandResult"]);
  assert.ok(events.every(({ seq }, i) => !i || seq > events[i - 1].seq));
  assert.deepEqual(events.filter(e => e.type === "commandResult").map(e => [e.atStep, e.seq, e.status]), [
    [2, invalid.seq, "invalid"], [2, valid.seq, "applied"], [2, stale.seq, "stale"],
  ]);
  assert.equal(sim.attackUpgradeCount, 1);
  assert.equal(sim.stepTick, 2);
  assert.deepEqual(sim.drainEvents(), []);
});

test("current replay metadata resumes at the saved tick, including commands at the final boundary", () => {
  const sim = createSim(options);
  sim.step(8);
  sim.step(8);
  sim.pendingChoice = ["attack"];
  const checkpoint = sim.serialize();
  const command = { type: "choose", choice: "attack" };
  const record = {
    format: 1, ...options, engineVersion: ENGINE_VERSION, balanceHash: balanceHash(),
    start: { kind: "checkpoint", checkpoint },
    inputs: [[3, 4]], commands: [[3, 1, command]], endStepTick: 3, endReason: "reconnect_expired",
  };
  sim.step(4);
  sim.enqueue(command);
  sim.finishExternally(record.endReason);
  const { core } = replayEvent(record);
  assert.deepEqual(core.canonical(), sim.canonical());
  assert.equal(sim.result().end_reason, "reconnect_expired");
  assert.equal(sim.result().end_step_tick, 3);
  assert.equal(sim.result().state.finished, false);
  assert.equal(sim.attackUpgradeCount, 1);
  assert.throws(() => sim.finishExternally("dead"), /Invalid external/);
  assert.throws(() => replayEvent({ ...record, balanceHash: "wrong" }), /Incompatible/);
});

test("internal endings record the cause and external endings preserve the legacy state flag", () => {
  for (const reason of ["wallclock", "abandoned", "second_disconnect", "reconnect_expired", "dead", "core_cap"]) {
    const sim = createSim(options);
    if (reason === "dead") sim.player.hp = 0;
    if (reason === "core_cap") sim.elapsed = 3599.99;
    sim.step(0);
    if (!sim.finished) sim.finishExternally(reason);
    sim.step(8);
    assert.equal(sim.result().end_step_tick, 1);
    assert.equal(sim.result().end_reason, reason);
    assert.equal(sim.result().state.finished, ["wallclock", "dead", "core_cap"].includes(reason));
    assert.deepEqual(sim.drainEvents().at(-1), { stepTick: 1, seq: 1, type: "finished", reason });
  }
});
