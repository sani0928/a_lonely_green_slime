/** Phaser 없이 bgmSystem/loader를 검증하기 위한 최소 가짜 객체들. */

export function installMemoryLocalStorage() {
  const store = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
      clear: () => store.clear(),
    },
  });
}

function createEmitter() {
  const handlers = new Map();
  return {
    on(evt, fn) {
      if (!handlers.has(evt)) handlers.set(evt, []);
      handlers.get(evt).push({ fn, once: false });
      return this;
    },
    once(evt, fn) {
      if (!handlers.has(evt)) handlers.set(evt, []);
      handlers.get(evt).push({ fn, once: true });
      return this;
    },
    off(evt, fn) {
      const list = handlers.get(evt);
      if (list) handlers.set(evt, list.filter((h) => h.fn !== fn));
      return this;
    },
    emit(evt, ...args) {
      const list = handlers.get(evt) || [];
      handlers.set(evt, list.filter((h) => !h.once));
      for (const h of list) h.fn(...args);
    },
    listenerCount(evt) {
      return (handlers.get(evt) || []).length;
    },
  };
}

/** 씬 여러 개(재시작 전후 등)가 같은 오디오 캐시를 쓰도록 공유할 수 있다. */
export function createAudioCache(loaded = []) {
  const keys = new Set(loaded);
  return {
    keys,
    exists: (key) => keys.has(key),
    add: (key) => keys.add(key),
  };
}

export function createFakeScene({ loaded = [], audioCache = createAudioCache(loaded) } = {}) {
  const cacheKeys = audioCache.keys;
  let active = true;
  const sounds = [];

  const loader = Object.assign(createEmitter(), {
    list: new Set(),
    totalToLoad: 0,
    starts: 0,
    audio(key, url) {
      // Phaser처럼 캐시에 있거나 이미 큐에 있는 key는 다시 넣지 않는다.
      if (cacheKeys.has(key) || [...this.list].some((f) => f.key === key)) return;
      this.list.add({ type: "audio", key, url });
    },
    spritesheet(key, url) {
      this.list.add({ type: "spritesheet", key, url });
    },
    image(key, url) {
      this.list.add({ type: "image", key, url });
    },
    json(key, url) {
      this.list.add({ type: "json", key, url });
    },
    queuedKeys() {
      return [...this.list].map((f) => f.key);
    },
    start() {
      this.starts++;
      this.totalToLoad = this.list.size;
      this.emit("start", this);
    },
    /** 큐에 있는 파일을 모두 끝낸다. failKeys에 든 키는 디코딩 실패처럼 이벤트 없이 캐시에서 빠진다. */
    finish({ failKeys = [] } = {}) {
      const files = [...this.list];
      this.list.clear();
      files.forEach((file, i) => {
        if (file.type === "audio" && !failKeys.includes(file.key)) {
          cacheKeys.add(file.key);
          this.emit(`filecomplete-audio-${file.key}`, file.key, "audio");
        }
        this.emit("progress", (i + 1) / files.length);
      });
      this.emit("complete", this);
    },
    /** 배치 안의 파일 하나만 끝낸다(다른 파일은 계속 받는 중, complete 없음). */
    completeFile(key) {
      const file = [...this.list].find((f) => f.key === key);
      if (!file) throw new Error(`${key} is not queued`);
      this.list.delete(file);
      cacheKeys.add(key);
      this.emit(`filecomplete-audio-${key}`, key, "audio");
    },
    /** 배치 안의 파일 하나를 연결 실패로 끝낸다. */
    failFile(key) {
      const file = [...this.list].find((f) => f.key === key);
      if (!file) throw new Error(`${key} is not queued`);
      this.list.delete(file);
      this.emit("loaderror", file);
    },
  });

  const scene = {
    load: loader,
    events: createEmitter(),
    cache: { audio: audioCache },
    sys: { isActive: () => active },
    scene: {
      paused: false,
      pause() {
        this.paused = true;
      },
    },
    add: {
      graphics: () => ({
        fillStyle() {},
        fillRect() {},
        fillCircle() {},
        fillRoundedRect() {},
        lineStyle() {},
        strokeRect() {},
        strokeRoundedRect() {},
        generateTexture() {},
        clear() {},
        destroy() {},
      }),
    },
    sound: {
      add(key, config = {}) {
        if (!cacheKeys.has(key)) throw new Error(`Audio key "${key}" not found in cache`);
        const sound = {
          key,
          isPlaying: false,
          volume: config.volume ?? 1,
          play(cfg = {}) {
            this.isPlaying = true;
            if (typeof cfg.volume === "number") this.volume = cfg.volume;
          },
          stop() {
            this.isPlaying = false;
          },
          setVolume(v) {
            this.volume = v;
          },
        };
        sounds.push(sound);
        return sound;
      },
    },
  };

  const playing = () => sounds.filter((s) => s.isPlaying).map((s) => s.key);
  const setActive = (value) => {
    active = value;
  };
  return { scene, loader, sounds, playing, setActive };
}

class FakeElement {
  constructor(id) {
    this.id = id;
    this.style = {};
    this.textContent = "";
    this.attributes = {};
    const classes = new Set();
    this.classList = {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    };
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  addEventListener(type, fn) {
    this.listeners = this.listeners || {};
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }

  click() {
    for (const fn of (this.listeners && this.listeners.click) || []) fn();
  }
}

export function createFakeLoadingDocument() {
  const ids = [
    "loading-screen",
    "loading-bar",
    "loading-bar-fill",
    "loading-message",
    "loading-percent",
    "loading-hint",
    "loading-retry",
  ];
  const els = Object.fromEntries(ids.map((id) => [id, new FakeElement(id)]));
  return {
    els,
    doc: { getElementById: (id) => els[id] || null },
  };
}

/** 직접 시간을 진행시키는 타이머. */
export function createManualTimers() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now && timers.has(id)) {
          timers.delete(id);
          timer.fn();
        }
      }
    },
  };
}

/**
 * 응답 시점을 테스트가 정하는 fetch. respond(url)로 끝내고, fail(url)로 실패시킨다.
 * 끝내지 않은 요청은 abort 신호가 오면 AbortError로 끝난다(멈춘 다운로드).
 */
export function createControlledFetch() {
  const requests = [];
  const fetch = (url, init = {}) =>
    new Promise((resolve, reject) => {
      const request = { url, resolve, reject, aborted: false };
      requests.push(request);
      init.signal?.addEventListener?.("abort", () => {
        request.aborted = true;
        request.done = true;
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
    });
  const pendingFor = (url) => requests.find((r) => r.url.endsWith(url) && !r.done);
  return {
    fetch,
    requests,
    callsFor: (url) => requests.filter((r) => r.url.endsWith(url)).length,
    respond(url) {
      const request = pendingFor(url);
      if (!request) throw new Error(`no pending request for ${url}`);
      request.done = true;
      request.resolve({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) });
    },
    fail(url, status = 500) {
      const request = pendingFor(url);
      if (!request) throw new Error(`no pending request for ${url}`);
      request.done = true;
      request.resolve({ ok: false, status, arrayBuffer: async () => new ArrayBuffer(0) });
    },
  };
}

/** 대기 중인 Promise 콜백을 모두 돌린다. */
export async function flush() {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}
