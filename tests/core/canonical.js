import { createHash } from "node:crypto";
import { canonicalV1 } from "../../src/core/sim/canonical.js";
export { CANONICAL_ENTITY_FIELDS, canonicalV1 } from "../../src/core/sim/canonical.js";

export const EXCLUDED_FIELDS = {
  // Checkpoint and replay metadata, and the most recently applied controls.
  checkpoint: ["version", "tick", "engineVersion", "balanceHash", "input"],
  // Discriminators and behavior labels duplicate information carried by the state.
  enemies: ["type", "behavior"],
  // Projectile radius is a display field; event collision uses a fixed radius.
  enemyProjectiles: ["type", "radius"],
};

export function hashCanonicalV1(core) {
  const json = JSON.stringify(canonicalV1(core), (_key, value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return createHash("sha256").update(json).digest("hex");
}
