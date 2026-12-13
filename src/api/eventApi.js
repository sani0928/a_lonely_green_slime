import { API_BASE_URL } from "./baseUrl.js";

export const localGoogleLogin = import.meta.env?.LOCAL_GOOGLE_LOGIN === true;
const localKeyName = "slime.localOAuthKey";

function localHeaders() {
  if (!localGoogleLogin) return {};
  const key = localStorage.getItem(localKeyName);
  return key ? { "X-Slime-Local-Key": key } : {};
}

// On the public site the API's host-only cookie is invisible to the game page.
async function csrfToken(signal) {
  const response = await fetch(`${API_BASE_URL}/api/players/csrf/`, {
    credentials: "include", cache: "no-store", signal, headers: localHeaders(),
  });
  if (!response.ok) throw Object.assign(new Error("CSRF request failed."), { status: response.status });
  const { csrf_token } = await response.json();
  if (!csrf_token) throw new Error("Missing CSRF token.");
  return csrf_token;
}

async function request(path, options = {}) {
  const headers = new Headers({ ...options.headers, ...localHeaders() });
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
export const eventReturnPath = () => localGoogleLogin && window.location.pathname === "/ko/" ? "/ko/" : "/";
export const googleEventLogin = async () => {
  const origin = localGoogleLogin ? "" : window.location.origin;
  const returnTo = `${origin}${eventReturnPath()}?event_signup=1`;
  const login = `${API_BASE_URL}/auth/google/login/?next=${encodeURIComponent(returnTo)}`;
  if (!localGoogleLogin) return window.location.assign(login);
  // Browser storage is scoped to the exact origin, including its port.
  const key = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
  const response = await fetch(login, {
    credentials: "same-origin", cache: "no-store", redirect: "error",
    headers: { "X-Slime-Local-Key": key },
  });
  const location = response.headers.get("location");
  if (!response.ok || !location || new URL(location).origin !== "https://accounts.google.com") {
    throw new Error("Local Google login is not configured.");
  }
  localStorage.setItem(localKeyName, key);
  window.location.assign(location);
};
export async function googleEventLogout() {
  await request("/auth/logout/", { method: "POST", body: "{}" });
  if (localGoogleLogin) localStorage.removeItem(localKeyName);
  storeEventRun(null);
  window.location.replace(eventReturnPath());
}
