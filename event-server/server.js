import fs from "node:fs";
import http from "node:http";
import { createClient } from "redis";
import { WebSocketServer } from "ws";
import { BALANCE, TICK_HZ } from "../src/core/balance.js";
import { persistGame, restoreCheckpoint } from "./checkpoint-store.js";
import { EventGameCore } from "./game-core.js";
import { createResultStore } from "./result-store.js";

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
// A v1 pin prevents upgrades. Runs already on v3 retain their shooter schedule.
const checkpointVersion = (process.env.EVENT_CHECKPOINT_WRITE_V2 ?? "1") !== "1" ? 1
  : process.env.EVENT_CHECKPOINT_WRITE_V3 === "1" ? 3 : 2;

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

function saveCheckpoint(game) {
  persistGame(redis, game, checkpointVersion).catch((error) => console.error(`Could not checkpoint event run ${game.runId}:`, error.message));
}

function finishGame(game, { result, reason } = {}) {
  if (game.finalizing) return;
  if (reason) game.core.finishExternally(reason);
  game.finalizing = true;
  clearInterval(game.timer);
  clearTimeout(game.reconnectTimer);
  results.enqueue({ run_id: game.runId, ...(result ?? game.core.result()), pause_used: game.pauseUsed });
}

function disconnectGame(game) {
  if (game.finalizing || game.sockets.size > 0) return;
  if (game.pauseUsed) return finishGame(game, { reason: "second_disconnect" });
  game.pauseUsed = true;
  waitForReconnect(game, Date.now() + reconnectMs);
}

function waitForReconnect(game, until) {
  game.paused = true;
  game.core.setInput({});
  game.reconnectUntil = until;
  const remaining = game.reconnectUntil - Date.now();
  if (remaining <= 0) return finishGame(game, { reason: "reconnect_expired" });
  clearTimeout(game.reconnectTimer);
  saveCheckpoint(game);
  game.reconnectTimer = setTimeout(() => finishGame(game, { reason: "reconnect_expired" }), remaining);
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
  const loaded = await restoreCheckpoint(redis, results, ticket, recovering, { writeVersion: checkpointVersion });
  if (!loaded || loaded.finalMessage) return loaded;
  const { restored, core } = loaded;
  if (!restored && ticket.started_at_ms && Date.now() >= ticket.started_at_ms + maxPlayMs) return null;
  if (loaded.legacy) {
    const game = { runId, sockets: new Set(), pauseUsed: Boolean(restored.pauseUsed) };
    games.set(runId, game);
    console.warn(`Finalizing legacy event run ${runId} from its last snapshot`);
    finishGame(game, { result: EventGameCore.resultFromSnapshot(restored.state) });
    return game;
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
  if (!restored) await persistGame(redis, game, checkpointVersion);
  games.set(runId, game);
  if (!recovering && game.reconnectUntil && Date.now() >= game.reconnectUntil) {
    finishGame(game, { reason: "reconnect_expired" });
    return game;
  }
  if (core.finished || Date.now() >= game.startedAt + maxPlayMs) {
    finishGame(game, { reason: core.finished ? undefined : "wallclock" });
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
      finishGame(game, { reason: "wallclock" });
      return;
    }
    if (!game.paused) game.core.tick();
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
      if (!game.finalizing && game.reconnectUntil && Date.now() >= game.reconnectUntil) finishGame(game, { reason: "reconnect_expired" });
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
