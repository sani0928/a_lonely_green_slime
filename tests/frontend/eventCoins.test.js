import assert from "node:assert/strict";
import test from "node:test";
import { onBulletHitEnemy, onPlayerPickupCoin } from "../../src/systems/upgradeSystem.js";

globalThis.Phaser = { Scene: class {} };
globalThis.window = { location: { hostname: "game.invalid" } };
globalThis.WebSocket = class {
  receive(type, state) { this.onmessage({ data: JSON.stringify({ type, state }) }); }
  close() { this.onclose({ code: 1000 }); }
};
const { default: EventGameScene } = await import("../../src/scenes/EventGameScene.js");

function coinFixture() {
  const created = [];
  const coins = {
    create(x, y, key, frame) {
      const data = new Map();
      const sprite = {
        x, y, texture: { key }, frame, active: true, body: {},
        setData: (k, v) => data.set(k, v),
        getData: (k) => data.get(k),
        setPosition(x, y) { Object.assign(this, { x, y }); },
        setScale(scale) { this.scale = scale; },
        setActive(active) { this.active = active; },
        setVisible() {},
        destroy() { this.active = false; },
      };
      created.push(sprite);
      return sprite;
    },
  };
  return {
    coins, created, score: 0, textures: { exists: key => key === "coins" },
    // Deliberately permuted to catch hard-coded sprite indices.
    coinFrames: { copper: 3, silver: 2, gold: 1, diamond: 0 },
    badgesEquipped: ["give_me_more"],
  };
}

test("event coins use server values, follow snapshots and reconcile on reconnect", (ctx) => {
  const scene = Object.assign(new EventGameScene(), coinFixture(), {
    serverControlled: true, player: { setPosition() {} }, eventNoticeText: { setText() {} },
    serverEnemySprites: new Map(), serverProjectileSprites: new Map(),
    serverCoinSprites: new Map(), serverItemSprites: new Map(),
  });
  ctx.after(() => { scene.leaving = true; scene.socket.close(); });
  const entry = { ws_url: "ws://game.invalid", ticket: "mock" };
  const coins = [29, 30, 50, 100].map((value, id) => ({ id, value, x: id, y: 10 }));
  const state = { player: { x: 0, y: 0, hp: 5 }, coins, score: 390 };
  scene.connect(entry);
  const first = scene.socket;
  first.receive("ready", state);
  assert.deepEqual(scene.created.map(c => [c.texture.key, c.frame, c.scale]), [
    ["coins", 3, 0.5], ["coins", 2, 0.5], ["coins", 1, 0.5], ["coins", 0, 0.5],
  ]);
  assert.equal(scene.score, 390);
  first.receive("state", { ...state, score: 419, coins: [{ ...coins[1], x: 90 }, coins[2]] });
  const [copper, silver, gold, diamond] = scene.created;
  assert.equal(copper.active, false);
  assert.equal(diamond.active, false);
  assert.equal(silver.x, 90);
  assert.equal(scene.score, 419);

  scene.connect(entry);
  scene.socket.receive("ready", { ...state, score: 449, coins: [coins[2], { ...coins[0], id: 4 }] });
  first.receive("state", state);
  assert.equal(scene.score, 449);
  assert.equal(silver.active, false);
  assert.equal(scene.serverCoinSprites.get(2), gold);
  assert.equal(scene.serverCoinSprites.get(4).frame, 3);
  assert.equal(scene.created.length, 5);
  scene.socket.receive("state", { ...state, score: 449, coins: [] });
  assert.equal(scene.serverCoinSprites.size, 0);
  assert.ok(scene.created.every(c => !c.active));
  assert.equal(scene.score, 449);
});

test("regular kills use the badge-adjusted coin tier and award points only on pickup", () => {
  const scene = { ...coinFixture(), killCount: 0, killsText: { setText() {} }, random: () => 0.5 };
  const enemy = {
    x: 5, y: 5, active: true, getData: key => key === "scoreValue" ? 20 : undefined,
    setData() {}, destroy() { this.active = false; },
  };
  onBulletHitEnemy(scene, {}, enemy);
  const [coin] = scene.created;
  assert.deepEqual([coin.texture.key, coin.frame, coin.scale], ["coins", scene.coinFrames.silver, 0.5]);
  assert.equal(scene.score, 0);
  assert.equal(coin.getData("coinValue"), 20);
  onPlayerPickupCoin(scene, {}, coin);
  onPlayerPickupCoin(scene, {}, coin);
  assert.equal(scene.score, 30);
  assert.equal(coin.active, false);
});
