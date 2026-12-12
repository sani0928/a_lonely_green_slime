import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

import {
  createControlledFetch,
  createFakeLoadingDocument,
  createFakeScene,
  createManualTimers,
  flush,
  installMemoryLocalStorage,
} from "./fakes.js";

installMemoryLocalStorage();
const { attachLoadingScreen, toLoadingPercent } = await import("../../src/loader/loadingScreen.js");
const { preloadGame, preloadMenu } = await import("../../src/loader/assetLoader.js");
const { configureBgmLoading } = await import("../../src/systems/bgmSystem.js");

const identity = (key) => key;
const isHidden = (els, id = "loading-screen") => els[id].classList.contains("is-hidden");
const STALL_MS = 500;

let net;

beforeEach(() => {
  configureBgmLoading();
  net = createControlledFetch();
  const bgmTimers = createManualTimers();
  configureBgmLoading({
    fetch: net.fetch,
    usesWebAudio: () => true,
    decode: async () => ({}),
    setTimeout: bgmTimers.setTimeout,
    clearTimeout: bgmTimers.clearTimeout,
  });
});

/** 파일 두 개를 큐에 넣고 로딩 화면을 붙인 상태. */
function attachWithTwoFiles(extra = {}) {
  const fake = createFakeScene();
  const { doc, els } = createFakeLoadingDocument();
  const timers = createManualTimers();
  fake.loader.audio("a", "/a.mp3");
  fake.loader.audio("bgm_x", "/bgm.mp3");
  let reloads = 0;
  attachLoadingScreen(fake.scene, {
    doc,
    translate: identity,
    messageKey: "loading.game",
    stallTimeoutMs: STALL_MS,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    reload: () => reloads++,
    ...extra,
  });
  return { ...fake, els, timers, reloads: () => reloads };
}

test("loading percent is clamped and rounded", () => {
  assert.equal(toLoadingPercent(0), 0);
  assert.equal(toLoadingPercent(0.426), 43);
  assert.equal(toLoadingPercent(1.5), 100);
  assert.equal(toLoadingPercent(-1), 0);
  assert.equal(toLoadingPercent(NaN), 0);
});

test("loading screen follows real loader progress and hides on complete", () => {
  const { loader, els } = attachWithTwoFiles();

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

test("visible text and the progress bar's accessible name use the same locale", () => {
  const ko = { "loading.game": "전장을 준비하는 중...", "loading.label": "불러오는 중" };
  const { els } = attachWithTwoFiles({ translate: (key) => ko[key] ?? key });
  assert.equal(els["loading-message"].textContent, "전장을 준비하는 중...");
  assert.equal(els["loading-bar"].attributes["aria-label"], "불러오는 중");
});

test("a stalled load shows a hint and a retry button but keeps loading", () => {
  const { loader, els, timers, reloads } = attachWithTwoFiles();
  loader.start();
  timers.advance(STALL_MS - 1);
  assert.equal(isHidden(els, "loading-hint"), true);

  // 큰 파일의 바이트가 들어오는 중이면 멈춘 것으로 보지 않는다.
  loader.emit("fileprogress");
  timers.advance(STALL_MS - 1);
  assert.equal(isHidden(els, "loading-hint"), true);

  timers.advance(1);
  assert.equal(isHidden(els, "loading-hint"), false);
  assert.equal(els["loading-hint"].textContent, "loading.slow");
  assert.equal(isHidden(els, "loading-retry"), false);
  els["loading-retry"].click();
  assert.equal(reloads(), 1);

  loader.finish();
  assert.equal(isHidden(els), true);
});

test("a failed required file keeps the screen up with a retry and pauses the scene", () => {
  const { scene, loader, els } = attachWithTwoFiles({ isOptionalFile: (f) => f.key.startsWith("bgm_") });
  loader.start();
  loader.emit("loaderror", { key: "a", type: "audio" });
  loader.finish({ failKeys: ["a"] });

  assert.equal(isHidden(els), false);
  assert.equal(els["loading-hint"].textContent, "loading.failed");
  assert.equal(isHidden(els, "loading-retry"), false);
  scene.events.emit("create");
  assert.equal(scene.scene.paused, true);
});

test("a failed optional file (BGM) does not block the game", () => {
  const { scene, loader, els } = attachWithTwoFiles({ isOptionalFile: (f) => f.key.startsWith("bgm_") });
  loader.start();
  loader.emit("loaderror", { key: "bgm_x", type: "audio" });
  loader.finish({ failKeys: ["bgm_x"] });

  assert.equal(isHidden(els), true);
  scene.events.emit("create");
  assert.equal(scene.scene.paused, false);
});

test("later background loads do not bring the loading screen back", () => {
  const { loader, els, timers } = attachWithTwoFiles();
  loader.start();
  loader.finish();

  loader.audio("bgm", "/bgm.mp3");
  loader.start();
  loader.emit("progress", 0.3);
  timers.advance(STALL_MS * 2);
  assert.equal(isHidden(els), true);
  assert.equal(isHidden(els, "loading-hint"), true);
  assert.equal(loader.listenerCount("progress"), 0);
});

test("loading screen is hidden right away when nothing needs loading", () => {
  const { scene } = createFakeScene();
  const { doc, els } = createFakeLoadingDocument();
  attachLoadingScreen(scene, { doc, translate: identity });
  assert.equal(isHidden(els), true);
});

test("game preload queues phase 1 BGM only and fetches phase 2/3 after create", async () => {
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
  assert.equal(net.requests.length, 0);

  scene.events.emit("create");
  await flush();
  assert.deepEqual(net.requests.map((r) => r.url), ["assets/audio/game_bgm_phase2.mp3"]);
});

test("menu preload fetches the menu BGM after create instead of blocking on it", async () => {
  const { scene, loader } = createFakeScene();
  preloadMenu(scene);
  assert.ok(!loader.queuedKeys().includes("bgm_menu"));
  loader.start();
  loader.finish();
  scene.events.emit("create");
  await flush();
  assert.equal(net.callsFor("mainmenu_bgm.mp3"), 1);
});

test("a required sound that 'loads' but is not decodable (e.g. an HTML fallback page) is treated as a failure", () => {
  const { scene, loader, els } = attachWithTwoFiles({ isOptionalFile: (f) => f.key.startsWith("bgm_") });
  loader.start();
  // Phaser는 디코딩 실패에 loaderror를 내지 않고 complete한다. 캐시에만 없다.
  loader.finish({ failKeys: ["a"] });

  assert.equal(isHidden(els), false);
  assert.equal(els["loading-hint"].textContent, "loading.failed");
  assert.equal(isHidden(els, "loading-retry"), false);
  scene.events.emit("create");
  assert.equal(scene.scene.paused, true);
});

test("a required failure plus another stalled file shows the retry right away and keeps it", () => {
  const { loader, els, timers } = attachWithTwoFiles({ isOptionalFile: (f) => f.key.startsWith("bgm_") });
  loader.start();
  loader.emit("loaderror", { key: "a", type: "audio" }); // sfx_hit 연결 실패
  assert.equal(els["loading-hint"].textContent, "loading.failed");
  assert.equal(isHidden(els, "loading-retry"), false);

  // 다른 파일(sfx_heal)은 응답이 멈춰 complete가 오지 않는다.
  timers.advance(STALL_MS * 3);
  loader.emit("fileprogress");
  timers.advance(STALL_MS * 3);
  assert.equal(els["loading-hint"].textContent, "loading.failed");
  assert.equal(isHidden(els, "loading-retry"), false);
  assert.equal(isHidden(els), false);
});

test("the slow hint goes away again when progress resumes", () => {
  const { loader, els, timers } = attachWithTwoFiles();
  loader.start();
  timers.advance(STALL_MS);
  assert.equal(isHidden(els, "loading-hint"), false);
  loader.emit("progress", 0.5);
  assert.equal(isHidden(els, "loading-hint"), true);
  assert.equal(isHidden(els, "loading-retry"), true);
});

test("works with Phaser's non-iterable loader list (Phaser.Structs.Set)", () => {
  const { scene, loader } = createFakeScene();
  const { doc, els } = createFakeLoadingDocument();
  loader.audio("sfx_hit", "/hit.mp3");
  const native = loader.list;
  loader.list = { entries: [...native], size: native.size }; // Symbol.iterator 없음
  assert.doesNotThrow(() => attachLoadingScreen(scene, { doc, translate: identity }));
  loader.list = native;

  loader.start();
  loader.finish({ failKeys: ["sfx_hit"] });
  assert.equal(els["loading-hint"].textContent, "loading.failed");
});
