import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";

import {
  createAudioCache,
  createControlledFetch,
  createFakeScene,
  createManualTimers,
  flush,
  installMemoryLocalStorage,
} from "./fakes.js";

installMemoryLocalStorage();
const {
  applyBgmEnabled,
  configureBgmLoading,
  isBgmLoaded,
  loadDeferredBgm,
  playSceneBgm,
  setBgmEnabled,
  stopSceneBgm,
  switchSceneBgm,
} = await import("../../src/systems/bgmSystem.js");

const PHASE2 = { key: "bgm_game_phase2", url: "assets/audio/game_bgm_phase2.mp3" };
const PHASE3 = { key: "bgm_game_phase3", url: "assets/audio/game_bgm_phase3.mp3" };
const IDLE_MS = 1000;

let net;
let timers;

beforeEach(() => {
  localStorage.clear();
  setBgmEnabled(true);
  configureBgmLoading();
  net = createControlledFetch();
  timers = createManualTimers();
  configureBgmLoading({
    fetch: net.fetch,
    usesWebAudio: () => true,
    decode: async () => ({ decoded: true }),
    idleTimeoutMs: IDLE_MS,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
});

/** 1판: Phase1 재생 중이고 Phase2·3을 백그라운드로 받기 시작한 상태. */
function startRun(audioCache) {
  const fake = createFakeScene({ audioCache });
  fake.scene.load.baseURL = "/";
  playSceneBgm(fake.scene, "bgm_game_phase1");
  loadDeferredBgm(fake.scene, [PHASE2, PHASE3]);
  return fake;
}

test("switching to a BGM that is not loaded yet does not throw and leaves silence", () => {
  const { scene, playing } = startRun(createAudioCache(["bgm_game_phase1"]));
  assert.deepEqual(playing(), ["bgm_game_phase1"]);

  assert.doesNotThrow(() => switchSceneBgm(scene, "bgm_game_phase2", 800));
  assert.deepEqual(playing(), []);
});

test("a phase BGM that finishes loading late starts playing if its phase is still active", async () => {
  const { scene, playing } = startRun(createAudioCache(["bgm_game_phase1"]));
  switchSceneBgm(scene, "bgm_game_phase2", 800);

  net.respond(PHASE2.url);
  await flush();
  assert.ok(isBgmLoaded(scene, "bgm_game_phase2"));
  assert.deepEqual(playing(), ["bgm_game_phase2"]);
});

test("a late phase BGM does not start after game over", async () => {
  const { scene, playing } = startRun(createAudioCache(["bgm_game_phase1"]));
  switchSceneBgm(scene, "bgm_game_phase2", 800);
  stopSceneBgm(scene, 250); // GameScene의 게임오버 처리

  net.respond(PHASE2.url);
  await flush();
  assert.ok(isBgmLoaded(scene, "bgm_game_phase2"));
  assert.deepEqual(playing(), []);
});

test("a late phase BGM from the previous run does not start in the next run", async () => {
  const audioCache = createAudioCache(["bgm_game_phase1"]);
  const run1 = startRun(audioCache);
  switchSceneBgm(run1.scene, "bgm_game_phase2", 800);

  // 재시작: 같은 Scene 인스턴스가 shutdown 후 다시 create된다.
  stopSceneBgm(run1.scene, 0);
  playSceneBgm(run1.scene, "bgm_game_phase1");
  loadDeferredBgm(run1.scene, [PHASE2, PHASE3]);

  net.respond(PHASE2.url);
  await flush();
  assert.deepEqual(run1.playing(), ["bgm_game_phase1"]);
});

test("a late phase 2 BGM does not start once phase 3 has begun", async () => {
  const { scene, playing } = startRun(createAudioCache(["bgm_game_phase1"]));
  switchSceneBgm(scene, "bgm_game_phase2", 0);
  switchSceneBgm(scene, "bgm_game_phase3", 0);

  net.respond(PHASE2.url);
  await flush();
  assert.deepEqual(playing(), []);

  net.respond(PHASE3.url);
  await flush();
  assert.deepEqual(playing(), ["bgm_game_phase3"]);
});

test("a BGM that is loaded before its phase does not interrupt the current track", async () => {
  const { scene, playing } = startRun(createAudioCache(["bgm_game_phase1"]));
  net.respond(PHASE2.url);
  await flush();
  net.respond(PHASE3.url);
  await flush();
  assert.deepEqual(playing(), ["bgm_game_phase1"]);

  switchSceneBgm(scene, "bgm_game_phase2", 0);
  assert.deepEqual(playing(), ["bgm_game_phase2"]);
});

test("background BGM is fetched one track at a time in order", async () => {
  startRun(createAudioCache(["bgm_game_phase1"]));
  assert.deepEqual(net.requests.map((r) => r.url), ["/assets/audio/game_bgm_phase2.mp3"]);

  net.respond(PHASE2.url);
  await flush();
  assert.deepEqual(net.requests.map((r) => r.url), [
    "/assets/audio/game_bgm_phase2.mp3",
    "/assets/audio/game_bgm_phase3.mp3",
  ]);
});

test("restarting while a track is loading shares the in-flight request instead of fetching it again", async () => {
  const audioCache = createAudioCache(["bgm_game_phase1"]);
  const run1 = startRun(audioCache);
  net.respond(PHASE2.url);
  await flush();
  assert.equal(net.callsFor(PHASE3.url), 1);

  // Phase3 로드 중 재시작: 이전 판의 씬은 shutdown에서 BGM을 멈춘다.
  stopSceneBgm(run1.scene, 0);
  const run2 = startRun(audioCache);
  await flush();
  switchSceneBgm(run2.scene, "bgm_game_phase3", 0);
  await flush();
  assert.equal(net.callsFor(PHASE2.url), 1);
  assert.equal(net.callsFor(PHASE3.url), 1);

  net.respond(PHASE3.url);
  await flush();
  assert.deepEqual(run2.playing(), ["bgm_game_phase3"]);
  assert.deepEqual(run1.playing(), []);
});

test("a cached BGM is used right away without another request", () => {
  const audioCache = createAudioCache(["bgm_game_phase1", "bgm_game_phase2", "bgm_game_phase3"]);
  const { scene, playing } = startRun(audioCache);
  assert.equal(net.requests.length, 0);
  switchSceneBgm(scene, "bgm_game_phase2", 0);
  assert.deepEqual(playing(), ["bgm_game_phase2"]);
});

test("a stalled download is abandoned so the next track still loads, and is retried when needed", async () => {
  const { scene, playing } = startRun(createAudioCache(["bgm_game_phase1"]));
  timers.advance(IDLE_MS);
  await flush();
  assert.equal(net.requests[0].aborted, true);
  assert.equal(net.callsFor(PHASE3.url), 1);

  // Phase2 진입: 멈췄던 곡을 다시 요청하고, 이번엔 받아서 재생한다.
  switchSceneBgm(scene, "bgm_game_phase2", 0);
  assert.equal(net.callsFor(PHASE2.url), 2);
  net.respond(PHASE2.url);
  await flush();
  assert.deepEqual(playing(), ["bgm_game_phase2"]);
});

test("a later phase is requested right away even while an earlier track is still stuck", async () => {
  const { scene, playing } = startRun(createAudioCache(["bgm_game_phase1"]));
  switchSceneBgm(scene, "bgm_game_phase3", 0);
  assert.equal(net.callsFor(PHASE3.url), 1);

  net.respond(PHASE3.url);
  await flush();
  assert.deepEqual(playing(), ["bgm_game_phase3"]);
});

test("a failed download leaves silence and the game goes on", async () => {
  const { scene, playing } = startRun(createAudioCache(["bgm_game_phase1"]));
  switchSceneBgm(scene, "bgm_game_phase2", 0);
  net.fail(PHASE2.url, 404);
  await flush();
  assert.equal(isBgmLoaded(scene, "bgm_game_phase2"), false);
  assert.deepEqual(playing(), []);
  assert.equal(net.callsFor(PHASE3.url), 1);
});

test("a late BGM stays silent while BGM is off and plays once it is turned back on", async () => {
  setBgmEnabled(false);
  const { scene, playing } = startRun(createAudioCache(["bgm_game_phase1"]));
  switchSceneBgm(scene, "bgm_game_phase2", 0);
  net.respond(PHASE2.url);
  await flush();
  assert.deepEqual(playing(), []);

  applyBgmEnabled(scene, true);
  assert.deepEqual(playing(), ["bgm_game_phase2"]);
});

test("a late BGM does not start in a scene that has shut down", async () => {
  const { scene, playing, setActive } = startRun(createAudioCache(["bgm_game_phase1"]));
  switchSceneBgm(scene, "bgm_game_phase2", 0);
  setActive(false);
  net.respond(PHASE2.url);
  await flush();
  assert.deepEqual(playing(), []);
});

test("with HTML5 Audio (no Web Audio) deferred BGM goes through the Phaser loader instead of fetch", async () => {
  configureBgmLoading({ usesWebAudio: () => false });
  const { scene, loader, playing } = startRun(createAudioCache(["bgm_game_phase1"]));
  assert.equal(net.requests.length, 0);
  assert.deepEqual(loader.queuedKeys(), ["bgm_game_phase2"]);

  switchSceneBgm(scene, "bgm_game_phase2", 0);
  assert.deepEqual(loader.queuedKeys(), ["bgm_game_phase2"]); // 같은 키는 한 번만 큐에 들어간다

  loader.finish();
  await flush();
  assert.ok(isBgmLoaded(scene, "bgm_game_phase2"));
  assert.deepEqual(playing(), ["bgm_game_phase2"]);
  assert.deepEqual(loader.queuedKeys(), ["bgm_game_phase3"]);
  assert.equal(net.requests.length, 0);
});

test("with HTML5 Audio a failed loader download is skipped and can be retried later", async () => {
  configureBgmLoading({ usesWebAudio: () => false });
  const { scene, loader, playing } = startRun(createAudioCache(["bgm_game_phase1"]));
  loader.finish({ failKeys: ["bgm_game_phase2"] });
  await flush();
  assert.deepEqual(loader.queuedKeys(), ["bgm_game_phase3"]);

  switchSceneBgm(scene, "bgm_game_phase2", 0);
  loader.finish();
  await flush();
  assert.deepEqual(playing(), ["bgm_game_phase2"]);
});

test("with HTML5 Audio a scene shutdown or a stuck loader does not leave the load pending forever", async () => {
  configureBgmLoading({ usesWebAudio: () => false, loaderTimeoutMs: 5000 });
  const audioCache = createAudioCache(["bgm_game_phase1"]);
  const run1 = startRun(audioCache);
  run1.scene.events.emit("shutdown");
  await flush();

  // 다음 판은 진행 중 기록에 막히지 않고 새로 요청한다. 이번에는 로더가 멈춘다.
  const run2 = startRun(audioCache);
  await flush();
  assert.deepEqual(run2.loader.queuedKeys(), ["bgm_game_phase2"]);
  timers.advance(5000);
  await flush();
  assert.deepEqual(run2.loader.queuedKeys(), ["bgm_game_phase2", "bgm_game_phase3"]);
});

test("with HTML5 Audio, entering phase 3 while phase 2 is still loading plays phase 3 as soon as it arrives", async () => {
  configureBgmLoading({ usesWebAudio: () => false, loaderTimeoutMs: 5000 });
  const { scene, loader, playing } = startRun(createAudioCache(["bgm_game_phase1"]));
  switchSceneBgm(scene, "bgm_game_phase2", 0); // Phase 2 응답이 늦는다
  switchSceneBgm(scene, "bgm_game_phase3", 0);
  assert.deepEqual(loader.queuedKeys(), ["bgm_game_phase2", "bgm_game_phase3"]);

  loader.completeFile("bgm_game_phase3"); // 같은 배치의 Phase 2는 아직 받는 중
  await flush();
  assert.deepEqual(playing(), ["bgm_game_phase3"]);

  // 제한 시간이 지난 뒤 Phase 2가 끝나도 Phase 3를 끊거나 Phase 2를 틀지 않는다.
  timers.advance(5000);
  await flush();
  loader.finish();
  await flush();
  assert.ok(isBgmLoaded(scene, "bgm_game_phase2"));
  assert.deepEqual(playing(), ["bgm_game_phase3"]);
});

test("with HTML5 Audio, a phase 3 track already cached plays right away while phase 2 is stuck", async () => {
  configureBgmLoading({ usesWebAudio: () => false, loaderTimeoutMs: 5000 });
  const { scene, loader, playing } = startRun(createAudioCache(["bgm_game_phase1", "bgm_game_phase3"]));
  switchSceneBgm(scene, "bgm_game_phase2", 0);
  switchSceneBgm(scene, "bgm_game_phase3", 0);
  assert.deepEqual(playing(), ["bgm_game_phase3"]);
  assert.deepEqual(loader.queuedKeys(), ["bgm_game_phase2"]);
});

test("with HTML5 Audio, the current phase track still plays when it arrives after the time limit", async () => {
  configureBgmLoading({ usesWebAudio: () => false, loaderTimeoutMs: 5000 });
  const { scene, loader, playing } = startRun(createAudioCache(["bgm_game_phase1"]));
  switchSceneBgm(scene, "bgm_game_phase2", 0);
  timers.advance(5000);
  await flush();
  timers.advance(5000);
  await flush();
  assert.deepEqual(loader.queuedKeys().filter((k) => k === "bgm_game_phase2"), ["bgm_game_phase2"]);

  loader.completeFile("bgm_game_phase2");
  await flush();
  assert.deepEqual(playing(), ["bgm_game_phase2"]);
});

test("with HTML5 Audio, a late track does not play after game over", async () => {
  configureBgmLoading({ usesWebAudio: () => false, loaderTimeoutMs: 5000 });
  const { scene, loader, playing } = startRun(createAudioCache(["bgm_game_phase1"]));
  switchSceneBgm(scene, "bgm_game_phase2", 0);
  timers.advance(5000);
  await flush();
  stopSceneBgm(scene, 250); // 게임오버
  loader.completeFile("bgm_game_phase2");
  await flush();
  assert.deepEqual(playing(), []);
});

test("with HTML5 Audio, a connection error for one track does not hold up the others", async () => {
  configureBgmLoading({ usesWebAudio: () => false, loaderTimeoutMs: 5000 });
  const { scene, loader, playing } = startRun(createAudioCache(["bgm_game_phase1"]));
  loader.failFile("bgm_game_phase2");
  await flush();
  assert.deepEqual(loader.queuedKeys(), ["bgm_game_phase3"]);

  switchSceneBgm(scene, "bgm_game_phase3", 0);
  loader.completeFile("bgm_game_phase3");
  await flush();
  assert.deepEqual(playing(), ["bgm_game_phase3"]);
});
