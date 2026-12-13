export const CANONICAL_ENTITY_FIELDS = {
  player: ["x", "y", "hp", "maxHp", "attack", "speed", "invincibleUntil"],
  cells: ["activeCount", "radius", "rotationSpeed", "angle"],
  enemies: [
    "id", "enemyType", "x", "y", "hp", "maxHp", "scoreValue", "speed", "nextShotAt",
    "preferredAngle", "roamAngle", "aggro", "baseAggroRadius", "knockbackUntil", "knockbackX", "knockbackY",
  ],
  enemyProjectiles: ["id", "x", "y", "vx", "vy", "expiresAt", "sourceEnemyId"],
  cellProjectiles: ["id", "x", "y", "homing", "returning", "targetId", "chainCount"],
  coins: ["id", "x", "y", "value"],
  items: ["id", "kind", "x", "y", "picked"],
};

export const CANONICAL_V3_FIELDS = {
  ...CANONICAL_ENTITY_FIELDS,
  enemies: [...CANONICAL_ENTITY_FIELDS.enemies.filter(field => field !== "knockbackUntil"), "knockbackUntilTick"],
  coins: [...CANONICAL_ENTITY_FIELDS.coins, "spawnTick"],
};

function pick(source, fields) {
  return Object.fromEntries(fields.filter((key) => Object.hasOwn(source, key)).map((key) => [key, source[key]]));
}

function project(core, fields) {
  return {
    elapsed: core.elapsed,
    score: core.score,
    kills: core.killCount,
    player: pick(core.player, fields.player),
    cells: pick(core.cells, fields.cells),
    enemies: core.enemies.map((enemy) => pick(enemy, fields.enemies)),
    enemyProjectiles: core.enemyProjectiles.map((projectile) => pick(projectile, fields.enemyProjectiles)),
    cellProjectiles: core.cellProjectiles.map((projectile) => pick(projectile, fields.cellProjectiles)),
    coins: core.coins.map((coin) => pick(coin, fields.coins)),
    items: core.items.map((item) => pick(item, fields.items)),
    nextEnemyId: core.nextEnemyId,
    nextEntityId: core.nextEntityId,
    nextItemKillThreshold: core.nextItemKillThreshold,
    spawnAccumulator: core.spawnAccumulator,
    pendingChoice: core.pendingChoice?.slice() ?? null,
    attackUpgradeCount: core.attackUpgradeCount,
    finished: core.finished,
    randomState: core.random.getState() | 0,
  };
}

export function canonicalV1(core) {
  return project(core, CANONICAL_ENTITY_FIELDS);
}

export function canonicalV2(core) {
  return { ...canonicalV1(core), nextShooterSpawnTick: core.nextShooterSpawnTick };
}

export function canonicalV3(core) {
  return { ...project(core, CANONICAL_V3_FIELDS), nextShooterSpawnTick: core.nextShooterSpawnTick };
}
