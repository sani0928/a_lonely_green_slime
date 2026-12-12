/**
 * Phaser는 오디오 캐시에 없는 키를 sound.play/add 하면 예외를 던진다. 효과음 재생은 여러
 * 시스템에 흩어져 있으므로, 게임 전역 사운드 매니저의 play를 한 번 감싸 캐시에 없는 키는
 * 조용히 건너뛴다(로드 실패한 효과음 때문에 게임이 멈추지 않게).
 */
const GUARD_FLAG = "__slimeSafePlayInstalled";

export function installSafeSoundPlayback(scene) {
  const manager = scene?.sound;
  const cache = scene?.cache?.audio;
  if (!manager || typeof manager.play !== "function" || !cache || manager[GUARD_FLAG]) return;

  const originalPlay = manager.play;
  manager.play = function safePlay(key, extra) {
    if (typeof key === "string" && !cache.exists(key)) {
      console.warn(`[sound] "${key}" is not loaded; skipping`);
      return false;
    }
    return originalPlay.call(this, key, extra);
  };
  manager[GUARD_FLAG] = true;
}
