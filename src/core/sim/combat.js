// Return the first point on the closed segment inside the circle. An overlap
// at the start is a hit even when the projectile has no velocity.
export function contactTime(from, to, center, radius) {
  const x = from.x - center.x;
  const y = from.y - center.y;
  const c = x * x + y * y - radius * radius;
  if (c <= 0) return 0;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const b = x * dx + y * dy;
  if (b >= 0) return Infinity;
  const discriminant = b * b - (dx * dx + dy * dy) * c;
  if (discriminant < 0) return Infinity;
  const t = c / (-b + Math.sqrt(discriminant));
  return t <= 1 ? t : Infinity;
}

export function enemyRadius(enemy, balance) {
  const tier = balance.ENEMY_TYPES[enemy.enemyType]?.tier;
  const radii = balance.modes.regular.enemyHitRadii;
  return tier === "weak" ? radii.small : tier === "strong" ? radii.large : radii.medium;
}

// Store centers by object so that removing an enemy between cell hits cannot
// shift the correspondence with the tick-start positions.
export function collisionFrame(sim, playerStart) {
  const centers = new Map();
  for (const enemy of sim.enemies) {
    centers.set(enemy, { x: enemy.x, y: enemy.y, radius: enemyRadius(enemy, sim.balance) });
  }
  return { playerStart, centers };
}

// Player first for enemy shots. For cells only an exact tie can promote the
// intended target over an earlier entry. All other ties retain array order.
export function firstHit(sim, frame, from, to, kind, target = null) {
  const { regular } = sim.balance.modes;
  // Returning cells have no target but still collide only with enemies.
  const cell = kind === "cell";
  const radius = cell ? regular.cellHitRadius : sim.balance.shooter.projectileRadius;
  let best = cell ? Infinity : contactTime(from, to, frame.playerStart, radius + regular.playerHitRadius);
  let hit = best < Infinity ? sim.player : null;
  for (const enemy of sim.enemies) {
    if (enemy.hp <= 0 || (!cell && enemy.id === to.sourceEnemyId)) continue;
    const center = frame.centers.get(enemy);
    const t = contactTime(from, to, center, radius + center.radius);
    if (t < best || (t === best && t < Infinity && enemy === target)) {
      best = t;
      hit = enemy;
    }
  }
  return hit;
}

export function pushEnemy(sim, enemy, dx, dy) {
  const length = Math.hypot(dx, dy);
  if (!length) return;
  enemy.knockbackX = dx / length;
  enemy.knockbackY = dy / length;
  // Movement has already run. Apply displacement on ticks t+1 through t+3.
  enemy.knockbackUntilTick = sim.gameTick + Math.ceil(sim.balance.enemies.knockbackSeconds * sim.balance.TICK_HZ);
}
