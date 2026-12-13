import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { EventGameCore } from "../../event-server/game-core.js";
import { balanceHash, S3_BALANCE } from "../../src/core/balance.js";
import { checkCompatibility, ENGINE_VERSION } from "../../src/core/sim/compat.js";
import { decodeInput } from "../../src/core/sim/checkpoint.js";
import { hashCanonicalV2, hashCanonicalV3 } from "./canonical.js";

const INTERNAL_REASONS = ["dead", "core_cap"];
const EXTERNAL_REASONS = ["wallclock", "reconnect_expired", "second_disconnect", "abandoned"];
const TRACE_INTERVAL = 4;

function finishExternally(core, reason) {
  assert.equal(core.finished, false, `Core finished before external termination (${reason})`);
  core.finishExternally(reason);
  assert.equal(core.endReason, reason);
}

export function replayEvent(record, { stopAt, checkpointAt, onStep } = {}) {
  const { start, seed, inputs, commands, endStepTick, endReason } = record;
  assert.equal(record.format, 1);
  assert.equal(record.mode, "event");
  const legacy = record.engineVersion === 1;
  checkCompatibility(record, legacy ? balanceHash(S3_BALANCE) : balanceHash(), record.engineVersion);
  assert.ok(start.kind === "fresh" || (start.kind === "checkpoint" && start.checkpoint), "Invalid replay start");

  let core = new EventGameCore(seed, start.kind === "checkpoint" ? start.checkpoint : null, record.engineVersion + 1);
  assert.equal(core.engineVersion, record.engineVersion);
  // S1 fixtures count from zero even when a v1 checkpoint starts mid-game.
  const firstBoundary = record.balanceHash === "legacy-v1" ? 0 : core.stepTick;
  const finalStep = stopAt === undefined ? endStepTick : stopAt;
  assert.ok(Number.isSafeInteger(finalStep) && finalStep >= firstBoundary, "Invalid replay stop step");
  // A golden may replay a prefix via the harness-only stopAt marker. Only
  // these unfinished records may omit both endStepTick and endReason.
  if (endStepTick !== undefined || endReason !== undefined) {
    assert.ok(Number.isSafeInteger(endStepTick) && endStepTick >= finalStep, "Invalid replay end step");
    assert.ok([...INTERNAL_REASONS, ...EXTERNAL_REASONS].includes(endReason), "Invalid replay end reason");
  }
  if (checkpointAt !== undefined) {
    assert.ok(Number.isSafeInteger(checkpointAt) && checkpointAt > firstBoundary && checkpointAt < finalStep,
      "Checkpoint round trip must be between the start and final steps");
  }

  const lastRecordedStep = endStepTick ?? Infinity;
  let previousInputStep = firstBoundary;
  for (const [step, mask] of inputs) {
    assert.ok(Number.isSafeInteger(step) && step > previousInputStep && step <= lastRecordedStep,
      `Invalid input step ${step}`);
    assert.ok(Number.isInteger(mask) && mask >= 0 && mask <= 15, `Invalid input mask ${mask}`);
    previousInputStep = step;
  }
  const commandSequences = new Set();
  for (const [atStep, seq, command] of commands) {
    assert.ok(Number.isSafeInteger(atStep) && atStep >= firstBoundary && atStep <= lastRecordedStep,
      `Invalid command boundary ${atStep}`);
    assert.ok(Number.isSafeInteger(seq) && seq >= 0 && !commandSequences.has(seq), `Invalid command sequence ${seq}`);
    assert.equal(command.type, "choose");
    assert.equal(typeof command.choice, "string");
    commandSequences.add(seq);
  }

  const initialRandomState = core.random.getState();
  const scheduled = [...commands].sort(([aStep, aSeq], [bStep, bSeq]) => aStep - bStep || aSeq - bSeq);
  const commandResults = [];
  let inputIndex = 0;
  let commandIndex = 0;
  let restoredAt = null;

  function applyCommands(atStep) {
    while (scheduled[commandIndex]?.[0] === atStep) {
      const [, seq, command] = scheduled[commandIndex++];
      const pendingChoiceBefore = core.pendingChoice?.slice() ?? null;
      const accepted = core.choose(command.choice);
      commandResults.push({
        atStep, seq, accepted, pendingChoiceBefore,
        pendingChoice: core.pendingChoice?.slice() ?? null,
        attack: core.player.attack,
        attackUpgradeCount: core.attackUpgradeCount,
        hp: core.player.hp,
        activeCellCount: core.cells.activeCount,
      });
    }
  }

  onStep?.(core, firstBoundary);
  for (let step = firstBoundary + 1; step <= finalStep; step += 1) {
    assert.equal(core.finished, false, `Core finished at step ${step - 1} before target ${finalStep}`);
    applyCommands(step - 1);
    if (step - 1 === checkpointAt) {
      const beforeRestore = core;
      const checkpoint = JSON.parse(core.serializeCheckpoint());
      core = new EventGameCore(seed, checkpoint);
      assert.notEqual(core, beforeRestore, "Checkpoint restore must create a new core");
      assert.deepEqual(JSON.parse(core.serializeCheckpoint()), checkpoint, "Raw checkpoint changed during restore");
      restoredAt = step - 1;
    }
    if (inputs[inputIndex]?.[0] === step) core.setInput(decodeInput(inputs[inputIndex++][1]));
    core.tick();
    onStep?.(core, step);
  }

  // Capture the internal cause before final-boundary commands can change HP.
  const internalReason = core.finished ? core.endReason : null;
  applyCommands(finalStep);

  if (stopAt === undefined) {
    if (INTERNAL_REASONS.includes(endReason)) assert.equal(internalReason, endReason, "Internal replay end reason");
    else finishExternally(core, endReason);
  }

  return { core, commandResults, initialRandomState, restoredAt };
}

// Share hand-written inputs and expectations across the two supported rule sets.
export function s4bFixture(fixture) {
  const { record, s4b } = fixture;
  return { ...fixture, record: { ...record, seed: s4b.seed, engineVersion: 3 } };
}

export function replayGolden({ record, stopAt, checkpointAt, expect }) {
  assert.ok([2, ENGINE_VERSION].includes(record.engineVersion));
  const projectHash = record.engineVersion === 2 ? hashCanonicalV2 : hashCanonicalV3;
  function run(restoreAt) {
    const trace = createHash("sha256");
    const result = replayEvent(record, {
      stopAt,
      checkpointAt: restoreAt,
      onStep(core, step) {
        if (step % TRACE_INTERVAL === 0) trace.update(projectHash(core), "hex");
      },
    });
    const { core, commandResults, initialRandomState } = result;
    assert.equal(core.player.hp > 0, expect.survived, "Survived to target step");
    assert.deepEqual(commandResults, expect.commands, "Commands applied at recorded boundaries");
    if (expect.initialRandomState !== undefined) {
      assert.equal(initialRandomState, expect.initialRandomState, "RNG state after v1 restore");
    }
    const hash = projectHash(core);
    // Include the final boundary after applying any commands and end reason.
    return { ...result, hashes: { hash, traceHash: trace.update(hash, "hex").digest("hex") } };
  }

  const uninterrupted = run();
  if (checkpointAt !== undefined) {
    const restored = run(checkpointAt);
    assert.equal(restored.restoredAt, checkpointAt, "Restored at the requested checkpoint boundary");
    assert.deepEqual(restored.hashes, uninterrupted.hashes, "Canonical trace and state after checkpoint round trip");
    assert.deepEqual(JSON.parse(restored.core.serializeCheckpoint()), JSON.parse(uninterrupted.core.serializeCheckpoint()),
      "Raw checkpoint after continuing the restored game");
  }
  return uninterrupted.hashes;
}
