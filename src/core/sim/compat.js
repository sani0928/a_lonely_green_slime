export const ENGINE_VERSION = 3;

// Directional. Changing the default balance must not silently widen this list.
const compatible = [
  { fromEngine: 1, fromHash: "legacy-v1", toEngine: 3, toHash: "a2318cfa02611187" },
  { fromEngine: 1, fromHash: "d744d975ef4c4895", toEngine: 3, toHash: "a2318cfa02611187" },
  { fromEngine: 2, fromHash: "a2318cfa02611187", toEngine: 3, toHash: "a2318cfa02611187" },
  { fromEngine: 1, fromHash: "legacy-v1", toEngine: 1, toHash: "d744d975ef4c4895" },
  { fromEngine: 1, fromHash: "legacy-v1", toEngine: 2, toHash: "a2318cfa02611187" },
  { fromEngine: 1, fromHash: "d744d975ef4c4895", toEngine: 2, toHash: "a2318cfa02611187" },
];

export function checkCompatibility({ engineVersion, balanceHash }, currentHash, target = ENGINE_VERSION) {
  if (engineVersion === target && balanceHash === currentHash) return null;
  const match = compatible.find(({ fromEngine, fromHash, toEngine, toHash }) =>
    fromEngine === engineVersion && fromHash === balanceHash && toEngine === target && toHash === currentHash);
  const transition = `${engineVersion}/${balanceHash} -> ${target}/${currentHash}`;
  if (!match) throw new Error(`Incompatible event checkpoint: ${transition}`);
  return transition;
}
