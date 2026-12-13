import {
  BALANCE,
  CLEAR_TIME_SEC,
  ENDLESS_CHASE_SPEED_MAX,
  ENDLESS_START_SEC,
  ENEMY_SPEED_FACTOR_MAX,
  ENEMY_SPEED_RAMP_SEC,
  PHASE_AGGRO_CHASE_SPEED_MULTIPLIER,
  PHASE_AGGRO_RADIUS_MULTIPLIER,
  ENEMY_BASE_HP,
  ENEMY_BASE_SPEED_MAX,
  ENEMY_BASE_SPEED_MIN,
  ENEMY_HP_PER_DIFFICULTY,
  ENEMY_TYPES,
} from "./balance.js";
import { createEntity } from "./combatState.js";
import { pickTier } from "./difficulty.js";

const { enemies: tuning, shooter, modes: { event } } = BALANCE;

function elapsedOf(state) {
  return Number(state?.elapsed ?? state?.elapsedTime ?? 0);
}

export function createEnemy(state, random, position, difficultyFactor) {
  const tier = pickTier(random, state.killCount);
  const names = tuning.typesByTier[tier];
  const type = names[Math.floor(random() * names.length)];
  const config = ENEMY_TYPES[type] || {};
  const progress = Math.min(1, elapsedOf(state) / CLEAR_TIME_SEC);
  const hp = Math.max(tuning.minHp, Math.round((config.baseHp ?? ENEMY_BASE_HP) + ENEMY_HP_PER_DIFFICULTY * (tuning.hpScaleStart + progress * tuning.hpScaleIncrease) * (difficultyFactor - 1)));
  const speedMultiplier = config.speedMultiplier ?? 1;
  const isShooter = type === "shooter";
  return createEntity(state, "enemy", {
    enemyType: type,
    x: position.x,
    y: position.y,
    hp,
    maxHp: hp,
    scoreValue: config.score ?? tuning.fallbackScore,
    speed: (ENEMY_BASE_SPEED_MIN + random() * (ENEMY_BASE_SPEED_MAX - ENEMY_BASE_SPEED_MIN)) * speedMultiplier,
    behavior: isShooter ? "shooter_behavior" : "monsters_behavior",
    nextShotAt: isShooter ? elapsedOf(state) + shooter.initialShotDelay : null,
    preferredAngle: isShooter ? random() * Math.PI * 2 : null,
    roamAngle: isShooter ? null : random() * Math.PI * 2,
    aggro: false,
    baseAggroRadius: isShooter ? null : tuning.aggroRadius + Math.floor(random() * (tuning.aggroVariance * 2 + 1)) - tuning.aggroVariance,
    knockbackUntil: 0,
  });
}

export function moveEnemyToward(enemy, player, dt, speedFactor = 1) {
  const dx = player.x - enemy.x;
  const dy = player.y - enemy.y;
  const distance = Math.hypot(dx, dy) || 1;
  enemy.x += (dx / distance) * enemy.speed * speedFactor * dt;
  enemy.y += (dy / distance) * enemy.speed * speedFactor * dt;
  return distance;
}

export function applyEnemyDamage(state, enemy, damage) {
  enemy.hp -= Math.max(1, Math.round(damage));
  if (enemy.hp > 0) return false;
  state.killCount += 1;
  state.score += enemy.scoreValue;
  return true;
}

export function enemySpeedFactorAt(elapsedSeconds) {
  return 1 + (ENEMY_SPEED_FACTOR_MAX - 1) * (1 - Math.exp(-Math.max(0, elapsedSeconds) / ENEMY_SPEED_RAMP_SEC));
}

export function enemyChaseFactorAt(elapsedSeconds, phase) {
  const phaseFactor = PHASE_AGGRO_CHASE_SPEED_MULTIPLIER[phase] ?? 1;
  const endlessMinutes = Math.max(0, elapsedSeconds - ENDLESS_START_SEC) / 60;
  return phaseFactor + (ENDLESS_CHASE_SPEED_MAX - phaseFactor) * Math.min(1, endlessMinutes / tuning.endlessChaseRampMinutes);
}

function normalized(x, y) {
  const length = Math.hypot(x, y) || 1;
  return { x: x / length, y: y / length };
}

/** Framework-free counterpart of the regular enemy steering implementation. */
export function moveEnemies(state, dt, phase, random) {
  const enemies = state.enemies;
  const speedFactor = enemySpeedFactorAt(state.elapsed);
  const chaseFactor = enemyChaseFactorAt(state.elapsed, phase);
  const elapsed = elapsedOf(state);
  const nextProjectiles = [];

  for (const enemy of enemies) {
    if (elapsed < (enemy.knockbackUntil || 0)) {
      enemy.x += (enemy.knockbackX || 0) * tuning.knockbackSpeed * dt;
      enemy.y += (enemy.knockbackY || 0) * tuning.knockbackSpeed * dt;
      continue;
    }

    const toPlayer = normalized(state.player.x - enemy.x, state.player.y - enemy.y);
    const distance = Math.hypot(state.player.x - enemy.x, state.player.y - enemy.y);
    let direction = toPlayer;
    let speedScale = 1;
    if (enemy.enemyType === "shooter") {
      if (distance < shooter.nearDistance * shooter.retreatMultiplier) direction = { x: -toPlayer.x, y: -toPlayer.y };
      else if (distance >= shooter.farDistance * shooter.approachMultiplier) direction = toPlayer;
      else {
        const angle = Math.atan2(enemy.y - state.player.y, enemy.x - state.player.x);
        const difference = (enemy.preferredAngle ?? angle) - angle;
        const tangent = difference > 0 ? 1 : -1;
        direction = normalized(-Math.sin(angle) * tangent * shooter.tangentWeight, Math.cos(angle) * tangent * shooter.tangentWeight);
      }
      if (elapsed >= (enemy.nextShotAt || 0)) {
        const progress = Math.min(1, elapsed / CLEAR_TIME_SEC);
        const endlessBonus = Math.min(shooter.endlessProjectileBonusCap, Math.max(0, elapsed - event.shooterEndlessProjectileStart) / 60 * shooter.endlessProjectileBonusPerMinute);
        const projectileSpeed = shooter.projectileSpeedStart + (shooter.projectileSpeedEnd - shooter.projectileSpeedStart) * progress + endlessBonus;
        nextProjectiles.push(createEntity(state, "enemyProjectile", {
          x: enemy.x, y: enemy.y, vx: toPlayer.x * projectileSpeed, vy: toPlayer.y * projectileSpeed, radius: shooter.projectileRadius, sourceEnemyId: enemy.id, expiresAt: elapsed + shooter.projectileLifetime,
        }));
        const cd = Math.max(shooter.minCooldown, shooter.cooldownStart - (shooter.cooldownStart - shooter.cooldownEnd) * progress - Math.min(shooter.endlessCooldownBonusCap, Math.max(0, elapsed - ENDLESS_START_SEC) / 60 * shooter.endlessCooldownBonusPerMinute));
        enemy.nextShotAt = elapsed + cd;
      }
    } else {
      const aggroRadius = (enemy.baseAggroRadius || tuning.aggroRadius) * (PHASE_AGGRO_RADIUS_MULTIPLIER[phase] ?? 1);
      if (!enemy.aggro && distance <= aggroRadius) enemy.aggro = true;
      if (enemy.aggro) speedScale = chaseFactor;
      else {
        enemy.roamAngle = (enemy.roamAngle ?? random() * Math.PI * 2) + random() * tuning.roamJitter - tuning.roamJitterOffset;
        direction = { x: Math.cos(enemy.roamAngle), y: Math.sin(enemy.roamAngle) };
        speedScale = tuning.roamSpeedMultiplier;
      }
    }

    let separationX = 0;
    let separationY = 0;
    for (const other of enemies) {
      if (other === enemy) continue;
      const dx = enemy.x - other.x;
      const dy = enemy.y - other.y;
      const distanceSquared = dx * dx + dy * dy;
      if (distanceSquared > 0 && distanceSquared < tuning.separationRadius ** 2) {
        const separation = normalized(dx, dy);
        separationX += separation.x;
        separationY += separation.y;
      }
    }
    if (separationX || separationY) {
      const separation = normalized(separationX, separationY);
      direction = normalized(direction.x + separation.x * tuning.separationWeight, direction.y + separation.y * tuning.separationWeight);
    }
    enemy.x += direction.x * enemy.speed * speedFactor * speedScale * dt;
    enemy.y += direction.y * enemy.speed * speedFactor * speedScale * dt;
  }
  state.enemyProjectiles.push(...nextProjectiles);
}
