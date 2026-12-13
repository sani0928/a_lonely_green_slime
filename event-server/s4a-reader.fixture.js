// Frozen S4a reader and dependencies (73042e9), independent of the current codec.
export const S4A_BALANCE_HASH = "a2318cfa02611187";
const TICK_HZ = 20;
const ENGINE_VERSION = 2;

// Directional. Changing the default balance must not silently widen this list.
const compatible = [
  { fromEngine: 1, fromHash: "legacy-v1", toEngine: 1, toHash: "d744d975ef4c4895" },
  { fromEngine: 1, fromHash: "legacy-v1", toEngine: 2, toHash: "a2318cfa02611187" },
  { fromEngine: 1, fromHash: "d744d975ef4c4895", toEngine: 2, toHash: "a2318cfa02611187" },
];

function checkCompatibility({ engineVersion, balanceHash }, currentHash, target = ENGINE_VERSION) {
  if (engineVersion === target && balanceHash === currentHash) return null;
  const match = compatible.find(({ fromEngine, fromHash, toEngine, toHash }) =>
    fromEngine === engineVersion && fromHash === balanceHash && toEngine === target && toHash === currentHash);
  const transition = `${engineVersion}/${balanceHash} -> ${target}/${currentHash}`;
  if (!match) throw new Error(`Incompatible event checkpoint: ${transition}`);
  return transition;
}

function inputMask(input) {
  return (input?.up === true ? 1 : 0) | (input?.down === true ? 2 : 0)
    | (input?.left === true ? 4 : 0) | (input?.right === true ? 8 : 0);
}

// v1 always ran at 20 Hz. Keep its accumulated elapsed, including rounding drift.
function migrateV1({ input, ...saved }) {
  return {
    ...saved,
    version: 2,
    tick: Math.round(saved.elapsed / 0.05),
    inputMask: inputMask(input),
    engineVersion: 1,
    balanceHash: "legacy-v1",
    randomState: saved.randomState | 0,
  };
}

function hasNumbers(value, fields) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    fields.every(field => Number.isFinite(value[field]));
}

function hasEnemyState(enemy, elapsed) {
  if (typeof enemy.enemyType !== "string" || !enemy.enemyType || typeof enemy.aggro !== "boolean" ||
      !hasNumbers(enemy, ["hp", "maxHp", "speed", "scoreValue", "knockbackUntil"])) return false;
  if (enemy.knockbackUntil > elapsed && !hasNumbers(enemy, ["knockbackX", "knockbackY"])) return false;

  // moveEnemies would otherwise draw a new roam angle or fire a shot early.
  // The fields belonging to the other behavior are null on newly spawned enemies.
  return enemy.enemyType === "shooter"
    ? hasNumbers(enemy, ["nextShotAt", "preferredAngle"])
    : hasNumbers(enemy, ["roamAngle", "baseAggroRadius"]);
}

const entityChecks = {
  enemies: hasEnemyState,
  enemyProjectiles: shot => hasNumbers(shot, ["vx", "vy", "expiresAt", "sourceEnemyId"]),
  cellProjectiles: shot => typeof shot.homing === "boolean" && typeof shot.returning === "boolean" &&
    (shot.targetId === null || Number.isSafeInteger(shot.targetId)) && Number.isSafeInteger(shot.chainCount),
  coins: coin => Number.isFinite(coin.value),
  items: item => typeof item.kind === "string",
};

// Only v1 may rely on restoreState's legacy defaults. Reject incomplete v2
// before the server can replace the original with a new recovery checkpoint.
function validateV2State(state) {
  if (!Number.isFinite(state.score) || !Number.isSafeInteger(state.kills) || state.kills < 0 ||
      !Number.isSafeInteger(state.nextItemKillThreshold) || state.nextItemKillThreshold < 1 ||
      !Number.isSafeInteger(state.attackUpgradeCount) || state.attackUpgradeCount < 0 ||
      typeof state.finished !== "boolean") {
    throw new Error("Invalid event checkpoint score, counters or finished flag");
  }
  if (!hasNumbers(state.player, ["x", "y", "hp", "maxHp", "attack", "speed", "invincibleUntil"]) ||
      !hasNumbers(state.cells, ["activeCount", "radius", "rotationSpeed", "angle"])) {
    throw new Error("Invalid event checkpoint player or cells");
  }
  if (state.pendingChoice !== null && (!Array.isArray(state.pendingChoice) ||
      !state.pendingChoice.length || !state.pendingChoice.every(choice => typeof choice === "string"))) {
    throw new Error("Invalid event checkpoint pending choice");
  }
  for (const [key, check] of Object.entries(entityChecks)) {
    if (!Array.isArray(state[key]) || !state[key].every(entity =>
      hasNumbers(entity, ["id", "x", "y"]) && check(entity, state.elapsed))) {
      throw new Error(`Invalid event checkpoint ${key}`);
    }
  }
}

export function readCheckpoint(saved, currentHash, target = ENGINE_VERSION, tickHz = TICK_HZ) {
  if (![1, 2, 3].includes(saved.version)) throw new Error(`Unsupported event checkpoint version: ${saved.version}`);
  if (!Number.isFinite(saved.randomState) || !Number.isFinite(saved.spawnAccumulator) || saved.spawnAccumulator < 0 ||
      !Number.isSafeInteger(saved.nextEnemyId) || saved.nextEnemyId < 1 ||
      !Number.isSafeInteger(saved.nextEntityId) || saved.nextEntityId < 1 ||
      !Number.isFinite(saved.elapsed) || saved.elapsed < 0) {
    throw new Error("Invalid event checkpoint counters or random state");
  }
  if (saved.version >= 2) validateV2State(saved);
  if (saved.version === 3) {
    if (saved.elapsed !== saved.tick / tickHz || (saved.nextShooterSpawnTick !== null &&
        (!Number.isSafeInteger(saved.nextShooterSpawnTick) || saved.nextShooterSpawnTick < 0))) {
      throw new Error("Invalid event checkpoint clock or shooter schedule");
    }
  }
  const state = saved.version === 1 ? migrateV1(saved) : saved;
  if (!Number.isSafeInteger(state.tick) || state.tick < 0 ||
      !Number.isInteger(state.inputMask) || state.inputMask < 0 || state.inputMask > 15 ||
      state.randomState !== (state.randomState | 0)) {
    throw new Error("Invalid event checkpoint tick, input or random state");
  }
  if (state.engineVersion !== (saved.version === 3 ? 2 : 1)) {
    throw new Error("Incompatible event checkpoint engine and format");
  }
  return { state, transition: checkCompatibility(state, currentHash, target) };
}
