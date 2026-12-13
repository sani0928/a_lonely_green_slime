import { upgradeChoices } from "../core/upgradeRules.js";
import { t } from "../i18n.js";

const labels = { hp: "upgrade.hpPlus2", cell_count: "upgrade.cellsPlus1", attack: "upgrade.attackUp" };

function optionsFor(state) {
  const pending = state.pendingChoice;
  if (Array.isArray(pending)) {
    return upgradeChoices(state).filter(option => pending.includes(option.id));
  }
  if (!Array.isArray(pending?.options)) return [];
  return pending.options.filter(option => option && Object.hasOwn(labels, option.id) &&
    typeof option.disabled === "boolean");
}

// Legacy snapshots may never show a null between two pickups. An upgrade
// or consumption of another fragment proves the previous choice cleared.
function advanced(before, state, choice) {
  return (choice === "cell_count" && state.cells.activeCount > before.cells.activeCount) ||
    (choice === "attack" && state.attackUpgradeCount > before.attackUpgradeCount) ||
    (choice === "hp" && state.player.hp > before.player.hp) ||
    before.items?.some(item => item.kind === "fragment" &&
      state.items?.every(current => current.id !== item.id));
}

// One instance per ready socket. Only snapshots update player stats.
export class EventChoice {
  constructor(scene, socket) {
    this.scene = scene;
    this.socket = socket;
    this.resolved = new Set();
  }

  clear() {
    this.open?.close?.();
    this.open = null;
    this.sent = null;
  }

  result({ choiceId, status, choice }) {
    if (choiceId == null) return;
    if (status === "invalid") {
      if (this.sent?.id === choiceId && this.sent.choice === choice) {
        this.sent = null;
        this.sync(this.state);
      }
    } else if (["applied", "auto", "stale", "duplicate"].includes(status)) {
      this.resolved.add(choiceId);
      if (this.open?.id === choiceId || this.sent?.id === choiceId) this.clear();
    }
  }

  sync(state) {
    this.state = state;
    const pending = state.pendingChoice;
    const legacy = Array.isArray(pending);
    const id = legacy ? null : pending?.choiceId;
    if (!pending || state.finished || (!legacy && (id == null || this.resolved.has(id)))) {
      this.clear();
      return;
    }
    if (this.sent) {
      if (this.sent.id === id && (!legacy || !advanced(this.sent.before, state, this.sent.choice))) return;
      this.sent = null;
    }
    const options = optionsFor(state);
    if (!options.some(option => !option.disabled)) return this.clear();
    const key = JSON.stringify(options.map(({ id, disabled }) => [id, disabled]));
    if (this.open?.id === id && this.open.key === key) {
      this.open.refreshStats?.();
      return;
    }
    this.clear();
    const menu = { id, key };
    this.open = menu;
    const choices = options.map(({ id, disabled }) => ({ id, disabled, type: "stat", label: t(labels[id]) }));
    const overlay = window.showUpgradeOverlay(choices, selected => {
      if (this.open !== menu || !selected || !choices.some(c => c.id === selected.id && !c.disabled)) return;
      this.open = null;
      const { scene, socket } = this;
      if (scene.leaving || !scene.acceptsInput || scene.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
      this.sent = { id, choice: selected.id, before: this.state };
      const message = { type: "choice", choice: selected.id };
      if (!legacy) message.choiceId = id;
      socket.send(JSON.stringify(message));
    }, { scene: this.scene, eventChoice: true, legacy });
    Object.assign(menu, overlay);
  }
}
