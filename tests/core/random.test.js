import assert from "node:assert/strict";
import test from "node:test";

import { createSeededRandom } from "../../src/core/random.js";

const LAST_EXACT_STATE = 2 ** 53 - 0x6d2b79f5;

// Copy of the v1 RNG before the int32 fix, including the unbounded addition.
function createLegacyRandom(seed, savedState) {
  let state = 2166136261;
  if (Number.isFinite(savedState)) {
    state = savedState;
  } else {
    for (const char of String(seed ?? "")) {
      state ^= char.charCodeAt(0);
      state = Math.imul(state, 16777619);
    }
  }
  const next = () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  next.getState = () => state;
  return next;
}

test("the first million outputs match the legacy RNG for each seed", () => {
  for (const seed of ["", "event-seed", "공통 엔진", 42]) {
    const legacy = createLegacyRandom(seed);
    const random = createSeededRandom(seed);
    assert.equal(random.getState(), legacy.getState() | 0);

    for (let draw = 0; draw < 1_000_000; draw += 1) {
      assert.equal(random(), legacy(), `seed ${JSON.stringify(seed)}, draw ${draw + 1}`);
    }
  }
});

test("the legacy and int32 outputs match at the last exactly representable addition", () => {
  const legacy = createLegacyRandom("seed", LAST_EXACT_STATE);
  const random = createSeededRandom("seed", LAST_EXACT_STATE);

  assert.equal(random(), legacy());
  assert.equal(legacy.getState(), 2 ** 53);
});

test("the first rounded legacy addition changes the output", () => {
  const legacy = createLegacyRandom("seed", LAST_EXACT_STATE + 1);
  const random = createSeededRandom("seed", LAST_EXACT_STATE + 1);

  assert.equal(legacy(), 0);
  assert.equal(legacy.getState(), 2 ** 53);
  assert.equal(random(), 1.4668330550193787e-8);
});

test("a legacy state above 2^53 restores and stays int32 for millions of draws", () => {
  const savedState = 2 ** 53 + 0xcafebabe;
  const random = createSeededRandom("seed", savedState);
  assert.equal(random.getState(), -889275714);

  for (let draw = 0; draw < 3_000_000; draw += 1) {
    random();
    const state = random.getState();
    assert.equal(state, state | 0);
  }
});
