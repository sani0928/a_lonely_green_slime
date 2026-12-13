// One index per tick. Positions stay untouched until all displacements are ready.
export function separationSums(enemies, balance) {
  const radius = balance.enemies.separationRadius;
  const extraRadius = balance.modes.regular.shooterSeparationRadius;
  const size = Math.max(radius, extraRadius, 1);
  const grid = new Map();
  const sums = [];
  for (let i = 0; i < enemies.length; i++) {
    const x = Math.floor(enemies[i].x / size);
    const y = Math.floor(enemies[i].y / size);
    if (!grid.has(y)) grid.set(y, new Map());
    const row = grid.get(y);
    if (!row.has(x)) row.set(x, []);
    row.get(x).push(i);
    sums.push({ x: 0, y: 0, shooterX: 0, shooterY: 0 });
  }

  // Visit sources in array order and contribute to each nearby destination.
  // Every sum is thus ordered by source index regardless of bucket traversal.
  for (const enemy of enemies) {
    const x = Math.floor(enemy.x / size);
    const y = Math.floor(enemy.y / size);
    for (let offset = -1; offset <= 1; offset++) {
      const row = grid.get(y + offset);
      if (!row) continue;
      for (let col = -1; col <= 1; col++) {
        const bucket = row.get(x + col);
        if (!bucket) continue;
        for (const i of bucket) {
          const other = enemies[i];
          const dx = other.x - enemy.x;
          const dy = other.y - enemy.y;
          const d2 = dx * dx + dy * dy;
          if (!d2) continue;
          const common = d2 < radius * radius;
          const shooters = d2 < extraRadius * extraRadius &&
            enemy.enemyType === "shooter" && other.enemyType === "shooter";
          if (!common && !shooters) continue;
          const length = Math.hypot(dx, dy);
          if (common) {
            sums[i].x += dx / length;
            sums[i].y += dy / length;
          }
          if (shooters) {
            sums[i].shooterX += dx / length;
            sums[i].shooterY += dy / length;
          }
        }
      }
    }
  }
  return sums;
}
