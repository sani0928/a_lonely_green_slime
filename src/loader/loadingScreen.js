/** 로딩 화면(index.html #loading-screen)을 Phaser 로더의 실제 진행률에 연결한다. */
import { t } from "../i18n.js";

const HIDDEN_CLASS = "is-hidden";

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
  };
}

function render(els, percent) {
  if (els.fill) els.fill.style.width = `${percent}%`;
  if (els.percent) els.percent.textContent = `${percent}%`;
  if (els.bar && els.bar.setAttribute) els.bar.setAttribute("aria-valuenow", String(percent));
}

export function hideLoadingScreen(doc = globalThis.document) {
  const els = getElements(doc);
  if (!els) return;
  els.root.classList.add(HIDDEN_CLASS);
  els.root.setAttribute("aria-hidden", "true");
}

function showLoadingScreen(els, messageText) {
  if (els.message && messageText) els.message.textContent = messageText;
  render(els, 0);
  els.root.classList.remove(HIDDEN_CLASS);
  els.root.setAttribute("aria-hidden", "false");
}

/**
 * scene.load의 다음 로드 한 번(start → progress → complete)을 로딩 화면에 표시한다.
 * preload에서 파일을 모두 큐에 넣은 뒤 호출한다.
 * 받을 파일이 없으면(모두 캐시됨) 화면을 띄우지 않는다. 한 번 끝나면 리스너를 떼므로
 * 이후 백그라운드 로드(지연 BGM)는 화면에 나타나지 않는다.
 * @param {Phaser.Scene} scene
 * @param {{ messageKey?: string, doc?: Document, translate?: (key: string) => string }} [options]
 */
export function attachLoadingScreen(scene, options = {}) {
  const loader = scene?.load;
  const doc = options.doc ?? globalThis.document;
  const translate = options.translate ?? t;
  const els = getElements(doc);
  if (!loader || !els) return;
  // 큐가 비면 Phaser는 로더를 시작하지 않고 바로 create로 넘어간다(start 이벤트 없음).
  if (!loader.list || loader.list.size === 0) {
    hideLoadingScreen(doc);
    return;
  }

  const onProgress = (value) => render(els, toLoadingPercent(value));
  const onStart = () => {
    if (!loader.totalToLoad) {
      hideLoadingScreen(doc);
      return;
    }
    showLoadingScreen(els, translate(options.messageKey || "loading.default"));
  };
  const onComplete = () => {
    loader.off("progress", onProgress);
    loader.off("start", onStart);
    render(els, 100);
    hideLoadingScreen(doc);
  };

  loader.once("start", onStart);
  loader.on("progress", onProgress);
  loader.once("complete", onComplete);
}
