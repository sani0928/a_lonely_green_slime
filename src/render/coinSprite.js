import { BALANCE } from "../core/balance.js";

function getCoinKindForValue(value) {
  if (value >= 100) return "diamond";
  if (value >= 50) return "gold";
  if (value >= 30) return "silver";
  return "copper";
}

// The caller supplies the displayed value. Event snapshots already include it.
export function createPixelCoin(scene, x, y, value) {
  const frame = scene.coinFrames?.[getCoinKindForValue(value)];
  const coin = scene.coins.create(x, y, "coins", typeof frame === "number" ? frame : 0);
  coin?.setScale(BALANCE.modes.regular.pickups.coinPixelScale);
  return coin;
}
