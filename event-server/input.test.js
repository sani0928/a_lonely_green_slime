import assert from "node:assert/strict";
import test from "node:test";
import { EventGameCore } from "./game-core.js";
import { clearInput, flushInput, receiveInput } from "./input.js";

function gameAt(sequence = 0) {
  return {
    core: new EventGameCore("input-timing"),
    lastInputSequence: sequence, lastInputAt: -Infinity, pendingInput: null,
  };
}

test("a press one frame after a heartbeat reaches the first eligible tick without a retry", () => {
  const game = gameAt();
  const reference = gameAt();
  receiveInput(game, { sequence: 1, keys: {} }, 0);
  receiveInput(game, { sequence: 2, keys: { right: true } }, 16);
  flushInput(game, 19);
  assert.equal(game.lastInputSequence, 1);
  assert.equal(game.core.input.right, false);
  flushInput(game, 50);
  assert.equal(game.lastInputSequence, 2);
  assert.equal(game.lastInputAt, 50);
  reference.core.setInput({ right: true });
  game.core.tick();
  reference.core.tick();
  assert.deepEqual(game.core.canonical(), reference.core.canonical());
});

test("a burst ends on release and stale or malformed inputs cannot replace it", () => {
  const game = gameAt(41);
  receiveInput(game, { sequence: 42, keys: { right: true } }, 100);
  receiveInput(game, { sequence: 43, keys: { left: true } }, 105);
  receiveInput(game, { sequence: 44, keys: { left: false } }, 110);
  for (const sequence of [43, 44, 45.5, Number.MAX_SAFE_INTEGER + 1]) {
    receiveInput(game, { sequence, keys: { right: true } }, 115);
  }
  for (const keys of [null, [], 1, { jump: true }, { up: 1 }]) {
    receiveInput(game, { sequence: 45, keys }, 116);
  }
  assert.equal(game.lastInputSequence, 42);
  flushInput(game, 120);
  assert.equal(game.lastInputSequence, 44);
  assert.deepEqual(game.core.input, { up: false, down: false, left: false, right: false });
  flushInput(game, 170);
  assert.equal(game.lastInputAt, 120);
});

test("a newer eligible packet supersedes a queued change before the tick", () => {
  const game = gameAt();
  receiveInput(game, { sequence: 1, keys: {} }, 0);
  receiveInput(game, { sequence: 2, keys: { up: true } }, 10);
  receiveInput(game, { sequence: 3, keys: { down: true } }, 21);
  assert.equal(game.lastInputSequence, 3);
  flushInput(game, 50);
  assert.equal(game.core.input.down, true);
  assert.equal(game.core.input.up, false);
});

test("reconnect clears queued and held keys and resumes from the applied sequence", () => {
  const game = gameAt(41);
  receiveInput(game, { sequence: 42, keys: { left: true } }, 0);
  receiveInput(game, { sequence: 43, keys: { right: true } }, 16);
  clearInput(game);
  flushInput(game, 50);
  assert.equal(game.lastInputSequence, 42);
  assert.equal(game.core.serialize().inputMask, 0);
  receiveInput(game, { sequence: 43, keys: { up: true } }, 60);
  assert.equal(game.core.input.up, true);
});
