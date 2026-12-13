// Frozen reader from master 00c5e82. Keep independent of the new checkpoint codec.
const CHECKPOINT_VERSION = 1;

export class PreviousReader {
  constructor(seed, state) {
    this.input = { up: false, down: false, left: false, right: false };
    this.restore(state);
  }

  setInput(input) {
    for (const key of Object.keys(this.input)) this.input[key] = input?.[key] === true;
  }

  restore(state) {
    if (state.version !== CHECKPOINT_VERSION) throw new Error(`Unsupported event checkpoint version: ${state.version}`);
    if (!Number.isFinite(state.randomState) || !Number.isFinite(state.spawnAccumulator) || state.spawnAccumulator < 0 ||
        !Number.isSafeInteger(state.nextEnemyId) || state.nextEnemyId < 1 ||
        !Number.isSafeInteger(state.nextEntityId) || state.nextEntityId < 1) {
      throw new Error("Invalid event checkpoint counters or random state");
    }
    this.elapsed = Number(state.elapsed) || 0;
    this.score = Number(state.score) || 0;
    this.killCount = Number(state.kills) || 0;
    this.player = { ...this.player, ...(state.player || {}) };
    this.cells = { ...this.cells, ...(state.cells || {}) };
    this.setInput(state.input);
    this.enemies = Array.isArray(state.enemies)
      ? state.enemies.map((enemy) => ({ ...enemy, enemyType: enemy.enemyType || enemy.type }))
      : [];
    this.enemyProjectiles = Array.isArray(state.enemyProjectiles) ? state.enemyProjectiles.map((projectile) => ({ ...projectile })) : [];
    this.cellProjectiles = Array.isArray(state.cellProjectiles) ? state.cellProjectiles.map((projectile) => ({ ...projectile })) : [];
    this.coins = Array.isArray(state.coins) ? state.coins.map((coin) => ({ ...coin })) : [];
    this.items = Array.isArray(state.items) ? state.items.map((item) => ({ ...item })) : [];
    this.nextEnemyId = state.nextEnemyId;
    this.nextEntityId = state.nextEntityId;
    this.spawnAccumulator = state.spawnAccumulator;
    this.finished = Boolean(state.finished);
    this.pendingChoice = Array.isArray(state.pendingChoice) ? [...state.pendingChoice] : null;
    this.attackUpgradeCount = Number(state.attackUpgradeCount) || 0;
    this.nextItemKillThreshold = Number(state.nextItemKillThreshold) || this.nextItemKillThreshold;
  }
}
