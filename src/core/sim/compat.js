export const ENGINE_VERSION = 1;

// Directional. Changing the default balance must not silently widen this list.
const compatible = [
  { fromEngine: 1, fromHash: "legacy-v1", toEngine: 1, toHash: "d744d975ef4c4895" },
];

export function checkCompatibility({ engineVersion, balanceHash }, currentHash) {
  if (engineVersion === ENGINE_VERSION && balanceHash === currentHash) return null;
  const match = compatible.find(({ fromEngine, fromHash, toEngine, toHash }) =>
    fromEngine === engineVersion && fromHash === balanceHash && toEngine === ENGINE_VERSION && toHash === currentHash);
  const transition = `${engineVersion}/${balanceHash} -> ${ENGINE_VERSION}/${currentHash}`;
  if (!match) throw new Error(`Incompatible event checkpoint: ${transition}`);
  return transition;
}
