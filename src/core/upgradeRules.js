import { BALANCE } from "./balance.js";

export function upgradeChoices(state, balance = BALANCE) {
  return [
    { id: "cell_count", disabled: state.cells.activeCount >= balance.CELL_MAX_COUNT },
    { id: "attack", disabled: (state.attackUpgradeCount ?? 0) >= balance.ATTACK_UPGRADE_MAX },
    { id: "hp", disabled: state.player.hp >= state.player.maxHp },
  ];
}

export function applyUpgradeChoice(state, choice, balance = BALANCE) {
  if (!upgradeChoices(state, balance).some((item) => item.id === choice && !item.disabled)) return false;
  if (choice === "cell_count") state.cells.activeCount += 1;
  if (choice === "attack") {
    const count = state.attackUpgradeCount ?? 0;
    state.player.attack += balance.ATTACK_UPGRADE_AMOUNTS[count] ?? 0;
    state.attackUpgradeCount = count + 1;
  }
  if (choice === "hp") state.player.hp = Math.min(state.player.maxHp, state.player.hp + balance.healthUpgradeAmount);
  return true;
}
