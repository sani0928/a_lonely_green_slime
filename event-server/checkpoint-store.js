import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { readCheckpoint } from "../src/core/sim/checkpoint.js";
import { EventGameCore } from "./game-core.js";
import { runKey } from "./result-store.js";

const compress = promisify(gzip);
const decompress = promisify(gunzip);

export async function persistGame(redis, game, version = 2) {
  if (game.core.engineVersion >= 2) version = game.core.engineVersion + 1;
  const revision = ++game.checkpointRevision;
  const checkpoint = {
    seed: game.core.seed,
    pauseUsed: game.pauseUsed,
    reconnectUntil: game.reconnectUntil,
    startedAt: game.startedAt,
    lastInputSequence: game.lastInputSequence,
    savedAt: Date.now(),
    stateGzip: (await compress(game.core.serializeCheckpoint(version), { level: 1 })).toString("base64"),
  };
  if (game.finalizing || game.checkpointRevision !== revision) return;
  await redis.set(runKey(game.runId), JSON.stringify(checkpoint), { EX: 3_900 });
}

// Shared with the read-only inventory tool. Decoding never archives or rewrites a key.
export async function decodeCheckpoint(saved) {
  const restored = JSON.parse(saved);
  if (!restored || typeof restored !== "object" || Array.isArray(restored)) {
    throw new Error("Invalid event checkpoint envelope");
  }
  if (Object.hasOwn(restored, "stateGzip")) {
    const state = JSON.parse(await decompress(Buffer.from(restored.stateGzip, "base64")));
    if (!state) throw new Error("Missing event checkpoint state");
    return { restored, state };
  }
  if (Object.hasOwn(restored, "state")) {
    if (!restored.state || restored.state.version !== undefined ||
        !Number.isFinite(restored.state.score) || !Number.isFinite(restored.state.elapsed)) {
      throw new Error("Invalid legacy event snapshot");
    }
    return { restored, legacy: true };
  }
  if (Object.hasOwn(restored, "savedAt")) throw new Error("Missing event checkpoint state");
  return { restored, state: null };
}

export async function restoreCheckpoint(redis, results, ticket, recovering, { Reader = EventGameCore, writeVersion = 2 } = {}) {
  const runId = ticket.run_id;
  const saved = await redis.get(runKey(runId));
  if (saved === null && ticket.resume) return null;
  try {
    const { restored, state, legacy } = saved === null
      ? { restored: null, state: null } : await decodeCheckpoint(saved);
    if (legacy) return { restored, legacy };
    if (recovering && !state) return null;
    const core = new Reader(restored?.seed || ticket.seed, state, writeVersion);
    if (state && state.version < writeVersion) {
      // v1 fills some missing fields, but cannot reconstruct e.g. an enemy's
      // AI timers. Check the resulting wire state before recovery can replace
      // the only copy of the original envelope or start ticking the run.
      readCheckpoint(JSON.parse(core.serializeCheckpoint(writeVersion)), core.balanceHash, core.engineVersion);
    }
    if (core.compatibilityTransition) console.info(`Restored event run ${runId}: ${core.compatibilityTransition}`);
    return { restored, core };
  } catch (error) {
    if (saved === null) throw error;
    console.error(`Could not restore event run ${runId}: ${error.message}`);
    const archived = await results.archiveCheckpoint(runId, saved, error.message);
    return archived ? { finalMessage: { type: "save_failed" } } : null;
  }
}
