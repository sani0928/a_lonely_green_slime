import { BALANCE } from "./balance.js";

// Plain data only: this module is safe to import from Node as well as Phaser.
export function createRunState(balance = BALANCE) {
  return {
    worldWidth: balance.WORLD_WIDTH,
    worldHeight: balance.WORLD_HEIGHT,
    elapsedTime: 0,
    score: 0,
    killCount: 0,
    player: {
      x: balance.WORLD_WIDTH / 2,
      y: balance.WORLD_HEIGHT / 2,
      hp: balance.PLAYER_BASE_HP,
      maxHp: balance.PLAYER_MAX_HP_CAP,
      attack: balance.PLAYER_BASE_ATTACK,
      speed: balance.PLAYER_BASE_SPEED,
      invincibleUntil: 0,
    },
    cells: {
      activeCount: balance.CELL_BASE_COUNT,
      radius: balance.CELL_BASE_RADIUS,
      rotationSpeed: balance.CELL_BASE_ROTATION_SPEED,
      angle: 0,
    },
    clearTimeSeconds: balance.CLEAR_TIME_SEC,
  };
}
