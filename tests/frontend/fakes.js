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

export function createFakeScene({ loaded = [] } = {}) {
  const cacheKeys = new Set(loaded);
  const sounds = [];

  const loader = Object.assign(createEmitter(), {
    list: new Set(),
    totalToLoad: 0,
    starts: 0,
    audio(key, url) {
      if (!cacheKeys.has(key)) this.list.add({ type: "audio", key, url });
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
    /** 큐에 있는 파일을 모두 끝낸다. failKeys에 든 키는 실패 처리. */
    finish({ failKeys = [] } = {}) {
      const files = [...this.list];
      this.list.clear();
      files.forEach((file, i) => {
        if (file.type === "audio" && !failKeys.includes(file.key)) cacheKeys.add(file.key);
        this.emit("progress", (i + 1) / files.length);
      });
      this.emit("complete", this);
    },
  });

  const scene = {
    load: loader,
    events: createEmitter(),
    cache: { audio: { exists: (key) => cacheKeys.has(key) } },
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
  return { scene, loader, sounds, playing };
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
}

export function createFakeLoadingDocument() {
  const ids = ["loading-screen", "loading-bar", "loading-bar-fill", "loading-message", "loading-percent"];
  const els = Object.fromEntries(ids.map((id) => [id, new FakeElement(id)]));
  return {
    els,
    doc: { getElementById: (id) => els[id] || null },
  };
}
