import { BALANCE } from "./balance.js";
import { createEntity } from "./combatState.js";
import { pickTier } from "./difficulty.js";
import { separationSums } from "./sim/separation.js";
import { shooterDue, spawnSpeed } from "./sim/spawn.js";

function elapsedOf(state) {
  return Number(state?.elapsed ?? state?.elapsedTime ?? 0);
}

export function createEnemy(state, random, position, difficultyFactor, balance = BALANCE) {
  const { enemies: tuning, shooter } = balance;
  const tier = pickTier(random, state.killCount, balance);
  const names = tuning.typesByTier[tier];
  const picked = names[Math.floor(random() * names.length)];
  const modern = state.engineVersion >= 2;
  const type = modern && shooterDue(state, balance) ? "shooter" : picked;
  const config = balance.ENEMY_TYPES[type] || {};
  const progress = Math.min(1, elapsedOf(state) / balance.CLEAR_TIME_SEC);
  const regular = balance.modes.regular;
  const endless = Math.max(0, elapsedOf(state) - balance.ENDLESS_START_SEC);
  const bonus = modern ? Math.floor(endless / (60 * regular.enemyHpBonusMinutes)) * regular.enemyHpBonus : 0;
  const hp = Math.max(tuning.minHp, Math.round((config.baseHp ?? balance.ENEMY_BASE_HP)
    + balance.ENEMY_HP_PER_DIFFICULTY * (tuning.hpScaleStart + progress * tuning.hpScaleIncrease) * (difficultyFactor - 1) + bonus));
  const speedMultiplier = config.speedMultiplier ?? 1;
  const isShooter = type === "shooter";
  return createEntity(state, "enemy", {
    enemyType: type,
    x: position.x,
    y: position.y,
    hp,
    maxHp: hp,
    scoreValue: config.score ?? tuning.fallbackScore,
    speed: modern ? spawnSpeed(random, balance, speedMultiplier, enemySpeedFactorAt(state.elapsed, balance))
      : (balance.ENEMY_BASE_SPEED_MIN + random() * (balance.ENEMY_BASE_SPEED_MAX - balance.ENEMY_BASE_SPEED_MIN)) * speedMultiplier,
    behavior: isShooter ? "shooter_behavior" : "monsters_behavior",
    nextShotAt: isShooter ? elapsedOf(state) + shooter.initialShotDelay : null,
    preferredAngle: isShooter ? random() * Math.PI * 2 : null,
    roamAngle: isShooter ? null : random() * Math.PI * 2,
    aggro: false,
    baseAggroRadius: isShooter ? null : tuning.aggroRadius + Math.floor(random() * (tuning.aggroVariance * 2 + 1)) - tuning.aggroVariance,
    ...(state.engineVersion === 3 ? { knockbackUntilTick: 0 } : { knockbackUntil: 0 }),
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
  return true;
}

export function enemySpeedFactorAt(elapsedSeconds, balance = BALANCE) {
  return 1 + (balance.ENEMY_SPEED_FACTOR_MAX - 1) * (1 - Math.exp(-Math.max(0, elapsedSeconds) / balance.ENEMY_SPEED_RAMP_SEC));
}

export function enemyChaseFactorAt(elapsedSeconds, phase, balance = BALANCE) {
  const phaseFactor = balance.PHASE_AGGRO_CHASE_SPEED_MULTIPLIER[phase] ?? 1;
  const endlessMinutes = Math.max(0, elapsedSeconds - balance.ENDLESS_START_SEC) / 60;
  return phaseFactor + (balance.ENDLESS_CHASE_SPEED_MAX - phaseFactor) * Math.min(1, endlessMinutes / balance.enemies.endlessChaseRampMinutes);
}

function normalized(x, y) {
  const length = Math.hypot(x, y) || 1;
  return { x: x / length, y: y / length };
}

function sequentialSeparation(enemy, enemies, radius) {
  let x = 0;
  let y = 0;
  for (const other of enemies) {
    if (other === enemy) continue;
    const dx = enemy.x - other.x;
    const dy = enemy.y - other.y;
    const d2 = dx * dx + dy * dy;
    if (d2 > 0 && d2 < radius * radius) {
      const separation = normalized(dx, dy);
      x += separation.x;
      y += separation.y;
    }
  }
  return { x, y };
}

/** Framework-free counterpart of the regular enemy steering implementation. */
export function moveEnemies(state, dt, phase, random, balance = BALANCE) {
  const { enemies: tuning, shooter, modes: { event } } = balance;
  const enemies = state.enemies;
  const modern = state.engineVersion >= 2;
  const sums = modern ? separationSums(enemies, balance) : null;
  const moves = modern ? [] : null;
  const speedFactor = modern ? 1 : enemySpeedFactorAt(state.elapsed, balance);
  const chaseFactor = enemyChaseFactorAt(state.elapsed, phase, balance);
  const elapsed = elapsedOf(state);
  const nextProjectiles = [];

  for (let index = 0; index < enemies.length; index++) {
    const enemy = enemies[index];
    const pushed = state.engineVersion === 3
      ? state.gameTick <= enemy.knockbackUntilTick
      : elapsed < (enemy.knockbackUntil || 0);
    if (pushed) {
      const dx = (enemy.knockbackX || 0) * tuning.knockbackSpeed * dt;
      const dy = (enemy.knockbackY || 0) * tuning.knockbackSpeed * dt;
      if (modern) moves.push({ dx, dy });
      else {
        enemy.x += dx;
        enemy.y += dy;
      }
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
        const progress = Math.min(1, elapsed / balance.CLEAR_TIME_SEC);
        const endlessBonus = Math.min(shooter.endlessProjectileBonusCap, Math.max(0, elapsed - event.shooterEndlessProjectileStart) / 60 * shooter.endlessProjectileBonusPerMinute);
        const projectileSpeed = shooter.projectileSpeedStart + (shooter.projectileSpeedEnd - shooter.projectileSpeedStart) * progress + endlessBonus;
        nextProjectiles.push(createEntity(state, "enemyProjectile", {
          x: enemy.x, y: enemy.y, vx: toPlayer.x * projectileSpeed, vy: toPlayer.y * projectileSpeed, radius: shooter.projectileRadius, sourceEnemyId: enemy.id, expiresAt: elapsed + shooter.projectileLifetime,
        }));
        const cd = Math.max(shooter.minCooldown, shooter.cooldownStart - (shooter.cooldownStart - shooter.cooldownEnd) * progress - Math.min(shooter.endlessCooldownBonusCap, Math.max(0, elapsed - balance.ENDLESS_START_SEC) / 60 * shooter.endlessCooldownBonusPerMinute));
        enemy.nextShotAt = elapsed + cd;
      }
    } else {
      const aggroRadius = (enemy.baseAggroRadius || tuning.aggroRadius) * (balance.PHASE_AGGRO_RADIUS_MULTIPLIER[phase] ?? 1);
      if (!enemy.aggro && distance <= aggroRadius) enemy.aggro = true;
      if (enemy.aggro) speedScale = chaseFactor;
      else {
        enemy.roamAngle = (enemy.roamAngle ?? random() * Math.PI * 2) + random() * tuning.roamJitter - tuning.roamJitterOffset;
        direction = { x: Math.cos(enemy.roamAngle), y: Math.sin(enemy.roamAngle) };
        speedScale = tuning.roamSpeedMultiplier;
      }
    }

    const regular = balance.modes.regular;
    const sum = sums ? sums[index] : sequentialSeparation(enemy, enemies, tuning.separationRadius);
    if (sum.x || sum.y) {
      const separation = normalized(sum.x, sum.y);
      direction = normalized(direction.x + separation.x * tuning.separationWeight, direction.y + separation.y * tuning.separationWeight);
    }
    if (sum.shooterX || sum.shooterY) {
      const separation = normalized(sum.shooterX, sum.shooterY);
      direction = normalized(direction.x + separation.x * regular.shooterSeparationWeight,
        direction.y + separation.y * regular.shooterSeparationWeight);
    }
    const dx = direction.x * enemy.speed * speedFactor * speedScale * dt;
    const dy = direction.y * enemy.speed * speedFactor * speedScale * dt;
    if (modern) moves.push({ dx, dy });
    else {
      enemy.x += dx;
      enemy.y += dy;
    }
  }
  if (modern) {
    for (let i = 0; i < enemies.length; i++) {
      enemies[i].x += moves[i].dx;
      enemies[i].y += moves[i].dy;
    }
  }
  state.enemyProjectiles.push(...nextProjectiles);
}
