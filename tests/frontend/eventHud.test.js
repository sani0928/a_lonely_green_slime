import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { flush, installMemoryLocalStorage } from "./fakes.js";
import { setLocale } from "../../src/i18n.js";
import { updateDashboard } from "../../src/systems/hudSystem.js";

installMemoryLocalStorage();
globalThis.Phaser = { Scene: class {} };
globalThis.window = { location: { hostname: "game.invalid" }, alert() {} };
globalThis.WebSocket = class {
  receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
  close(code = 1006) { this.onclose({ code }); }
};
const { default: EventGameScene } = await import("../../src/scenes/EventGameScene.js");
const { default: GameScene } = await import("../../src/scenes/GameScene.js");

const entry = { run_id: "run", ticket: "test", ws_url: "ws://game.invalid" };
const snapshot = (elapsed, score) => ({ elapsed, score, player: { x: 1, y: 2, hp: 5 } });

function label(text) {
  return {
    text,
    setText(value) { this.text = value; return this; },
    setFill(value) { this.fill = value; return this; },
    setScrollFactor() { return this; },
    setDepth() { return this; },
  };
}

function start(ctx, resume = entry) {
  ctx.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("/locales/en.json")) return Response.json({ event: { finished: "Verified score {{score}}" } });
    if (url === "/api/players/csrf/") return Response.json({ csrf_token: "test" });
    if (url === "/api/events/resume/") return Response.json(resume);
    throw new Error(`Unexpected request: ${url}`);
  });
  // Keep the real EventGameScene lifecycle, WebSocket handlers and HUD renderer.
  ctx.mock.method(GameScene.prototype, "create", function ({ serverControlled }) {
    Object.assign(this, {
      serverControlled, events: new EventEmitter(), scene: { start() {} },
      add: { text: (_x, _y, text) => label(text) },
      timerText: label("00:00"), scoreValueText: label("0"), objectiveText: label(""),
      player: { setPosition(x, y) { Object.assign(this, { x, y }); } },
      enemies: { create: () => ({ setScale() {}, setData() {}, destroy() {} }) },
    });
  });
  const scene = new EventGameScene();
  ctx.mock.method(scene, "sendInput", () => {});
  ctx.after(() => scene.events.emit("shutdown"));
  scene.create(entry);
  return scene;
}

function assertHud(scene, time, score) {
  assert.deepEqual([scene.timerText.text, scene.scoreValueText.text], [time, score]);
}

test("event HUD follows ready and state snapshots without advancing between packets", (ctx) => {
  const scene = start(ctx);
  scene.socket.receive({ type: "ready", state: snapshot(0, 0) });
  const enemies = Array.from({ length: 12 }, (_, id) => ({ id, type: "runner", x: id, y: 1 }));
  scene.socket.receive({ type: "state", state: { ...snapshot(4.05, 390), enemies } });
  assert.equal(scene.serverEnemySprites.size, 12);
  assertHud(scene, "00:04", "390");
  scene.socket.receive({ type: "state", state: snapshot(59.99, 410) });
  scene.update(10_000, 10_000);
  assert.equal(scene.elapsedTime, 59.99);
  assertHud(scene, "00:59", "410");
  scene.socket.receive({ type: "state", state: snapshot(60, 410) });
  assertHud(scene, "01:00", "410");
});

test("reconnect keeps the last HUD until ready and ignores the old connection", async (ctx) => {
  const scene = start(ctx);
  const old = scene.socket;
  old.receive({ type: "ready", state: snapshot(899.95, 1200) });
  assert.equal(scene.timerText.fill, "#ffffff");
  old.close();
  await flush();
  assert.notEqual(scene.socket, old);
  assertHud(scene, "14:59", "1200");
  scene.socket.receive({ type: "ready", state: snapshot(900, 1300) });
  old.receive({ type: "state", state: snapshot(0, 0) });
  assertHud(scene, "15:00", "1300");
  assert.equal(scene.timerText.fill, "#66bb6a");
  assert.equal(scene.score, 1300);
});

for (const path of ["finished", "resume"]) {
  test(`${path} shows the confirmed result once, independently of the last HUD score`, async (ctx) => {
    const result = { score: 1980 };
    const scene = start(ctx, { run_id: entry.run_id, result });
    await setLocale("en");
    const alert = ctx.mock.method(window, "alert");
    const socket = scene.socket;
    socket.receive({ type: "ready", state: snapshot(920, 1300) });
    socket.receive({ type: "saving" });
    assertHud(scene, "15:20", "1300");
    if (path === "finished") socket.receive({ type: "finished", result });
    else {
      socket.close();
      await flush();
    }
    socket.receive({ type: "state", state: snapshot(0, 0) });
    socket.receive({ type: "finished", result: { score: 0 } });
    assertHud(scene, "15:20", "1300");
    assert.deepEqual(alert.mock.calls.map(call => call.arguments[0]), ["Verified score 1,980"]);
  });
}

test("regular dashboard leaves the gameplay timer and pickup score untouched", () => {
  const scene = { timerText: label("00:12"), scoreValueText: label("300"), elapsedTime: 13, score: 310 };
  updateDashboard(scene);
  assertHud(scene, "00:12", "300");
});
