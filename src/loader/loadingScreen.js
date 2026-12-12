/** 로딩 화면(index.html #loading-screen)을 Phaser 로더의 실제 진행률에 연결한다. */
import { t } from "../i18n.js";

const HIDDEN_CLASS = "is-hidden";
/** 이 시간 동안 진행이 없으면 "오래 걸린다" 안내와 다시 시도 버튼을 보인다. 로드는 계속된다. */
const DEFAULT_STALL_TIMEOUT_MS = 15000;

/** 0..1 진행률을 0..100 정수 퍼센트로. */
export function toLoadingPercent(progress) {
  const n = Number(progress);
  if (!Number.isFinite(n)) return 0;
  return Math.round(Math.min(1, Math.max(0, n)) * 100);
}

function getElements(doc) {
  const root = doc?.getElementById?.("loading-screen");
  if (!root) return null;
  return {
    root,
    bar: doc.getElementById("loading-bar"),
    fill: doc.getElementById("loading-bar-fill"),
    message: doc.getElementById("loading-message"),
    percent: doc.getElementById("loading-percent"),
    hint: doc.getElementById("loading-hint"),
    retry: doc.getElementById("loading-retry"),
  };
}

function render(els, percent) {
  if (els.fill) els.fill.style.width = `${percent}%`;
  if (els.percent) els.percent.textContent = `${percent}%`;
  if (els.bar && els.bar.setAttribute) els.bar.setAttribute("aria-valuenow", String(percent));
}

function setHidden(el, hidden) {
  if (!el) return;
  if (hidden) el.classList.add(HIDDEN_CLASS);
  else el.classList.remove(HIDDEN_CLASS);
}

/** 안내 문구와 다시 시도 버튼. text가 비면 둘 다 숨긴다. */
function showHint(els, text, retryLabel) {
  if (els.hint) {
    els.hint.textContent = text || "";
    setHidden(els.hint, !text);
  }
  if (els.retry) {
    if (retryLabel) els.retry.textContent = retryLabel;
    setHidden(els.retry, !text);
  }
}

export function hideLoadingScreen(doc = globalThis.document) {
  const els = getElements(doc);
  if (!els) return;
  els.root.classList.add(HIDDEN_CLASS);
  els.root.setAttribute("aria-hidden", "true");
}

function showLoadingScreen(els) {
  render(els, 0);
  els.root.classList.remove(HIDDEN_CLASS);
  els.root.setAttribute("aria-hidden", "false");
}

/** 보이는 문구와 진행 막대의 접근성 이름을 현재 locale로 맞춘다. */
function applyLocaleText(els, translate, messageKey) {
  if (els.message) els.message.textContent = translate(messageKey || "loading.default");
  if (els.bar && els.bar.setAttribute) els.bar.setAttribute("aria-label", translate("loading.label"));
}

/**
 * scene.load의 다음 로드 한 번(start → progress → complete)을 로딩 화면에 표시한다.
 * preload에서 파일을 모두 큐에 넣은 뒤 호출한다.
 * 받을 파일이 없으면(모두 캐시됨) 화면을 띄우지 않는다. 한 번 끝나면 리스너를 떼므로
 * 이후 백그라운드 로드(지연 BGM)는 화면에 나타나지 않는다.
 * - 진행이 stallTimeoutMs 동안 멈추면 안내와 다시 시도(새로고침) 버튼을 보인다.
 * - 필수 파일이 실패하면 화면을 닫지 않고 실패 안내와 다시 시도 버튼을 보인다(없는 효과음을
 *   재생하면 Phaser가 예외를 던지므로 그대로 진행할 수 없다). isOptionalFile이 true인 파일
 *   (예: BGM, bgmSystem이 나중에 다시 받는다)은 실패해도 진행한다. 로더가 완료해도 필수
 *   오디오가 캐시에 없으면(디코딩 실패) 실패로 본다. 실패는 정체보다 우선하며 되돌아가지 않는다.
 * @param {Phaser.Scene} scene
 * @param {{
 *   messageKey?: string,
 *   doc?: Document,
 *   translate?: (key: string) => string,
 *   isOptionalFile?: (file: { key: string, type: string }) => boolean,
 *   stallTimeoutMs?: number,
 *   setTimeout?: typeof setTimeout,
 *   clearTimeout?: typeof clearTimeout,
 *   reload?: () => void,
 * }} [options]
 */
export function attachLoadingScreen(scene, options = {}) {
  const loader = scene?.load;
  const doc = options.doc ?? globalThis.document;
  const translate = options.translate ?? t;
  const isOptionalFile = options.isOptionalFile ?? (() => false);
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  const setTimer = options.setTimeout ?? ((...args) => globalThis.setTimeout(...args));
  const clearTimer = options.clearTimeout ?? ((...args) => globalThis.clearTimeout(...args));
  const reload = options.reload ?? (() => globalThis.location?.reload());
  const els = getElements(doc);
  if (!loader || !els) return;
  // 큐가 비면 Phaser는 로더를 시작하지 않고 바로 create로 넘어간다(start 이벤트 없음).
  if (!loader.list || loader.list.size === 0) {
    hideLoadingScreen(doc);
    return;
  }

  applyLocaleText(els, translate, options.messageKey);
  if (els.retry && els.retry.addEventListener && !els.retry._loadingRetryBound) {
    els.retry._loadingRetryBound = true;
    els.retry.addEventListener("click", () => reload());
  }

  // 필수 오디오: 로더가 "완료"해도 디코딩에 실패했거나(예: 200 응답의 HTML 본문) 캐시에
  // 없으면 실패로 본다. Phaser는 이 경우 loaderror를 내지 않는다.
  // Phaser.Structs.Set은 이터러블이 아니고 entries 배열을 가진다.
  const queuedFiles = Array.isArray(loader.list.entries) ? loader.list.entries : [...loader.list];
  const requiredAudioKeys = queuedFiles
    .filter((file) => file && file.type === "audio" && !isOptionalFile(file))
    .map((file) => file.key);

  // 상태: "loading" → (진행 없음) "slow" → (진행 재개) "loading"
  //       어느 상태에서든 필수 파일 실패 → "failed" (되돌아가지 않음)
  let state = "loading";
  let stallTimer = null;
  const setState = (next) => {
    if (state === "failed") return;
    state = next;
    if (next === "failed") showHint(els, translate("loading.failed"), translate("loading.retry"));
    else if (next === "slow") showHint(els, translate("loading.slow"), translate("loading.retry"));
    else showHint(els, "");
  };
  const armStallTimer = () => {
    clearTimer(stallTimer);
    stallTimer = setTimer(() => setState("slow"), stallTimeoutMs);
  };
  const onActivity = () => {
    if (state === "slow") setState("loading");
    armStallTimer();
  };

  const onProgress = (value) => {
    render(els, toLoadingPercent(value));
    onActivity();
  };
  // 큰 파일 하나를 받는 동안에도 바이트가 들어오면 멈춘 것으로 보지 않는다.
  const onFileProgress = () => onActivity();
  // 필수 파일 하나가 실패하면 나머지가 멈춰 있어도 바로 실패 안내와 다시 시도 버튼을 보인다.
  const onLoadError = (file) => {
    if (file && isOptionalFile(file)) return;
    setState("failed");
  };
  const onStart = () => {
    if (!loader.totalToLoad) {
      hideLoadingScreen(doc);
      return;
    }
    showLoadingScreen(els);
    setState("loading");
    armStallTimer();
  };
  const onComplete = () => {
    clearTimer(stallTimer);
    loader.off("progress", onProgress);
    loader.off("fileprogress", onFileProgress);
    loader.off("loaderror", onLoadError);
    loader.off("start", onStart);
    render(els, 100);
    const audioCache = scene.cache?.audio;
    if (audioCache && requiredAudioKeys.some((key) => !audioCache.exists(key))) {
      setState("failed");
    }
    if (state === "failed") {
      // 로더가 끝나면 Phaser는 create로 넘어가므로, 화면 뒤에서 판이 흘러가지 않게 멈춘다.
      scene.events?.once?.("create", () => scene.scene?.pause?.());
      return;
    }
    hideLoadingScreen(doc);
  };

  loader.once("start", onStart);
  loader.on("progress", onProgress);
  loader.on("fileprogress", onFileProgress);
  loader.on("loaderror", onLoadError);
  loader.once("complete", onComplete);
}
