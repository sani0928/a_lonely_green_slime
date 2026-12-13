import { t } from "../i18n.js";

/** One badge and one authoritative request at a time, scoped to MainMenu. */
export function mountMenuSession(loadAccount, loadEvent) {
  const menu = document.getElementById("game-container");
  const badge = document.createElement("span");
  badge.className = "google-session";
  badge.setAttribute("role", "status");
  badge.textContent = t("event.googleSignedIn");
  badge.hidden = true;
  menu.append(badge);

  let renderEvent;
  let request;
  let expiry;
  let disposed = false;

  function reset() {
    request?.abort();
    clearTimeout(expiry);
    badge.hidden = true;
    renderEvent?.(undefined); // Clear stale actions while checking.
  }

  async function refresh(canRetry = true) {
    if (disposed) return;
    reset();
    request = new AbortController();
    const { signal } = request;
    const started = Date.now();
    // The event endpoint already checks the Google account on OAuth return.
    const load = renderEvent ? loadEvent : loadAccount;
    const status = await load(signal).catch(() => null);
    if (signal.aborted) return;
    if (typeof status?.authenticated !== "boolean") {
      renderEvent?.(null);
      return;
    }
    if (status.authenticated && !status.signup_required) {
      // Older servers omit the lifetime. Never infer login from a local Player.
      if (status.session_remaining_ms !== undefined) {
        // Time before the DB check is already reflected in the lifetime.
        const received = Date.now();
        const checked = status.session_checked_at_ms;
        const comparable = Number.isFinite(checked) && started <= checked && checked <= received;
        const remaining = status.session_remaining_ms - (comparable ? received - checked : 0);
        if (!Number.isFinite(status.session_remaining_ms) || remaining <= 0) {
          renderEvent?.({ ...status, authenticated: false, active_run_id: null });
          return;
        }
        // With clock skew or a legacy server, the response may already be
        // expired. Confirm once only if the request lasted at least its TTL.
        if (!comparable && received - started >= remaining) {
          if (canRetry) return refresh(false);
          renderEvent?.(null);
          return;
        }
        // A larger setTimeout overflows to a near-zero delay in browsers.
        expiry = setTimeout(refresh, Math.min(remaining, 2_147_483_647));
      }
      badge.hidden = false;
    }
    renderEvent?.(status);
  }

  // Focus and visibilitychange often arrive together on a tab switch.
  let away = false;
  function leave() {
    away = true;
  }
  function resume() {
    if (away && !document.hidden) {
      away = false;
      refresh();
    }
  }
  function visibilityChanged() {
    if (document.hidden) {
      leave();
      reset();
    } else resume();
  }
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  window.addEventListener("blur", leave, options);
  window.addEventListener("focus", resume, options);
  window.addEventListener("pagehide", leave, options);
  window.addEventListener("pageshow", resume, options);
  document.addEventListener("visibilitychange", visibilityChanged, options);

  return {
    refresh,
    openEvent(title, render) {
      title.after(badge);
      renderEvent = render;
      refresh();
    },
    closeEvent() {
      renderEvent = null;
      menu.append(badge);
    },
    dispose() {
      disposed = true;
      renderEvent = null;
      reset();
      badge.remove();
      listeners.abort();
    },
  };
}
