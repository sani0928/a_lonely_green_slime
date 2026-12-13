import { difficultyProfileAt, equivalentAttackUpgrades, maxEquivalentAttackUpgrades, phaseAt } from "../difficulty.js";
import { moveWithinBounds } from "../movement.js";
import { applyEnemyDamage, createEnemy, moveEnemies } from "../enemyRules.js";
import { damagePlayer, distanceSquared, overlaps } from "../collisionRules.js";
import { spawnPosition } from "./spawn.js";
import { advanceCellAngle, cellPosition, nearestTarget } from "../cellRules.js";

/** S3 keeps floating-point accumulation until the S4a write switch. */
export class SimulationRules {
  advance(dt) {
    const { modes: { event }, EXTRA_ENEMIES_CAP, PHASE_SPAWN_AMOUNT_BONUS } = this.balance;
    const previous = this.elapsed;
    const modern = this.engineVersion === 2;
    const step = modern ? 1 / this.balance.TICK_HZ : Math.min(Math.max(0, Number(dt) || 0), event.maxTickSeconds);
    this.elapsed = modern ? this.gameTick / this.balance.TICK_HZ : this.elapsed + step;
    this.movePlayer(step);
    if (modern) {
      const limit = this.balance.ENEMY_CULL_DISTANCE ** 2;
      this.enemies = this.enemies.filter(enemy => distanceSquared(enemy, this.player) <= limit);
    }
    advanceCellAngle(this.cells, step);
    this.spawnAccumulator += step;
    const profile = difficultyProfileAt(this.elapsed, this.playerStrength(), this.balance);
    if (profile.phase !== phaseAt(previous, this.balance)) this.emit("phaseChanged", { phase: profile.phase });
    const spawnDelay = profile.spawnDelaySeconds;
    const cap = profile.maxActiveEnemies;
    while (this.spawnAccumulator >= spawnDelay && this.enemies.length < cap) {
      this.spawnAccumulator -= spawnDelay;
      const amount = 1 + Math.round(EXTRA_ENEMIES_CAP * profile.pressure) + PHASE_SPAWN_AMOUNT_BONUS[profile.phase];
      for (let count = 0; count < amount && this.enemies.length < cap; count += 1) this.spawnEnemy();
    }
    this.moveAndResolveEnemies(step);
    this.updateRewards(step);
    if (previous < this.balance.CLEAR_TIME_SEC && this.elapsed >= this.balance.CLEAR_TIME_SEC) this.emit("clearReached");
  }

  playerStrength() {
    const { CELL_BASE_COUNT, ATTACK_UPGRADE_MAX, CELL_MAX_COUNT } = this.balance;
    const current = equivalentAttackUpgrades(this.attackUpgradeCount || 0, this.cells.activeCount, CELL_BASE_COUNT, this.balance);
    return Math.min(1, current / maxEquivalentAttackUpgrades(ATTACK_UPGRADE_MAX, CELL_MAX_COUNT, CELL_BASE_COUNT, this.balance));
  }

  movePlayer(dt) {
    const next = moveWithinBounds(
      this.player,
      this.input,
      this.elapsed,
      dt,
      { width: this.balance.WORLD_WIDTH, height: this.balance.WORLD_HEIGHT },
      this.player.speed,
      this.balance
    );
    this.player.x = next.x;
    this.player.y = next.y;
  }

  spawnEnemy() {
    const position = this.engineVersion === 2 ? spawnPosition(this) : this.legacySpawnPosition();
    const enemy = createEnemy(this, this.random, position, 1 + this.elapsed / this.balance.ENEMY_DIFFICULTY_TIME_SCALE, this.balance);
    enemy.id = this.nextEnemyId++;
    this.enemies.push(enemy);
  }

  legacySpawnPosition() {
    const { WORLD_WIDTH, WORLD_HEIGHT, modes: { event } } = this.balance;
    const angle = this.random() * Math.PI * 2;
    const distance = event.spawnDistance + this.random() * event.spawnDistanceRange;
    const x = Math.min(WORLD_WIDTH, Math.max(0, this.player.x + Math.cos(angle) * distance));
    const y = Math.min(WORLD_HEIGHT, Math.max(0, this.player.y + Math.sin(angle) * distance));
    return { x, y };
  }

  moveAndResolveEnemies(dt) {
    const { damage, modes: { event } } = this.balance;
    const profile = difficultyProfileAt(this.elapsed, this.playerStrength(), this.balance);
    moveEnemies(this, dt, profile.phase, this.random, this.balance);
    this.enemyProjectiles = (this.enemyProjectiles || []).filter((projectile) => {
      projectile.x += projectile.vx * dt;
      projectile.y += projectile.vy * dt;
      if (this.elapsed >= projectile.expiresAt) return false;
      if (overlaps(projectile, this.player, event.projectileHitRadius)) {
        if (damagePlayer(this, damage.projectile, this.elapsed, this.balance)) {
          this.emit("playerHit", { source: "projectile", isShooter: true });
        }
        return false;
      }
      if (this.engineVersion === 2) {
        const hit = this.enemies.find(enemy => enemy.id !== projectile.sourceEnemyId &&
          overlaps(projectile, enemy, event.projectileHitRadius));
        if (hit) {
          if (this.elapsed >= hit.knockbackUntil) {
            const speed = Math.hypot(projectile.vx, projectile.vy) || 1;
            hit.knockbackX = projectile.vx / speed;
            hit.knockbackY = projectile.vy / speed;
            hit.knockbackUntil = this.elapsed + this.balance.enemies.knockbackSeconds;
          }
          return false;
        }
      }
      return true;
    });
    this.enemies = this.enemies.filter((enemy) => {
      if (overlaps(enemy, this.player, event.enemyHitRadius) && damagePlayer(this, damage.contact, this.elapsed, this.balance)) {
        this.emit("playerHit", { source: "contact", isShooter: enemy.enemyType === "shooter" });
      }
      return enemy.hp > 0;
    });
    this.updateCellProjectiles(dt);
  }

  updateCellProjectiles(dt) {
    const { cells, damage, modes: { event } } = this.balance;
    const activeIds = new Set(this.enemies.map((enemy) => enemy.id));
    for (let index = 0; index < this.cells.activeCount; index += 1) {
      let projectile = this.cellProjectiles[index];
      const orbit = cellPosition(this.player, this.cells, index);
      if (!projectile) {
        projectile = { id: index + 1, x: orbit.x, y: orbit.y, homing: false, returning: false, targetId: null, chainCount: 0 };
        this.cellProjectiles[index] = projectile;
      }
      const target = projectile.targetId ? this.enemies.find((enemy) => enemy.id === projectile.targetId) : null;
      if (projectile.homing && (!target || !activeIds.has(projectile.targetId))) {
        projectile.homing = false;
        projectile.returning = true;
        projectile.targetId = null;
      }
      if (projectile.returning) {
        const dx = orbit.x - projectile.x;
        const dy = orbit.y - projectile.y;
        const distance = Math.hypot(dx, dy);
        if (distance <= cells.returnSnapDistance) {
          projectile.x = orbit.x;
          projectile.y = orbit.y;
          projectile.returning = false;
        } else {
          const speed = Math.min(Math.max(cells.returnSpeed, this.player.speed * cells.returnPlayerSpeedMultiplier), distance * cells.returnDistanceMultiplier);
          projectile.x += (dx / distance) * speed * dt;
          projectile.y += (dy / distance) * speed * dt;
        }
        continue;
      }
      if (projectile.homing && target) {
        const dx = target.x - projectile.x;
        const dy = target.y - projectile.y;
        const distance = Math.hypot(dx, dy) || 1;
        projectile.x += (dx / distance) * cells.homingSpeed * dt;
        projectile.y += (dy / distance) * cells.homingSpeed * dt;
        if (distance <= event.cellHitRadius) {
          const hitDamage = Math.max(1, Math.round(this.player.attack * (damage.varianceStart + this.random() * damage.varianceRange)));
          if (applyEnemyDamage(this, target, hitDamage)) {
            // The regular mode awards score when this coin is collected, not
            // when the enemy is destroyed.
            this.score -= target.scoreValue;
            this.spawnCoin(target.x, target.y, target.scoreValue);
            this.emit("enemyKilled", { id: target.id });
            this.onEnemyKilled();
            this.enemies = this.enemies.filter((enemy) => enemy.id !== target.id);
          }
          projectile.homing = false;
          projectile.returning = true;
          projectile.targetId = null;
        }
        continue;
      }
      const nextTarget = nearestTarget(orbit, this.enemies, cells.lockOnRadius);
      if (nextTarget) {
        projectile.x = orbit.x;
        projectile.y = orbit.y;
        projectile.homing = true;
        projectile.targetId = nextTarget.id;
      } else {
        projectile.x = orbit.x;
        projectile.y = orbit.y;
      }
    }
    this.cellProjectiles.length = this.cells.activeCount;
  }

  spawnCoin(x, y, value) {
    this.coins.push({ id: this.nextEntityId++, x, y, value });
  }

  onEnemyKilled() {
    const { fragments, ITEM_SPAWN_MARGIN, WORLD_WIDTH, WORLD_HEIGHT } = this.balance;
    if (this.killCount < this.nextItemKillThreshold) return;
    this.items.push({
      id: this.nextEntityId++, kind: "fragment",
      x: ITEM_SPAWN_MARGIN + this.random() * (WORLD_WIDTH - ITEM_SPAWN_MARGIN * 2),
      y: ITEM_SPAWN_MARGIN + this.random() * (WORLD_HEIGHT - ITEM_SPAWN_MARGIN * 2),
    });
    const add = fragments.killStepBase + Math.floor(this.killCount / fragments.killsPerStepIncrease) * fragments.killStepIncrease;
    this.nextItemKillThreshold = this.killCount + Math.max(fragments.minKillStep, Math.round(add));
  }

  updateRewards(dt) {
    const { magnet, modes: { event } } = this.balance;
    this.coins = this.coins.filter((coin) => {
      const dx = this.player.x - coin.x;
      const dy = this.player.y - coin.y;
      const distance = Math.hypot(dx, dy);
      if (distance > 0 && distance <= magnet.radius) {
        coin.x += (dx / distance) * magnet.pullSpeed * dt;
        coin.y += (dy / distance) * magnet.pullSpeed * dt;
      }
      if (Math.hypot(this.player.x - coin.x, this.player.y - coin.y) <= event.coinPickupRadius) {
        this.score += coin.value;
        this.emit("coinPicked", { value: coin.value });
        return false;
      }
      return true;
    });
    for (const item of this.items) {
      if (this.pendingChoice || Math.hypot(this.player.x - item.x, this.player.y - item.y) > event.fragmentPickupRadius) continue;
      this.pendingChoice = ["cell_count", "attack", "hp"];
      this.emit("choiceOpened", { options: [...this.pendingChoice] });
      item.picked = true;
    }
    this.items = this.items.filter((item) => !item.picked);
  }
}
