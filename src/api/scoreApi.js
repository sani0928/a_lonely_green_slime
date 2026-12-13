/** Score/leaderboard API helpers */
import { API_BASE_URL } from "./baseUrl.js";
import { GAME_VERSION } from "../config/constants.js";

export const MAX_SNAPSHOTS = 120;
const MAX_BYTES = 64 * 1024;
const credentialErrors = new Set(["credential_missing", "credential_expired", "credential_invalid"]);

export function playerLabel(player) {
  const name = player.display_name || player.nickname || "";
  return player.public_tag ? `${name} #${player.public_tag}` : name;
}

export function scoreRunBody(runId, { score, baseScore, isClear, playSeconds, playlog }) {
  const log = { ...playlog, snapshots: playlog.snapshots.slice(0, MAX_SNAPSHOTS) };
  const payload = {
    run_id: runId, score, base_score: baseScore, is_clear: isClear,
    play_seconds: playSeconds, client_version: GAME_VERSION, playlog: log,
  };
  const encoder = new TextEncoder();
  let body = JSON.stringify(payload);
  if (encoder.encode(body).length > MAX_BYTES) {
    // Keep every timing and kill sample needed for the server's cross-check.
    log.snapshots = log.snapshots.map(({ t_sec, kills }) => ({ t_sec, kills }));
    body = JSON.stringify(payload);
    if (encoder.encode(body).length > MAX_BYTES) throw new Error("Score payload too large");
  }
  return body;
}

async function request(path, { signal, ...options } = {}) {
  const response = await fetch(API_BASE_URL + path, {
    credentials: "include", cache: "no-store", signal: signal ?? AbortSignal.timeout?.(5000), ...options,
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw Object.assign(new Error("Ranking request failed"), {
      status: response.status, code: data.code, runStatus: data.run_status,
    });
  }
  return response.json();
}

export function createRankingClient() {
  let token;
  let pending;

  async function bootstrap(signal) {
    const data = await request("/api/players/csrf/", { signal });
    if (!data.csrf_token) throw new Error("Missing CSRF token");
    token = data.csrf_token;
    return data.scores_new_path_enabled === true;
  }

  async function write(path, body, { method = "POST", retrySubmission = false, signal } = {}) {
    let refreshed = false;
    for (;;) {
      try {
        return await request(path, {
          method, body, signal, headers: { "Content-Type": "application/json", "X-CSRFToken": token },
        });
      } catch (error) {
        if (!refreshed && error.status === 403 && error.code === "csrf_failed") {
          refreshed = true;
          if (await bootstrap(signal)) continue;
        }
        // Only a run submission has a durable, idempotent receipt.
        if (retrySubmission && (!error.status || error.status >= 500)) {
          retrySubmission = false;
          continue;
        }
        throw error;
      }
    }
  }

  async function initialize(signal) {
    if (window.location.hostname.endsWith(".vercel.app")) return { mode: "unavailable" };
    if (!await bootstrap(signal)) return { mode: "legacy" };
    let player;
    try {
      player = await request("/api/players/me/", { signal });
    } catch (error) {
      if (error.status !== 401 || !credentialErrors.has(error.code)) throw error;
      player = await write("/api/players/", "{}", { signal });
    }
    return { mode: "player", player };
  }

  async function initializeUnderLock(signal) {
    const locks = navigator.locks;
    return locks
      ? locks.request("als-player-init", { signal }, () => initialize(signal))
      : initialize(signal);
  }

  function prepare(signal = AbortSignal.timeout?.(5000)) {
    // Share one initialization between boot, nickname confirmation and this
    // round. Other tabs must recheck the cookie after acquiring the lock.
    pending ??= initializeUnderLock(signal).catch(error => ({ mode: "unavailable", error }));
    return pending;
  }

  async function rename(profile, name) {
    if (profile.mode === "player" && profile.player.display_name !== name) {
      profile.player = await write("/api/players/me/", JSON.stringify({ display_name: name }), {
        method: "PATCH",
      });
    }
  }

  async function start() {
    // A restart can require initialization as well as issuance. Bound both
    // together so play cannot get ahead of the server's five-second tolerance.
    const signal = AbortSignal.timeout?.(5000);
    const prepared = prepare(signal);
    pending = null;
    const profile = await prepared;
    if (profile.mode !== "player") return profile;
    try {
      const run = await write("/api/scores/runs/", "{}", { signal });
      if (!run.run_id) throw new Error("Missing score run");
      return { ...profile, run };
    } catch (error) {
      return { mode: "unavailable", error };
    }
  }

  async function submit(round, result) {
    const { mode, error, run } = await round;
    if (mode === "legacy") {
      submitPlayLog({
        ...result.playlog, anonymous_id: getOrCreateAnonymousId(), run_id: getNextRunId(),
        ended_at: new Date().toISOString(), play_seconds: Number(result.playSeconds.toFixed(2)),
        final_score: result.score, is_clear: result.isClear,
      }).catch(() => {});
      return submitScore(result.nickname, result.score, result.playSeconds);
    }
    if (mode !== "player") {
      throw Object.assign(new Error("Ranking unavailable"), { cause: error, unrecorded: true });
    }
    const body = scoreRunBody(run.run_id, result);
    return write(`/api/scores/runs/${run.run_id}/submit/`, body, { retrySubmission: true });
  }

  return { prepare, rename, start, submit };
}

export const ranking = createRankingClient();

const ANONYMOUS_ID_KEY = "als_anonymous_id";
const LEGACY_ANONYMOUS_SEQ_KEY = "als_anonymous_seq";
const LEGACY_RUN_SEQ_KEY = "als_run_seq";

function makeUniqueId(prefix) {
  try {
    if (typeof crypto !== "undefined" && crypto && crypto.randomUUID) {
      return `${prefix}_${crypto.randomUUID()}`;
    }
  } catch (_) {
    // Fallback below
  }

  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 12);
  return `${prefix}_${ts}_${rand}`;
}

function makeAnonymousId() {
  return makeUniqueId("anon");
}

function isLegacyAnonymousId(value) {
  return /^anon_\d+$/.test(String(value || ""));
}

export function getOrCreateAnonymousId() {
  try {
    const existing = localStorage.getItem(ANONYMOUS_ID_KEY);
    if (existing && !isLegacyAnonymousId(existing)) return existing;

    const generated = makeAnonymousId();
    localStorage.setItem(ANONYMOUS_ID_KEY, generated);
    localStorage.removeItem(LEGACY_ANONYMOUS_SEQ_KEY);
    return generated;
  } catch (_) {
    return makeAnonymousId();
  }
}

export function getNextRunId() {
  try {
    localStorage.removeItem(LEGACY_RUN_SEQ_KEY);
  } catch (_) {
    // ignore
  }
  return makeUniqueId("run");
}

export async function submitScore(nickname, score, playSeconds = null) {
  const url = `${API_BASE_URL}/api/scores/`;
  const payload = { nickname, score };
  if (playSeconds !== null && playSeconds !== undefined) {
    payload.play_seconds = playSeconds;
  }

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const message =
      data && data.detail ? data.detail : "Failed to submit score.";
    throw new Error(message);
  }

  return response.json();
}

export async function fetchLeaderboard(limit = 20, period = "30d") {
  const params = new URLSearchParams({ limit: String(limit), period });
  const url = `${API_BASE_URL}/api/scores/?${params}`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error("Leaderboard request failed");
  }

  const data = await response.json().catch(async () => {
    const fallbackText = await response.text().catch(() => "");
    throw new Error(
      `Invalid leaderboard response format. status=${response.status} body=${fallbackText.slice(0, 120)}`
    );
  });

  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.results)) return data.results;
  if (data && Array.isArray(data.items)) return data.items;
  return [];
}

export async function submitFeedback(content) {
  const response = await fetch(`${API_BASE_URL}/api/feedback/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const message = data?.detail || "Failed to send feedback.";
    throw new Error(message);
  }
  return response.json();
}

export async function submitPlayLog(payload) {
  const response = await fetch(`${API_BASE_URL}/api/playlogs/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload || {}),
  });

  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const message = data?.detail || "Failed to submit playlog.";
    throw new Error(message);
  }
  return response.json();
}
