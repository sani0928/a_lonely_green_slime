import { createHash } from "node:crypto";

const PLAYER_FIELDS = ["x", "y", "hp", "maxHp", "attack", "speed", "invincibleUntil"];
const CELL_FIELDS = ["activeCount", "radius", "rotationSpeed", "angle"];
const ENEMY_FIELDS = [
  "id", "enemyType", "x", "y", "hp", "maxHp", "scoreValue", "speed", "nextShotAt",
  "preferredAngle", "roamAngle", "aggro", "baseAggroRadius", "knockbackUntil", "knockbackX", "knockbackY",
];
const ENEMY_PROJECTILE_FIELDS = ["id", "x", "y", "vx", "vy", "expiresAt", "sourceEnemyId"];
const CELL_PROJECTILE_FIELDS = ["id", "x", "y", "homing", "returning", "targetId", "chainCount"];
const COIN_FIELDS = ["id", "x", "y", "value"];
const ITEM_FIELDS = ["id", "kind", "x", "y", "picked"];

function pick(source, fields) {
  return Object.fromEntries(fields.filter((key) => Object.hasOwn(source, key)).map((key) => [key, source[key]]));
}

export function canonicalV1(core) {
  return {
    elapsed: core.elapsed,
    score: core.score,
    kills: core.killCount,
    player: pick(core.player, PLAYER_FIELDS),
    cells: pick(core.cells, CELL_FIELDS),
    enemies: core.enemies.map((enemy) => pick(enemy, ENEMY_FIELDS)),
    enemyProjectiles: core.enemyProjectiles.map((projectile) => pick(projectile, ENEMY_PROJECTILE_FIELDS)),
    cellProjectiles: core.cellProjectiles.map((projectile) => pick(projectile, CELL_PROJECTILE_FIELDS)),
    coins: core.coins.map((coin) => pick(coin, COIN_FIELDS)),
    items: core.items.map((item) => pick(item, ITEM_FIELDS)),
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
