import { BALANCE } from "./balance.js";

export function equivalentAttackUpgrades(attackCount, cellCount, baseCellCount, balance = BALANCE) {
  baseCellCount ??= balance.CELL_BASE_COUNT;
  return attackCount + Math.max(0, cellCount - baseCellCount) * balance.difficulty.cellAttackEquivalence;
}

export function maxEquivalentAttackUpgrades(attackMax, cellMax, baseCellCount, balance = BALANCE) {
  return Math.max(1, equivalentAttackUpgrades(attackMax ?? balance.ATTACK_UPGRADE_MAX, cellMax ?? balance.CELL_MAX_COUNT, baseCellCount, balance));
}

export function phaseAt(elapsedSeconds, balance = BALANCE) {
  if (elapsedSeconds >= balance.PHASE3_START_SEC) return 3;
  if (elapsedSeconds >= balance.PHASE2_START_SEC) return 2;
  return 1;
}

export function maxActiveEnemiesAt(elapsedSeconds, balance = BALANCE) {
  const phase = phaseAt(elapsedSeconds, balance);
  const base = phase === 3 ? balance.PHASE_ENEMY_CAP_P3 : phase === 2 ? balance.PHASE_ENEMY_CAP_P2 : balance.PHASE_ENEMY_CAP_P1;
  if (elapsedSeconds < balance.ENDLESS_START_SEC) return base;
  const bonus = Math.floor((elapsedSeconds - balance.ENDLESS_START_SEC) / Math.max(1, balance.ENDLESS_CAP_STEP_SEC)) * balance.ENDLESS_CAP_STEP;
  return Math.min(balance.ENDLESS_CAP_MAX, base + bonus);
}

export function pickTier(random, kills, balance = BALANCE) {
  const { difficulty } = balance;
  const progress = Math.min(1, Math.max(0, kills / difficulty.tierProgressKills));
  const weak = 1 - difficulty.weakTierDrop * progress;
  const mid = difficulty.midTierEnd * progress;
  const strong = difficulty.strongTierEnd * progress;
  let roll = random() * (weak + mid + strong);
  if (roll < weak) return "weak";
  roll -= weak;
  return roll < mid ? "mid" : "strong";
}

/**
 * Pure difficulty values used by both Phaser and the authoritative server.
 * `strength` is the existing 0..1 scene calculation, kept as an argument so
 * this module stays independent from Phaser state.
 */
export function difficultyProfileAt(elapsedSeconds, strength = 0, balance = BALANCE) {
  const { difficulty } = balance;
  const elapsed = Math.max(0, Number(elapsedSeconds) || 0);
  const phase = phaseAt(elapsed, balance);
  const horizon = Math.max(1, balance.ENDLESS_START_SEC);
  const timeProgress = Math.min(elapsed, horizon) / horizon;
  const endlessMinutes = Math.max(0, elapsed - balance.ENDLESS_START_SEC) / 60;
  const pressure = Math.min(1, Math.max(0, timeProgress * difficulty.timePressureWeight + Math.max(0, Math.min(1, strength)) * difficulty.strengthPressureWeight + Math.min(difficulty.endlessPressureCap, endlessMinutes * difficulty.endlessPressurePerMinute)));
  const maxDelay = balance.PHASE_SPAWN_DELAY_MAX[phase] ?? balance.PHASE_SPAWN_DELAY_MAX[1];
  const minDelay = balance.PHASE_SPAWN_DELAY_MIN[phase] ?? balance.PHASE_SPAWN_DELAY_MIN[1];
  return {
    phase,
    pressure,
    spawnDelaySeconds: (maxDelay - (maxDelay - minDelay) * pressure) / 1000,
    maxActiveEnemies: maxActiveEnemiesAt(elapsed, balance),
  };
}
