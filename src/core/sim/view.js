import { BALANCE } from "../balance.js";

export const REMOTE_LIMITS = Object.freeze({ enemies: 120, coins: 180, items: 8, enemyProjectiles: 80 });

export function resultFromSnapshot(state, elapsed = state.elapsed, balance = BALANCE) {
  const isClear = elapsed >= balance.CLEAR_TIME_SEC;
  const score = isClear ? Math.round(state.score * balance.clearScoreMultiplier) : state.score;
  return { score, play_seconds: Math.min(balance.modes.event.maxSeconds, state.elapsed), is_clear: isClear, state };
}

// The final state hash depends on these fields, prefix limits and rounding.
export function projectState(sim, limits) {
  const round = limits ? Math.round : (value) => value;
  return {
    elapsed: limits ? Number(sim.elapsed.toFixed(2)) : sim.elapsed,
    score: sim.score,
    kills: sim.killCount,
    pendingChoice: sim.pendingChoice?.slice() ?? null,
    attackUpgradeCount: sim.attackUpgradeCount,
    nextItemKillThreshold: sim.nextItemKillThreshold,
    player: { ...sim.player }, cells: { ...sim.cells },
    enemies: sim.enemies.slice(0, limits?.enemies).map(({ id, enemyType, x, y, hp, maxHp, speed, scoreValue }) => ({
      id, type: enemyType, enemyType, x: round(x), y: round(y), hp: round(hp), maxHp, speed, scoreValue,
    })),
    cellProjectiles: sim.cellProjectiles.map(({ id, x, y, homing, returning, targetId }) => ({
      id, x: round(x), y: round(y), homing, returning, targetId,
    })),
    coins: sim.coins.slice(0, limits?.coins).map(({ id, x, y, value }) => ({
      id, x: round(x), y: round(y), value,
    })),
    items: sim.items.slice(0, limits?.items).map(({ id, kind, x, y }) => ({
      id, kind, x: round(x), y: round(y),
    })),
    enemyProjectiles: sim.enemyProjectiles.slice(0, limits?.enemyProjectiles).map(({ id, x, y, vx, vy, expiresAt, sourceEnemyId }) => ({
      id, x: round(x), y: round(y), vx, vy, expiresAt, sourceEnemyId,
    })),
    finished: sim.finished,
  };
}
