/**
 * Framework-free event simulation. The browser only renders snapshots; this
 * module is the source of truth for time, movement, spawns, damage, and score.
 */
import { createRunState } from "../src/core/runState.js";
import { createSeededRandom } from "../src/core/random.js";
import { difficultyProfileAt, equivalentAttackUpgrades, maxEquivalentAttackUpgrades } from "../src/core/difficulty.js";
import {
  BALANCE, CLEAR_TIME_SEC, ENEMY_DIFFICULTY_TIME_SCALE, EXTRA_ENEMIES_CAP, INITIAL_ITEM_KILL_THRESHOLD,
  ITEM_SPAWN_MARGIN, PHASE_SPAWN_AMOUNT_BONUS, TICK_HZ, WORLD_HEIGHT, WORLD_WIDTH,
} from "../src/core/balance.js";
import { moveWithinBounds } from "../src/core/movement.js";
import { applyEnemyDamage, createEnemy, moveEnemies } from "../src/core/enemyRules.js";
import { damagePlayer, overlaps } from "../src/core/collisionRules.js";
import { advanceCellAngle, cellPosition, nearestTarget } from "../src/core/cellRules.js";
import { applyUpgradeChoice } from "../src/core/upgradeRules.js";

const { cells, damage, fragments, magnet, modes: { event } } = BALANCE;
const TICK_SECONDS = 1 / TICK_HZ;
const CHECKPOINT_VERSION = 1;

export class EventGameCore {
  constructor(seed, restored = null) {
    this.random = createSeededRandom(seed, restored?.randomState);
    this.seed = seed;
    const runState = createRunState();
    this.elapsed = runState.elapsedTime;
    this.score = runState.score;
    this.killCount = runState.killCount;
    this.player = { ...runState.player };
    this.cells = { ...runState.cells };
    this.input = { up: false, down: false, left: false, right: false };
    this.enemies = [];
    this.enemyProjectiles = [];
    this.cellProjectiles = [];
    this.coins = [];
    this.items = [];
    this.nextItemKillThreshold = INITIAL_ITEM_KILL_THRESHOLD;
    this.nextEnemyId = 1;
    this.nextEntityId = 1;
    this.spawnAccumulator = 0;
    this.finished = false;
    this.pendingChoice = null;
    this.attackUpgradeCount = 0;
    if (restored) this.restore(restored);
  }

  setInput(input) {
    for (const key of Object.keys(this.input)) this.input[key] = input?.[key] === true;
  }

  choose(choice) {
    if (!this.pendingChoice || !this.pendingChoice.includes(choice)) return false;
    const applied = applyUpgradeChoice(this, choice);
    if (applied) this.pendingChoice = null;
    return applied;
  }

  tick(dt = TICK_SECONDS) {
    if (this.finished) return;
    const step = Math.min(Math.max(0, Number(dt) || 0), event.maxTickSeconds);
    this.elapsed += step;
    this.movePlayer(step);
    advanceCellAngle(this.cells, step);
    this.spawnAccumulator += step;
    const profile = difficultyProfileAt(this.elapsed, this.playerStrength());
    const spawnDelay = profile.spawnDelaySeconds;
    const cap = profile.maxActiveEnemies;
    while (this.spawnAccumulator >= spawnDelay && this.enemies.length < cap) {
      this.spawnAccumulator -= spawnDelay;
      const amount = 1 + Math.round(EXTRA_ENEMIES_CAP * profile.pressure) + PHASE_SPAWN_AMOUNT_BONUS[profile.phase];
      for (let count = 0; count < amount && this.enemies.length < cap; count += 1) this.spawnEnemy();
    }
    this.moveAndResolveEnemies(step);
    this.updateRewards(step);
    if (this.elapsed >= event.maxSeconds || this.player.hp <= 0) this.finished = true;
  }

  playerStrength() {
    const current = equivalentAttackUpgrades(this.attackUpgradeCount || 0, this.cells.activeCount);
    return Math.min(1, current / maxEquivalentAttackUpgrades());
  }

  movePlayer(dt) {
    const next = moveWithinBounds(
      this.player,
      this.input,
      this.elapsed,
      dt,
      { width: WORLD_WIDTH, height: WORLD_HEIGHT },
      this.player.speed
    );
    this.player.x = next.x;
    this.player.y = next.y;
  }

  spawnEnemy() {
    const angle = this.random() * Math.PI * 2;
    const distance = event.spawnDistance + this.random() * event.spawnDistanceRange;
    const x = Math.min(WORLD_WIDTH, Math.max(0, this.player.x + Math.cos(angle) * distance));
    const y = Math.min(WORLD_HEIGHT, Math.max(0, this.player.y + Math.sin(angle) * distance));
    const enemy = createEnemy(this, this.random, { x, y }, 1 + this.elapsed / ENEMY_DIFFICULTY_TIME_SCALE);
    enemy.id = this.nextEnemyId++;
    this.enemies.push(enemy);
  }

  moveAndResolveEnemies(dt) {
    const profile = difficultyProfileAt(this.elapsed, this.playerStrength());
    moveEnemies(this, dt, profile.phase, this.random);
    this.enemyProjectiles = (this.enemyProjectiles || []).filter((projectile) => {
      projectile.x += projectile.vx * dt;
      projectile.y += projectile.vy * dt;
      if (this.elapsed >= projectile.expiresAt) return false;
      if (overlaps(projectile, this.player, event.projectileHitRadius)) {
        damagePlayer(this, damage.projectile, this.elapsed);
        return false;
      }
      return true;
    });
    this.enemies = this.enemies.filter((enemy) => {
      if (overlaps(enemy, this.player, event.enemyHitRadius)) damagePlayer(this, damage.contact, this.elapsed);
      return enemy.hp > 0;
    });
    this.updateCellProjectiles(dt);
  }

  updateCellProjectiles(dt) {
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
        return false;
      }
      return true;
    });
    for (const item of this.items) {
      if (this.pendingChoice || Math.hypot(this.player.x - item.x, this.player.y - item.y) > event.fragmentPickupRadius) continue;
      this.pendingChoice = ["cell_count", "attack", "hp"];
      item.picked = true;
    }
    this.items = this.items.filter((item) => !item.picked);
  }

  result() {
    return EventGameCore.resultFromSnapshot(this.snapshot(), this.elapsed);
  }

  static resultFromSnapshot(state, elapsed = state.elapsed) {
    const isClear = elapsed >= CLEAR_TIME_SEC;
    const score = isClear ? Math.round(state.score * BALANCE.clearScoreMultiplier) : state.score;
    return { score, play_seconds: Math.min(event.maxSeconds, state.elapsed), is_clear: isClear, state };
  }

  snapshot() {
    return {
      elapsed: Number(this.elapsed.toFixed(2)), score: this.score, kills: this.killCount, pendingChoice: this.pendingChoice, attackUpgradeCount: this.attackUpgradeCount, nextItemKillThreshold: this.nextItemKillThreshold,
      player: { ...this.player }, cells: { ...this.cells }, enemies: this.enemies.slice(0, 120).map(({ id, enemyType, x, y, hp, maxHp, speed, scoreValue }) => ({ id, type: enemyType, enemyType, x: Math.round(x), y: Math.round(y), hp: Math.round(hp), maxHp, speed, scoreValue })),
      cellProjectiles: this.cellProjectiles.map(({ id, x, y, homing, returning, targetId }) => ({ id, x: Math.round(x), y: Math.round(y), homing, returning, targetId })),
      coins: this.coins.slice(0, 180).map(({ id, x, y, value }) => ({ id, x: Math.round(x), y: Math.round(y), value })),
      items: this.items.slice(0, 8).map(({ id, kind, x, y }) => ({ id, kind, x: Math.round(x), y: Math.round(y) })),
      enemyProjectiles: this.enemyProjectiles.slice(0, 80).map(({ id, x, y, vx, vy, expiresAt, sourceEnemyId }) => ({ id, x: Math.round(x), y: Math.round(y), vx, vy, expiresAt, sourceEnemyId })),
      finished: this.finished,
    };
  }

  serializeCheckpoint() {
    return JSON.stringify({
      version: CHECKPOINT_VERSION,
      elapsed: this.elapsed,
      score: this.score,
      kills: this.killCount,
      player: this.player,
      cells: this.cells,
      input: this.input,
      enemies: this.enemies,
      enemyProjectiles: this.enemyProjectiles,
      cellProjectiles: this.cellProjectiles,
      coins: this.coins,
      items: this.items,
      nextEnemyId: this.nextEnemyId,
      nextEntityId: this.nextEntityId,
      nextItemKillThreshold: this.nextItemKillThreshold,
      spawnAccumulator: this.spawnAccumulator,
      finished: this.finished,
      pendingChoice: this.pendingChoice,
      attackUpgradeCount: this.attackUpgradeCount,
      randomState: this.random.getState(),
    });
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
