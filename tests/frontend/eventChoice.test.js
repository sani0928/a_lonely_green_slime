import assert from "node:assert/strict";
import test from "node:test";
import { EventGameCore } from "../../event-server/game-core.js";

globalThis.Phaser = { Scene: class {} };
globalThis.window = { location: { hostname: "game.invalid" }, alert() {} };
globalThis.WebSocket = class {
  static OPEN = 1;
  readyState = 1;
  sent = [];
  send(raw) { this.sent.push(JSON.parse(raw)); }
  receive(type, state, extra = {}) { this.onmessage({ data: JSON.stringify({ type, state, ...extra }) }); }
  close() { this.readyState = 3; this.onclose({ code: 1000 }); }
};
const { default: EventGameScene } = await import("../../src/scenes/EventGameScene.js");
const entry = { ws_url: "ws://game.invalid", ticket: "test" };

function fixture(t) {
  const menus = [];
  window.showUpgradeOverlay = (choices, select, ctx) => {
    const menu = { choices, ctx, closed: false, pick(id) {
      select(choices.find(c => c.id === id));
    } };
    menus.push(menu);
    return { close() { menu.closed = true; } };
  };
  const scene = Object.assign(new EventGameScene(), {
    serverControlled: true, eventNoticeText: { setText() {} }, player: { setPosition() {} },
    scene: { start() {} }, syncRewards() {}, syncEnemies() {}, syncProjectiles() {},
    inputState: {}, inputSequence: 0, cursors: { up: {}, down: {}, left: {}, right: {} },
    wasd: { up: {}, down: {}, left: {}, right: {} },
  });
  scene.connect(entry);
  t.after(() => {
    scene.leaving = true;
    clearTimeout(scene.saveTimer);
    scene.socket?.close();
    delete window.showUpgradeOverlay;
  });
  return { scene, socket: scene.socket, menus, core: new EventGameCore("choice", null, 4) };
}

function modern(core, choiceId) {
  const options = [{ id: "attack", disabled: true }, { id: "hp", disabled: false }];
  return { ...core.snapshot(), pendingChoice: { choiceId, options } };
}

test("legacy fragments between snapshots unlock one menu each without updating stats locally", t => {
  const { scene, socket, menus, core } = fixture(t);
  socket.receive("ready", core.snapshot());
  for (let i = 0; i < 2; i++) {
    core.items.push({ id: core.nextEntityId++, x: core.player.x, y: core.player.y, kind: "fragment" });
  }
  core.tick();
  const first = core.snapshot();
  socket.receive("state", first);
  socket.receive("state", first);
  assert.equal(menus.length, 1);
  assert.equal(menus[0].ctx.legacy, true);
  assert.deepEqual(menus[0].choices.map(c => c.id), ["cell_count", "attack", "hp"]);
  menus[0].pick("attack");
  menus[0].pick("attack");
  assert.deepEqual(socket.sent, [{ type: "choice", choice: "attack" }]);
  assert.equal(scene.attackUpgradeCount, 0);
  socket.receive("state", first);
  assert.equal(menus.length, 1);
  core.choose(socket.sent[0].choice);
  core.tick();
  assert.deepEqual(core.snapshot().pendingChoice, first.pendingChoice);
  socket.receive("state", core.snapshot());
  assert.equal(scene.attackUpgradeCount, 1);
  assert.equal(menus.length, 2);
  menus[0].pick("hp");
  menus[1].pick("cell_count");
  assert.equal(socket.sent.length, 2);
  core.choose(socket.sent[1].choice);
  socket.receive("state", core.snapshot());
  assert.equal(scene.cellActiveCount, 4);
  assert.equal(scene.eventChoice.sent, null);
  assert.equal(scene.eventChoice.open, null);
});

test("a hidden v4 pickup after a cancelled-out heal opens once and waits for a second input", t => {
  const { socket, menus } = fixture(t);
  const core = new EventGameCore("hidden-fragment-293", null, 4);
  core.player.hp = core.player.maxHp - 1;
  Object.assign(core.cells, { activeCount: 1, angle: 0, rotationSpeed: 0 });
  core.pendingChoice = ["cell_count", "attack", "hp"];
  core.nextItemKillThreshold = 1;
  const { x, y } = core.player;
  core.spawnEnemy();
  Object.assign(core.enemies[0], { x: x + 12, y, hp: 1, maxHp: 1, speed: 0, aggro: true });
  core.cellProjectiles = [{ id: 1, x: x + 20, y, homing: false, returning: true, targetId: null, chainCount: 0 }];
  const first = core.snapshot();
  socket.receive("ready", first);
  menus[0].pick("hp");
  socket.receive("state", first);
  assert.equal(menus.length, 1);
  assert.ok(core.choose("hp"));
  core.tick();
  const second = core.snapshot();
  assert.equal(second.player.hp, first.player.hp);
  assert.deepEqual(second.items, []);
  assert.deepEqual(second.pendingChoice, first.pendingChoice);
  assert.equal(second.kills, 1);
  assert.equal(second.nextItemKillThreshold, 25);
  socket.receive("state", second);
  assert.equal(menus.length, 2);
  socket.receive("state", second);
  socket.receive("state", { ...first, pendingChoice: null });
  assert.equal(menus[1].closed, false);
  menus[0].pick("hp");
  assert.deepEqual(socket.sent, [{ type: "choice", choice: "hp" }]);
  menus[1].pick("attack");
  socket.receive("state", first);
  socket.receive("state", second);
  menus[1].pick("attack");
  assert.ok(core.choose("attack"));
  socket.receive("state", core.snapshot());
  socket.receive("state", second);
  assert.equal(menus.length, 2);
  assert.deepEqual(socket.sent.map(m => m.choice), ["hp", "attack"]);
});

test("legacy kill thresholds do not imply a pickup at the cap or while a drop stays on the map", t => {
  const { socket, menus, core } = fixture(t);
  core.pendingChoice = ["hp", "attack", "cell_count"];
  const first = core.snapshot();
  socket.receive("ready", first);
  menus[0].pick("hp");
  const items = [];
  for (let step = 1; step <= 4; step++) {
    if (step <= 3) items.push({ id: step, kind: "fragment", x: 10, y: 10 });
    const snapshot = { ...first, elapsed: step, kills: 20 + 24 * (step - 1),
      nextItemKillThreshold: 20 + 24 * step, items };
    socket.receive("state", snapshot);
    socket.receive("state", snapshot);
    assert.equal(menus.length, 1);
  }
  // One of the fragments that appeared after the send was subsequently consumed.
  socket.receive("state", { ...first, elapsed: 5, kills: 92, nextItemKillThreshold: 116, items: items.slice(1) });
  assert.equal(menus.length, 2);
  assert.equal(socket.sent.length, 1);
});

test("legacy disabled stats follow the snapshot and another fragment can mask a heal", t => {
  const { socket, menus, core } = fixture(t);
  core.cells.activeCount = core.balance.CELL_MAX_COUNT;
  core.attackUpgradeCount = core.balance.ATTACK_UPGRADE_MAX;
  core.player.hp = core.player.maxHp;
  core.pendingChoice = ["hp", "attack", "cell_count"];
  socket.receive("ready", core.snapshot());
  assert.equal(menus.length, 0);
  core.player.hp--;
  core.items.push({ id: 5, kind: "fragment", x: 10, y: 10 });
  socket.receive("state", core.snapshot());
  menus[0].pick("attack");
  assert.equal(socket.sent.length, 0);
  menus[0].pick("hp");
  core.items = [];
  socket.receive("state", core.snapshot());
  assert.equal(menus.length, 2);
});

test("new protocol uses server options, retries invalid choices and ignores late results", t => {
  const { socket, menus, core } = fixture(t);
  socket.receive("ready", modern(core, 0));
  menus[0].pick("attack");
  assert.equal(socket.sent.length, 0);
  menus[0].pick("hp");
  assert.deepEqual(socket.sent, [{ type: "choice", choiceId: 0, choice: "hp" }]);
  const result = (choiceId, status) => socket.receive("choice_result", null, { choiceId, choice: "hp", status });
  result(0, "invalid");
  menus[1].pick("hp");
  result(0, "applied");
  socket.receive("state", modern(core, 0));
  assert.equal(menus.length, 2);
  socket.receive("state", modern(core, 1));
  result(0, "duplicate");
  result(0, "stale");
  assert.equal(menus[2].closed, false);
  result(1, "auto");
  assert.equal(menus[2].closed, true);
  menus[2].pick("hp");
  assert.equal(socket.sent.length, 2);
});

test("reconnect owns the new menu and rejects old socket, callback and terminal packets", t => {
  const { scene, socket, menus, core } = fixture(t);
  socket.receive("ready", modern(core, 1));
  scene.connect(entry);
  assert.equal(menus[0].closed, true);
  const resumed = scene.socket;
  resumed.receive("ready", modern(core, 2), { lastChoiceResult: { choiceId: 1, status: "auto" } });
  socket.receive("state", modern(core, 3));
  socket.close();
  menus[0].pick("hp");
  assert.equal(menus.length, 2);
  assert.equal(menus[1].closed, false);
  resumed.receive("saving", null);
  assert.equal(menus[1].closed, true);
  resumed.receive("state", modern(core, 2));
  menus[1].pick("hp");
  resumed.receive("finished", null, { result: { score: 9 } });
  assert.equal(scene.leaving, true);
  assert.equal(menus.length, 2);
  assert.deepEqual([...socket.sent, ...resumed.sent], []);
});

test("choice navigation releases movement and resumes sequenced input after dismissal", t => {
  const { scene, socket, core } = fixture(t);
  socket.receive("ready", core.snapshot(), { last_input_sequence: 41 });
  scene.wasd.right.isDown = true;
  scene.sendInput(1);
  socket.receive("state", modern(core, 4));
  scene.sendInput(2);
  scene.sendInput(3);
  socket.receive("state", core.snapshot());
  scene.sendInput(4);
  assert.deepEqual(socket.sent.map(m => [m.sequence, m.keys.right]), [[42, true], [43, false], [44, true]]);
});
