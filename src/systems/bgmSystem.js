import { getSettings, setSetting, t } from "../i18n.js";

const BGM_SETTING_KEY = "bgm_enabled";
const DEFAULT_BGM_VOLUME = 0.25;
const DEFERRED_FADE_IN_MS = 600;
/** 이 시간 동안 데이터가 한 바이트도 오지 않으면 지연 BGM 요청을 끊는다(다음 요청 때 다시 시도). */
const DEFAULT_IDLE_TIMEOUT_MS = 20000;

/** 지연 로드 BGM의 key → url. loadDeferredBgm이 등록한다. */
const bgmSources = new Map();
/** key → Promise<boolean>. 씬과 판(run)에 상관없이 같은 키의 요청·디코딩을 한 번만 한다. */
const inflightLoads = new Map();

function decodeWithContext(scene, data) {
  const context = scene?.sound?.context;
  if (!context || typeof context.decodeAudioData !== "function") {
    return Promise.reject(new Error("Web Audio is not available"));
  }
  return new Promise((resolve, reject) => {
    // 콜백형과 Promise형을 모두 지원한다(두 번째 resolve는 무시된다).
    const result = context.decodeAudioData(data, resolve, reject);
    if (result && typeof result.then === "function") result.then(resolve, reject);
  });
}

/** Web Audio(사운드 매니저에 decodeAudioData가 있는 context)일 때만 fetch+디코딩 경로를 쓴다. */
function sceneUsesWebAudio(scene) {
  const context = scene?.sound?.context;
  return !!(context && typeof context.decodeAudioData === "function");
}

const defaultLoadingDeps = {
  fetch: (...args) => globalThis.fetch(...args),
  decode: decodeWithContext,
  usesWebAudio: sceneUsesWebAudio,
  idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
  /** HTML5 Audio(Phaser 로더) 경로는 바이트 단위 진행을 알 수 없어 전체 시간으로 끊는다. */
  loaderTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS * 3,
  setTimeout: (...args) => globalThis.setTimeout(...args),
  clearTimeout: (...args) => globalThis.clearTimeout(...args),
};
let loadingDeps = { ...defaultLoadingDeps };

/** 테스트용: fetch/decode/타이머를 바꾼다. 인자 없이 부르면 기본값으로 되돌리고 등록·진행 기록도 비운다. */
export function configureBgmLoading(overrides) {
  loadingDeps = overrides ? { ...loadingDeps, ...overrides } : { ...defaultLoadingDeps };
  if (!overrides) {
    bgmSources.clear();
    inflightLoads.clear();
  }
}

function ensureBgmState(scene) {
  if (!scene._bgm) {
    scene._bgm = {
      currentKey: null,
      currentSound: null,
      sounds: {},
      crossfadeTween: null,
      fadeOutTween: null,
      // BGM 명령(play/switch/stop)마다 올라간다. 지연 로드가 끝났을 때 그 사이 다른 명령이
      // 있었으면(게임오버, 재시작, 다음 페이즈) 재생하지 않는다.
      generation: 0,
      pending: null,
    };
  }
  return scene._bgm;
}

function nextGeneration(bgm) {
  bgm.generation += 1;
  bgm.pending = null;
  return bgm.generation;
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
  nextGeneration(bgm);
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
  nextGeneration(bgm);
  bgm.currentKey = key;

  const target = initSceneBgm(scene, key);
  if (!target) {
    // 아직 로드 전: 이전 곡은 멈추고, 로드가 끝나면 이어서 재생한다.
    stopSceneBgm(scene, 0);
    requestPendingBgm(scene, key);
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
  nextGeneration(bgm);
  bgm.currentKey = nextKey;

  if (!getBgmEnabled()) {
    return null;
  }

  const nextSound = initSceneBgm(scene, nextKey);
  if (!nextSound) {
    // 다음 페이즈 BGM이 아직 로드 중이면 음악 없이 진행하다 로드되면 재생한다.
    stopSceneBgm(scene, fadeMs);
    requestPendingBgm(scene, nextKey);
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
 * 지금 재생하려는 곡이 아직 없을 때: 로드를 요청하고, 끝났을 때 그 사이 다른 BGM 명령이
 * 없었을 때만(같은 판·같은 페이즈) 페이드인으로 재생한다.
 */
function requestPendingBgm(scene, key) {
  if (!getBgmEnabled()) return;
  const bgm = ensureBgmState(scene);
  const pending = { key, generation: bgm.generation };
  bgm.pending = pending;
  ensureBgmLoaded(scene, key).then((loaded) => {
    if (bgm.pending !== pending || bgm.generation !== pending.generation) return;
    if (!loaded) {
      // HTML5 Audio 경로에서 제한 시간이 지났지만 파일은 아직 로더에 남아 있으면(늦은 응답),
      // 같은 판·같은 페이즈인 동안 계속 기다린다. 받는 중인 파일은 다시 요청되지 않는다.
      if (!loadingDeps.usesWebAudio(scene) && scene.load && loaderHasFile(scene.load, key)) {
        requestPendingBgm(scene, key);
      }
      return;
    }
    if (bgm.currentKey !== key || !getBgmEnabled()) return;
    if (scene.sys && typeof scene.sys.isActive === "function" && !scene.sys.isActive()) return;
    bgm.pending = null;
    fadeInBgm(scene, key);
  });
}

function fadeInBgm(scene, key, fadeMs = DEFERRED_FADE_IN_MS) {
  const played = playSceneBgm(scene, key);
  if (!played || !fadeMs || fadeMs <= 0 || !scene.tweens) return played;

  const bgm = ensureBgmState(scene);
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

function resolveBgmUrl(scene, url) {
  if (/^(?:blob:|data:|https?:\/\/|\/)/.test(url)) return url;
  // Phaser 로더와 같은 규칙: main.js의 loader.baseURL("/")을 앞에 붙인다.
  return `${scene?.load?.baseURL || ""}${url}`;
}

/** 받는 동안 idleTimeoutMs 넘게 데이터가 오지 않으면 요청을 끊고 실패로 끝낸다. */
function fetchArrayBuffer(url) {
  const deps = loadingDeps;
  return new Promise((resolve, reject) => {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let timer = null;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      deps.clearTimeout(timer);
      fn(value);
    };
    const arm = () => {
      deps.clearTimeout(timer);
      timer = deps.setTimeout(() => {
        if (controller) controller.abort();
        finish(reject, new Error(`BGM download stalled: ${url}`));
      }, deps.idleTimeoutMs);
    };

    arm();
    (async () => {
      const response = await deps.fetch(url, controller ? { signal: controller.signal } : {});
      if (!response.ok) throw new Error(`BGM download failed (${response.status}): ${url}`);
      const reader = response.body && response.body.getReader ? response.body.getReader() : null;
      if (!reader) return response.arrayBuffer();

      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (settled) return null;
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
        arm();
      }
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return out.buffer;
    })().then(
      (data) => finish(resolve, data),
      (err) => finish(reject, err)
    );
  });
}

/**
 * HTML5 Audio(audio.disableWebAudio 등)일 때: 캐시 형식이 Web Audio와 달라 직접 디코딩할 수
 * 없으므로 씬의 Phaser 로더로 받는다. 로더가 이미 다른 파일을 받는 중이면 그 배치에 합류한다.
 * 씬이 종료되거나 loaderTimeoutMs가 지나면 false로 끝낸다(진행 중 기록이 영원히 남지 않게).
 */
function loadWithPhaserLoader(scene, key, url) {
  const loader = scene?.load;
  if (!loader || typeof loader.audio !== "function") return Promise.resolve(false);
  const deps = loadingDeps;
  const keyEvent = `filecomplete-audio-${key}`;
  return new Promise((resolve) => {
    let timer = null;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      deps.clearTimeout(timer);
      loader.off(keyEvent, onKeyComplete);
      loader.off("loaderror", onLoadError);
      loader.off("complete", onBatchComplete);
      scene.events?.off?.("shutdown", onShutdown);
      resolve(ok);
    };
    // 트랙별 완료: 같은 배치의 다른 곡이 늦어도 이 곡이 캐시에 들어오면 바로 끝난다.
    const onKeyComplete = () => finish(isBgmLoaded(scene, key));
    const onLoadError = (file) => {
      if (file && file.key === key) finish(false);
    };
    // 디코딩 실패는 키 이벤트도 loaderror도 없다. 배치가 끝났는데 캐시에도 큐에도 없으면 실패.
    const onBatchComplete = () => {
      if (isBgmLoaded(scene, key)) finish(true);
      else if (!loaderHasFile(loader, key)) finish(false);
    };
    const onShutdown = () => finish(false);
    timer = deps.setTimeout(() => finish(false), deps.loaderTimeoutMs);
    loader.on(keyEvent, onKeyComplete);
    loader.on("loaderror", onLoadError);
    loader.on("complete", onBatchComplete);
    scene.events?.once?.("shutdown", onShutdown);
    // 같은 key가 이미 큐에 있거나 받는 중이면 Phaser가 중복 추가하지 않고, 위 키 이벤트로 함께 끝난다.
    loader.audio(key, url);
    loader.start();
  });
}

function setEntries(set) {
  if (!set) return [];
  return Array.isArray(set.entries) ? set.entries : [...set];
}

/** Phaser 로더가 key 파일을 아직 큐에 두었거나 받는 중인지(Phaser.Structs.Set은 이터러블이 아니다). */
function loaderHasFile(loader, key) {
  return [loader.list, loader.inflight, loader.queue].some((set) =>
    setEntries(set).some((file) => file && file.key === key)
  );
}

/**
 * key의 BGM이 오디오 캐시에 들어오면 true, 실패·멈춤·출처 미등록이면 false로 끝난다.
 * 이미 캐시에 있으면 바로 true. 같은 key의 요청이 진행 중이면 그 요청을 함께 기다린다.
 */
export function ensureBgmLoaded(scene, key) {
  if (isBgmLoaded(scene, key)) return Promise.resolve(true);
  if (inflightLoads.has(key)) return inflightLoads.get(key);
  const url = bgmSources.get(key);
  if (!url) return Promise.resolve(false);

  const cache = scene.cache.audio;
  const deps = loadingDeps;
  const request = deps.usesWebAudio(scene)
    ? fetchArrayBuffer(resolveBgmUrl(scene, url))
        .then((data) => deps.decode(scene, data))
        .then((audioBuffer) => {
          if (!cache.exists(key)) cache.add(key, audioBuffer);
          return true;
        })
    : loadWithPhaserLoader(scene, key, url);
  const load = request
    .catch((err) => {
      console.warn(`[bgm] ${key} not loaded; continuing without it`, err);
      return false;
    })
    .finally(() => {
      inflightLoads.delete(key);
    });
  inflightLoads.set(key, load);
  return load;
}

/** 재생 시점에 캐시에 없으면 다시 받을 수 있도록 BGM의 key → url을 등록한다. */
export function registerBgmSources(entries) {
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    if (entry && entry.key && entry.url) bgmSources.set(entry.key, entry.url);
  }
}

/**
 * 플레이 중 백그라운드로 BGM을 순서대로 미리 받는다. 게임 진행은 막지 않는다.
 * 한 곡이 실패하거나 멈추면(idle 타임아웃) 건너뛰고 다음 곡을 받는다. 페이즈 진입 때
 * 필요한 곡은 이 순서와 별개로 바로 요청되고, 같은 key면 진행 중인 요청을 공유한다.
 * @param {Phaser.Scene} scene
 * @param {{ key: string, url: string }[]} entries
 * @returns {Promise<void>}
 */
export async function loadDeferredBgm(scene, entries) {
  if (!scene?.cache?.audio || !Array.isArray(entries)) return;
  const list = entries.filter((entry) => entry && entry.key && entry.url);
  registerBgmSources(list);
  for (const entry of list) {
    await ensureBgmLoaded(scene, entry.key);
  }
}
