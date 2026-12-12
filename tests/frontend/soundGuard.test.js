import assert from "node:assert/strict";
import test from "node:test";

import { createAudioCache } from "./fakes.js";
import { installSafeSoundPlayback } from "../../src/systems/soundGuard.js";

function createScene(loaded) {
  const played = [];
  const sound = {
    play(key) {
      // Phaser처럼 캐시에 없는 키는 예외를 던진다.
      if (!cache.exists(key)) throw new Error(`Audio key "${key}" not found in cache`);
      played.push(key);
      return true;
    },
  };
  const cache = createAudioCache(loaded);
  return { scene: { sound, cache: { audio: cache } }, played };
}

test("playing a sound that never made it into the cache is skipped instead of throwing", () => {
  const { scene, played } = createScene(["sfx_heal"]);
  installSafeSoundPlayback(scene);

  assert.doesNotThrow(() => scene.sound.play("sfx_hit", { volume: 0.3 }));
  assert.equal(scene.sound.play("sfx_hit"), false);
  assert.equal(scene.sound.play("sfx_heal"), true);
  assert.deepEqual(played, ["sfx_heal"]);
});

test("installing the guard twice does not wrap play twice", () => {
  const { scene } = createScene([]);
  installSafeSoundPlayback(scene);
  const wrapped = scene.sound.play;
  installSafeSoundPlayback(scene);
  assert.equal(scene.sound.play, wrapped);
});
