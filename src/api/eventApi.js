import { API_BASE_URL } from "./baseUrl.js";

// On the public site the API's host-only cookie is invisible to the game page.
async function csrfToken(signal) {
  const response = await fetch(`${API_BASE_URL}/api/players/csrf/`, {
    credentials: "include", cache: "no-store", signal,
  });
  if (!response.ok) throw Object.assign(new Error("CSRF request failed."), { status: response.status });
  const { csrf_token } = await response.json();
  if (!csrf_token) throw new Error("Missing CSRF token.");
  return csrf_token;
}

async function request(path, options = {}) {
  const headers = new Headers(options.headers);
  if (options.method === "POST") {
    headers.set("Content-Type", "application/json");
    headers.set("X-CSRFToken", await csrfToken(options.signal));
  }
  const response = await fetch(`${API_BASE_URL}${path}`, { ...options, credentials: "include", headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.detail || "Event request failed."), { status: response.status });
  return data;
}

export const getGoogleSession = (signal) => request("/auth/me/", { method: "GET", cache: "no-store", signal });
export const getEventStatus = (signal) => request("/api/events/current/", { method: "GET", cache: "no-store", signal });
export const getEventLeaderboard = () => request("/api/events/leaderboard/", { method: "GET" });
export const acceptEventConsent = () => request("/api/events/consent/", { method: "POST", body: "{}" });
export const createEventEntry = () => request("/api/events/entry/", { method: "POST", body: "{}" });
export const resumeEventRun = (runId, signal) => request("/api/events/resume/", {
  method: "POST", body: JSON.stringify({ run_id: runId }), signal,
});

const activeRunKey = "eventActiveRunId";
export function getStoredEventRun() {
  try { return sessionStorage.getItem(activeRunKey); } catch { return null; }
}

export function storeEventRun(runId) {
  try {
    if (runId) sessionStorage.setItem(activeRunKey, runId);
    else sessionStorage.removeItem(activeRunKey);
  } catch {}
}
export const completeEventSignup = (nickname) => request("/auth/signup/", { method: "POST", body: JSON.stringify({ nickname }) });
export const localGoogleLogin = import.meta.env?.LOCAL_GOOGLE_LOGIN === true;
export const eventReturnPath = () => localGoogleLogin && window.location.pathname === "/ko/" ? "/ko/" : "/";
export const googleEventLogin = () => {
  const origin = localGoogleLogin ? "" : window.location.origin;
  const returnTo = `${origin}${eventReturnPath()}?event_signup=1`;
  window.location.assign(`${API_BASE_URL}/auth/google/login/?next=${encodeURIComponent(returnTo)}`);
};
export async function googleEventLogout() {
  await request("/auth/logout/", { method: "POST", body: "{}" });
  storeEventRun(null);
  window.location.replace(eventReturnPath());
}
