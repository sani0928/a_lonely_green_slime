import { getSettings, setSetting, t } from "../i18n.js";

const BGM_SETTING_KEY = "bgm_enabled";
const DEFAULT_BGM_VOLUME = 0.25;
const DEFERRED_FADE_IN_MS = 600;

function ensureBgmState(scene) {
  if (!scene._bgm) {
    scene._bgm = {
      currentKey: null,
      currentSound: null,
      sounds: {},
      crossfadeTween: null,
      fadeOutTween: null,
    };
  }
  return scene._bgm;
}

function stopTween(tween) {
  if (tween && tween.stop) tween.stop();
}

function stopSound(sound) {
  if (!sound) return;
  if (sound.isPlaying && sound.stop) sound.stop();
  if (sound.setVolume) sound.setVolume(DEFAULT_BGM_VOLUME);
}

export function getBgmEnabled() {
  const raw = getSettings()[BGM_SETTING_KEY];
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    if (v === "false" || v === "0" || v === "off") return false;
    if (v === "true" || v === "1" || v === "on") return true;
  }
  return true;
}

export function setBgmEnabled(enabled) {
  setSetting(BGM_SETTING_KEY, !!enabled);
}

export function getBgmVolume() {
  return DEFAULT_BGM_VOLUME;
}

export function getBgmToggleLabel() {
  return `${t("common.bgm")}: ${getBgmEnabled() ? t("common.on") : t("common.off")}`;
}

export function resumeAudioContext(scene) {
  const context = scene?.sound?.context;
  if (!context || context.state !== "suspended" || typeof context.resume !== "function") {
    return Promise.resolve();
  }
  return context.resume().catch(() => {});
}

/** 오디오 캐시에 디코딩까지 끝난 BGM이 있는지. 없으면 sound.add가 예외를 던진다. */
export function isBgmLoaded(scene, key) {
  const cache = scene?.cache?.audio;
  return !!(cache && typeof cache.exists === "function" && cache.exists(key));
}

export function initSceneBgm(scene, key, options = {}) {
  if (!scene?.sound || !key) return null;
  const bgm = ensureBgmState(scene);
  if (bgm.sounds[key]) return bgm.sounds[key];
  if (!isBgmLoaded(scene, key)) return null;

  const sound = scene.sound.add(key, {
    loop: true,
    volume: getBgmVolume(),
    ...options,
  });
  if (sound && sound.setVolume) sound.setVolume(getBgmVolume());
  bgm.sounds[key] = sound;
  return sound;
}

export function stopSceneBgm(scene, fadeMs = 0) {
  const bgm = ensureBgmState(scene);
  stopTween(bgm.crossfadeTween);
  stopTween(bgm.fadeOutTween);
  bgm.crossfadeTween = null;
  bgm.fadeOutTween = null;

  const current = bgm.currentSound;
  if (!current) return;

  if (!fadeMs || fadeMs <= 0 || !scene?.tweens || !current.isPlaying) {
    stopSound(current);
    bgm.currentSound = null;
    return;
  }

  const from = typeof current.volume === "number" ? current.volume : getBgmVolume();
  bgm.fadeOutTween = scene.tweens.addCounter({
    from,
    to: 0,
    duration: fadeMs,
    ease: "Sine.easeOut",
    onUpdate: (tw) => {
      if (current.setVolume) current.setVolume(tw.getValue());
    },
    onComplete: () => {
      stopSound(current);
      bgm.fadeOutTween = null;
      if (bgm.currentSound === current) {
        bgm.currentSound = null;
      }
    },
  });
}

export function playSceneBgm(scene, key) {
  if (!scene?.sound || !key) return null;
  const bgm = ensureBgmState(scene);
  bgm.currentKey = key;

  const target = initSceneBgm(scene, key);
  if (!target) {
    // 아직 로드 전: 이전 곡은 멈추고, 로드가 끝나면 onBgmLoaded가 이어서 재생한다.
    stopSceneBgm(scene, 0);
    return null;
  }

  if (!getBgmEnabled()) {
    if (bgm.currentSound && bgm.currentSound !== target) {
      stopSound(bgm.currentSound);
      bgm.currentSound = null;
    }
    return null;
  }

  stopTween(bgm.crossfadeTween);
  stopTween(bgm.fadeOutTween);
  bgm.crossfadeTween = null;
  bgm.fadeOutTween = null;

  if (bgm.currentSound && bgm.currentSound !== target) {
    stopSound(bgm.currentSound);
  }

  const targetVol = getBgmVolume();
  if (!target.isPlaying) {
    target.play({ loop: true, volume: targetVol });
  } else if (target.setVolume) {
    target.setVolume(targetVol);
  }

  bgm.currentSound = target;
  return target;
}

export function switchSceneBgm(scene, nextKey, fadeMs = 800) {
  if (!scene?.sound || !nextKey) return null;
  const bgm = ensureBgmState(scene);
  if (bgm.currentKey === nextKey) {
    return playSceneBgm(scene, nextKey);
  }
  bgm.currentKey = nextKey;

  if (!getBgmEnabled()) {
    return null;
  }

  const nextSound = initSceneBgm(scene, nextKey);
  if (!nextSound) {
    // 다음 페이즈 BGM이 아직 로드 중이면 음악 없이 진행한다.
    stopSceneBgm(scene, fadeMs);
    return null;
  }

  const prevSound = bgm.currentSound;
  if (!prevSound || prevSound === nextSound) {
    return playSceneBgm(scene, nextKey);
  }

  stopTween(bgm.crossfadeTween);
  stopTween(bgm.fadeOutTween);
  bgm.crossfadeTween = null;
  bgm.fadeOutTween = null;

  const targetVol = getBgmVolume();
  if (!nextSound.isPlaying) {
    nextSound.play({ loop: true, volume: 0 });
  } else if (nextSound.setVolume) {
    nextSound.setVolume(0);
  }

  if (!fadeMs || fadeMs <= 0 || !scene.tweens) {
    stopSound(prevSound);
    if (nextSound.setVolume) nextSound.setVolume(targetVol);
    bgm.currentSound = nextSound;
    return nextSound;
  }

  bgm.crossfadeTween = scene.tweens.addCounter({
    from: 0,
    to: 1,
    duration: fadeMs,
    ease: "Sine.easeInOut",
    onUpdate: (tw) => {
      const p = tw.getValue();
      if (prevSound.setVolume) prevSound.setVolume(targetVol * (1 - p));
      if (nextSound.setVolume) nextSound.setVolume(targetVol * p);
    },
    onComplete: () => {
      stopSound(prevSound);
      if (nextSound.setVolume) nextSound.setVolume(targetVol);
      bgm.crossfadeTween = null;
    },
  });

  bgm.currentSound = nextSound;
  return nextSound;
}

export function applyBgmEnabled(scene, enabled) {
  if (!scene?.sound) return;
  const bgm = ensureBgmState(scene);
  setBgmEnabled(enabled);

  if (!enabled) {
    stopSceneBgm(scene, 150);
    return;
  }

  if (!bgm.currentKey) return;
  playSceneBgm(scene, bgm.currentKey);
}

/**
 * 지연 로드된 BGM이 캐시에 들어왔을 때 호출. 그 사이 해당 곡이 현재 곡으로 지정돼 있으면
 * 페이드인으로 재생을 시작한다.
 */
export function onBgmLoaded(scene, key, fadeMs = DEFERRED_FADE_IN_MS) {
  if (!scene?.sound || !key) return null;
  const bgm = ensureBgmState(scene);
  if (bgm.currentKey !== key || !getBgmEnabled()) return null;
  const sound = initSceneBgm(scene, key);
  if (!sound || (bgm.currentSound === sound && sound.isPlaying)) return null;

  const played = playSceneBgm(scene, key);
  if (!played || !fadeMs || fadeMs <= 0 || !scene.tweens) return played;

  const targetVol = getBgmVolume();
  if (played.setVolume) played.setVolume(0);
  bgm.crossfadeTween = scene.tweens.addCounter({
    from: 0,
    to: targetVol,
    duration: fadeMs,
    ease: "Sine.easeOut",
    onUpdate: (tw) => {
      if (played.setVolume) played.setVolume(tw.getValue());
    },
    onComplete: () => {
      if (played.setVolume) played.setVolume(targetVol);
      bgm.crossfadeTween = null;
    },
  });
  return played;
}

/**
 * 플레이 중 백그라운드로 BGM을 하나씩 순서대로 로드한다. 게임 진행은 막지 않으며,
 * 로드에 실패한 곡은 건너뛴다(그 곡 구간은 음악 없이 진행).
 * @param {Phaser.Scene} scene
 * @param {{ key: string, url: string }[]} entries
 */
export function loadDeferredBgm(scene, entries) {
  const loader = scene?.load;
  if (!loader || !Array.isArray(entries)) return;
  const all = entries.filter((entry) => entry && entry.key && entry.url);
  const queue = all.slice();
  // complete 이벤트가 어느 배치의 것이든 캐시에 들어온 곡은 모두 알린다(중복 호출은 무해).
  const notifyLoaded = () => {
    for (const entry of all) {
      if (isBgmLoaded(scene, entry.key)) onBgmLoaded(scene, entry.key);
    }
  };

  const next = () => {
    const entry = queue.shift();
    if (!entry) return;
    if (isBgmLoaded(scene, entry.key)) {
      onBgmLoaded(scene, entry.key);
      next();
      return;
    }
    // 씬이 종료되면 로더가 리스너를 모두 지우므로 체인도 함께 끊긴다.
    loader.once("complete", () => {
      notifyLoaded();
      next();
    });
    loader.audio(entry.key, entry.url);
    loader.start();
  };

  next();
}
