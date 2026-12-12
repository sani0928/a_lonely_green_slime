import assert from "node:assert/strict";
import test from "node:test";

import { installMemoryLocalStorage, createFakeScene, createFakeLoadingDocument } from "./fakes.js";

installMemoryLocalStorage();
const { attachLoadingScreen, toLoadingPercent } = await import("../../src/loader/loadingScreen.js");
const { preloadGame, preloadMenu, DEFERRED_GAME_BGM } = await import("../../src/loader/assetLoader.js");

const identity = (key) => key;
const isHidden = (els) => els["loading-screen"].classList.contains("is-hidden");

test("loading percent is clamped and rounded", () => {
  assert.equal(toLoadingPercent(0), 0);
  assert.equal(toLoadingPercent(0.426), 43);
  assert.equal(toLoadingPercent(1.5), 100);
  assert.equal(toLoadingPercent(-1), 0);
  assert.equal(toLoadingPercent(NaN), 0);
});

test("loading screen follows real loader progress and hides on complete", () => {
  const { scene, loader } = createFakeScene();
  const { doc, els } = createFakeLoadingDocument();
  loader.audio("a", "/a.mp3");
  loader.audio("b", "/b.mp3");
  attachLoadingScreen(scene, { doc, translate: identity, messageKey: "loading.game" });

  loader.start();
  assert.equal(isHidden(els), false);
  assert.equal(els["loading-message"].textContent, "loading.game");
  assert.equal(els["loading-percent"].textContent, "0%");

  loader.emit("progress", 0.5);
  assert.equal(els["loading-bar-fill"].style.width, "50%");
  assert.equal(els["loading-bar"].attributes["aria-valuenow"], "50");

  loader.finish();
  assert.equal(isHidden(els), true);
  assert.equal(els["loading-screen"].attributes["aria-hidden"], "true");
});

test("later background loads do not bring the loading screen back", () => {
  const { scene, loader } = createFakeScene();
  const { doc, els } = createFakeLoadingDocument();
  loader.audio("a", "/a.mp3");
  attachLoadingScreen(scene, { doc, translate: identity });
  loader.start();
  loader.finish();

  loader.audio("bgm", "/bgm.mp3");
  loader.start();
  loader.emit("progress", 0.3);
  assert.equal(isHidden(els), true);
  assert.equal(loader.listenerCount("progress"), 0);
});

test("loading screen is hidden right away when nothing needs loading", () => {
  const { scene } = createFakeScene();
  const { doc, els } = createFakeLoadingDocument();
  attachLoadingScreen(scene, { doc, translate: identity });
  assert.equal(isHidden(els), true);
});

test("game preload queues phase 1 BGM only and defers phase 2/3 until create", () => {
  const { scene, loader } = createFakeScene();
  preloadGame(scene);
  const queued = loader.queuedKeys();
  assert.ok(queued.includes("bgm_game_phase1"));
  assert.ok(!queued.includes("bgm_game_phase2"));
  assert.ok(!queued.includes("bgm_game_phase3"));
  assert.ok(queued.includes("sfx_hit"));
  for (const file of loader.list) {
    // main.js의 loader.baseURL("/")로 풀리도록 상대 경로여야 한다("/assets/..."면 "//assets/..."가 된다).
    assert.match(file.url, /^assets\//, `${file.url} should be relative to the loader baseURL`);
    if (file.type === "audio") assert.match(file.url, /\.mp3$/);
  }

  loader.start();
  loader.finish();
  assert.deepEqual(loader.queuedKeys(), []);

  scene.events.emit("create");
  assert.deepEqual(loader.queuedKeys(), [DEFERRED_GAME_BGM[0].key]);
});

test("menu preload defers the menu BGM until create", () => {
  const { scene, loader } = createFakeScene();
  preloadMenu(scene);
  assert.ok(!loader.queuedKeys().includes("bgm_menu"));
  loader.start();
  loader.finish();
  scene.events.emit("create");
  assert.deepEqual(loader.queuedKeys(), ["bgm_menu"]);
});
