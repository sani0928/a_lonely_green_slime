export function integer(random, min, max) {
  const lower = Math.ceil(min);
  return lower + Math.floor(random() * (Math.floor(max) - lower + 1));
}

// Follow the player with the same world-clamped logical camera at any resolution.
// Enemies, unlike the player, may start outside the world.
export function spawnPosition({ player, balance, random }) {
  const { view: { width, height }, WORLD_WIDTH, WORLD_HEIGHT, ENEMY_SPAWN_MARGIN: margin } = balance;
  const left = Math.max(0, Math.min(player.x - width / 2, WORLD_WIDTH - width));
  const top = Math.max(0, Math.min(player.y - height / 2, WORLD_HEIGHT - height));
  switch (integer(random, 0, 3)) {
    case 0: return { x: integer(random, left, left + width), y: top - margin };
    case 1: return { x: left + width + margin, y: integer(random, top, top + height) };
    case 2: return { x: integer(random, left, left + width), y: top + height + margin };
    default: return { x: left - margin, y: integer(random, top, top + height) };
  }
}

export function shooterDue(state, balance) {
  const cap = 1 + Math.floor(state.elapsed / balance.SHOOTER_CAP_STEP_SEC);
  if (state.nextShooterSpawnTick !== null && state.gameTick < state.nextShooterSpawnTick) return false;
  let count = 0;
  for (const enemy of state.enemies) {
    if (enemy.enemyType === "shooter" && ++count >= cap) return false;
  }
  const interval = state.elapsed >= balance.modes.regular.shooterEndlessSpawnStart
    ? balance.ENDLESS_SHOOTER_INTERVAL_SEC : balance.SHOOTER_SPAWN_INTERVAL_SEC;
  const due = state.nextShooterSpawnTick !== null;
  state.nextShooterSpawnTick = state.gameTick + Math.ceil(interval * balance.TICK_HZ);
  return due;
}

export function spawnSpeed(random, balance, multiplier, factor) {
  return integer(random, balance.ENEMY_BASE_SPEED_MIN * multiplier * factor,
    balance.ENEMY_BASE_SPEED_MAX * multiplier * factor);
}
