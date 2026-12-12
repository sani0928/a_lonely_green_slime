import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

import { installMemoryLocalStorage, createFakeScene } from "./fakes.js";

installMemoryLocalStorage();
const {
  applyBgmEnabled,
  isBgmLoaded,
  loadDeferredBgm,
  playSceneBgm,
  setBgmEnabled,
  switchSceneBgm,
} = await import("../../src/systems/bgmSystem.js");

const PHASE2 = { key: "bgm_game_phase2", url: "/assets/audio/game_bgm_phase2.mp3" };
const PHASE3 = { key: "bgm_game_phase3", url: "/assets/audio/game_bgm_phase3.mp3" };

beforeEach(() => {
  localStorage.clear();
  setBgmEnabled(true);
});

test("switching to a BGM that is not loaded yet does not throw and leaves silence", () => {
  const { scene, playing } = createFakeScene({ loaded: ["bgm_game_phase1"] });
  playSceneBgm(scene, "bgm_game_phase1");
  assert.deepEqual(playing(), ["bgm_game_phase1"]);

  assert.doesNotThrow(() => switchSceneBgm(scene, "bgm_game_phase2", 800));
  assert.deepEqual(playing(), []);
});

test("deferred BGM starts playing once it finishes loading if its phase is active", () => {
  const { scene, loader, playing } = createFakeScene({ loaded: ["bgm_game_phase1"] });
  playSceneBgm(scene, "bgm_game_phase1");
  loadDeferredBgm(scene, [PHASE2, PHASE3]);
  switchSceneBgm(scene, "bgm_game_phase2", 800);
  assert.deepEqual(playing(), []);

  loader.finish();
  assert.ok(isBgmLoaded(scene, "bgm_game_phase2"));
  assert.deepEqual(playing(), ["bgm_game_phase2"]);
});

test("deferred BGM that loads before its phase does not interrupt the current track", () => {
  const { scene, loader, playing } = createFakeScene({ loaded: ["bgm_game_phase1"] });
  playSceneBgm(scene, "bgm_game_phase1");
  loadDeferredBgm(scene, [PHASE2, PHASE3]);
  loader.finish();
  loader.finish();
  assert.deepEqual(playing(), ["bgm_game_phase1"]);

  switchSceneBgm(scene, "bgm_game_phase2", 0);
  assert.deepEqual(playing(), ["bgm_game_phase2"]);
});

test("deferred BGM is loaded one file at a time in order", () => {
  const { scene, loader } = createFakeScene();
  loadDeferredBgm(scene, [PHASE2, PHASE3]);
  assert.equal(loader.starts, 1);
  assert.deepEqual(loader.queuedKeys(), ["bgm_game_phase2"]);

  loader.finish();
  assert.equal(loader.starts, 2);
  assert.deepEqual(loader.queuedKeys(), ["bgm_game_phase3"]);

  loader.finish();
  assert.equal(loader.starts, 2);
  assert.ok(isBgmLoaded(scene, "bgm_game_phase3"));
});

test("a failed deferred load is skipped and the next one still loads", () => {
  const { scene, loader, playing } = createFakeScene();
  loadDeferredBgm(scene, [PHASE2, PHASE3]);
  switchSceneBgm(scene, "bgm_game_phase2", 0);

  loader.finish({ failKeys: ["bgm_game_phase2"] });
  assert.equal(isBgmLoaded(scene, "bgm_game_phase2"), false);
  assert.deepEqual(loader.queuedKeys(), ["bgm_game_phase3"]);
  assert.deepEqual(playing(), []);
});

test("already cached BGM is not requested again", () => {
  const { scene, loader } = createFakeScene({ loaded: ["bgm_game_phase2", "bgm_game_phase3"] });
  loadDeferredBgm(scene, [PHASE2, PHASE3]);
  assert.equal(loader.starts, 0);
});

test("deferred BGM stays silent while BGM is off and plays once it is turned back on", () => {
  const { scene, loader, playing } = createFakeScene();
  setBgmEnabled(false);
  loadDeferredBgm(scene, [PHASE2]);
  playSceneBgm(scene, "bgm_game_phase2");
  loader.finish();
  assert.deepEqual(playing(), []);

  applyBgmEnabled(scene, true);
  assert.deepEqual(playing(), ["bgm_game_phase2"]);
});
