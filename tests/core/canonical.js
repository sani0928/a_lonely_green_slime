import { createHash } from "node:crypto";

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

export const EXCLUDED_FIELDS = {
  // Checkpoint and replay metadata, and the most recently applied controls.
  checkpoint: ["version", "tick", "engineVersion", "balanceHash", "input"],
  // Discriminators and behavior labels duplicate information carried by the state.
  enemies: ["type", "behavior"],
  // Projectile radius is a display field; event collision uses a fixed radius.
  enemyProjectiles: ["type", "radius"],
};

function pick(source, fields) {
  return Object.fromEntries(fields.filter((key) => Object.hasOwn(source, key)).map((key) => [key, source[key]]));
}

export function canonicalV1(core) {
  return {
    elapsed: core.elapsed,
    score: core.score,
    kills: core.killCount,
    player: pick(core.player, CANONICAL_ENTITY_FIELDS.player),
    cells: pick(core.cells, CANONICAL_ENTITY_FIELDS.cells),
    enemies: core.enemies.map((enemy) => pick(enemy, CANONICAL_ENTITY_FIELDS.enemies)),
    enemyProjectiles: core.enemyProjectiles.map((projectile) => pick(projectile, CANONICAL_ENTITY_FIELDS.enemyProjectiles)),
    cellProjectiles: core.cellProjectiles.map((projectile) => pick(projectile, CANONICAL_ENTITY_FIELDS.cellProjectiles)),
    coins: core.coins.map((coin) => pick(coin, CANONICAL_ENTITY_FIELDS.coins)),
    items: core.items.map((item) => pick(item, CANONICAL_ENTITY_FIELDS.items)),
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

export function hashCanonicalV1(core) {
  const json = JSON.stringify(canonicalV1(core), (_key, value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return createHash("sha256").update(json).digest("hex");
}
