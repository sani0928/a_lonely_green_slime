import {
  PLAYER_SPEED_CAP,
  PLAYER_SPEED_RAMP_SEC,
  ENEMY_SPEED_FACTOR_MAX,
  ENEMY_SPEED_RAMP_SEC,
  ENEMY_DIFFICULTY_TIME_SCALE,
  ATTACK_UPGRADE_MAX,
  CELL_MAX_COUNT,
  CLEAR_TIME_SEC,
  ENDLESS_START_SEC,
  DIFFICULTY_HORIZON_SEC,
  PHASE2_START_SEC,
  PHASE3_START_SEC,
} from "../config/constants.js";
import { BALANCE } from "../core/balance.js";
import { randomFrom } from "../core/random.js";
import {
  difficultyProfileAt, equivalentAttackUpgrades, maxEquivalentAttackUpgrades, maxActiveEnemiesAt, phaseAt, pickTier,
} from "../core/difficulty.js";

const { difficulty, modes: { regular } } = BALANCE;

export function getCurrentPhase(scene) {
  return phaseAt(scene?.elapsedTime ?? 0);
}

export function getPhaseProgress(scene) {
  const t = Math.max(0, scene?.elapsedTime ?? 0);
  const phase = getCurrentPhase(scene);
  if (phase === 1) {
    return Phaser.Math.Clamp(t / PHASE2_START_SEC, 0, 1);
  }
  if (phase === 2) {
    return Phaser.Math.Clamp(
      (t - PHASE2_START_SEC) / (PHASE3_START_SEC - PHASE2_START_SEC),
      0,
      1
    );
  }
  const phase3Duration = Math.max(1, (CLEAR_TIME_SEC) - PHASE3_START_SEC);
  return Phaser.Math.Clamp((t - PHASE3_START_SEC) / phase3Duration, 0, 1);
}

export function getMaxActiveEnemies(scene) {
  return maxActiveEnemiesAt(Math.max(0, scene?.elapsedTime ?? 0));
}

// Player strength in 0..1.
// Assumption: +1 cell ~= +2 attack upgrades.
export function getPlayerStrength(scene) {
  const attackCount = scene.attackUpgradeCount ?? 0;
  const attackMax = scene.attackUpgradeMax ?? ATTACK_UPGRADE_MAX;

  const baseCellCount = scene.cellBaseCount ?? regular.fallbackStrengthBaseCells;
  const cellCount = scene.cellActiveCount ?? baseCellCount;
  const cellMax = scene.cellMaxCount ?? CELL_MAX_COUNT;

  const equivalentCurrent = equivalentAttackUpgrades(attackCount, cellCount, baseCellCount);
  const equivalentMax = maxEquivalentAttackUpgrades(attackMax, cellMax, baseCellCount);

  return Phaser.Math.Clamp(equivalentCurrent / equivalentMax, 0, 1);
}

// Spawn pressure in 0..1 based on time(80%) + player strength(20%).
export function getSpawnPressure(scene) {
  const elapsed = Math.max(0, scene?.elapsedTime ?? 0);
  const horizon = Math.max(1, DIFFICULTY_HORIZON_SEC);
  const timeProgress = Phaser.Math.Clamp(Math.min(elapsed, horizon) / horizon, 0, 1);
  const strength = getPlayerStrength(scene);
  const basePressure = timeProgress * difficulty.timePressureWeight + strength * difficulty.strengthPressureWeight;
  if (elapsed < ENDLESS_START_SEC) {
    return Phaser.Math.Clamp(basePressure, 0, 1);
  }
  const endlessMinutes = (elapsed - ENDLESS_START_SEC) / 60;
  const endlessBonus = Math.min(difficulty.endlessPressureCap, endlessMinutes * difficulty.endlessPressurePerMinute);
  return Phaser.Math.Clamp(basePressure + endlessBonus, 0, 1);
}

export function updateDifficultyScaling(scene) {
  const t = scene.elapsedTime;

  scene.enemyDifficultyFactor =
    1 + t / ENEMY_DIFFICULTY_TIME_SCALE;

  const speedRamp = ENEMY_SPEED_RAMP_SEC;
  const speedMax = ENEMY_SPEED_FACTOR_MAX;
  scene.enemySpeedFactor =
    1 + (speedMax - 1) * (1 - Math.exp(-t / speedRamp));

  const base = scene.basePlayerSpeed ?? regular.fallbackPlayerSpeed;
  const cap = PLAYER_SPEED_CAP;
  const ramp = PLAYER_SPEED_RAMP_SEC;
  scene.playerSpeed = base + (cap - base) * (1 - Math.exp(-t / ramp));

  const profile = difficultyProfileAt(t, getPlayerStrength(scene));
  scene.spawnEvent.delay = profile.spawnDelaySeconds * 1000;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

export function getDifficultyProgress(scene) {
  const k = scene.killCount || 0;
  const killComponent = k / difficulty.tierProgressKills;
  return Phaser.Math.Clamp(killComponent, 0, 1);
}

export function getTierWeights(progress) {
  const weak = lerp(1, difficulty.weakTierEnd, progress);
  const mid = lerp(0, difficulty.midTierEnd, progress);
  const strong = lerp(0, difficulty.strongTierEnd, progress);
  return { weak, mid, strong };
}

export function pickEnemyTier(scene) {
  return pickTier(randomFrom(scene), scene?.killCount ?? 0);
}
