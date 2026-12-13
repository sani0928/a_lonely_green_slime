import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { BALANCE, S3_BALANCE, balanceHash } from "../../src/core/balance.js";

test("the balance, including arrays and mode overrides, is deeply frozen", () => {
  function assertFrozen(value, path) {
    if (value === null || typeof value !== "object") return;
    assert.ok(Object.isFrozen(value), path);
    for (const [key, child] of Object.entries(value)) assertFrozen(child, `${path}.${key}`);
  }

  assertFrozen(BALANCE, "BALANCE");
  assert.throws(() => { BALANCE.ENEMY_TYPES.shooter.score += 1; }, TypeError);
  assert.throws(() => { BALANCE.ATTACK_UPGRADE_AMOUNTS.push(1); }, TypeError);
  assert.throws(() => { BALANCE.modes.event.maxSeconds += 1; }, TypeError);
});

test("regular and event weak-tier curves share the same endpoint", () => {
  assert.equal(BALANCE.difficulty.weakTierDrop, 1 - BALANCE.difficulty.weakTierEnd);
});

test("balance hash is FNV-1a 64 over lexically sorted UTF-8 JSON", () => {
  assert.equal(balanceHash(S3_BALANCE), "d744d975ef4c4895");
  assert.equal(balanceHash(), "a2318cfa02611187");
  assert.equal(balanceHash({}), "08f44b07b5901a25");
  assert.equal(balanceHash({ 한글: 1 }), "18ad3797dc0247ba");
  assert.equal(balanceHash({ z: [3, { b: 2, a: [null, true, 0.125] }], a: false }), "8350e4911bbdd4f6");
  assert.equal(balanceHash({ 2: "two", 10: "ten" }), "ead13e840da97afb");
  assert.equal(balanceHash({ a: false, z: [3, { a: [null, true, 0.125], b: 2 }] }), "8350e4911bbdd4f6");
  assert.notEqual(balanceHash({ z: [1, 2] }), balanceHash({ z: [2, 1] }));

  const custom = structuredClone(BALANCE);
  assert.equal(balanceHash(custom), balanceHash());
  custom.shooter.projectileLifetime += 0.1;
  assert.notEqual(balanceHash(custom), balanceHash());
});

test("balance has no imports and the core does not depend on frontend constants", () => {
  const directory = new URL("../../src/core/", import.meta.url);
  const balance = readFileSync(new URL("balance.js", directory), "utf8");
  assert.doesNotMatch(balance, /\bimport\b\s*(?:[\w{"'*(])|\bexport\s+(?:\*|\{[^}]*\})\s+from\b/s);

  const importsFrontendConstants = /\b(?:from\s*|import\s*(?:\(\s*)?)["'][^"']*\/constants\.js["']/;
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
    const source = readFileSync(join(entry.parentPath, entry.name), "utf8");
    assert.doesNotMatch(source, importsFrontendConstants, entry.name);
  }
});
