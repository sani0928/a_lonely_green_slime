import { TICK_HZ } from "../balance.js";
import { ENGINE_VERSION, checkCompatibility } from "./compat.js";

export function inputMask(input) {
  return (input?.up === true ? 1 : 0) | (input?.down === true ? 2 : 0)
    | (input?.left === true ? 4 : 0) | (input?.right === true ? 8 : 0);
}

export function decodeInput(mask) {
  return { up: !!(mask & 1), down: !!(mask & 2), left: !!(mask & 4), right: !!(mask & 8) };
}

// The server stringifies this projection synchronously before handing bytes to gzip.
export function checkpoint(sim, version) {
  if (![1, 2, 3, 4].includes(version)) throw new Error(`Unsupported event checkpoint version: ${version}`);
  if (Math.max(1, version - 1) !== sim.engineVersion) throw new Error("Cannot discard or invent checkpoint fields");
  return {
    version,
    elapsed: sim.elapsed,
    score: sim.score,
    kills: sim.killCount,
    player: sim.player,
    cells: sim.cells,
    ...(version === 1 ? { input: sim.input } : {
      tick: sim.stepTick,
      inputMask: inputMask(sim.input),
      engineVersion: sim.engineVersion,
      balanceHash: sim.balanceHash,
      ...(version >= 3 ? { nextShooterSpawnTick: sim.nextShooterSpawnTick } : {}),
    }),
    enemies: sim.enemies,
    enemyProjectiles: sim.enemyProjectiles,
    cellProjectiles: sim.cellProjectiles,
    coins: sim.coins,
    items: sim.items,
    nextEnemyId: sim.nextEnemyId,
    nextEntityId: sim.nextEntityId,
    nextItemKillThreshold: sim.nextItemKillThreshold,
    spawnAccumulator: sim.spawnAccumulator,
    finished: sim.finished,
    pendingChoice: sim.pendingChoice,
    attackUpgradeCount: sim.attackUpgradeCount,
    randomState: sim.random.getState(),
  };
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

function hasEnemyState(enemy, state) {
  if (typeof enemy.enemyType !== "string" || !enemy.enemyType || typeof enemy.aggro !== "boolean" ||
      !hasNumbers(enemy, ["hp", "maxHp", "speed", "scoreValue"])) return false;
  if (state.version === 4) {
    if (!Number.isSafeInteger(enemy.knockbackUntilTick) || enemy.knockbackUntilTick < 0) return false;
  } else if (!Number.isFinite(enemy.knockbackUntil)) return false;
  const pushed = state.version === 4 ? enemy.knockbackUntilTick > state.tick : enemy.knockbackUntil > state.elapsed;
  if (pushed && !hasNumbers(enemy, ["knockbackX", "knockbackY"])) return false;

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
  coins: (coin, state) => Number.isFinite(coin.value) && (state.version < 4 ||
    (Number.isSafeInteger(coin.spawnTick) && coin.spawnTick >= 0 && coin.spawnTick <= state.tick)),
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
      hasNumbers(entity, ["id", "x", "y"]) && check(entity, state))) {
      throw new Error(`Invalid event checkpoint ${key}`);
    }
  }
}

export function readCheckpoint(saved, currentHash, target = ENGINE_VERSION, tickHz = TICK_HZ) {
  if (![1, 2, 3, 4].includes(saved.version)) throw new Error(`Unsupported event checkpoint version: ${saved.version}`);
  if (!Number.isFinite(saved.randomState) || !Number.isFinite(saved.spawnAccumulator) || saved.spawnAccumulator < 0 ||
      !Number.isSafeInteger(saved.nextEnemyId) || saved.nextEnemyId < 1 ||
      !Number.isSafeInteger(saved.nextEntityId) || saved.nextEntityId < 1 ||
      !Number.isFinite(saved.elapsed) || saved.elapsed < 0) {
    throw new Error("Invalid event checkpoint counters or random state");
  }
  if (saved.version >= 2) validateV2State(saved);
  if (saved.version >= 3) {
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
  if (state.engineVersion !== Math.max(1, saved.version - 1)) {
    throw new Error("Incompatible event checkpoint engine and format");
  }
  return { state, transition: checkCompatibility(state, currentHash, target) };
}

export function restoreState(sim, state) {
  sim.elapsed = Number(state.elapsed) || 0;
  sim.score = Number(state.score) || 0;
  sim.killCount = Number(state.kills) || 0;
  sim.player = { ...sim.player, ...(state.player || {}) };
  sim.cells = { ...sim.cells, ...(state.cells || {}) };
  sim.input = decodeInput(state.inputMask);
  sim.enemies = Array.isArray(state.enemies)
    ? state.enemies.map((enemy) => ({ ...enemy, enemyType: enemy.enemyType || enemy.type }))
    : [];
  sim.enemyProjectiles = Array.isArray(state.enemyProjectiles) ? state.enemyProjectiles.map((projectile) => ({ ...projectile })) : [];
  sim.cellProjectiles = Array.isArray(state.cellProjectiles) ? state.cellProjectiles.map((projectile) => ({ ...projectile })) : [];
  sim.coins = Array.isArray(state.coins) ? state.coins.map((coin) => ({ ...coin })) : [];
  sim.items = Array.isArray(state.items) ? state.items.map((item) => ({ ...item })) : [];
  sim.nextEnemyId = state.nextEnemyId;
  sim.nextEntityId = state.nextEntityId;
  sim.spawnAccumulator = state.spawnAccumulator;
  sim.finished = Boolean(state.finished);
  sim.pendingChoice = Array.isArray(state.pendingChoice) ? [...state.pendingChoice] : null;
  sim.attackUpgradeCount = Number(state.attackUpgradeCount) || 0;
  sim.nextItemKillThreshold = Number(state.nextItemKillThreshold) || sim.nextItemKillThreshold;
}
