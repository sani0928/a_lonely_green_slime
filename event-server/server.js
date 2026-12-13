import fs from "node:fs";
import http from "node:http";
import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { createClient } from "redis";
import { WebSocketServer } from "ws";
import { BALANCE, TICK_HZ } from "../src/core/balance.js";
import { EventGameCore } from "./game-core.js";
import { createResultStore, runKey } from "./result-store.js";

function loadLocalEnv(filename, inheritedKeys) {
  if (!fs.existsSync(filename)) return;
  for (const rawLine of fs.readFileSync(filename, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const separator = line.indexOf("=");
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim().replace(/^['"]|['"]$/g, "");
    if (key && !inheritedKeys.has(key)) process.env[key] = value;
  }
}

const inheritedEnvironment = new Set(Object.keys(process.env));
loadLocalEnv(".env.local", inheritedEnvironment);

const port = Number(process.env.PORT || 8081);
const redisUrl = process.env.EVENT_REDIS_URL || process.env.REDIS_URL;
const finalizeUrl = process.env.EVENT_FINALIZE_URL;
const internalSecret = process.env.EVENT_INTERNAL_SECRET;
const tickMs = 1000 / TICK_HZ;
const snapshotMs = 100;
const stateSaveMs = 1000;
const reconnectMs = 30_000;
const maxPlayMs = BALANCE.modes.event.maxSeconds * 1000;
const allowedOrigin = process.env.EVENT_ALLOWED_ORIGIN || "";
const compress = promisify(gzip);
const decompress = promisify(gunzip);

if (!redisUrl || !finalizeUrl || !internalSecret) throw new Error("EVENT_REDIS_URL, EVENT_FINALIZE_URL, and EVENT_INTERNAL_SECRET are required.");

const redis = createClient({
  url: redisUrl,
  disableOfflineQueue: true,
  pingInterval: 5_000,
  socket: { socketTimeout: 10_000 },
});
redis.on("error", (error) => console.error("Event Redis error:", error.message));
await redis.connect();
const games = new Map();
const loadingGames = new Map();
const results = createResultStore(redis, {
  finalizeUrl,
  internalSecret,
  onStatus(runId, status) {
    const game = games.get(runId);
    if (game) broadcast(game, { type: "saving", status });
  },
  onComplete(runId, message) {
    const game = games.get(runId);
    if (!game) return;
    game.finalMessage = message;
    games.delete(runId);
    broadcast(game, message);
  },
});
await results.recover();

function broadcast(game, message) {
  const body = JSON.stringify(message);
  for (const socket of game.sockets) if (socket.readyState === 1) socket.send(body);
}

async function consumeTicket(ticket) {
  const key = `event:ticket:${ticket}`;
  const raw = await redis.sendCommand(["GETDEL", key]);
  return raw ? JSON.parse(raw) : null;
}

async function persistGame(game) {
  const revision = ++game.checkpointRevision;
  const checkpoint = {
    seed: game.core.seed,
    pauseUsed: game.pauseUsed,
    reconnectUntil: game.reconnectUntil,
    startedAt: game.startedAt,
    lastInputSequence: game.lastInputSequence,
    savedAt: Date.now(),
    stateGzip: (await compress(game.core.serializeCheckpoint(), { level: 1 })).toString("base64"),
  };
  if (game.finalizing || game.checkpointRevision !== revision) return;
  await redis.set(runKey(game.runId), JSON.stringify(checkpoint), { EX: 3_900 });
}

function saveCheckpoint(game) {
  persistGame(game).catch((error) => console.error(`Could not checkpoint event run ${game.runId}:`, error.message));
}

function finishGame(game, result) {
  if (game.finalizing) return;
  game.finalizing = true;
  clearInterval(game.timer);
  clearTimeout(game.reconnectTimer);
  results.enqueue({ run_id: game.runId, ...(result ?? game.core.result()), pause_used: game.pauseUsed });
}

function disconnectGame(game) {
  if (game.finalizing || game.sockets.size > 0) return;
  if (game.pauseUsed) return finishGame(game);
  game.pauseUsed = true;
  waitForReconnect(game, Date.now() + reconnectMs);
}

function waitForReconnect(game, until) {
  game.paused = true;
  game.core.setInput({});
  game.reconnectUntil = until;
  const remaining = game.reconnectUntil - Date.now();
  if (remaining <= 0) return finishGame(game);
  clearTimeout(game.reconnectTimer);
  saveCheckpoint(game);
  game.reconnectTimer = setTimeout(() => finishGame(game), remaining);
}

function loadGame(ticket) {
  const runId = ticket.run_id;
  if (games.has(runId)) return games.get(runId);
  if (!loadingGames.has(runId)) {
    loadingGames.set(runId, restoreGame(ticket).finally(() => loadingGames.delete(runId)));
  }
  return loadingGames.get(runId);
}

async function restoreGame(ticket, recovering = false) {
  const runId = ticket.run_id;
  if (results.status(runId)) {
    if (recovering) return null;
    const game = { runId, sockets: new Set(), finalizing: true };
    games.set(runId, game);
    return game;
  }
  const receipt = await results.receipt(runId);
  if (receipt) return { finalMessage: receipt };
  const saved = await redis.get(runKey(runId));
  if (!saved && (ticket.resume || (ticket.started_at_ms && Date.now() >= ticket.started_at_ms + maxPlayMs))) return null;
  let restored;
  let core;
  try {
    restored = saved === null ? null : JSON.parse(saved);
    if (saved !== null && (!restored || typeof restored !== "object" || Array.isArray(restored))) {
      throw new Error("Invalid event checkpoint envelope");
    }
    const compressed = restored && Object.hasOwn(restored, "stateGzip");
    if (!compressed && restored && Object.hasOwn(restored, "state")) {
      if (!restored.state || restored.state.version !== undefined ||
          !Number.isFinite(restored.state.score) || !Number.isFinite(restored.state.elapsed)) {
        throw new Error("Invalid legacy event snapshot");
      }
      const game = { runId, sockets: new Set(), pauseUsed: Boolean(restored.pauseUsed) };
      games.set(runId, game);
      console.warn(`Finalizing legacy event run ${runId} from its last snapshot`);
      finishGame(game, EventGameCore.resultFromSnapshot(restored.state));
      return game;
    }
    if (!compressed && restored && Object.hasOwn(restored, "savedAt")) throw new Error("Missing event checkpoint state");
    if (recovering && !compressed) return null;
    const state = compressed
      ? JSON.parse(await decompress(Buffer.from(restored.stateGzip, "base64")))
      : null;
    if (compressed && !state) throw new Error("Missing event checkpoint state");
    core = new EventGameCore(restored?.seed || ticket.seed, state);
  } catch (error) {
    if (saved === null) throw error;
    console.error(`Could not restore event run ${runId}: ${error.message}`);
    const archived = await results.archiveCheckpoint(runId, saved, error.message);
    return archived ? { finalMessage: { type: "save_failed" } } : null;
  }
  const game = {
    runId,
    core,
    pauseUsed: Boolean(restored?.pauseUsed),
    reconnectUntil: Number(restored?.reconnectUntil) || 0,
    startedAt: Number(restored?.startedAt) || ticket.started_at_ms || Date.now(),
    lastInputSequence: Number(restored?.lastInputSequence) || 0,
    sockets: new Set(),
    paused: true,
    lastSavedAt: Date.now(),
    lastSnapshotAt: 0,
    checkpointRevision: 0,
  };
  if (!restored) await persistGame(game);
  games.set(runId, game);
  if (!recovering && game.reconnectUntil && Date.now() >= game.reconnectUntil) {
    finishGame(game);
    return game;
  }
  if (core.finished || Date.now() >= game.startedAt + maxPlayMs) {
    core.finished = true;
    finishGame(game);
    return game;
  }
  if (!recovering) startGameClock(game);
  return game;
}

function startGameClock(game) {
  game.timer = setInterval(() => {
    const now = Date.now();
    // Event timing is wall-clock based. UI pauses and reconnect grace periods
    // freeze simulation only; they must not extend the eligible run window.
    if (now - game.startedAt >= maxPlayMs) {
      game.core.finished = true;
      finishGame(game);
      return;
    }
    if (!game.paused) game.core.tick(tickMs / 1000);
    if (game.core.finished) {
      finishGame(game);
      return;
    }
    if (now - game.lastSnapshotAt >= snapshotMs) {
      game.lastSnapshotAt = now;
      broadcast(game, { type: "state", state: game.core.snapshot() });
    }
    if (now - game.lastSavedAt >= stateSaveMs) {
      game.lastSavedAt = now;
      saveCheckpoint(game);
    }
  }, tickMs);
}

// Reservations without a simulation snapshot have never played. Recovery arms
// deadlines when the server can accept connections, independently of pauseUsed.
const recoveryStartedAt = Date.now();
for await (const keys of redis.scanIterator({ MATCH: "event:run:*" })) {
  for (const key of keys) {
    const runId = key.slice("event:run:".length);
    if (!games.has(runId)) await restoreGame({ run_id: runId, resume: true }, true);
  }
}
const recoveryCompletedAt = Date.now();
for (const game of games.values()) {
  if (game.finalizing) continue;
  const remaining = game.reconnectUntil
    ? Math.max(0, Math.min(reconnectMs, game.reconnectUntil - recoveryStartedAt))
    : reconnectMs;
  waitForReconnect(game, recoveryCompletedAt + remaining);
  if (!game.finalizing) startGameClock(game);
}

const server = http.createServer((request, response) => {
  if (request.url === "/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, games: games.size }));
    return;
  }
  response.writeHead(404).end();
});
const wss = new WebSocketServer({ server });

wss.on("connection", (socket, request) => {
  if (allowedOrigin && request.headers.origin !== allowedOrigin) {
    socket.close(4003, "Origin denied");
    return;
  }
  let game = null;
  let authenticated = false;
  socket.once("message", async (raw) => {
    try {
      const message = JSON.parse(raw.toString());
      if (message.type !== "auth" || typeof message.ticket !== "string") throw new Error("Authentication required.");
      const ticket = await consumeTicket(message.ticket);
      if (!ticket) throw new Error("Expired event ticket.");
      game = await loadGame(ticket);
      if (socket.readyState !== 1) {
        if (game?.sockets && !game.reconnectUntil) disconnectGame(game);
        return;
      }
      if (!game) {
        socket.close(4004, "Event run no longer available");
        return;
      }
      if (game.finalMessage) {
        socket.send(JSON.stringify(game.finalMessage));
        return;
      }
      if (game.sockets.size > 0) throw new Error("This event run is already connected on another device.");
      authenticated = true;
      if (!game.finalizing && game.reconnectUntil && Date.now() >= game.reconnectUntil) finishGame(game);
      game.sockets.add(socket);
      if (game.finalizing) {
        socket.send(JSON.stringify({ type: "saving", status: results.status(game.runId) }));
        return;
      }
      clearTimeout(game.reconnectTimer);
      game.core.setInput({});
      game.paused = false;
      if (game.reconnectUntil) {
        game.reconnectUntil = 0;
        saveCheckpoint(game);
      }
      socket.send(JSON.stringify({
        type: "ready",
        run_id: game.runId,
        state: game.core.snapshot(),
        max_play_seconds: BALANCE.modes.event.maxSeconds,
        deadline_at: game.startedAt + maxPlayMs,
        last_input_sequence: game.lastInputSequence,
      }));
      socket.on("message", (inputRaw) => {
        if (game.finalizing) return;
        try {
          const input = JSON.parse(inputRaw.toString());
          const now = Date.now();
          if (input.type === "input" && now - (game.lastInputAt || 0) >= 20) {
            if (!Number.isSafeInteger(input.sequence) || input.sequence <= game.lastInputSequence) return;
            if (!input.keys || Object.keys(input.keys).some((key) => !["up", "down", "left", "right"].includes(key) || typeof input.keys[key] !== "boolean")) return;
            game.lastInputAt = now;
            game.lastInputSequence = input.sequence;
            game.core.setInput(input.keys);
          }
          if (input.type === "choice" && typeof input.choice === "string") {
            game.core.choose(input.choice);
          }
          if (input.type === "pause") {
            game.paused = true;
          }
          if (input.type === "resume") {
            game.paused = false;
          }
        } catch (_) {}
      });
    } catch (error) {
      console.warn("Event authentication failed:", error.message);
      socket.close(4001, "Authentication failed");
    }
  });
  socket.on("close", () => {
    if (!authenticated || !game) return;
    game.sockets.delete(socket);
    disconnectGame(game);
  });
});

server.listen(port, () => console.log(`Event server listening on ${server.address().port}`));
