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
  if (version !== 1 && version !== 2) throw new Error(`Unsupported event checkpoint version: ${version}`);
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
      engineVersion: ENGINE_VERSION,
      balanceHash: sim.balanceHash,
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

export function readCheckpoint(saved, currentHash) {
  if (saved.version !== 1 && saved.version !== 2) throw new Error(`Unsupported event checkpoint version: ${saved.version}`);
  if (!Number.isFinite(saved.randomState) || !Number.isFinite(saved.spawnAccumulator) || saved.spawnAccumulator < 0 ||
      !Number.isSafeInteger(saved.nextEnemyId) || saved.nextEnemyId < 1 ||
      !Number.isSafeInteger(saved.nextEntityId) || saved.nextEntityId < 1 ||
      !Number.isFinite(saved.elapsed) || saved.elapsed < 0) {
    throw new Error("Invalid event checkpoint counters or random state");
  }
  const state = saved.version === 1 ? migrateV1(saved) : saved;
  if (!Number.isSafeInteger(state.tick) || state.tick < 0 ||
      !Number.isInteger(state.inputMask) || state.inputMask < 0 || state.inputMask > 15 ||
      state.randomState !== (state.randomState | 0)) {
    throw new Error("Invalid event checkpoint tick, input or random state");
  }
  return { state, transition: checkCompatibility(state, currentHash) };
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
