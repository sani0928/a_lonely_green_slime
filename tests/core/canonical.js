import { createHash } from "node:crypto";
import { canonicalV1, canonicalV2, canonicalV3 } from "../../src/core/sim/canonical.js";
export { CANONICAL_ENTITY_FIELDS, CANONICAL_V3_FIELDS, canonicalV1, canonicalV2, canonicalV3 } from "../../src/core/sim/canonical.js";

export const EXCLUDED_FIELDS = {
  // Checkpoint and replay metadata, and the most recently applied controls.
  checkpoint: ["version", "tick", "engineVersion", "balanceHash", "input", "inputMask"],
  // Discriminators and behavior labels duplicate information carried by the state.
  enemies: ["type", "behavior"],
  // Projectile radius is a display field; event collision uses a fixed radius.
  enemyProjectiles: ["type", "radius"],
};

export const hashCanonicalV1 = core => hash(canonicalV1(core));
export const hashCanonicalV2 = core => hash(canonicalV2(core));
export const hashCanonicalV3 = core => hash(canonicalV3(core));

function hash(state) {
  const json = JSON.stringify(state, (_key, value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return createHash("sha256").update(json).digest("hex");
}
